"""Verify webhook signatures: the providers' own, and webhooks.cc's forwarding signatures.

A port of ``packages/sdk/src/verify.ts``; ``packages/sdk/conformance/verify.json``
and ``forwarding.json`` check that both give the same verdicts.

Pass bodies as the exact bytes (or text) you received, before any JSON
parsing. Headers may be a dict, any mapping (Django, Starlette, Werkzeug,
httpx), or a list of name and value pairs; names match in any case.
"""

from __future__ import annotations

import hashlib
import hmac
import itertools
import math
import re
import threading
import time
import zlib
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal, TypeAlias
from urllib.parse import unquote, urljoin, urlsplit, urlunsplit

import httpx

from ._crypto import (
    adyen_hmac,
    build_twilio_signature_payload,
    decode_hubspot_uri,
    decode_standard_webhook_secret,
    from_base64,
    hex_to_bytes,
    hmac_digest,
    js_string,
    to_base64,
    to_hex,
)
from ._js import JS_SPACE, js_to_number, js_trim
from ._js import json_parse as _parse_json
from .errors import WebhookVerificationError

HeadersInput: TypeAlias = Mapping[Any, Any] | Iterable[tuple[Any, Any]]
"""Request headers: a mapping, or name and value pairs. Names match in any case."""

BodyInput: TypeAlias = str | bytes | bytearray | memoryview | None
"""A request body as received: text or the exact bytes."""

CertificateFetcher: TypeAlias = Callable[[str], str]
"""Returns the PEM a PayPal certificate URL serves."""

__all__ = [
    "BodyInput",
    "CertificateFetcher",
    "HeadersInput",
    "RelayedRequestInfo",
    "build_paypal_transmission_message",
    "twilio_signature_algorithm",
    "verify_adyen_signature",
    "verify_bitbucket_signature",
    "verify_cal_signature",
    "verify_calendly_signature",
    "verify_clerk_signature",
    "verify_coinbase_commerce_signature",
    "verify_discord_signature",
    "verify_docusign_signature",
    "verify_forwarded_email",
    "verify_forwarded_json",
    "verify_forwarded_request",
    "verify_github_signature",
    "verify_gitlab_signature",
    "verify_hubspot_legacy_signature",
    "verify_hubspot_signature",
    "verify_intercom_signature",
    "verify_lemon_squeezy_signature",
    "verify_linear_signature",
    "verify_mailgun_signature",
    "verify_meta_signature",
    "verify_mux_signature",
    "verify_paddle_signature",
    "verify_paypal_signature",
    "verify_razorpay_signature",
    "verify_relayed_request",
    "verify_resend_signature",
    "verify_sentry_signature",
    "verify_shopify_signature",
    "verify_signature",
    "verify_slack_signature",
    "verify_square_signature",
    "verify_standard_webhook_signature",
    "verify_stripe_signature",
    "verify_telegram_signature",
    "verify_twilio_signature",
    "verify_typeform_signature",
    "verify_vercel_signature",
    "verify_workos_signature",
]

_CRYPTO_MISSING = (
    "Discord, PayPal and asymmetric Standard Webhooks signatures need the cryptography "
    'package: pip install "webhooks-cc[crypto]"'
)

_PAYPAL_CERTIFICATE_CACHE: dict[str, str] = {}
_PAYPAL_CERTIFICATE_CACHE_LOCK = threading.Lock()
# PayPal rotates through very few live certificates; the URL path suffix is
# sender-controlled, so the cache must be bounded.
_PAYPAL_CERTIFICATE_CACHE_MAX = 16
# Give up on a stalled certificate download instead of hanging verification.
_PAYPAL_CERTIFICATE_FETCH_TIMEOUT_S = 10.0
_PAYPAL_CERTIFICATE_MAX_REDIRECTS = 5
_PAYPAL_CERTIFICATE_HOSTS = frozenset(
    {"api.paypal.com", "api-m.paypal.com", "api.sandbox.paypal.com", "api-m.sandbox.paypal.com"}
)


# --- inputs ---------------------------------------------------------------------------


def _require_secret(secret: Any, function_name: str) -> None:
    if not isinstance(secret, str) or not secret:
        raise ValueError(f"{function_name} requires a non-empty secret")


def _header_text(value: Any) -> str | None:
    if isinstance(value, str):
        return value
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("latin-1")
    if isinstance(value, (list, tuple)):
        parts = [_header_text(item) for item in value]
        return ", ".join(part for part in parts if part is not None)
    return None


def _header_entries(headers: HeadersInput) -> Iterable[tuple[Any, Any]]:
    items = getattr(headers, "items", None)
    if callable(items):
        return items()  # type: ignore[no-any-return]
    return headers


def _get_header(headers: HeadersInput, name: str) -> str | None:
    target = name.lower()
    for key, value in _header_entries(headers):
        key_text = _header_text(key)
        if key_text is not None and key_text.lower() == target:
            return _header_text(value)
    return None


def _encode_text(text: str) -> bytes:
    try:
        return text.encode("utf-8")
    except UnicodeEncodeError:
        # Lone surrogates become U+FFFD, as JavaScript's TextEncoder does.
        return text.encode("utf-16", "surrogatepass").decode("utf-16", "replace").encode("utf-8")


def _body_bytes(body: BodyInput) -> bytes:
    if body is None:
        return b""
    if isinstance(body, str):
        return _encode_text(body)
    return bytes(body)


def _body_text(body: BodyInput) -> str:
    """The body as text; bytes are decoded as JavaScript's TextDecoder does (BOM dropped)."""
    if body is None:
        return ""
    if isinstance(body, str):
        return body
    return bytes(body).decode("utf-8-sig", "replace")


def _safe_equal(left: str, right: str) -> bool:
    return hmac.compare_digest(_encode_text(left), _encode_text(right))


def _hmac_hex(algorithm: str, secret: str, payload: bytes) -> str:
    return to_hex(hmac_digest("sha256" if algorithm == "sha256" else "sha1", secret, payload))


def _hmac_base64(algorithm: str, secret: str | bytes, payload: bytes) -> str:
    return to_base64(hmac_digest("sha256" if algorithm == "sha256" else "sha1", secret, payload))


# --- header formats -------------------------------------------------------------------


def _parse_stripe_header(header: str | None) -> tuple[str, list[str]] | None:
    """``t=<timestamp>,v1=<hex>[,v1=<hex>]``, as Stripe, Calendly, Mux and WorkOS send."""
    if not header:
        return None
    timestamp: str | None = None
    signatures: list[str] = []
    for part in header.split(","):
        trimmed = js_trim(part)
        if not trimmed or "=" not in trimmed:
            continue
        key, _, value = trimmed.partition("=")
        key = js_trim(key)
        value = js_trim(value)
        if not value:
            continue
        if key == "t":
            timestamp = value
        elif key == "v1":
            signatures.append(value.lower())
    if not timestamp or not signatures:
        return None
    return timestamp, signatures


_STANDARD_SIGNATURE = re.compile(r"v1,([A-Za-z0-9+/=]+)")
# At most this many ``v1`` signatures of a header are compared, so a header
# listing thousands costs no more than a few.
_MAX_STANDARD_SIGNATURES = 32


def _parse_standard_signatures(header: str | None) -> list[str]:
    """The base64 signatures of a space-separated ``v1,<base64>`` list (the first 32)."""
    if not header:
        return []
    matches = [
        match.group(1)
        for match in itertools.islice(
            _STANDARD_SIGNATURE.finditer(header), _MAX_STANDARD_SIGNATURES
        )
    ]
    if matches:
        return matches
    parts = header.split(",")[:2]
    if len(parts) == 2 and js_trim(parts[0]) == "v1" and js_trim(parts[1]):
        return [js_trim(parts[1])]
    return []


def _parse_paddle_signature(header: str | None) -> tuple[str, list[str]] | None:
    """``ts=<timestamp>;h1=<hex>``."""
    if not header:
        return None
    timestamp: str | None = None
    signatures: list[str] = []
    for part in re.split(r"[;,]", header):
        trimmed = js_trim(part)
        if not trimmed or "=" not in trimmed:
            continue
        key, _, value = trimmed.partition("=")
        key = js_trim(key).lower()
        value = js_trim(value)
        if not value:
            continue
        if key == "ts":
            timestamp = value
        elif key == "h1":
            signatures.append(value.lower())
    if not timestamp or not signatures:
        return None
    return timestamp, signatures


