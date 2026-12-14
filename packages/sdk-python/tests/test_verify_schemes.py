"""Signature schemes providers added or documented after the first checks.

Twilio's JSON bodies, SharedKey algorithm and port variants, GitLab signing
tokens, asymmetric Standard Webhooks, every DocuSign signature header, Adyen's
header HMAC, HubSpot v1 and v2, and Mailgun's parent signature and form posts.
A port of ``packages/sdk/src/__tests__/verify-schemes.test.ts``.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
from typing import Any, Literal
from urllib.parse import urlencode

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from webhooks_cc.verify import (
    twilio_signature_algorithm,
    verify_adyen_signature,
    verify_docusign_signature,
    verify_gitlab_signature,
    verify_hubspot_legacy_signature,
    verify_hubspot_signature,
    verify_mailgun_signature,
    verify_signature,
    verify_standard_webhook_signature,
    verify_twilio_signature,
)


def _hmac(algorithm: str, key: str | bytes, data: str | bytes, encoding: str) -> str:
    key_bytes = key.encode() if isinstance(key, str) else key
    data_bytes = data.encode() if isinstance(data, str) else data
    digest = hmac.new(key_bytes, data_bytes, getattr(hashlib, algorithm)).digest()
    return digest.hex() if encoding == "hex" else base64.b64encode(digest).decode()


def _sha256_hex(data: str) -> str:
    return hashlib.sha256(data.encode()).hexdigest()


# --- Twilio ---------------------------------------------------------------------------

TWILIO_TOKEN = "acme_twilio_auth_token"
TWILIO_JSON = '{"event":"message.sent","note":"café ✓"}'
TWILIO_HASHED = f"https://example.com/twilio/status?bodySHA256={_sha256_hex(TWILIO_JSON)}"


def test_twilio_verifies_a_json_body_by_the_url_alone_and_the_body_hash() -> None:
    signature = _hmac("sha1", TWILIO_TOKEN, TWILIO_HASHED, "base64")
    assert verify_twilio_signature(TWILIO_HASHED, TWILIO_JSON, signature, TWILIO_TOKEN)
    assert verify_twilio_signature(TWILIO_HASHED, TWILIO_JSON.encode(), signature, TWILIO_TOKEN)


def test_twilio_refuses_a_json_body_that_does_not_match_body_sha256() -> None:
    signature = _hmac("sha1", TWILIO_TOKEN, TWILIO_HASHED, "base64")
    assert not verify_twilio_signature(TWILIO_HASHED, f"{TWILIO_JSON} ", signature, TWILIO_TOKEN)


def test_twilio_compares_the_body_hash_in_any_case() -> None:
    upper = f"https://example.com/twilio/status?bodySHA256={_sha256_hex(TWILIO_JSON).upper()}"
    signature = _hmac("sha1", TWILIO_TOKEN, upper, "base64")
    assert verify_twilio_signature(upper, TWILIO_JSON, signature, TWILIO_TOKEN)


def test_twilio_cannot_check_a_body_sha256_url_with_a_parsed_body() -> None:
    signature = _hmac("sha1", TWILIO_TOKEN, TWILIO_HASHED, "base64")
    assert not verify_twilio_signature(
        TWILIO_HASHED, {"event": "message.sent"}, signature, TWILIO_TOKEN
    )


def test_twilio_does_not_append_body_parameters_to_a_body_sha256_url() -> None:
    form = "To=%2B14155559876"
    url = f"https://example.com/twilio?bodySHA256={_sha256_hex(form)}"
    with_params = _hmac("sha1", TWILIO_TOKEN, f"{url}To+14155559876", "base64")
    assert not verify_twilio_signature(url, form, with_params, TWILIO_TOKEN)


def test_twilio_verifies_hmac_sha256_shared_key_signatures() -> None:
    url = "https://example.com/twilio"
    body = "CallSid=CA123&From=%2B14155550123"
    signature = _hmac("sha256", TWILIO_TOKEN, f"{url}CallSidCA123From+14155550123", "base64")
    assert verify_twilio_signature(url, body, signature, TWILIO_TOKEN, algorithm="HMAC_SHA256")
    assert verify_twilio_signature(url, body, signature, TWILIO_TOKEN, algorithm="hmac_sha256")
    assert not verify_twilio_signature(url, body, signature, TWILIO_TOKEN)
    assert verify_signature(
        "twilio",
        body=body,
        headers={
            "x-twilio-signature": signature,
            "x-twilio-webhooks-signature-settings": (
                "key=webhooks_sharedkey_1, algorithm=HMAC_SHA256"
            ),
        },
        secret=TWILIO_TOKEN,
        url=url,
    )


def test_twilio_refuses_an_algorithm_it_does_not_know() -> None:
    url = "https://example.com/twilio"
    signature = _hmac("sha1", TWILIO_TOKEN, url, "base64")
    assert not verify_twilio_signature(url, "", signature, TWILIO_TOKEN, algorithm="HMAC_SHA512")


@pytest.mark.parametrize(
    ("header", "expected"),
    [
        (None, "HMAC_SHA1"),
        ("", "HMAC_SHA1"),
        ("key=abc", "HMAC_SHA1"),
        ("key=abc,algorithm=", "HMAC_SHA1"),
        ("key=abc, algorithm = HMAC_SHA256 ", "HMAC_SHA256"),
    ],
)
def test_twilio_reads_the_algorithm_as_twilio_node_does(header: str | None, expected: str) -> None:
    assert twilio_signature_algorithm(header) == expected


def test_twilio_tries_the_url_with_the_default_port_removed_or_added() -> None:
    body = "To=%2B14155559876"
    with_port = "https://example.com:443/twilio?x=1"
    without = "https://example.com/twilio?x=1"
    signed_with_port = _hmac("sha1", TWILIO_TOKEN, f"{with_port}To+14155559876", "base64")
    signed_without = _hmac("sha1", TWILIO_TOKEN, f"{without}To+14155559876", "base64")
    assert verify_twilio_signature(without, body, signed_with_port, TWILIO_TOKEN)
    assert verify_twilio_signature(with_port, body, signed_without, TWILIO_TOKEN)

    http = "http://user:pass@example.com/twilio"
    signed_http = _hmac("sha1", TWILIO_TOKEN, "http://user:pass@example.com:80/twilio", "base64")
    assert verify_twilio_signature(http, "", signed_http, TWILIO_TOKEN)

    ipv6 = "https://[::1]/twilio"
    signed_ipv6 = _hmac("sha1", TWILIO_TOKEN, "https://[::1]:443/twilio", "base64")
    assert verify_twilio_signature(ipv6, "", signed_ipv6, TWILIO_TOKEN)


def test_twilio_drops_a_port_other_than_the_default_but_never_adds_one() -> None:
    signed = _hmac("sha1", TWILIO_TOKEN, "https://example.com/twilio", "base64")
    assert verify_twilio_signature("https://example.com:8443/twilio", "", signed, TWILIO_TOKEN)
    signed_with_port = _hmac("sha1", TWILIO_TOKEN, "https://example.com:8443/twilio", "base64")
    assert not verify_twilio_signature(
        "https://example.com/twilio", "", signed_with_port, TWILIO_TOKEN
    )


def test_twilio_counts_a_repeated_name_and_value_once() -> None:
    url = "https://example.com/twilio"
    body = "Digits=1&Digits=2&Digits=1"
    once = _hmac("sha1", TWILIO_TOKEN, f"{url}Digits1Digits2", "base64")
    twice = _hmac("sha1", TWILIO_TOKEN, f"{url}Digits1Digits1Digits2", "base64")
    assert verify_twilio_signature(url, body, once, TWILIO_TOKEN)
    assert not verify_twilio_signature(url, body, twice, TWILIO_TOKEN)


# --- GitLab signing tokens ------------------------------------------------------------

GITLAB_SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"
GITLAB_BODY = '{"object_kind":"push"}'
GITLAB_HEADERS = {
    "x-gitlab-event": "Push Hook",
    "webhook-id": "msg_gitlab_1",
    "webhook-timestamp": "1767225600",
    "webhook-signature": "v1,"
    + _hmac(
        "sha256",
        base64.b64decode(GITLAB_SECRET[6:]),
        f"msg_gitlab_1.1767225600.{GITLAB_BODY}",
        "base64",
    ),
}


def test_gitlab_verifies_standard_webhooks_headers_when_the_secret_is_whsec() -> None:
    assert verify_signature(
        "gitlab", body=GITLAB_BODY, headers=GITLAB_HEADERS, secret=GITLAB_SECRET
    )
    assert not verify_signature(
        "gitlab", body=f"{GITLAB_BODY} ", headers=GITLAB_HEADERS, secret=GITLAB_SECRET
    )


def test_gitlab_fails_without_webhook_signature_even_with_a_matching_token() -> None:
    headers = {key: value for key, value in GITLAB_HEADERS.items() if key != "webhook-signature"}
    headers["x-gitlab-token"] = GITLAB_SECRET
    assert not verify_signature("gitlab", body=GITLAB_BODY, headers=headers, secret=GITLAB_SECRET)


def test_gitlab_keeps_comparing_the_token_for_any_other_secret() -> None:
    assert verify_signature(
        "gitlab", body=GITLAB_BODY, headers={"x-gitlab-token": "acme-token"}, secret="acme-token"
    )
    assert verify_gitlab_signature(GITLAB_BODY, "acme-token", "acme-token")


# --- asymmetric Standard Webhooks -----------------------------------------------------

# The Standard Webhooks specification's own example.
SPEC: dict[str, str] = {
    "endpoint_id": "ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb",
    "secret_key": "whsk_4uKPjji/dhB8w6GW3YYDnIMYvXcdHrvH6lidTr4Z+EY=",
    "public_key": "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=",
    "message_id": "msg_2KWPBgLlAfxdpx2AI54pPJ85f4W",
    "timestamp": "1674087231",
    "body": '{"type":"contact.created","timestamp":"2022-11-03T20:26:10.344522Z",'
    '"data":{"id":"1f81eb52-5198-4599-803e-771906343485"}}',
    "v1": "v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=",
    "v2a": "v2a,kG9XaxZjAEpKB8KeQQb5G1Xp73YH5Rf5gxoWe7cg1kYMiyspdtZXe9w+dAwKeOurAwxfqmlOG/QR4m9s3"
    "7DzAg==",
}
PRIVATE_KEY = Ed25519PrivateKey.from_private_bytes(base64.b64decode(SPEC["secret_key"][5:]))
PUBLIC_WITH_ENDPOINT = f"{SPEC['public_key']}:{SPEC['endpoint_id']}"


def _spec_headers(signature: str) -> dict[str, str]:
    return {
        "webhook-id": SPEC["message_id"],
        "webhook-timestamp": SPEC["timestamp"],
        "webhook-signature": signature,
    }


def test_the_example_public_key_belongs_to_the_example_secret_key() -> None:
    raw = PRIVATE_KEY.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    assert f"whpk_{base64.b64encode(raw).decode()}" == SPEC["public_key"]


def test_verifies_the_specification_v2a_example() -> None:
    headers = _spec_headers(SPEC["v2a"])
    assert verify_standard_webhook_signature(
        SPEC["body"], headers, SPEC["public_key"], endpoint_id=SPEC["endpoint_id"]
    )
    assert verify_standard_webhook_signature(SPEC["body"], headers, PUBLIC_WITH_ENDPOINT)
    assert verify_signature(
        "standard-webhooks",
        body=SPEC["body"],
        headers=_spec_headers(f"{SPEC['v1']} {SPEC['v2a']}"),
        secret=PUBLIC_WITH_ENDPOINT,
    )


def test_v2a_needs_the_endpoint_id_and_the_keyword_wins_over_the_suffix() -> None:
    headers = _spec_headers(SPEC["v2a"])
    assert not verify_standard_webhook_signature(SPEC["body"], headers, SPEC["public_key"])
    assert verify_standard_webhook_signature(
        SPEC["body"], headers, f"{SPEC['public_key']}:ep_other", endpoint_id=SPEC["endpoint_id"]
    )
    assert not verify_standard_webhook_signature(
        SPEC["body"], headers, PUBLIC_WITH_ENDPOINT, endpoint_id="ep_other"
    )


def test_verify_signature_takes_endpoint_id_and_empty_means_the_suffix() -> None:
    def check(secret: str, endpoint_id: str | None) -> bool:
        return verify_signature(
            "standard-webhooks",
            body=SPEC["body"],
            headers=_spec_headers(SPEC["v2a"]),
            secret=secret,
            endpoint_id=endpoint_id,
        )

    assert check(SPEC["public_key"], SPEC["endpoint_id"])
    assert check(f"{SPEC['public_key']}:ep_other", SPEC["endpoint_id"])
    assert not check(PUBLIC_WITH_ENDPOINT, "ep_other")
    assert check(PUBLIC_WITH_ENDPOINT, "")
    assert not check(SPEC["public_key"], "")
    assert verify_standard_webhook_signature(
        SPEC["body"], _spec_headers(SPEC["v2a"]), PUBLIC_WITH_ENDPOINT, endpoint_id=""
    )


def test_reads_entries_of_folded_headers_ending_in_a_comma() -> None:
    assert verify_standard_webhook_signature(
        SPEC["body"], _spec_headers(f"{SPEC['v2a']}, v1a,AAAA"), PUBLIC_WITH_ENDPOINT
    )


def test_asymmetric_refuses_a_changed_body() -> None:
    assert not verify_standard_webhook_signature(
        f"{SPEC['body']} ", _spec_headers(SPEC["v2a"]), PUBLIC_WITH_ENDPOINT
    )


def test_verifies_deprecated_v1a_signatures_without_an_endpoint_id() -> None:
    content = f"{SPEC['message_id']}.{SPEC['timestamp']}.{SPEC['body']}".encode()
    v1a = f"v1a,{base64.b64encode(PRIVATE_KEY.sign(content)).decode()}"
    assert verify_standard_webhook_signature(SPEC["body"], _spec_headers(v1a), SPEC["public_key"])
    assert verify_standard_webhook_signature(
        SPEC["body"].encode(), _spec_headers(v1a), SPEC["public_key"]
    )


def test_ignores_the_other_scheme_signatures() -> None:
    secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"
    v1 = "v1," + _hmac(
        "sha256",
        base64.b64decode(secret[6:]),
        f"{SPEC['message_id']}.{SPEC['timestamp']}.{SPEC['body']}",
        "base64",
    )
    assert verify_standard_webhook_signature(SPEC["body"], _spec_headers(v1), secret)
    assert not verify_standard_webhook_signature(
        SPEC["body"], _spec_headers(v1), PUBLIC_WITH_ENDPOINT
    )
    assert not verify_standard_webhook_signature(SPEC["body"], _spec_headers(SPEC["v2a"]), secret)


@pytest.mark.parametrize("secret", ["whpk_", "whpk_dGVzdA==", "whpk_not base64!"])
def test_refuses_a_public_key_that_is_not_32_bytes(secret: str) -> None:
    with pytest.raises(ValueError, match="32-byte"):
        verify_standard_webhook_signature(SPEC["body"], _spec_headers(SPEC["v2a"]), secret)


def test_refuses_an_empty_symmetric_key() -> None:
    with pytest.raises(ValueError, match="empty key"):
        verify_standard_webhook_signature(SPEC["body"], {}, "whsec_")


# --- DocuSign -------------------------------------------------------------------------

DOCUSIGN_SECRET = "acme_docusign_hmac_key"
DOCUSIGN_BODY = '{"event":"envelope-completed"}'
DOCUSIGN_GOOD = _hmac("sha256", DOCUSIGN_SECRET, DOCUSIGN_BODY, "base64")
DOCUSIGN_OTHER = _hmac("sha256", "another_key", DOCUSIGN_BODY, "base64")


def test_docusign_accepts_any_of_several_signatures() -> None:
    assert verify_docusign_signature(
        DOCUSIGN_BODY, [DOCUSIGN_OTHER, DOCUSIGN_GOOD], DOCUSIGN_SECRET
    )
    assert not verify_docusign_signature(DOCUSIGN_BODY, [DOCUSIGN_OTHER], DOCUSIGN_SECRET)
    assert not verify_docusign_signature(DOCUSIGN_BODY, [], DOCUSIGN_SECRET)
    assert verify_docusign_signature(DOCUSIGN_BODY, DOCUSIGN_GOOD, DOCUSIGN_SECRET)


@pytest.mark.parametrize(
    ("headers", "expected"),
    [
        ({"X-DocuSign-Signature-1": DOCUSIGN_OTHER, "X-DocuSign-Signature-2": DOCUSIGN_GOOD}, True),
        ({"x-docusign-signature-100": DOCUSIGN_GOOD}, True),
        ({"x-docusign-signature-101": DOCUSIGN_GOOD}, False),
        ({"x-docusign-signature-0": DOCUSIGN_GOOD}, False),
        ([("X-DocuSign-Signature-3", [DOCUSIGN_OTHER, DOCUSIGN_GOOD])], True),
    ],
)
def test_docusign_reads_every_signature_header(headers: Any, expected: bool) -> None:
    assert (
        verify_signature("docusign", body=DOCUSIGN_BODY, headers=headers, secret=DOCUSIGN_SECRET)
        is expected
    )


# --- Adyen header HMAC ----------------------------------------------------------------

ADYEN_KEY = "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056"
ADYEN_BODY = (
    '{"type":"balancePlatform.accountHolder.created","data":{"id":"AH00000000000000000000001"}}'
)
ADYEN_SIGNATURE = _hmac("sha256", bytes.fromhex(ADYEN_KEY), ADYEN_BODY, "base64")


def test_adyen_verifies_the_hmacsignature_header_over_the_raw_body() -> None:
    assert verify_adyen_signature(ADYEN_BODY, ADYEN_KEY, ADYEN_SIGNATURE)
    assert verify_adyen_signature(ADYEN_BODY, ADYEN_KEY, ADYEN_SIGNATURE, "HmacSHA256")
    assert verify_adyen_signature(ADYEN_BODY, ADYEN_KEY, ADYEN_SIGNATURE, protocol="hmacsha256")
    assert verify_adyen_signature(ADYEN_BODY.encode(), ADYEN_KEY, hmac_signature=ADYEN_SIGNATURE)
    assert not verify_adyen_signature(f"{ADYEN_BODY} ", ADYEN_KEY, ADYEN_SIGNATURE)
    assert not verify_adyen_signature(ADYEN_BODY, "00" * 32, ADYEN_SIGNATURE)
    assert not verify_adyen_signature(ADYEN_BODY, "not-hex", ADYEN_SIGNATURE)


def test_adyen_refuses_another_protocol_and_a_missing_signature() -> None:
    assert not verify_adyen_signature(ADYEN_BODY, ADYEN_KEY, ADYEN_SIGNATURE, "HmacSHA512")
    assert not verify_adyen_signature(ADYEN_BODY, ADYEN_KEY, ADYEN_SIGNATURE, "")
    assert not verify_adyen_signature(ADYEN_BODY, ADYEN_KEY)


@pytest.mark.parametrize(
    ("headers", "expected"),
    [
        ({"HmacSignature": ADYEN_SIGNATURE, "Protocol": "HmacSHA256"}, True),
        ({"hmacsignature": ADYEN_SIGNATURE, "protocol": "HmacSHA1"}, False),
        ({}, False),
    ],
)
def test_adyen_reads_the_headers_from_a_request(headers: dict[str, str], expected: bool) -> None:
    assert verify_signature("adyen", body=ADYEN_BODY, headers=headers, secret=ADYEN_KEY) is expected


@pytest.mark.parametrize(
    "body",
    [
        b'\xef\xbb\xbf{"live":"false","notificationItems":[]}',
        b'{"live":"\xff","notificationItems":[]}',
        b"[]",
        b"7914073381342284::AcmeECOM:order-1001:2000:EUR:AUTHORISATION:true",
    ],
    ids=["bom", "invalid-utf8", "array", "item-fields"],
)
def test_adyen_header_signs_only_a_json_object(body: bytes) -> None:
    # A BOM or bad bytes make it no JSON, as in the receiver and the other
    # SDKs, so it is neither a standard notification nor a header-signed
    # webhook, which is always a JSON object.
    signature = _hmac("sha256", bytes.fromhex(ADYEN_KEY), body, "base64")
    assert not verify_adyen_signature(body, ADYEN_KEY, signature)


def test_adyen_checks_a_standard_notification_by_its_items_not_the_header() -> None:
    standard = '{"live":"false","notificationItems":[]}'
    header_signature = _hmac("sha256", bytes.fromhex(ADYEN_KEY), standard, "base64")
    assert not verify_adyen_signature(standard, ADYEN_KEY, header_signature)


# --- HubSpot v1 and v2 ----------------------------------------------------------------

HUBSPOT_SECRET = "acme_hubspot_client_secret"
HUBSPOT_BODY = '[{"eventId":1,"subscriptionType":"contact.creation"}]'
HUBSPOT_URL = "https://example.com/hubspot?next=%2Fdone"
HUBSPOT_V1 = _sha256_hex(f"{HUBSPOT_SECRET}{HUBSPOT_BODY}")
HUBSPOT_V2 = _sha256_hex(f"{HUBSPOT_SECRET}POST{HUBSPOT_URL}{HUBSPOT_BODY}")


def test_hubspot_verifies_v1_a_plain_sha256_of_secret_and_body() -> None:
    check = verify_hubspot_legacy_signature
    assert check("POST", HUBSPOT_URL, HUBSPOT_BODY, HUBSPOT_V1, None, HUBSPOT_SECRET)
    assert check("POST", HUBSPOT_URL, HUBSPOT_BODY, HUBSPOT_V1, "V1", HUBSPOT_SECRET)
    assert check("POST", HUBSPOT_URL, HUBSPOT_BODY, HUBSPOT_V1.upper(), "v1", HUBSPOT_SECRET)
    assert not check("POST", HUBSPOT_URL, f"{HUBSPOT_BODY} ", HUBSPOT_V1, "v1", HUBSPOT_SECRET)


def test_hubspot_verifies_v2_over_method_the_url_as_given_and_body() -> None:
    check = verify_hubspot_legacy_signature
    assert check("post", HUBSPOT_URL, HUBSPOT_BODY, HUBSPOT_V2, "v2", HUBSPOT_SECRET)
    assert not check("PUT", HUBSPOT_URL, HUBSPOT_BODY, HUBSPOT_V2, "v2", HUBSPOT_SECRET)
    decoded = _sha256_hex(
        f"{HUBSPOT_SECRET}POSThttps://example.com/hubspot?next=/done{HUBSPOT_BODY}"
    )
    assert not check("POST", HUBSPOT_URL, HUBSPOT_BODY, decoded, "v2", HUBSPOT_SECRET)
    with pytest.raises(ValueError, match="URL"):
        check("POST", "", HUBSPOT_BODY, HUBSPOT_V2, "v2", HUBSPOT_SECRET)


def test_hubspot_refuses_any_other_version() -> None:
    assert not verify_hubspot_legacy_signature(
        "POST", HUBSPOT_URL, HUBSPOT_BODY, HUBSPOT_V1, "v3", HUBSPOT_SECRET
    )


def test_hubspot_reads_the_version_header_and_needs_no_url_for_v1() -> None:
    def check(headers: dict[str, str], url: str | None = HUBSPOT_URL) -> bool:
        return verify_signature(
            "hubspot",
            body=HUBSPOT_BODY,
            headers=headers,
            secret=HUBSPOT_SECRET,
            url=url,
            hubspot_legacy="any",
        )

    assert check({"X-HubSpot-Signature": HUBSPOT_V1}, None)
    assert check({"x-hubspot-signature": HUBSPOT_V2, "x-hubspot-signature-version": "v2"})
    with pytest.raises(ValueError, match="requires url"):
        check({"x-hubspot-signature": HUBSPOT_V2, "x-hubspot-signature-version": "v2"}, None)
    with pytest.raises(ValueError, match="requires url"):
        check({}, None)


def test_hubspot_reads_v1_and_v2_only_when_legacy_signatures_are_allowed() -> None:
    # v1 and v2 have no timestamp: a captured request that carried v3 as well
    # must not verify for good once its v3 headers are removed.
    for headers in (
        {"x-hubspot-signature": HUBSPOT_V1},
        {"x-hubspot-signature": HUBSPOT_V2, "x-hubspot-signature-version": "v2"},
    ):
        common = {"body": HUBSPOT_BODY, "headers": headers, "secret": HUBSPOT_SECRET}
        assert not verify_signature("hubspot", url=HUBSPOT_URL, **common)
        assert verify_signature("hubspot", url=HUBSPOT_URL, hubspot_legacy="any", **common)
    with pytest.raises(ValueError, match="requires url"):
        verify_signature(
            "hubspot",
            body=HUBSPOT_BODY,
            headers={"x-hubspot-signature": HUBSPOT_V1},
            secret=HUBSPOT_SECRET,
        )


def test_hubspot_reads_only_the_legacy_version_asked_for() -> None:
    # v1 covers the body alone: a v1 request captured from another of the
    # app's endpoints must not pass where v2 is expected.
    v1 = {"x-hubspot-signature": HUBSPOT_V1}
    v2 = {"x-hubspot-signature": HUBSPOT_V2, "x-hubspot-signature-version": "v2"}

    def check(headers: dict[str, str], mode: Literal["v1", "v2"], url: str | None) -> bool:
        return verify_signature(
            "hubspot",
            body=HUBSPOT_BODY,
            headers=headers,
            secret=HUBSPOT_SECRET,
            url=url,
            hubspot_legacy=mode,
        )

    assert check(v2, "v2", HUBSPOT_URL)
    assert not check(v1, "v2", HUBSPOT_URL)
    assert check(v1, "v1", HUBSPOT_URL)
    assert not check(v2, "v1", HUBSPOT_URL)
    # A refused version is answered without the URL it would not use.
    assert not check(v1, "v2", None)
    with pytest.raises(ValueError, match="hubspot_legacy"):
        check(v1, True, HUBSPOT_URL)  # type: ignore[arg-type]


def test_hubspot_prefers_v3_when_the_request_carries_it() -> None:
    now = 1767225600000
    v3 = _hmac(
        "sha256",
        HUBSPOT_SECRET,
        f"POST{HUBSPOT_URL.replace('%2F', '/')}{HUBSPOT_BODY}{now}",
        "base64",
    )
    assert verify_hubspot_signature(
        "POST", HUBSPOT_URL, HUBSPOT_BODY, v3, str(now), HUBSPOT_SECRET, now=now
    )
    assert not verify_signature(
        "hubspot",
        body=HUBSPOT_BODY,
        headers={
            "x-hubspot-signature-v3": "bm90IGl0",
            "x-hubspot-request-timestamp": str(now),
            "x-hubspot-signature": HUBSPOT_V1,
        },
        secret=HUBSPOT_SECRET,
        url=HUBSPOT_URL,
        now=now,
        hubspot_legacy="any",
    )


# --- Mailgun parent signatures and forms ----------------------------------------------

MAILGUN_KEY = "acme_mailgun_signing_key"
MAILGUN_PARENT_KEY = "acme_parent_signing_key"


def _mailgun_fields(
    signing_key: str, token: str = "a8ce0edb2dd8301dee6c2405235584e45aa91d1e9f979f3de0"
) -> dict[str, str]:
    return {
        "timestamp": "1767225600",
        "token": token,
        "signature": _hmac("sha256", signing_key, f"1767225600{token}", "hex"),
    }


def test_mailgun_accepts_the_parent_signature_of_a_subaccount_event() -> None:
    body = json.dumps(
        {
            "signature": _mailgun_fields(MAILGUN_KEY),
            "parent-signature": _mailgun_fields(MAILGUN_PARENT_KEY, "b" * 50),
            "event-data": {"event": "delivered"},
        }
    )
    assert verify_mailgun_signature(body, MAILGUN_KEY)
    assert verify_mailgun_signature(body, MAILGUN_PARENT_KEY)
    assert not verify_mailgun_signature(body, "another_key")


def test_mailgun_verifies_a_form_encoded_routes_post() -> None:
    signed = _mailgun_fields(MAILGUN_KEY)
    body = urlencode({"recipient": "orders@acme.test", "subject": "Order 1001", **signed})
    assert verify_mailgun_signature(body, MAILGUN_KEY)
    assert verify_mailgun_signature(body.encode(), MAILGUN_KEY)
    assert not verify_mailgun_signature(body, "another_key")
    unsigned = urlencode({"recipient": "orders@acme.test", "token": signed["token"]})
    assert not verify_mailgun_signature(unsigned, MAILGUN_KEY)