def _url_search_params(text: str) -> list[tuple[str, str]]:
    """Form parameters as the WHATWG URLSearchParams parser reads them."""
    if text.startswith("?"):
        text = text[1:]
    params: list[tuple[str, str]] = []
    for piece in text.split("&"):
        if not piece:
            continue
        name, _, value = piece.partition("=")
        params.append(
            (
                unquote(name.replace("+", " "), errors="replace"),
                unquote(value.replace("+", " "), errors="replace"),
            )
        )
    return params


def _twilio_params(body: BodyInput | Mapping[str, Any]) -> list[tuple[str, str]]:
    if body is None:
        return []
    if isinstance(body, Mapping):
        return [(str(key), js_string(value)) for key, value in body.items()]
    return _url_search_params(_body_text(body))


# --- per-provider checks ---------------------------------------------------------------


def verify_stripe_signature(
    body: BodyInput,
    signature_header: str | None,
    secret: str,
    *,
    tolerance_seconds: float | None = None,
    now: float | None = None,
) -> bool:
    """Stripe: ``stripe-signature`` is ``t=<timestamp>,v1=<hex HMAC-SHA256 of "t.body">``.

    Without ``tolerance_seconds`` a signature never expires, so a captured
    request still verifies later. Set it (Stripe's own libraries use 300) in a
    handler where a repeated request would do harm: a timestamp further than
    that from ``now`` (milliseconds, default the clock) is then refused.
    """
    _require_secret(secret, "verify_stripe_signature")
    return _verify_timestamped_hex(body, signature_header, secret, tolerance_seconds, now)


def _verify_timestamped_hex(
    body: BodyInput,
    signature_header: str | None,
    secret: str,
    tolerance_seconds: float | None,
    now: float | None,
    unit_ms: int = 1000,
) -> bool:
    """``unit_ms`` is what one unit of the header's ``t`` is."""
    parsed = _parse_stripe_header(signature_header)
    if not parsed:
        return False
    timestamp, signatures = parsed
    # The age of the timestamp that is signed below: a header may list others.
    if tolerance_seconds is not None:
        clock = time.time() * 1000 if now is None else now
        # Written so that a timestamp or tolerance that is not a number refuses.
        if not abs(clock - js_to_number(timestamp) * unit_ms) <= tolerance_seconds * 1000:
            return False
    expected = _hmac_hex("sha256", secret, timestamp.encode() + b"." + _body_bytes(body))
    return any(_safe_equal(signature, expected) for signature in signatures)


def verify_github_signature(body: BodyInput, signature_header: str | None, secret: str) -> bool:
    """GitHub: ``x-hub-signature-256`` is ``sha256=<hex HMAC-SHA256 of the body>``."""
    _require_secret(secret, "verify_github_signature")
    if not signature_header:
        return False
    match = re.fullmatch(r"sha256=(.+)", js_trim(signature_header), re.IGNORECASE | re.DOTALL)
    if not match:
        return False
    expected = _hmac_hex("sha256", secret, _body_bytes(body))
    return _safe_equal(match.group(1).lower(), expected)


def verify_shopify_signature(body: BodyInput, signature_header: str | None, secret: str) -> bool:
    """Shopify: ``x-shopify-hmac-sha256`` is the base64 HMAC-SHA256 of the body."""
    _require_secret(secret, "verify_shopify_signature")
    if not signature_header:
        return False
    expected = _hmac_base64("sha256", secret, _body_bytes(body))
    return _safe_equal(js_trim(signature_header), expected)


def twilio_signature_algorithm(settings_header: str | None) -> str:
    """The algorithm named in Twilio's ``X-Twilio-Webhooks-Signature-Settings`` header.

    The header is ``key=<id>,algorithm=<ALG>``, read as twilio-node reads it:
    the first ``algorithm=`` part with a value, both sides trimmed. A missing
    header, or one without an algorithm, means ``HMAC_SHA1``.
    """
    for part in (settings_header or "").split(","):
        name, separator, value = part.partition("=")
        if separator and js_trim(name) == "algorithm":
            algorithm = js_trim(value)
            if algorithm:
                return algorithm
    return "HMAC_SHA1"


def _twilio_hash(algorithm: str | None) -> str | None:
    name = js_trim(algorithm or "").upper()
    if name in ("", "HMAC_SHA1"):
        return "sha1"
    if name == "HMAC_SHA256":
        return "sha256"
    return None


_URL_AUTHORITY = re.compile(r"([a-z][a-z0-9+.-]*://)([^/?#]*)", re.IGNORECASE)


def _twilio_url_candidates(url: str) -> list[str]:
    """The URL as given, then without its port, or with the default port added.

    twilio-node tries these forms, and Twilio may sign any of them (the
    default is ``:443`` on https, ``:80`` on http, added only when the URL has
    no port). The URL is split as text, never reparsed, so the rest keeps the
    exact characters signed.
    """
    match = _URL_AUTHORITY.match(url)
    if not match:
        return [url]
    scheme, authority = match.group(1), match.group(2)
    user_info_end = authority.rfind("@")
    user_info = authority[: user_info_end + 1]
    host_and_port = authority[user_info_end + 1 :]
    # A colon only starts the port after the closing bracket of an IPv6 literal.
    port_start = host_and_port.find(":", host_and_port.rfind("]") + 1)
    host = host_and_port if port_start == -1 else host_and_port[:port_start]
    port = "" if port_start == -1 else host_and_port[port_start + 1 :]
    rest = url[match.end() :]
    default_port = {"https://": "443", "http://": "80"}.get(scheme.lower())
    if default_port is None:
        return [url]
    if port == "":
        return [url, f"{scheme}{user_info}{host}:{default_port}{rest}"]
    return [url, f"{scheme}{user_info}{host}{rest}"]


def _twilio_body_hash(url: str) -> str | None:
    """The ``bodySHA256`` query parameter of a signed URL, when it has one."""
    query_start = url.find("?")
    if query_start == -1:
        return None
    fragment = url.find("#", query_start)
    query = url[query_start + 1 : None if fragment == -1 else fragment]
    return next((value for name, value in _url_search_params(query) if name == "bodySHA256"), None)


def verify_twilio_signature(
    url: str,
    body: BodyInput | Mapping[str, Any],
    signature_header: str | None,
    secret: str,
    *,
    algorithm: str | None = None,
) -> bool:
    """Twilio: base64 HMAC of the URL followed by the form parameters, sorted.

    A form post (the usual case) signs the URL followed by every form
    parameter, sorted by name and then value, a repeated name and value
    counted once as twilio-node counts it. A JSON post signs the URL alone,
    whose ``bodySHA256`` query parameter carries the hex SHA-256 of the raw
    body, which must match too; for such a URL pass the raw body (text or
    bytes), since a parsed mapping cannot be hashed and fails.

    The URL is tried as given, without its port, and with the default port
    added when it has none, as Twilio may sign any of these. The secret is the
    Auth Token, or the SharedKey secret when Twilio signs with one;
    ``algorithm`` is the one named in the
    ``X-Twilio-Webhooks-Signature-Settings`` header (see
    :func:`twilio_signature_algorithm`): ``HMAC_SHA1`` when absent,
    ``HMAC_SHA256``, in any case, and any other name fails.
    """
    _require_secret(secret, "verify_twilio_signature")
    if not url:
        raise ValueError("verify_twilio_signature requires the signed URL")
    if not signature_header:
        return False
    hash_name = _twilio_hash(algorithm)
    if hash_name is None:
        return False

    body_hash = _twilio_body_hash(url)
    params: list[tuple[str, str]] = []
    if body_hash is not None:
        # A JSON post: the URL alone is signed, and the body is checked by its hash.
        if isinstance(body, Mapping):
            return False
        actual = hashlib.sha256(_body_bytes(body)).hexdigest()
        if not _safe_equal(js_trim(body_hash).lower(), actual):
            return False
    else:
        params = _twilio_params(body)

    received = js_trim(signature_header)
    valid = False
    for candidate in _twilio_url_candidates(url):
        payload = build_twilio_signature_payload(candidate, params)
        expected = _hmac_base64(hash_name, secret, _encode_text(payload))
        if _safe_equal(received, expected):
            valid = True
    return valid


def verify_slack_signature(body: BodyInput, headers: HeadersInput, secret: str) -> bool:
    """Slack: ``x-slack-signature`` is ``v0=<hex HMAC-SHA256 of "v0:timestamp:body">``."""
    _require_secret(secret, "verify_slack_signature")
    signature_header = _get_header(headers, "x-slack-signature")
    timestamp = _get_header(headers, "x-slack-request-timestamp")
    if not signature_header or not timestamp:
        return False
    match = re.fullmatch(r"v0=(.+)", js_trim(signature_header), re.IGNORECASE | re.DOTALL)
    if not match:
        return False
    payload = b"v0:" + _encode_text(timestamp) + b":" + _body_bytes(body)
    expected = _hmac_hex("sha256", secret, payload)
    return _safe_equal(match.group(1).lower(), expected)


def verify_paddle_signature(body: BodyInput, signature_header: str | None, secret: str) -> bool:
    """Paddle: ``paddle-signature`` is ``ts=<timestamp>;h1=<hex HMAC-SHA256 of "ts:body">``."""
    _require_secret(secret, "verify_paddle_signature")
    parsed = _parse_paddle_signature(signature_header)
    if not parsed:
        return False
    timestamp, signatures = parsed
    expected = _hmac_hex("sha256", secret, _encode_text(timestamp) + b":" + _body_bytes(body))
    return any(_safe_equal(signature, expected) for signature in signatures)


def verify_linear_signature(body: BodyInput, signature_header: str | None, secret: str) -> bool:
    """Linear: ``linear-signature`` is the hex HMAC-SHA256 of the body, ``sha256=`` optional."""
    _require_secret(secret, "verify_linear_signature")
    if not signature_header:
        return False
    match = re.fullmatch(r"(?:sha256=)?(.+)", js_trim(signature_header), re.IGNORECASE | re.DOTALL)
    if not match:
        return False
    expected = _hmac_hex("sha256", secret, _body_bytes(body))
    return _safe_equal(match.group(1).lower(), expected)


def _hmac_sha256_hex_matches(
    body: BodyInput, signature_header: str | None, secret: str, function_name: str
) -> bool:
    """A raw hex HMAC-SHA256 of the body, optionally as ``prefix=<hex>``."""
    _require_secret(secret, function_name)
    if not signature_header:
        return False
    received = js_trim(signature_header)
    signature = received[received.index("=") + 1 :] if "=" in received else received
    if not signature:
        return False
    expected = _hmac_hex("sha256", secret, _body_bytes(body))
    return _safe_equal(signature.lower(), expected)


def verify_meta_signature(body: BodyInput, signature_header: str | None, app_secret: str) -> bool:
    """Meta (WhatsApp, Messenger, Instagram): the GitHub scheme, keyed with the app secret."""
    return verify_github_signature(body, signature_header, app_secret)


def verify_lemon_squeezy_signature(
    body: BodyInput, signature_header: str | None, secret: str
) -> bool:
    """Lemon Squeezy: ``x-signature`` is the hex HMAC-SHA256 of the body."""
    return _hmac_sha256_hex_matches(
        body, signature_header, secret, "verify_lemon_squeezy_signature"
    )


def verify_coinbase_commerce_signature(
    body: BodyInput, signature_header: str | None, secret: str
) -> bool:
    """Coinbase Commerce: ``x-cc-webhook-signature`` is the hex HMAC-SHA256 of the body."""
    return _hmac_sha256_hex_matches(
        body, signature_header, secret, "verify_coinbase_commerce_signature"
    )


def verify_razorpay_signature(body: BodyInput, signature_header: str | None, secret: str) -> bool:
    """Razorpay: ``x-razorpay-signature`` is the hex HMAC-SHA256 of the body."""
    return _hmac_sha256_hex_matches(body, signature_header, secret, "verify_razorpay_signature")


def verify_cal_signature(body: BodyInput, signature_header: str | None, secret: str) -> bool:
    """Cal.com: ``x-cal-signature-256`` is the hex HMAC-SHA256 of the body."""
    return _hmac_sha256_hex_matches(body, signature_header, secret, "verify_cal_signature")


def verify_intercom_signature(body: BodyInput, signature_header: str | None, secret: str) -> bool:
    """Intercom: ``x-hub-signature`` is ``sha1=<hex HMAC-SHA1 of the body>``."""
    _require_secret(secret, "verify_intercom_signature")
    if not signature_header:
        return False
    match = re.fullmatch(r"sha1=(.+)", js_trim(signature_header), re.IGNORECASE | re.DOTALL)
    if not match:
        return False
    expected = _hmac_hex("sha1", secret, _body_bytes(body))
    return _safe_equal(match.group(1).lower(), expected)


def verify_telegram_signature(body: BodyInput, token_header: str | None, secret: str) -> bool:
    """Telegram: ``x-telegram-bot-api-secret-token`` carries the secret itself."""
    _require_secret(secret, "verify_telegram_signature")
    if not token_header:
        return False
    return _safe_equal(token_header, secret)


def verify_square_signature(
    url: str, body: BodyInput, signature_header: str | None, signature_key: str
) -> bool:
    """Square: base64 HMAC-SHA256 of the notification URL followed by the body."""
    _require_secret(signature_key, "verify_square_signature")
    if not url:
        raise ValueError("verify_square_signature requires the notification URL")
    if not signature_header:
        return False
    expected = _hmac_base64("sha256", signature_key, _encode_text(url) + _body_bytes(body))
    return _safe_equal(js_trim(signature_header), expected)


def verify_hubspot_signature(
    method: str,
    url: str,
    body: BodyInput,
    signature_header: str | None,
    timestamp: str | None,
    secret: str,
    max_age_ms: float = 5 * 60 * 1000,
    *,
    now: float | None = None,
) -> bool:
    """HubSpot v3: base64 HMAC-SHA256 of method, URL, body and the millisecond timestamp.

    The URL has HubSpot's reserved escapes decoded first. A timestamp more
    than ``max_age_ms`` from ``now`` (milliseconds, default the clock) fails.
    The older ``x-hubspot-signature`` (v1 and v2) is checked by
    :func:`verify_hubspot_legacy_signature`.
    """
    _require_secret(secret, "verify_hubspot_signature")
    if not signature_header or not timestamp:
        return False
    clock = time.time() * 1000 if now is None else now
    ts = js_to_number(timestamp)
    if not math.isfinite(ts) or abs(clock - ts) > max_age_ms:
        return False
    base = (
        _encode_text(method.upper() + decode_hubspot_uri(url))
        + _body_bytes(body)
        + _encode_text(timestamp)
    )
    expected = _hmac_base64("sha256", secret, base)
    return _safe_equal(js_trim(signature_header), expected)


def verify_hubspot_legacy_signature(
    method: str,
    url: str,
    body: BodyInput,
    signature_header: str | None,
    version: str | None,
    secret: str,
) -> bool:
    """HubSpot v1 and v2: ``x-hubspot-signature``, versioned by ``x-hubspot-signature-version``.

    The version is ``v1`` when absent, in any case. v1 is the hex SHA-256 (a
    plain hash, not an HMAC) of ``client_secret + raw_body``; v2 is the hex
    SHA-256 of ``client_secret + method + url + raw_body``, with the URL
    exactly as given (v2 does not decode it as v3 does). Neither carries a
    timestamp, so neither has an age limit, and a request that carried v3 as
    well verifies here for good once its v3 headers are removed: prefer v3
    whenever a request has it. Any other version fails. HubSpot sends v1 on
    webhook subscription deliveries (beside v3) and v2 on workflow and CRM card
    requests; :func:`verify_signature` reads them only with ``hubspot_legacy``.
    """
    _require_secret(secret, "verify_hubspot_legacy_signature")
    if not signature_header:
        return False
    name = js_trim(version or "").lower() or "v1"
    if name == "v1":
        source = _encode_text(secret) + _body_bytes(body)
    elif name == "v2":
        if not url:
            raise ValueError(
                "verify_hubspot_legacy_signature requires the request URL for v2 signatures"
            )
        source = _encode_text(secret + method.upper() + url) + _body_bytes(body)
    else:
        return False
    expected = hashlib.sha256(source).hexdigest()
    return _safe_equal(js_trim(signature_header).lower(), expected)


def _mailgun_fields_match(fields: Any, secret: str) -> bool:
    """The hex HMAC-SHA256 of ``timestamp + token``, compared with ``signature``."""
    if not isinstance(fields, dict):
        return False
    timestamp = fields.get("timestamp")
    token = fields.get("token")
    signature = fields.get("signature")
    if not (
        isinstance(timestamp, str)
        and isinstance(token, str)
        and isinstance(signature, str)
        and timestamp
        and token
        and signature
    ):
        return False
    expected = _hmac_hex("sha256", secret, _encode_text(timestamp + token))
    return _safe_equal(signature.lower(), expected)


def verify_mailgun_signature(body: BodyInput, secret: str) -> bool:
    """Mailgun: ``signature`` signs ``timestamp + token``, carried in the body.

    The signature is the hex HMAC-SHA256 of ``timestamp + token`` keyed by the
    HTTP webhook signing key. A JSON body (event webhooks) carries the three in
    ``signature``; one for a subaccount also carries ``parent-signature``, made
    with the parent account's key, and either one verifying is enough. A body
    that is not JSON is read as a form (``application/x-www-form-urlencoded``,
    as Routes forward and store posts of messages without attachments
    arrive), with the three as top-level fields. Routes posts with attachments
    (``multipart/form-data``) and JSON forwards with ``X-Mailgun-Signature``
    headers are not checked. Malformed bodies return ``False``; this never
    raises on bad input.
    """
    _require_secret(secret, "verify_mailgun_signature")
    if not body:
        return False
    text = _body_text(body)
    try:
        parsed = _parse_json(text)
    except ValueError:
        form: dict[str, str] = {}
        for name, value in _url_search_params(text):
            form.setdefault(name, value)
        return _mailgun_fields_match(
            {key: form[key] for key in ("timestamp", "token", "signature") if key in form},
            secret,
        )
    if not isinstance(parsed, dict):
        return False
    return _mailgun_fields_match(parsed.get("signature"), secret) or _mailgun_fields_match(
        parsed.get("parent-signature"), secret
    )


def verify_calendly_signature(
    body: BodyInput,
    signature_header: str | None,
    secret: str,
    *,
    tolerance_seconds: float | None = None,
    now: float | None = None,
) -> bool:
    """Calendly: ``calendly-webhook-signature`` in the Stripe format."""
    _require_secret(secret, "verify_calendly_signature")
    return _verify_timestamped_hex(body, signature_header, secret, tolerance_seconds, now)


def verify_mux_signature(
    body: BodyInput,
    signature_header: str | None,
    secret: str,
    *,
    tolerance_seconds: float | None = None,
    now: float | None = None,
) -> bool:
    """Mux: ``mux-signature`` in the Stripe format."""
    _require_secret(secret, "verify_mux_signature")
    return _verify_timestamped_hex(body, signature_header, secret, tolerance_seconds, now)


def verify_workos_signature(
    body: BodyInput,
    signature_header: str | None,
    secret: str,
    *,
    tolerance_seconds: float | None = None,
    now: float | None = None,
) -> bool:
    """WorkOS: ``workos-signature`` is ``t=<ms>, v1=<hex>``, keyed with the secret as it is."""
    _require_secret(secret, "verify_workos_signature")
    return _verify_timestamped_hex(
        body, signature_header, secret, tolerance_seconds, now, unit_ms=1
    )


def verify_sentry_signature(body: BodyInput, signature_header: str | None, secret: str) -> bool:
    """Sentry: ``sentry-hook-signature`` is the hex HMAC-SHA256 of the body."""
    return _hmac_sha256_hex_matches(body, signature_header, secret, "verify_sentry_signature")


def verify_bitbucket_signature(body: BodyInput, signature_header: str | None, secret: str) -> bool:
    """Bitbucket: ``x-hub-signature`` in the GitHub ``sha256=<hex>`` format."""
    return verify_github_signature(body, signature_header, secret)


def verify_docusign_signature(
    body: BodyInput, signature_header: str | Sequence[str] | None, secret: str
) -> bool:
    """Docusign Connect: base64 HMAC-SHA256 of the body in ``x-docusign-signature-<n>``.

    Docusign signs the exact raw body under each HMAC key the Connect
    configuration has (up to 100) and sends the results in
    ``X-DocuSign-Signature-1``, ``X-DocuSign-Signature-2`` and so on, in no
    fixed order. Pass every such header (or just one); the signature is valid
    when any of them matches the secret.
    """
    _require_secret(secret, "verify_docusign_signature")
    values = [signature_header] if isinstance(signature_header, str) else (signature_header or [])
    received = [js_trim(value) for value in values if isinstance(value, str)]
    received = [value for value in received if value]
    if not received:
        return False
    expected = _hmac_base64("sha256", secret, _body_bytes(body))
    valid = False
    for value in received:
        if _safe_equal(value, expected):
            valid = True
    return valid


_DOCUSIGN_SIGNATURE_HEADER = re.compile(r"x-docusign-signature-([0-9]{1,3})", re.IGNORECASE)


def _docusign_signature_headers(headers: HeadersInput) -> list[str]:
    """Every ``x-docusign-signature-<n>`` value (n from 1 to 100) a request carries.

    A header sent more than once may arrive folded as ``"a, b"``, and each of
    its values counts: base64 has no commas.
    """
    values: list[str] = []
    for key, value in _header_entries(headers):
        name = _header_text(key)
        match = _DOCUSIGN_SIGNATURE_HEADER.fullmatch(name) if name is not None else None
        if not match or not 1 <= int(match.group(1)) <= 100:
            continue
        for item in value if isinstance(value, (list, tuple)) else (value,):
            text = _header_text(item)
            if text is None:
                continue
            for piece in text.split(","):
                trimmed = js_trim(piece)
                if trimmed:
                    values.append(trimmed)
    return values


def verify_adyen_signature(
    body: BodyInput,
    hmac_key: str,
    hmac_signature: str | None = None,
    protocol: str | None = None,
) -> bool:
    """Adyen: an HMAC-SHA256 keyed by the hex HMAC key from the Adyen Customer Area.

    A standard notification (a body with ``notificationItems``) carries a
    signature in each item's ``additionalData.hmacSignature``, over the
    documented eight-field colon-delimited payload; every item must verify.

    Other webhooks (Balance Platform, Management API and the like) have no
    ``notificationItems``; they carry the base64 HMAC-SHA256 of the raw body in
    the ``hmacsignature`` header, and ``protocol: HmacSHA256`` beside it. Pass
    those headers as ``hmac_signature`` and ``protocol``: a protocol other than
    HmacSHA256 (in any case) fails, without a signature header such a body
    fails as unsigned, and a body that is not a JSON object fails.
    """
    _require_secret(hmac_key, "verify_adyen_signature")
    # Bytes are decoded strictly, keeping a BOM, so a body that is not UTF-8
    # or starts with a BOM is not read as a standard notification, as in the
    # receiver and the TypeScript and Go SDKs. (UnicodeDecodeError and
    # json.JSONDecodeError are both ValueErrors.)
    try:
        text = (
            "" if body is None else body if isinstance(body, str) else bytes(body).decode("utf-8")
        )
        parsed = _parse_json(text)
    except ValueError:
        parsed = None
    if not isinstance(parsed, dict) or "notificationItems" not in parsed:
        # Not a standard notification: the header carries an HMAC of the raw
        # body, which is always a JSON object. Anything else (one item's
        # colon-joined fields, say, which its own hmacSignature signs) is not
        # such a webhook.
        if not hmac_signature or not isinstance(parsed, dict):
            return False
        if protocol is not None and js_trim(protocol).lower() != "hmacsha256":
            return False
        try:
            key = hex_to_bytes(hmac_key)
        except ValueError:
            return False
        expected = _hmac_base64("sha256", key, _body_bytes(body))
        return _safe_equal(js_trim(hmac_signature), expected)

    notification_items = parsed["notificationItems"]
    if not isinstance(notification_items, list) or not notification_items:
        return False

    # Every notification item must carry its own valid signature: one genuine
    # item must not vouch for forged or unsigned siblings in the same batch.
    signed_items = 0
    for notification in notification_items:
        item = (
            notification.get("NotificationRequestItem") if isinstance(notification, dict) else None
        )
        if isinstance(item, list):
            return False  # an object, but without the signature
        if not isinstance(item, dict):
            continue
        additional = item.get("additionalData")
        signature = additional.get("hmacSignature") if isinstance(additional, dict) else None
        if not isinstance(signature, str) or not signature:
            return False
        try:
            expected = adyen_hmac(item, hmac_key)
        except ValueError:
            return False
        if not _safe_equal(signature, expected):
            return False
        signed_items += 1
    return signed_items > 0


def build_paypal_transmission_message(
    body: BodyInput, transmission_id: str, transmission_time: str, webhook_id: str
) -> str:
    """What PayPal signs: ``id|time|webhook id|CRC-32 of the body as a decimal number``."""
    crc = zlib.crc32(_body_bytes(body)) & 0xFFFFFFFF
    return f"{transmission_id}|{transmission_time}|{webhook_id}|{crc}"


def _remove_dot_segments(path: str) -> str:
    output: list[str] = []
    segments = path.split("/")
    for index, segment in enumerate(segments):
        lowered = segment.lower()
        is_last = index == len(segments) - 1
        if lowered in (".", "%2e"):
            if is_last:
                output.append("")
            continue
        if lowered in ("..", ".%2e", "%2e.", "%2e%2e"):
            if len(output) > 1:
                output.pop()
            if is_last:
                output.append("")
            continue
        output.append(segment)
    return "/".join(output)


_PAYPAL_CERTIFICATE_PATH = "/v1/notifications/certs/"


def _canonical_paypal_certificate_url(cert_url: str) -> str | None:
    """The URL to download a PayPal certificate from, or ``None`` when it is not allowed.

    Allowed: https on a PayPal API host, with a path under
    ``/v1/notifications/certs/``. The URL is read the way browsers (and the
    TypeScript SDK) read it, then rebuilt without user info, and only the
    rebuilt URL may be fetched: httpx parses a raw URL differently (it does
    not read ``\\`` as ``/``), so fetching the raw string could reach a host
    the check never saw.
    """
    # Browsers drop tabs and newlines and trim spaces and control characters before
    # parsing, and read a backslash as a slash up to the query.
    cleaned = re.sub(r"[\t\n\r]", "", cert_url).strip(_C0_AND_SPACE)
    end = min((i for i in (cleaned.find("?"), cleaned.find("#")) if i >= 0), default=len(cleaned))
    cleaned = cleaned[:end].replace("\\", "/") + cleaned[end:]
    try:
        parts = urlsplit(cleaned)
        hostname = parts.hostname
        port = parts.port  # raises ValueError for a port that is not a number
    except ValueError:
        return None
    if parts.scheme.lower() != "https" or not hostname:
        return None
    host = hostname.lower()
    path = _remove_dot_segments(parts.path or "/")
    if host not in _PAYPAL_CERTIFICATE_HOSTS or not path.startswith(_PAYPAL_CERTIFICATE_PATH):
        return None
    canonical = urlunsplit(
        ("https", host if port is None else f"{host}:{port}", path, parts.query, "")
    )
    try:
        fetched = httpx.URL(canonical)
    except httpx.InvalidURL:
        return None
    if fetched.scheme != "https" or fetched.host != host:
        return None
    return canonical


def _is_allowed_paypal_certificate_url(cert_url: str) -> bool:
    """An https URL on a PayPal API host whose path starts with ``/v1/notifications/certs/``."""
    return _canonical_paypal_certificate_url(cert_url) is not None


_C0_AND_SPACE = "".join(chr(code) for code in range(0x21))
_PEM_PATTERN = "-----BEGIN {label}-----([\\s\\S]+?)-----END {label}-----"


def _pem_to_der(pem: str, label: str) -> bytes | None:
    match = re.search(_PEM_PATTERN.format(label=label), pem, re.IGNORECASE)
    if not match:
        return None
    try:
        return from_base64(re.sub(f"{JS_SPACE}+", "", match.group(1)))
    except ValueError:
        return None


def _read_der_tlv(data: bytes, offset: int) -> tuple[int, int, int, int] | None:
    """(tag, start, value start, end) of the DER element at ``offset``."""
    if offset >= len(data):
        return None
    start = offset
    tag = data[offset]
    offset += 1
    if offset >= len(data):
        return None
    length = data[offset]
    offset += 1
    if length & 0x80:
        length_bytes = length & 0x7F
        if length_bytes == 0 or length_bytes > 4 or offset + length_bytes > len(data):
            return None
        length = int.from_bytes(data[offset : offset + length_bytes], "big")
        offset += length_bytes
    value_start = offset
    end = value_start + length
    if end > len(data):
        return None
    return tag, start, value_start, end


def _subject_public_key_info(cert_der: bytes) -> bytes | None:
    """The SubjectPublicKeyInfo of an X.509 certificate, without checking its chain or dates."""
    cert = _read_der_tlv(cert_der, 0)
    if not cert or cert[0] != 0x30:
        return None
    tbs = _read_der_tlv(cert_der, cert[2])
    if not tbs or tbs[0] != 0x30:
        return None
    cursor = tbs[2]
    first = _read_der_tlv(cert_der, cursor)
    if not first:
        return None
    if first[0] == 0xA0:  # explicit version
        cursor = first[3]
    # serialNumber, signature, issuer, validity, subject
    for _ in range(5):
        part = _read_der_tlv(cert_der, cursor)
        if not part:
            return None
        cursor = part[3]
    spki = _read_der_tlv(cert_der, cursor)
    if not spki or spki[0] != 0x30:
        return None
    return cert_der[spki[1] : spki[3]]


def _public_key_der_from_pem(pem: str) -> bytes | None:
    public_key = _pem_to_der(pem, "PUBLIC KEY")
    if public_key:
        return public_key
    certificate = _pem_to_der(pem, "CERTIFICATE")
    if not certificate:
        return None
    return _subject_public_key_info(certificate)


def _http_get(url: str) -> tuple[int, dict[str, str], str]:
    """(status, headers, text) of a GET without following redirects."""
    response = httpx.get(url, timeout=_PAYPAL_CERTIFICATE_FETCH_TIMEOUT_S, follow_redirects=False)
    return response.status_code, dict(response.headers), response.text


def _download_paypal_certificate(cert_url: str) -> str:
    url = cert_url
    for _ in range(_PAYPAL_CERTIFICATE_MAX_REDIRECTS + 1):
        status, headers, text = _http_get(url)
        location = next(
            (value for key, value in headers.items() if key.lower() == "location"), None
        )
        if 300 <= status < 400 and location:
            # Follow PayPal's own redirects only: a certificate is trusted by where it comes from.
            target = urljoin(url, location)
            canonical = _canonical_paypal_certificate_url(target)
            if canonical is None:
                raise RuntimeError(f"redirected outside PayPal's certificate URLs to {target}")
            url = canonical
            continue
        if not 200 <= status < 300:
            raise RuntimeError(f"HTTP {status}")
        return text
    raise RuntimeError("too many redirects")


def _fetch_paypal_certificate(cert_url: str, fetch_certificate: CertificateFetcher | None) -> str:
    # A custom fetcher owns its own transport and caching: sharing the module
    # cache across fetchers would let one fetcher's result leak into another's.
    if fetch_certificate is not None:
        try:
            return fetch_certificate(cert_url)
        except Exception as error:
            raise RuntimeError(
                f"Unable to download the PayPal certificate from {cert_url}: {error}"
            ) from error

    with _PAYPAL_CERTIFICATE_CACHE_LOCK:
        cached = _PAYPAL_CERTIFICATE_CACHE.get(cert_url)
    if cached:
        return cached

    try:
        certificate = _download_paypal_certificate(cert_url)
    except Exception as error:
        raise RuntimeError(
            f"Unable to download the PayPal certificate from {cert_url}: {error}. "
            "Pass fetch_certificate to supply it another way."
        ) from error

    # Only parseable certificates enter the bounded cache: an error page must
    # not poison it, and the sender-controlled URL suffix must not grow it.
    if _public_key_der_from_pem(certificate):
        with _PAYPAL_CERTIFICATE_CACHE_LOCK:
            if len(_PAYPAL_CERTIFICATE_CACHE) < _PAYPAL_CERTIFICATE_CACHE_MAX:
                _PAYPAL_CERTIFICATE_CACHE[cert_url] = certificate
    return certificate


def verify_paypal_signature(
    body: BodyInput,
    headers: HeadersInput,
    webhook_id: str,
    *,
    fetch_certificate: CertificateFetcher | None = None,
) -> bool:
    """PayPal: RSA-SHA256 over ``id|time|webhook id|crc32(body)``, checked with the certificate
    at ``paypal-cert-url``.

    Only certificates on PayPal's API hosts under ``/v1/notifications/certs/``
    are fetched. Returns ``False`` for missing or invalid signature material
    and raises ``RuntimeError`` when the certificate cannot be downloaded: a
    transport failure is not a verdict. ``fetch_certificate(url)`` returning
    the PEM replaces the download (and its cache), for tests.
    """
    _require_secret(webhook_id, "verify_paypal_signature")
    transmission_id = _get_header(headers, "paypal-transmission-id")
    transmission_time = _get_header(headers, "paypal-transmission-time")
    cert_url = _get_header(headers, "paypal-cert-url")
    auth_algo = _get_header(headers, "paypal-auth-algo")
    signature_header = _get_header(headers, "paypal-transmission-sig")

    if not transmission_id or not transmission_time or not cert_url or not signature_header:
        return False
    if auth_algo and auth_algo.upper() != "SHA256WITHRSA":
        return False
    certificate_url = _canonical_paypal_certificate_url(cert_url)
    if certificate_url is None:
        return False

    try:
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import padding, rsa
    except ImportError as error:  # pragma: no cover - the dev environment has it
        raise ImportError(_CRYPTO_MISSING) from error

    certificate = _fetch_paypal_certificate(certificate_url, fetch_certificate)
    public_key_der = _public_key_der_from_pem(certificate)
    if not public_key_der:
        return False

    try:
        key = serialization.load_der_public_key(public_key_der)
        if not isinstance(key, rsa.RSAPublicKey):
            return False
        signature = from_base64(signature_header)
        message = build_paypal_transmission_message(
            body, transmission_id, transmission_time, webhook_id
        )
        key.verify(signature, _encode_text(message), padding.PKCS1v15(), hashes.SHA256())
        return True
    except (InvalidSignature, ValueError, TypeError):
        return False


def verify_vercel_signature(body: BodyInput, signature_header: str | None, secret: str) -> bool:
    """Vercel: ``x-vercel-signature`` is the hex HMAC-SHA1 of the body."""
    _require_secret(secret, "verify_vercel_signature")
    if not signature_header:
        return False
    expected = _hmac_hex("sha1", secret, _body_bytes(body))
    return _safe_equal(js_trim(signature_header).lower(), expected)


def verify_gitlab_signature(body: BodyInput, token_header: str | None, secret: str) -> bool:
    """GitLab: ``x-gitlab-token`` carries the secret token itself, with no HMAC.

    A GitLab signing token (GitLab 19.0 and later, generally available in
    19.1; a ``whsec_`` secret) signs
    the request with Standard Webhooks headers instead; check those with
    :func:`verify_standard_webhook_signature`. :func:`verify_signature` with
    provider ``gitlab`` picks the scheme from the secret.
    """
    _require_secret(secret, "verify_gitlab_signature")
    if not token_header:
        return False
    return _safe_equal(token_header, secret)


def verify_typeform_signature(body: BodyInput, signature_header: str | None, secret: str) -> bool:
    """Typeform: ``typeform-signature`` is ``sha256=<base64 HMAC-SHA256 of the body>``."""
    _require_secret(secret, "verify_typeform_signature")
    if not signature_header:
        return False
    received = js_trim(signature_header)
    signature = received[len("sha256=") :] if received.startswith("sha256=") else received
    if not signature:
        return False
    expected = _hmac_base64("sha256", secret, _body_bytes(body))
    return _safe_equal(signature, expected)


def verify_clerk_signature(
    body: BodyInput,
    headers: HeadersInput,
    secret: str,
    *,
    endpoint_id: str | None = None,
) -> bool:
    """Clerk: Standard Webhooks through Svix; ``svix-*`` headers stand in for ``webhook-*``.

    ``endpoint_id`` is passed on to :func:`verify_standard_webhook_signature`.
    """
    normalized: list[tuple[Any, Any]] = list(_header_entries(headers))
    for name in ("id", "timestamp", "signature"):
        svix = _get_header(headers, f"svix-{name}")
        if svix and not _get_header(headers, f"webhook-{name}"):
            normalized.append((f"webhook-{name}", svix))
    return verify_standard_webhook_signature(body, normalized, secret, endpoint_id=endpoint_id)


def verify_resend_signature(
    body: BodyInput,
    headers: HeadersInput,
    secret: str,
    *,
    endpoint_id: str | None = None,
) -> bool:
    """Resend: delivered through Svix, verified like Clerk."""
    return verify_clerk_signature(body, headers, secret, endpoint_id=endpoint_id)


def _discord_hex(value: str) -> bytes:
    normalized = js_trim(value).lower()
    if not re.fullmatch(r"[a-f0-9]+", normalized) or len(normalized) % 2 != 0:
        raise ValueError("Expected a hex-encoded value")
    return bytes.fromhex(normalized)


def verify_discord_signature(body: BodyInput, headers: HeadersInput, public_key: str) -> bool:
    """Discord: Ed25519 over ``timestamp + body`` with the application's hex public key."""
    if not isinstance(public_key, str) or not public_key:
        raise ValueError("verify_discord_signature requires a non-empty public key")
    signature_header = _get_header(headers, "x-signature-ed25519")
    timestamp = _get_header(headers, "x-signature-timestamp")
    if not signature_header or not timestamp:
        return False

    try:
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    except ImportError as error:  # pragma: no cover - the dev environment has it
        raise ImportError(_CRYPTO_MISSING) from error

    try:
        key = Ed25519PublicKey.from_public_bytes(_discord_hex(public_key))
        key.verify(_discord_hex(signature_header), _encode_text(timestamp) + _body_bytes(body))
        return True
    except (InvalidSignature, ValueError, TypeError):
        return False


_WHPK_BASE64 = re.compile(r"[A-Za-z0-9+/]+={0,2}")


def _parse_standard_webhook_public_key(secret: str) -> tuple[bytes, str | None]:
    """A ``whpk_`` public key and the endpoint ID written after it, if any."""
    rest = secret[len("whpk_") :]
    encoded, separator, endpoint_id = rest.partition(":")
    public_key: bytes | None = None
    if _WHPK_BASE64.fullmatch(encoded) and len(encoded) % 4 == 0:
        try:
            public_key = from_base64(encoded)
        except ValueError:
            public_key = None
    if public_key is None or len(public_key) != 32:
        raise ValueError("A whpk_ public key must be the base64 of a 32-byte Ed25519 key")
    return public_key, endpoint_id if separator else None


# At most this many asymmetric signatures (``v1a``, ``v2a``) of a request are
# checked: each costs an Ed25519 verify, ``v1a`` over the whole body.
_MAX_ASYMMETRIC_SIGNATURES = 8


def _asymmetric_standard_signatures(signature_header: str, with_v2a: bool) -> list[tuple[str, str]]:
    """The asymmetric ``(version, signature)`` entries of a ``webhook-signature`` header that apply.

    Every ``v1a``, and every ``v2a`` when ``with_v2a`` (there is an endpoint ID
    to check it with), in header order, the first 8 only. Trailing commas are
    dropped from each entry first: repeated headers folded with ", " leave one
    on every entry but the last.
    """
    out: list[tuple[str, str]] = []
    for entry in re.split(f"{JS_SPACE}+", signature_header):
        if len(out) == _MAX_ASYMMETRIC_SIGNATURES:
            break
        name, comma, signature = entry.rstrip(",").partition(",")
        if comma and signature and (name == "v1a" or (with_v2a and name == "v2a")):
            out.append((name, signature))
    return out


def _ed25519_verifies(public_key: bytes, signature: str, message: bytes) -> bool:
    try:
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    except ImportError as error:  # pragma: no cover - the dev environment has it
        raise ImportError(_CRYPTO_MISSING) from error

    try:
        signature_bytes = from_base64(signature)
        if len(signature_bytes) != 64:
            return False
        Ed25519PublicKey.from_public_bytes(public_key).verify(signature_bytes, message)
        return True
    except (InvalidSignature, ValueError, TypeError):
        return False


def verify_standard_webhook_signature(
    body: BodyInput,
    headers: HeadersInput,
    secret: str,
    *,
    endpoint_id: str | None = None,
) -> bool:
    """Standard Webhooks: ``webhook-signature`` lists signatures, separated by spaces.

    The secret picks the scheme. A ``whsec_`` secret (or a bare base64 one)
    checks the symmetric ``v1`` signatures, the HMAC-SHA256 of
    ``id.timestamp.body``, keyed by the secret decoded from base64, or by its
    UTF-8 bytes when it is not base64. A ``whpk_`` public key checks the
    asymmetric ones: ``v2a``, Ed25519 over the SHA-256 of
    ``endpoint_id.id.timestamp.body``, which needs the endpoint ID
    (``endpoint_id``, else one written after the key as
    ``whpk_<key>:<endpoint id>``; an empty ``endpoint_id`` counts as not given,
    and without either ``v2a`` signatures are not checked), and the deprecated
    ``v1a``, Ed25519 over ``id.timestamp.body``. Signatures of the other
    scheme are ignored, and any applicable one matching is enough; only the
    first 8 applicable ``v1a``/``v2a`` signatures (each an Ed25519 verify) or
    32 ``v1`` ones are checked, in header order. No age limit is applied to
    ``webhook-timestamp``.

    Raises ``ValueError`` when the secret decodes to an empty key (``whsec_``)
    or contains ``whpk_`` anywhere but at its start, exactly so written, or a
    ``whpk_`` key is not 32 bytes of base64.
    """
    _require_secret(secret, "verify_standard_webhook_signature")
    # Decoded first, so a secret with no key raises whatever the request carries.
    asymmetric = _parse_standard_webhook_public_key(secret) if secret.startswith("whpk_") else None
    key = None if asymmetric else decode_standard_webhook_secret(secret)
    message_id = _get_header(headers, "webhook-id")
    timestamp = _get_header(headers, "webhook-timestamp")
    signature_header = _get_header(headers, "webhook-signature")
    if not message_id or not timestamp or not signature_header:
        return False
    payload = _encode_text(f"{message_id}.{timestamp}.") + _body_bytes(body)

    if asymmetric is not None:
        public_key, key_endpoint_id = asymmetric
        # An empty endpoint_id counts as not given, as in the TypeScript and Go SDKs.
        endpoint = endpoint_id or key_endpoint_id
        digest: bytes | None = None
        for version, signature in _asymmetric_standard_signatures(signature_header, bool(endpoint)):
            message = payload
            if version == "v2a":
                if digest is None:
                    digest = hashlib.sha256(_encode_text(f"{endpoint}.") + payload).digest()
                message = digest
            if _ed25519_verifies(public_key, signature, message):
                return True
        return False

    assert key is not None
    expected = _hmac_base64("sha256", key, payload)
    return any(
        _safe_equal(signature, expected)
        for signature in _parse_standard_signatures(signature_header)
    )


# --- webhooks.cc forwarding -------------------------------------------------------------


@dataclass(frozen=True)
class RelayedRequestInfo:
    """The metadata of a request webhooks.cc forwarded as received."""

    request_id: str
    """The request's id in webhooks.cc, the same on every try and redelivery."""
    received_at: str
    """When webhooks.cc received it, RFC 3339 UTC with milliseconds."""
    endpoint: str | None
    """The endpoint's slug."""
    attempt: int | None
    """Which try this is, from 1."""


def _is_email_received_event(value: Any) -> bool:
    if not isinstance(value, dict):
        return False
    if value.get("type") != "email.received" or not isinstance(value.get("timestamp"), str):
        return False
    data = value.get("data")
    return (
        isinstance(data, dict)
        and isinstance(data.get("id"), str)
        and isinstance(data.get("address"), str)
        and isinstance(data.get("headers"), (dict, list))
    )


def _is_request_received_event(value: Any) -> bool:
    if not isinstance(value, dict):
        return False
    if value.get("type") != "request.received" or not isinstance(value.get("timestamp"), str):
        return False
    data = value.get("data")
    return (
        isinstance(data, dict)
        and isinstance(data.get("id"), str)
        and isinstance(data.get("method"), str)
        and isinstance(data.get("path"), str)
        and isinstance(data.get("headers"), (dict, list))
    )


def _verify_signed_forward(
    body: BodyInput,
    headers: HeadersInput,
    secret: str,
    tolerance_seconds: float,
    now: float | None,
    function_name: str,
) -> Any:
    _require_secret(secret, function_name)
    decode_standard_webhook_secret(secret)  # no HMAC key is a ValueError, never a verdict
    message_id = _get_header(headers, "webhook-id")
    timestamp_header = _get_header(headers, "webhook-timestamp")
    signature_header = _get_header(headers, "webhook-signature")
    if not message_id or not timestamp_header or not signature_header:
        raise WebhookVerificationError(
            "missing_headers", "Missing webhook-id, webhook-timestamp or webhook-signature header"
        )

    timestamp = js_to_number(timestamp_header)
    clock = (time.time() * 1000 if now is None else now) / 1000
    if not math.isfinite(timestamp) or abs(clock - timestamp) > tolerance_seconds:
        raise WebhookVerificationError(
            "timestamp_out_of_range",
            f"webhook-timestamp is more than {_format_seconds(tolerance_seconds)} seconds from now",
        )

    if not verify_standard_webhook_signature(body, headers, secret):
        raise WebhookVerificationError(
            "invalid_signature", "The webhook-signature does not match the body and secret"
        )

    try:
        return _parse_json(_body_text(body))
    except ValueError:
        raise WebhookVerificationError("invalid_payload", "The body is not JSON") from None


def _format_seconds(value: float) -> str:
    return str(int(value)) if float(value).is_integer() else str(value)


def verify_forwarded_email(
    body: BodyInput,
    headers: HeadersInput,
    secret: str,
    *,
    tolerance_seconds: float = 300,
    now: float | None = None,
) -> dict[str, Any]:
    """Verify an email webhooks.cc forwarded to you; returns the ``email.received`` event.

    Checks ``webhook-id``, ``webhook-timestamp`` and ``webhook-signature``
    against the endpoint's ``whsec_`` secret and refuses a timestamp more than
    ``tolerance_seconds`` from ``now`` (milliseconds, default the clock). Pass
    the raw body, before any JSON parsing.

    Raises ``WebhookVerificationError`` with ``code`` ``missing_headers``,
    ``timestamp_out_of_range``, ``invalid_signature`` or ``invalid_payload``.
    """
    parsed = _verify_signed_forward(
        body, headers, secret, tolerance_seconds, now, "verify_forwarded_email"
    )
    if not _is_email_received_event(parsed):
        raise WebhookVerificationError("invalid_payload", "The body is not an email.received event")
    result: dict[str, Any] = parsed
    return result


def verify_forwarded_request(
    body: BodyInput,
    headers: HeadersInput,
    secret: str,
    *,
    tolerance_seconds: float = 300,
    now: float | None = None,
) -> dict[str, Any]:
    """Verify a request forwarded as signed JSON; returns the ``request.received`` event.

    The same checks as :func:`verify_forwarded_email`.
    """
    parsed = _verify_signed_forward(
        body, headers, secret, tolerance_seconds, now, "verify_forwarded_request"
    )
    if not _is_request_received_event(parsed):
        raise WebhookVerificationError(
            "invalid_payload", "The body is not a request.received event"
        )
    result: dict[str, Any] = parsed
    return result


def verify_forwarded_json(
    body: BodyInput,
    headers: HeadersInput,
    secret: str,
    *,
    tolerance_seconds: float = 300,
    now: float | None = None,
) -> Any:
    """Verify a delivery of a destination that sends your own JSON; returns its parsed body.

    The same checks as :func:`verify_forwarded_request`, with the destination's
    ``whsec_`` secret, but the body is whatever the destination's template made
    (format ``"template"``), so it can be any JSON value and only its being JSON
    is checked: ``invalid_payload`` means it is not.
    """
    return _verify_signed_forward(
        body, headers, secret, tolerance_seconds, now, "verify_forwarded_json"
    )


def verify_relayed_request(
    body: BodyInput, headers: HeadersInput, secret: str
) -> RelayedRequestInfo:
    """Verify that a request reached you through webhooks.cc forwarding as received.

    ``webhooks-cc-signature`` is ``v1,`` and the base64 HMAC-SHA256, keyed with
    the endpoint's ``whsec_`` secret, of the request id, a dot, the received-at
    time, a dot, and the exact body bytes. There is no age limit: a retry a
    day later carries the original received-at time, so remember
    ``request_id`` to ignore repeats.

    Raises ``WebhookVerificationError`` with ``code`` ``missing_headers`` or ``invalid_signature``.
    """
    _require_secret(secret, "verify_relayed_request")
    key = decode_standard_webhook_secret(secret)
    request_id = _get_header(headers, "webhooks-cc-request-id")
    received_at = _get_header(headers, "webhooks-cc-received-at")
    signature_header = _get_header(headers, "webhooks-cc-signature")
    if not request_id or not received_at or not signature_header:
        raise WebhookVerificationError(
            "missing_headers",
            "Missing webhooks-cc-request-id, webhooks-cc-received-at "
            "or webhooks-cc-signature header",
        )
    payload = _encode_text(f"{request_id}.{received_at}.") + _body_bytes(body)
    expected = _hmac_base64("sha256", key, payload)
    if not any(
        _safe_equal(given, expected) for given in _parse_standard_signatures(signature_header)
    ):
        raise WebhookVerificationError(
            "invalid_signature", "The webhooks-cc-signature does not match the body and secret"
        )
    attempt = js_to_number(_get_header(headers, "webhooks-cc-attempt"))
    return RelayedRequestInfo(
        request_id=request_id,
        received_at=received_at,
        endpoint=_get_header(headers, "webhooks-cc-endpoint"),
        attempt=int(attempt)
        if math.isfinite(attempt) and attempt.is_integer() and attempt > 0
        else None,
    )


# --- dispatch ---------------------------------------------------------------------------

#: The providers ``tolerance_seconds`` works for. Refused for others, never ignored.
_TOLERANCE_PROVIDERS = ("stripe", "calendly", "mux", "workos")


def verify_signature(
    provider: str,
    *,
    body: BodyInput,
    headers: HeadersInput,
    secret: str | None = None,
    public_key: str | None = None,
    url: str | None = None,
    method: str | None = None,
    now: float | None = None,
    fetch_certificate: CertificateFetcher | None = None,
    endpoint_id: str | None = None,
    hubspot_legacy: Literal["v1", "v2", "any"] | None = None,
    tolerance_seconds: float | None = None,
) -> bool:
    """Check a request's signature with the provider's scheme.

    ``secret`` is the signing secret (the webhook id for PayPal);
    ``public_key`` the application's hex Ed25519 key for Discord. Twilio,
    Square and HubSpot sign the URL, so they need ``url`` (HubSpot v1 does
    not); HubSpot also signs ``method`` (default POST), and its v3 is the only
    signature that expires by itself (five minutes from ``now``, in
    milliseconds). ``tolerance_seconds`` makes Stripe's, Calendly's, Mux's and
    WorkOS's expire too, as :func:`verify_stripe_signature` describes.
    ``fetch_certificate`` supplies PayPal's certificate instead of downloading it.

    Read from the request beside the signature: Twilio's
    ``x-twilio-webhooks-signature-settings`` (the algorithm), every
    ``x-docusign-signature-<n>``, Adyen's ``hmacsignature`` and ``protocol``,
    and, with ``hubspot_legacy``, HubSpot's ``x-hubspot-signature`` and
    ``x-hubspot-signature-version`` when there is no ``x-hubspot-signature-v3``:
    ``"v2"`` for requests HubSpot signs with v2 alone (workflow webhook
    actions, CRM and app cards), ``"v1"`` for older formats signed with v1
    alone, ``"any"`` for either. It is off by default because v1 and v2 carry
    no timestamp: a captured request that carried both could be replayed for
    good with its v3 headers removed. Name the version you expect: v1 covers
    the body alone, so ``"any"`` lets a v1 request captured from another of
    the app's endpoints pass. GitLab is checked as Standard
    Webhooks when the secret is a ``whsec_`` signing token, and Standard
    Webhooks as asymmetric when it is a ``whpk_`` public key
    (``whpk_<key>:<endpoint id>`` for ``v2a`` signatures, or ``endpoint_id``,
    which wins over the suffix; empty counts as not given).
    """

    def header(name: str) -> str | None:
        return _get_header(headers, name)

    def need_secret() -> str:
        return secret  # type: ignore[return-value]  # each verifier checks it

    if tolerance_seconds is not None and provider not in _TOLERANCE_PROVIDERS:
        raise ValueError(
            f"verify_signature: tolerance_seconds works for {', '.join(_TOLERANCE_PROVIDERS)}, "
            f'not "{provider}"'
        )
    if provider == "stripe":
        return verify_stripe_signature(
            body,
            header("stripe-signature"),
            need_secret(),
            tolerance_seconds=tolerance_seconds,
            now=now,
        )
    if provider == "github":
        return verify_github_signature(body, header("x-hub-signature-256"), need_secret())
    if provider == "shopify":
        return verify_shopify_signature(body, header("x-shopify-hmac-sha256"), need_secret())
    if provider == "twilio":
        if not url:
            raise ValueError('verify_signature for provider "twilio" requires url')
        return verify_twilio_signature(
            url,
            body,
            header("x-twilio-signature"),
            need_secret(),
            algorithm=twilio_signature_algorithm(header("x-twilio-webhooks-signature-settings")),
        )
    if provider == "slack":
        return verify_slack_signature(body, headers, need_secret())
    if provider == "paddle":
        return verify_paddle_signature(body, header("paddle-signature"), need_secret())
    if provider == "linear":
        return verify_linear_signature(body, header("linear-signature"), need_secret())
    if provider == "clerk":
        return verify_clerk_signature(body, headers, need_secret(), endpoint_id=endpoint_id)
    if provider == "vercel":
        return verify_vercel_signature(body, header("x-vercel-signature"), need_secret())
    if provider == "gitlab":
        # A signing token (whsec_) signs with Standard Webhooks; a secret token is sent as it is.
        if isinstance(secret, str) and secret.startswith("whsec_"):
            return verify_standard_webhook_signature(body, headers, secret, endpoint_id=endpoint_id)
        return verify_gitlab_signature(body, header("x-gitlab-token"), need_secret())
    if provider == "typeform":
        return verify_typeform_signature(body, header("typeform-signature"), need_secret())
    if provider == "sendgrid":
        raise ValueError(
            "SendGrid signs Event Webhooks with ECDSA "
            "(X-Twilio-Email-Event-Webhook-Signature), which this SDK does not verify yet."
        )
    if provider == "discord":
        return verify_discord_signature(body, headers, public_key)  # type: ignore[arg-type]
    if provider == "standard-webhooks":
        return verify_standard_webhook_signature(
            body, headers, need_secret(), endpoint_id=endpoint_id
        )
    if provider == "meta":
        return verify_meta_signature(body, header("x-hub-signature-256"), need_secret())
    if provider == "lemonsqueezy":
        return verify_lemon_squeezy_signature(body, header("x-signature"), need_secret())
    if provider == "coinbase-commerce":
        return verify_coinbase_commerce_signature(
            body, header("x-cc-webhook-signature"), need_secret()
        )
    if provider == "razorpay":
        return verify_razorpay_signature(body, header("x-razorpay-signature"), need_secret())
    if provider == "cal":
        return verify_cal_signature(body, header("x-cal-signature-256"), need_secret())
    if provider == "intercom":
        return verify_intercom_signature(body, header("x-hub-signature"), need_secret())
    if provider == "telegram":
        return verify_telegram_signature(
            body, header("x-telegram-bot-api-secret-token"), need_secret()
        )
    if provider == "square":
        if not url:
            raise ValueError('verify_signature for provider "square" requires url')
        return verify_square_signature(
            url, body, header("x-square-hmacsha256-signature"), need_secret()
        )
    if provider == "hubspot":
        v3 = header("x-hubspot-signature-v3")
        legacy = header("x-hubspot-signature")
        version = header("x-hubspot-signature-version")
        # v1 and v2 have no timestamp, so they are read only when the caller
        # asks, and only the version asked for: otherwise removing v3 from a
        # captured request would replay it, and a v1 signature, which covers
        # the body alone, would pass on an endpoint that expects v2.
        if hubspot_legacy not in (None, "v1", "v2", "any"):
            raise ValueError('hubspot_legacy must be "v1", "v2" or "any"')
        use_legacy = hubspot_legacy is not None and v3 is None and legacy is not None
        legacy_version = js_trim(version or "").lower() or "v1"
        if use_legacy and hubspot_legacy != "any" and legacy_version != hubspot_legacy:
            return False
        # v1 signs the body alone; v3 and v2 sign the URL too.
        v1 = use_legacy and legacy_version == "v1"
        if not v1 and not url:
            raise ValueError('verify_signature for provider "hubspot" requires url')
        if not use_legacy:
            return verify_hubspot_signature(
                method or "POST",
                url or "",
                body,
                v3,
                header("x-hubspot-request-timestamp"),
                need_secret(),
                now=now,
            )
        return verify_hubspot_legacy_signature(
            method or "POST", url or "", body, legacy, version, need_secret()
        )
    if provider == "mailgun":
        return verify_mailgun_signature(body, need_secret())
    if provider == "calendly":
        return verify_calendly_signature(
            body,
            header("calendly-webhook-signature"),
            need_secret(),
            tolerance_seconds=tolerance_seconds,
            now=now,
        )
    if provider == "mux":
        return verify_mux_signature(
            body,
            header("mux-signature"),
            need_secret(),
            tolerance_seconds=tolerance_seconds,
            now=now,
        )
    if provider == "sentry":
        return verify_sentry_signature(body, header("sentry-hook-signature"), need_secret())
    if provider == "bitbucket":
        return verify_bitbucket_signature(body, header("x-hub-signature"), need_secret())
    if provider == "docusign":
        return verify_docusign_signature(body, _docusign_signature_headers(headers), need_secret())
    if provider == "adyen":
        return verify_adyen_signature(
            body, need_secret(), header("hmacsignature"), header("protocol")
        )
    if provider == "paypal":
        return verify_paypal_signature(
            body, headers, need_secret(), fetch_certificate=fetch_certificate
        )
    if provider == "plaid":
        raise ValueError(
            "Plaid webhook verification requires Plaid JWT/JWK lookup credentials "
            "and is not supported by verify_signature yet."
        )
    if provider == "resend":
        return verify_resend_signature(body, headers, need_secret(), endpoint_id=endpoint_id)
    if provider == "workos":
        return verify_workos_signature(
            body,
            header("workos-signature"),
            need_secret(),
            tolerance_seconds=tolerance_seconds,
            now=now,
        )
    raise ValueError(f'Unknown provider "{provider}"')
