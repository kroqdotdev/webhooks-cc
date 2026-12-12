"""Provider templates: webhook requests signed the way each provider signs them.

A port of the TypeScript SDK's ``templates.ts``. ``build_template_request()``
gives the method, headers and body ``send_to()`` sends; without a ``body`` it
fills in a realistic sample payload for the chosen template. The conformance
vectors in ``packages/sdk/conformance/signing.json`` check the signatures.
"""

from __future__ import annotations

import hashlib
import json
import math
import secrets
import time
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timezone
from types import MappingProxyType
from typing import Any
from urllib.parse import parse_qsl, quote_plus

from ._crypto import (
    adyen_hmac,
    build_twilio_signature_payload,
    decode_hubspot_uri,
    decode_standard_webhook_secret,
    hmac_digest,
    js_json,
    js_string,
    json_body,
    to_base64,
    to_base64url,
    to_hex,
    utf8,
)
from .models import BuiltRequest

__all__ = [
    "TEMPLATE_METADATA",
    "TEMPLATE_PROVIDERS",
    "VERIFY_PROVIDERS",
    "TemplateProviderInfo",
    "build_template_request",
]

DEFAULT_TEMPLATE_BY_PROVIDER: Mapping[str, str] = MappingProxyType(
    {
        "stripe": "payment_intent.succeeded",
        "github": "push",
        "shopify": "orders/create",
        "twilio": "messaging.inbound",
        "slack": "event_callback",
        "paddle": "transaction.completed",
        "linear": "issue.create",
        "sendgrid": "delivered",
        "clerk": "user.created",
        "discord": "interaction_create",
        "vercel": "deployment.created",
        "gitlab": "push",
        "typeform": "form_response",
        "meta": "whatsapp.messages",
        "lemonsqueezy": "order_created",
        "coinbase-commerce": "charge:confirmed",
        "razorpay": "payment.captured",
        "cal": "BOOKING_CREATED",
        "intercom": "conversation.user.created",
        "telegram": "message",
        "square": "payment.created",
        "hubspot": "contact.creation",
        "mailgun": "delivered",
        "calendly": "invitee.created",
        "mux": "video.asset.created",
        "sentry": "issue.created",
        "bitbucket": "repo:push",
        "docusign": "envelope-completed",
        "adyen": "AUTHORISATION",
        "paypal": "PAYMENT.CAPTURE.COMPLETED",
        "plaid": "TRANSACTIONS",
        "resend": "email.sent",
        "workos": "user.created",
    }
)

PROVIDER_TEMPLATES: Mapping[str, tuple[str, ...]] = MappingProxyType(
    {
        "stripe": (
            "payment_intent.succeeded",
            "checkout.session.completed",
            "invoice.paid",
            "v1.billing.meter.error_report_triggered",
        ),
        "github": ("push", "pull_request.opened", "ping"),
        "shopify": ("orders/create", "orders/paid", "products/update", "app/uninstalled"),
        "twilio": ("messaging.inbound", "messaging.status_callback", "voice.incoming_call"),
        "slack": ("event_callback", "slash_command", "url_verification"),
        "paddle": ("transaction.completed", "subscription.created", "subscription.updated"),
        "linear": ("issue.create", "issue.update", "comment.create"),
        "sendgrid": ("delivered", "open", "bounce", "spam_report"),
        "clerk": (
            "user.created",
            "user.updated",
            "user.deleted",
            "session.created",
            "organization.created",
        ),
        "discord": ("interaction_create", "message_component", "ping", "application_authorized"),
        "vercel": ("deployment.created", "deployment.succeeded", "deployment.error"),
        "gitlab": ("push", "merge_request"),
        "typeform": ("form_response", "form_response_partial", "payment"),
        "meta": ("whatsapp.messages", "page.messages", "instagram.comments"),
        "lemonsqueezy": ("order_created", "subscription_created", "subscription_payment_success"),
        "coinbase-commerce": ("charge:confirmed", "charge:failed", "charge:pending"),
        "razorpay": ("payment.captured", "payment.failed", "order.paid"),
        "cal": ("BOOKING_CREATED", "BOOKING_CANCELLED", "BOOKING_RESCHEDULED"),
        "intercom": (
            "conversation.user.created",
            "conversation.admin.replied",
            "contact.user.created",
        ),
        "telegram": ("message", "callback_query", "edited_message"),
        "square": ("payment.created", "payment.updated", "refund.created"),
        "hubspot": ("contact.creation", "contact.propertyChange", "deal.creation"),
        "mailgun": ("delivered", "failed", "opened"),
        "calendly": ("invitee.created", "invitee.canceled", "routing_form_submission.created"),
        "mux": ("video.asset.created", "video.asset.ready", "video.upload.asset_created"),
        "sentry": ("issue.created", "issue.resolved", "error.created"),
        "bitbucket": ("repo:push", "pullrequest:created", "pullrequest:fulfilled"),
        "docusign": ("envelope-completed", "envelope-declined", "recipient-completed"),
        "adyen": ("AUTHORISATION", "CAPTURE", "REFUND"),
        "paypal": (
            "PAYMENT.CAPTURE.COMPLETED",
            "CHECKOUT.ORDER.APPROVED",
            "BILLING.SUBSCRIPTION.CREATED",
        ),
        "plaid": ("TRANSACTIONS", "ITEM", "AUTH"),
        "resend": (
            "email.sent",
            "email.delivered",
            "email.bounced",
            "email.clicked",
            "contact.created",
        ),
        "workos": (
            "user.created",
            "dsync.user.created",
            "connection.activated",
            "session.created",
            "organization.created",
        ),
    }
)

TEMPLATE_PROVIDERS: tuple[str, ...] = (
    "stripe",
    "github",
    "shopify",
    "twilio",
    "slack",
    "paddle",
    "linear",
    "sendgrid",
    "clerk",
    "discord",
    "vercel",
    "gitlab",
    "typeform",
    "standard-webhooks",
    "meta",
    "lemonsqueezy",
    "coinbase-commerce",
    "razorpay",
    "cal",
    "intercom",
    "telegram",
    "square",
    "hubspot",
    "mailgun",
    "calendly",
    "mux",
    "sentry",
    "bitbucket",
    "docusign",
    "adyen",
    "paypal",
    "plaid",
    "resend",
    "workos",
)
"""Every provider ``build_template_request()`` and ``send_to()`` can imitate."""

VERIFY_PROVIDERS: tuple[str, ...] = (
    "stripe",
    "github",
    "shopify",
    "twilio",
    "slack",
    "paddle",
    "linear",
    "clerk",
    "discord",
    "vercel",
    "gitlab",
    "typeform",
    "standard-webhooks",
    "meta",
    "lemonsqueezy",
    "coinbase-commerce",
    "razorpay",
    "cal",
    "intercom",
    "telegram",
    "square",
    "hubspot",
    "mailgun",
    "calendly",
    "mux",
    "sentry",
    "bitbucket",
    "docusign",
    "adyen",
    "paypal",
    "resend",
    "workos",
)
"""Every provider whose signatures ``verify_signature()`` checks (all but SendGrid and Plaid)."""


@dataclass(frozen=True)
class TemplateProviderInfo:
    """What a provider's templates offer and how its requests are signed."""

    provider: str
    templates: tuple[str, ...]
    """The template presets the provider supports."""
    default_template: str | None
    """The preset used when ``template`` is not given."""
    secret_required: bool
    """Whether signing needs a shared secret."""
    signature_header: str | None
    """The header that carries the signature (``None`` when it travels in the body)."""
    signature_algorithm: str | None


def _info(
    provider: str,
    *,
    secret_required: bool = True,
    signature_header: str | None = None,
    signature_algorithm: str | None = None,
) -> TemplateProviderInfo:
    return TemplateProviderInfo(
        provider=provider,
        templates=PROVIDER_TEMPLATES.get(provider, ()),
        default_template=DEFAULT_TEMPLATE_BY_PROVIDER.get(provider),
        secret_required=secret_required,
        signature_header=signature_header,
        signature_algorithm=signature_algorithm,
    )


TEMPLATE_METADATA: Mapping[str, TemplateProviderInfo] = MappingProxyType(
    {
        "stripe": _info(
            "stripe", signature_header="stripe-signature", signature_algorithm="hmac-sha256"
        ),
        "github": _info(
            "github", signature_header="x-hub-signature-256", signature_algorithm="hmac-sha256"
        ),
        "shopify": _info(
            "shopify", signature_header="x-shopify-hmac-sha256", signature_algorithm="hmac-sha256"
        ),
        "twilio": _info(
            "twilio", signature_header="x-twilio-signature", signature_algorithm="hmac-sha1"
        ),
        "slack": _info(
            "slack", signature_header="x-slack-signature", signature_algorithm="hmac-sha256"
        ),
        "paddle": _info(
            "paddle", signature_header="paddle-signature", signature_algorithm="hmac-sha256"
        ),
        "linear": _info(
            "linear", signature_header="linear-signature", signature_algorithm="hmac-sha256"
        ),
        "sendgrid": _info("sendgrid", secret_required=False),
        # Clerk delivers through Svix and sends only the svix-* headers.
        "clerk": _info(
            "clerk", signature_header="svix-signature", signature_algorithm="hmac-sha256"
        ),
        "discord": _info("discord", secret_required=False),
        "vercel": _info(
            "vercel", signature_header="x-vercel-signature", signature_algorithm="hmac-sha1"
        ),
        # A secret token is sent as is in x-gitlab-token; a signing token (whsec_,
        # GitLab 19.0 and later, generally available in 19.1) signs Standard
        # Webhooks headers (webhook-signature) instead.
        "gitlab": _info(
            "gitlab", signature_header="x-gitlab-token", signature_algorithm="token-or-hmac-sha256"
        ),
        "typeform": _info(
            "typeform", signature_header="typeform-signature", signature_algorithm="hmac-sha256"
        ),
        "standard-webhooks": TemplateProviderInfo(
            provider="standard-webhooks",
            templates=(),
            default_template=None,
            secret_required=True,
            signature_header="webhook-signature",
            signature_algorithm="hmac-sha256",
        ),
        "meta": _info(
            "meta", signature_header="x-hub-signature-256", signature_algorithm="hmac-sha256"
        ),
        "lemonsqueezy": _info(
            "lemonsqueezy", signature_header="x-signature", signature_algorithm="hmac-sha256"
        ),
        "coinbase-commerce": _info(
            "coinbase-commerce",
            signature_header="x-cc-webhook-signature",
            signature_algorithm="hmac-sha256",
        ),
        "razorpay": _info(
            "razorpay", signature_header="x-razorpay-signature", signature_algorithm="hmac-sha256"
        ),
        "cal": _info(
            "cal", signature_header="x-cal-signature-256", signature_algorithm="hmac-sha256"
        ),
        "intercom": _info(
            "intercom", signature_header="x-hub-signature", signature_algorithm="hmac-sha1"
        ),
        "telegram": _info(
            "telegram",
            signature_header="x-telegram-bot-api-secret-token",
            signature_algorithm="token",
        ),
        "square": _info(
            "square",
            signature_header="x-square-hmacsha256-signature",
            signature_algorithm="hmac-sha256",
        ),
        "hubspot": _info(
            "hubspot", signature_header="x-hubspot-signature-v3", signature_algorithm="hmac-sha256"
        ),
        # Mailgun signs fields in the body (signature.{timestamp,token,signature}); no header.
        "mailgun": _info("mailgun", signature_algorithm="hmac-sha256"),
        "calendly": _info(
            "calendly",
            signature_header="calendly-webhook-signature",
            signature_algorithm="hmac-sha256",
        ),
        "mux": _info("mux", signature_header="mux-signature", signature_algorithm="hmac-sha256"),
        "sentry": _info(
            "sentry", signature_header="sentry-hook-signature", signature_algorithm="hmac-sha256"
        ),
        "bitbucket": _info(
            "bitbucket", signature_header="x-hub-signature", signature_algorithm="hmac-sha256"
        ),
        "docusign": _info(
            "docusign", signature_header="x-docusign-signature-1", signature_algorithm="hmac-sha256"
        ),
        # Adyen standard notifications carry additionalData.hmacSignature in the body.
        "adyen": _info("adyen", signature_algorithm="hmac-sha256"),
        # PayPal signs with its own RSA key: templates carry a placeholder
        # signature and need no secret.
        "paypal": _info(
            "paypal",
            secret_required=False,
            signature_header="paypal-transmission-sig",
            signature_algorithm="rsa-sha256",
        ),
        "plaid": _info(
            "plaid",
            secret_required=False,
            signature_header="plaid-verification",
            signature_algorithm="jwt-es256",
        ),
        # Resend delivers through Svix and sends only the svix-* headers.
        "resend": _info(
            "resend", signature_header="svix-signature", signature_algorithm="hmac-sha256"
        ),
        "workos": _info(
            "workos", signature_header="workos-signature", signature_algorithm="hmac-sha256"
        ),
    }
)
"""Static metadata for every provider in ``TEMPLATE_PROVIDERS``."""

_JSON = "application/json"
_FORM = "application/x-www-form-urlencoded"
_SAFE_INTEGER = 2**53 - 1


# --- Random values and dates, as the TypeScript SDK makes them -------------------------


def _random_hex(length: int) -> str:
    return secrets.token_hex((length + 1) // 2)[:length]


def _random_token(prefix: str) -> str:
    return f"{prefix}_{_random_hex(8)}"


def _random_digits(length: int) -> str:
    return "".join(str(byte % 10) for byte in secrets.token_bytes(length))


def _random_number(digits: int) -> int:
    return int(_random_digits(digits))


_PLAID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"


def _random_plaid_id() -> str:
    """A Plaid-style id: 37 base62 characters."""
    return "".join(_PLAID_ALPHABET[byte % 62] for byte in secrets.token_bytes(37))


def _random_sid(prefix: str) -> str:
    return f"{prefix}{_random_hex(32)}"


def _random_uuid() -> str:
    return str(uuid.uuid4())


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


def _now_seconds() -> int:
    return _now_ms() // 1000


def _iso(ms: int) -> str:
    """``new Date(ms).toISOString()``: UTC with milliseconds and a ``Z``."""
    seconds, millis = divmod(ms, 1000)
    moment = datetime.fromtimestamp(seconds, tz=timezone.utc)
    return f"{moment.strftime('%Y-%m-%dT%H:%M:%S')}.{millis:03d}Z"


# --- JavaScript value conversions -------------------------------------------------------


def _js_str(value: Any) -> str:
    """``String(value)``, as a template literal interpolates it."""
    if isinstance(value, list):
        return ",".join("" if item is None else _js_str(item) for item in value)
    if isinstance(value, Mapping):
        return "[object Object]"
    return js_string(value)


def _usv(value: str) -> str:
    """Replace lone surrogates with U+FFFD, as JavaScript does for URL and text encoding."""
    return value.encode("utf-16", "surrogatepass").decode("utf-16", "replace")


def _form_component(value: str) -> str:
    # URLSearchParams leaves only alphanumerics and *-._ unescaped, and writes a space as +.
    return quote_plus(_usv(value), safe="*").replace("~", "%7E")


def _form_encode(params: Mapping[str, str]) -> str:
    """``new URLSearchParams(params).toString()``."""
    return "&".join(
        f"{_form_component(key)}={_form_component(value)}" for key, value in params.items()
    )


def _form_decode(body: str) -> list[tuple[str, str]]:
    """The entries of ``new URLSearchParams(body)``, repeats and order kept."""
    if body.startswith("?"):
        body = body[1:]
    return parse_qsl(body, keep_blank_values=True)


def _as_string_record(value: Any) -> dict[str, str] | None:
    if not isinstance(value, Mapping):
        return None
    return {str(key): "" if item is None else _js_str(item) for key, item in value.items()}


def _js_int(text: str) -> int | float:
    # JSON.parse reads every number as a double; large integers lose precision as they do there.
    number = int(text)
    return number if abs(number) <= _SAFE_INTEGER else float(text)


def _reject_constant(name: str) -> Any:
    raise ValueError(f"Unexpected token {name} in JSON")


def _parse_json(text: str) -> Any:
    return json.loads(text, parse_int=_js_int, parse_constant=_reject_constant)


# --- Template payloads ------------------------------------------------------------------


@dataclass
class _Built:
    body: str
    content_type: str
    headers: dict[str, str]
    twilio_params: list[tuple[str, str]] | None = None


def _payload(override: Any, default: Any) -> str:
    return json_body(default if override is None else override)


def _repository() -> dict[str, Any]:
    return {
        "id": _random_number(9),
        "name": "demo-repo",
        "full_name": "webhooks-cc/demo-repo",
        "private": False,
        "default_branch": "main",
        "html_url": "https://github.com/webhooks-cc/demo-repo",
    }


def _github_sender() -> dict[str, Any]:
    return {"login": "webhooks-cc-bot", "id": 987654, "type": "Bot"}


# Old template names that still work, mapped to the name that replaced them, so
# callers written against an earlier release keep working. They are not listed
# in TEMPLATE_METADATA; the request carries the new name.
_TEMPLATE_ALIASES: Mapping[str, Mapping[str, str]] = MappingProxyType(
    {
        # Typeform names partial-response deliveries `form_response_partial`.
        "typeform": MappingProxyType({"partial_response": "form_response_partial"}),
        # Intercom has no `contact.created` topic; a new user is `contact.user.created`.
        "intercom": MappingProxyType({"contact.created": "contact.user.created"}),
    }
)


def _resolve_template_alias(provider: str, template: str) -> str:
    return _TEMPLATE_ALIASES.get(provider, {}).get(template, template)


def _ensure_template(provider: str, template: str | None) -> str:
    resolved = (
        _resolve_template_alias(provider, template)
        if template is not None
        else DEFAULT_TEMPLATE_BY_PROVIDER[provider]
    )
    supported = PROVIDER_TEMPLATES[provider]
    if resolved not in supported:
        raise ValueError(
            f'Unsupported template "{resolved}" for provider "{provider}". '
            f"Supported templates: {', '.join(supported)}"
        )
    return resolved


def _default_event(provider: str, template: str) -> str:
    if provider == "github" and template == "pull_request.opened":
        return "pull_request"
    if provider == "typeform" and template == "payment":
        return "form_response"
    return template


def _stripe(template: str, event: str, now_sec: int, now_iso: str, override: Any) -> _Built:
    payment_intent_id = _random_token("pi")
    checkout_session_id = f"cs_test_{_random_hex(24)}"
    # Snapshot events carry the endpoint's API version. Since Basil (2025-03-31)
    # an invoice has no `paid` flag: `status` says it is paid, and its
    # subscription sits under `parent`.
    api_version = "2026-11-18.endive"

    def envelope(obj: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": _random_token("evt"),
            "object": "event",
            "api_version": api_version,
            "created": now_sec,
            "data": {"object": obj},
            "livemode": False,
            "pending_webhooks": 1,
            "request": {"id": f"req_{_random_hex(24)}", "idempotency_key": None},
            "type": event,
        }

    customer_id = f"cus_{_random_hex(14)}"
    subscription_id = f"sub_{_random_hex(14)}"
    meter_id = f"mtr_test_{_random_hex(24)}"
    payloads = {
        "payment_intent.succeeded": envelope(
            {
                "id": payment_intent_id,
                "object": "payment_intent",
                "amount": 2000,
                "amount_received": 2000,
                "currency": "usd",
                "status": "succeeded",
                "created": now_sec,
                "metadata": {"order_id": _random_token("order")},
            }
        ),
        "checkout.session.completed": envelope(
            {
                "id": checkout_session_id,
                "object": "checkout.session",
                "mode": "payment",
                "payment_status": "paid",
                "amount_total": 2000,
                "amount_subtotal": 2000,
                "currency": "usd",
                "customer": customer_id,
                "payment_intent": payment_intent_id,
                "status": "complete",
                "success_url": "https://example.com/success",
                "cancel_url": "https://example.com/cancel",
                "created": now_sec,
            }
        ),
        "invoice.paid": envelope(
            {
                "id": f"in_{_random_hex(14)}",
                "object": "invoice",
                "account_country": "US",
                "account_name": "Acme Inc.",
                "amount_due": 2000,
                "amount_paid": 2000,
                "amount_remaining": 0,
                "billing_reason": "subscription_cycle",
                "collection_method": "charge_automatically",
                "currency": "usd",
                "customer": customer_id,
                "number": f"ACME-{_random_digits(4)}",
                "parent": {
                    "type": "subscription_details",
                    "quote_details": None,
                    "subscription_details": {"metadata": {}, "subscription": subscription_id},
                },
                "status": "paid",
                "status_transitions": {
                    "finalized_at": now_sec,
                    "marked_uncollectible_at": None,
                    "paid_at": now_sec,
                    "voided_at": None,
                },
                "subtotal": 2000,
                "total": 2000,
                "hosted_invoice_url": "https://invoice.stripe.com/demo",
                "period_start": now_sec - 30 * 86400,
                "period_end": now_sec,
                "created": now_sec,
            }
        ),
        # A thin event (event destinations, payload format "Thin"): only a
        # reference to the object that changed, which a handler fetches.
        "v1.billing.meter.error_report_triggered": {
            "id": f"evt_test_{_random_hex(32)}",
            "object": "v2.core.event",
            "type": event,
            "created": now_iso,
            "livemode": False,
            "related_object": {
                "id": meter_id,
                "type": "billing.meter",
                "url": f"/v1/billing/meters/{meter_id}",
            },
            "reason": None,
            "context": None,
        },
    }
    return _Built(
        body=_payload(override, payloads.get(template)),
        content_type="application/json; charset=utf-8",
        headers={"user-agent": "Stripe/1.0 (+https://stripe.com/docs/webhooks)"},
    )


def _github(template: str, now_iso: str, override: Any) -> _Built:
    before = _random_hex(40)
    after = _random_hex(40)
    repo = _repository()
    hook_id = _random_number(9)
    full_name = repo["full_name"]

    def commit() -> dict[str, Any]:
        return {
            "id": after,
            "message": "Update webhook integration tests",
            "timestamp": now_iso,
            "url": f"https://github.com/{full_name}/commit/{after}",
            "author": {"name": "webhooks-cc-bot", "email": "bot@webhooks.cc"},
            "committer": {"name": "webhooks-cc-bot", "email": "bot@webhooks.cc"},
            "added": [],
            "removed": [],
            "modified": ["src/webhooks.ts"],
        }

    payloads = {
        "push": {
            "ref": "refs/heads/main",
            "before": before,
            "after": after,
            "repository": repo,
            "pusher": {"name": "webhooks-cc-bot", "email": "bot@webhooks.cc"},
            "sender": _github_sender(),
            "created": False,
            "deleted": False,
            "forced": False,
            "compare": f"https://github.com/{full_name}/compare/{before}...{after}",
            "commits": [commit()],
            "head_commit": commit(),
        },
        "pull_request.opened": {
            "action": "opened",
            "number": 42,
            "pull_request": {
                "id": _random_number(9),
                "number": 42,
                "state": "open",
                "title": "Add webhook retry logic",
                "body": "This PR improves retry handling for inbound webhooks.",
                "created_at": now_iso,
                "updated_at": now_iso,
                "html_url": f"https://github.com/{full_name}/pull/42",
                "user": {"login": "webhooks-cc-bot", "id": 987654, "type": "Bot"},
                "draft": False,
                "head": {
                    "label": "webhooks-cc:feature/webhook-retries",
                    "ref": "feature/webhook-retries",
                    "sha": _random_hex(40),
                    "repo": repo,
                },
                "base": {
                    "label": "webhooks-cc:main",
                    "ref": "main",
                    "sha": _random_hex(40),
                    "repo": repo,
                },
            },
            "repository": repo,
            "sender": _github_sender(),
        },
        "ping": {
            "zen": "Keep it logically awesome.",
            "hook_id": hook_id,
            "hook": {
                "type": "Repository",
                "id": hook_id,
                "name": "web",
                "active": True,
                "events": ["push", "pull_request"],
                "config": {
                    "content_type": "json",
                    "insecure_ssl": "0",
                    "url": "https://go.webhooks.cc/w/demo",
                },
            },
            "repository": repo,
            "sender": _github_sender(),
        },
    }
    return _Built(
        body=_payload(override, payloads.get(template)),
        content_type=_JSON,
        headers={
            "user-agent": "GitHub-Hookshot/8f03f6d",
            "x-github-hook-id": str(hook_id),
            "x-github-hook-installation-target-type": "repository",
            "x-github-hook-installation-target-id": str(repo["id"]),
        },
    )


def _shopify(template: str, now_iso: str, override: Any) -> _Built:
    def order(status: str, price: str, title: str, sku: str) -> dict[str, Any]:
        return {
            "id": _random_number(10),
            "admin_graphql_api_id": f"gid://shopify/Order/{_random_digits(10)}",
            "email": "customer@example.com",
            "created_at": now_iso,
            "updated_at": now_iso,
            "currency": "USD",
            "financial_status": status,
            "fulfillment_status": None,
            "total_price": price,
            "subtotal_price": price,
            "total_tax": "0.00",
            "line_items": [
                {
                    "id": _random_number(10),
                    "admin_graphql_api_id": f"gid://shopify/LineItem/{_random_digits(10)}",
                    "title": title,
                    "quantity": 1,
                    "sku": sku,
                    "price": price,
                }
            ],
        }

    payloads = {
        "orders/create": order("pending", "19.99", "Demo Item", "DEMO-001"),
        "orders/paid": order("paid", "49.00", "Webhook Pro Plan", "WHK-PRO"),
        "products/update": {
            "id": _random_number(10),
            "admin_graphql_api_id": f"gid://shopify/Product/{_random_digits(10)}",
            "title": "Webhook Tester Hoodie",
            "body_html": "<strong>Updated product details</strong>",
            "vendor": "webhooks.cc",
            "product_type": "Apparel",
            "handle": "webhook-tester-hoodie",
            "status": "active",
            "created_at": now_iso,
            "updated_at": now_iso,
            "variants": [
                {
                    "id": _random_number(10),
                    "product_id": _random_number(10),
                    "title": "Default Title",
                    "price": "39.00",
                    "sku": "WHK-HOODIE",
                    "position": 1,
                    "inventory_policy": "deny",
                    "fulfillment_service": "manual",
                    "inventory_management": "shopify",
                }
            ],
        },
        "app/uninstalled": {
            "id": _random_number(10),
            "name": "Demo Shop",
            "email": "owner@example.com",
            "domain": "demo-shop.myshopify.com",
            "myshopify_domain": "demo-shop.myshopify.com",
            "country_name": "United States",
            "currency": "USD",
            "plan_name": "basic",
            "created_at": now_iso,
            "updated_at": now_iso,
        },
    }
    return _Built(
        body=_payload(override, payloads.get(template)),
        content_type=_JSON,
        headers={
            "x-shopify-shop-domain": "demo-shop.myshopify.com",
            "x-shopify-api-version": "2026-10",
            "x-shopify-webhook-id": _random_uuid(),
            "x-shopify-event-id": _random_uuid(),
            "x-shopify-triggered-at": now_iso,
        },
    )


def _meta(template: str, now_sec: int, override: Any) -> _Built:
    # WhatsApp names a user by a business-scoped user id (BSUID) in `user_id`
    # and `from_user_id`; the phone number fields may be left out.
    bsuid = f"US.{_random_digits(20)}"
    payloads = {
        "whatsapp.messages": {
            "object": "whatsapp_business_account",
            "entry": [
                {
                    "id": _random_digits(15),
                    "changes": [
                        {
                            "field": "messages",
                            "value": {
                                "messaging_product": "whatsapp",
                                "metadata": {
                                    "display_phone_number": "15550100",
                                    "phone_number_id": _random_digits(15),
                                },
                                "contacts": [
                                    {
                                        "profile": {"name": "Ada"},
                                        "wa_id": "15551234567",
                                        "user_id": bsuid,
                                    }
                                ],
                                "messages": [
                                    {
                                        "from": "15551234567",
                                        "from_user_id": bsuid,
                                        "id": f"wamid.{_random_hex(20)}",
                                        "timestamp": str(now_sec),
                                        "type": "text",
                                        "text": {"body": "Hello from webhooks.cc"},
                                    }
                                ],
                            },
                        }
                    ],
                }
            ],
        },
        "page.messages": {
            "object": "page",
            "entry": [
                {
                    "id": _random_digits(15),
                    "time": now_sec,
                    "messaging": [
                        {
                            "sender": {"id": _random_digits(15)},
                            "recipient": {"id": _random_digits(15)},
                            "timestamp": now_sec * 1000,
                            "message": {"mid": f"m_{_random_hex(20)}", "text": "hi"},
                        }
                    ],
                }
            ],
        },
        "instagram.comments": {
            "object": "instagram",
            "entry": [
                {
                    "id": _random_digits(15),
                    "time": now_sec,
                    "changes": [
                        {
                            "field": "comments",
                            "value": {
                                "from": {"id": _random_digits(17), "username": "acme_fan"},
                                "media": {
                                    "id": _random_digits(17),
                                    "media_product_type": "FEED",
                                },
                                "id": _random_digits(17),
                                "text": "nice!",
                            },
                        }
                    ],
                }
            ],
        },
    }
    return _Built(
        body=_payload(override, payloads.get(template)),
        content_type=_JSON,
        headers={"user-agent": "facebookplatform/1.0 (+http://www.facebook.com/platform)"},
    )


def _lemonsqueezy(template: str, event: str, now_iso: str, override: Any) -> _Built:
    # A JSON:API resource: attributes, then relationships and links that point
    # back at the Lemon Squeezy API.
    api_base = "https://api.lemonsqueezy.com/v1"
    store_id = _random_number(5)

    def resource(kind: str, attributes: dict[str, Any], related: list[str]) -> dict[str, Any]:
        resource_id = _random_digits(6)
        return {
            "type": kind,
            "id": resource_id,
            "attributes": {"store_id": store_id, **attributes, "test_mode": True},
            "relationships": {
                name: {
                    "links": {
                        "related": f"{api_base}/{kind}/{resource_id}/{name}",
                        "self": f"{api_base}/{kind}/{resource_id}/relationships/{name}",
                    }
                }
                for name in related
            },
            "links": {"self": f"{api_base}/{kind}/{resource_id}"},
        }

    order_number = _random_number(5)
    data_by_template: dict[str, dict[str, Any]] = {
        "order_created": resource(
            "orders",
            {
                "order_number": order_number,
                "status": "paid",
                "total": 1999,
                "currency": "USD",
                "user_email": "customer@example.com",
                "product_name": "Pro Plan",
                "created_at": now_iso,
                "updated_at": now_iso,
            },
            ["store", "customer", "order-items", "subscriptions", "license-keys"],
        ),
        "subscription_created": resource(
            "subscriptions",
            {
                "order_id": _random_number(6),
                "status": "active",
                "product_name": "Pro Plan",
                "variant_name": "Monthly",
                "user_email": "customer@example.com",
                "created_at": now_iso,
                "updated_at": now_iso,
            },
            ["store", "customer", "order", "order-item", "product", "variant"],
        ),
        "subscription_payment_success": resource(
            "subscription-invoices",
            {
                "subscription_id": _random_number(6),
                "status": "paid",
                "total": 1999,
                "currency": "USD",
                "billing_reason": "renewal",
                "created_at": now_iso,
                "updated_at": now_iso,
            },
            ["store", "subscription", "customer"],
        ),
    }
    default = {
        "meta": {
            "test_mode": True,
            "event_name": event,
            "custom_data": {},
            "webhook_id": _random_uuid(),
        },
        "data": data_by_template.get(template, data_by_template["order_created"]),
    }
    return _Built(
        body=_payload(override, default),
        content_type=_JSON,
        headers={"user-agent": "Lemon Squeezy Webhooks", "x-event-name": event},
    )


def _coinbase(event: str, now_iso: str, override: Any) -> _Built:
    # The legacy Commerce (Charge API) envelope: delivery fields around an
    # `event` whose `data` is the charge.
    default = {
        "id": _random_number(6),
        "scheduled_for": now_iso,
        "attempt_number": 1,
        "event": {
            "id": _random_uuid(),
            "resource": "event",
            "type": event,
            "api_version": "2018-03-22",
            "created_at": now_iso,
            "data": {
                "id": _random_uuid(),
                "resource": "charge",
                "code": _random_hex(8).upper(),
                "name": "Order",
                "description": "webhooks.cc test charge",
                "hosted_url": "https://commerce.coinbase.com/charges/ACME",
                "created_at": now_iso,
                "expires_at": now_iso,
                "pricing_type": "fixed_price",
                "pricing": {"local": {"amount": "19.99", "currency": "USD"}},
                "metadata": {},
                "timeline": [{"time": now_iso, "status": "NEW"}],
            },
        },
    }
    return _Built(
        body=_payload(override, default),
        content_type=_JSON,
        headers={"user-agent": "weipay-webhooks"},
    )


def _razorpay(template: str, event: str, now_sec: int, override: Any) -> _Built:
    order_id = f"order_{_random_hex(14)}"
    failed = template == "payment.failed"
    payment_entity = {
        "id": f"pay_{_random_hex(14)}",
        "entity": "payment",
        "amount": 5000,
        "currency": "INR",
        "status": "failed" if failed else "captured",
        "order_id": order_id,
        "invoice_id": None,
        "international": False,
        "method": "card",
        "amount_refunded": 0,
        "refund_status": None,
        "captured": not failed,
        "description": "Acme order",
        "email": "customer@example.com",
        "contact": "+919876543210",
        "notes": [],
        "fee": None if failed else 118,
        "tax": None if failed else 18,
        "error_code": "BAD_REQUEST_ERROR" if failed else None,
        "error_description": (
            "Your payment could not be completed as the card was declined." if failed else None
        ),
        "error_source": "customer" if failed else None,
        "error_step": "payment_authorization" if failed else None,
        "error_reason": "card_declined" if failed else None,
        "created_at": now_sec,
    }
    payloads: dict[str, dict[str, Any]] = {
        "payment.captured": {
            "contains": ["payment"],
            "payload": {"payment": {"entity": payment_entity}},
        },
        "payment.failed": {
            "contains": ["payment"],
            "payload": {"payment": {"entity": payment_entity}},
        },
        "order.paid": {
            "contains": ["payment", "order"],
            "payload": {
                "payment": {"entity": payment_entity},
                "order": {
                    "entity": {
                        "id": order_id,
                        "entity": "order",
                        "amount": 5000,
                        "amount_paid": 5000,
                        "amount_due": 0,
                        "currency": "INR",
                        "receipt": f"receipt_{_random_digits(4)}",
                        "offer_id": None,
                        "status": "paid",
                        "attempts": 1,
                        "notes": [],
                        "created_at": now_sec,
                    }
                },
            },
        },
    }
    default = {
        "entity": "event",
        "account_id": f"acc_{_random_hex(14)}",
        "event": event,
        **payloads.get(template, {}),
        "created_at": now_sec,
    }
    return _Built(
        body=_payload(override, default),
        content_type=_JSON,
        headers={
            "user-agent": "Razorpay-Webhook/1.0",
            "x-razorpay-event-id": f"evt_{_random_hex(14)}",
        },
    )


def _cal(template: str, event: str, now_iso: str, override: Any) -> _Built:
    status_by_template = {
        "BOOKING_CREATED": "ACCEPTED",
        "BOOKING_CANCELLED": "CANCELLED",
        "BOOKING_RESCHEDULED": "ACCEPTED",
    }
    uid = _random_hex(16)
    default = {
        "triggerEvent": event,
        "createdAt": now_iso,
        "payload": {
            "bookingId": _random_number(6),
            "eventTypeId": _random_number(6),
            "type": "30min",
            "title": "30min between Ada and webhooks.cc",
            "startTime": now_iso,
            "endTime": now_iso,
            "organizer": {"email": "ada@example.com", "name": "Ada", "timeZone": "UTC"},
            "attendees": [{"email": "guest@example.com", "name": "Guest", "timeZone": "UTC"}],
            "responses": {
                "name": {"label": "your_name", "value": "Guest"},
                "email": {"label": "email_address", "value": "guest@example.com"},
            },
            "location": "integrations:daily",
            "metadata": {},
            "status": status_by_template.get(template, "ACCEPTED"),
            "uid": uid,
            "iCalUID": f"{uid}@Cal.com",
        },
    }
    return _Built(
        body=_payload(override, default),
        content_type=_JSON,
        headers={"user-agent": "Cal.com Webhook", "x-cal-webhook-version": "2021-10-20"},
    )


def _intercom(event: str, now_sec: int, override: Any) -> _Built:
    # The notified object follows the topic: a conversation for conversation.*
    # topics, a contact with role "user" for contact.user.* topics.
    item: dict[str, Any] = (
        {
            "type": "contact",
            "id": _random_hex(24),
            "workspace_id": _random_hex(8),
            "external_id": None,
            "role": "user",
            "email": "ada@example.com",
            "name": "Ada",
            "created_at": now_sec,
            "updated_at": now_sec,
        }
        if event.startswith("contact.")
        else {
            "type": "conversation",
            "id": _random_digits(10),
            "created_at": now_sec,
            "updated_at": now_sec,
            "state": "open",
            "open": True,
        }
    )
    default = {
        "type": "notification_event",
        "app_id": _random_hex(8),
        "data": {"type": "notification_event_data", "item": item},
        "links": {},
        "id": f"notif_{_random_uuid()}",
        "topic": event,
        "delivery_status": "pending",
        "delivery_attempts": 1,
        "delivered_at": 0,
        "first_sent_at": now_sec,
        "created_at": now_sec,
        "self": None,
    }
    return _Built(
        body=_payload(override, default),
        content_type=_JSON,
        headers={"user-agent": "Intercom-Webhook/1.1"},
    )


def _telegram(template: str, now_sec: int, override: Any) -> _Built:
    update_id = _random_number(9)
    from_user = {"id": 42, "is_bot": False, "first_name": "Ada", "username": "ada"}
    chat = {"id": 42, "type": "private", "first_name": "Ada", "username": "ada"}
    payloads = {
        "message": {
            "update_id": update_id,
            "message": {
                "message_id": 1,
                "from": from_user,
                "chat": chat,
                "date": now_sec,
                "text": "hi",
            },
        },
        "callback_query": {
            "update_id": update_id,
            "callback_query": {
                "id": _random_digits(12),
                "from": from_user,
                "chat_instance": _random_digits(18),
                "data": "button_1",
            },
        },
        "edited_message": {
            "update_id": update_id,
            "edited_message": {
                "message_id": 1,
                "from": from_user,
                "chat": chat,
                "date": now_sec,
                "edit_date": now_sec,
                "text": "edited",
            },
        },
    }
    return _Built(body=_payload(override, payloads.get(template)), content_type=_JSON, headers={})


def _square(template: str, now_iso: str, override: Any) -> _Built:
    # data.id is the id of the object the event is about.
    object_id = _random_hex(22)
    payloads = {
        "payment.created": {
            "merchant_id": _random_hex(13).upper(),
            "type": "payment.created",
            "event_id": _random_uuid(),
            "created_at": now_iso,
            "data": {
                "type": "payment",
                "id": object_id,
                "object": {
                    "payment": {
                        "id": object_id,
                        "amount_money": {"amount": 2000, "currency": "USD"},
                        "status": "APPROVED",
                    }
                },
            },
        },
        "payment.updated": {
            "merchant_id": _random_hex(13).upper(),
            "type": "payment.updated",
            "event_id": _random_uuid(),
            "created_at": now_iso,
            "data": {
                "type": "payment",
                "id": object_id,
                "object": {"payment": {"id": object_id, "status": "COMPLETED"}},
            },
        },
        "refund.created": {
            "merchant_id": _random_hex(13).upper(),
            "type": "refund.created",
            "event_id": _random_uuid(),
            "created_at": now_iso,
            "data": {
                "type": "refund",
                "id": object_id,
                "object": {
                    "refund": {
                        "id": object_id,
                        "amount_money": {"amount": 500, "currency": "USD"},
                        "status": "PENDING",
                    }
                },
            },
        },
    }
    return _Built(
        body=_payload(override, payloads.get(template)),
        content_type=_JSON,
        headers={
            "user-agent": "Square-Webhooks/1.0",
            "square-environment": "Sandbox",
            "square-initial-delivery-timestamp": now_iso,
        },
    )


def _hubspot(event: str, now_sec: int, override: Any) -> _Built:
    # HubSpot delivers an array of subscription notifications. Creation events
    # carry changeFlag "NEW"; property changes name the property and its value.
    notification: dict[str, Any] = {
        "eventId": _random_number(9),
        "subscriptionId": _random_number(6),
        "portalId": _random_number(8),
        "appId": _random_number(7),
        "occurredAt": now_sec * 1000,
        "subscriptionType": event,
        "attemptNumber": 0,
        "objectId": _random_number(9),
        "changeSource": "CRM",
    }
    if event.endswith(".propertyChange"):
        notification["propertyName"] = "lifecyclestage"
        notification["propertyValue"] = "customer"
    elif event.endswith(".creation"):
        notification["changeFlag"] = "NEW"
    return _Built(
        body=_payload(override, [notification]),
        content_type=_JSON,
        headers={"user-agent": "HubSpot-Webhooks/1.0"},
    )


def _mailgun(template: str, event: str, now_sec: int, override: Any) -> _Built:
    # Mailgun signs body fields rather than a header. The signature value here is
    # a placeholder; build_template_request recomputes it over `timestamp + token`
    # and patches the body before sending.
    timestamp = str(now_sec)
    token = _random_hex(50)
    domain = "mg.example.com"
    # event-data.timestamp is a float: seconds with a fraction.
    event_timestamp = now_sec + float(f"0.{_random_digits(5)}1")
    message_id = f"{_random_hex(20)}@{domain}"
    common: dict[str, Any] = {
        "id": _random_hex(22),
        "timestamp": event_timestamp,
        "log-level": "info",
        "event": event,
        "recipient": "user@example.com",
        "recipient-domain": "example.com",
        "envelope": {
            "transport": "smtp",
            "sender": f"postmaster@{domain}",
            "sending-ip": "192.0.2.10",
            "targets": "user@example.com",
        },
        "flags": {
            "is-routed": False,
            "is-authenticated": True,
            "is-system-test": False,
            "is-test-mode": False,
        },
        "message": {
            "headers": {
                "to": "user@example.com",
                "message-id": message_id,
                "from": f"Acme <hello@{domain}>",
                "subject": "Your Acme order",
            },
            "attachments": [],
            "size": 2048,
        },
        "tags": ["webhooks-cc-test"],
        "user-variables": {},
        "campaigns": [],
    }
    event_data_by_template: dict[str, dict[str, Any]] = {
        "delivered": {
            **common,
            "delivery-status": {
                "tls": True,
                "mx-host": "mx.example.com",
                "code": 250,
                "description": "",
                "attempt-no": 1,
                "message": "OK",
                "certificate-verified": True,
            },
        },
        "failed": {
            **common,
            "log-level": "error",
            "severity": "permanent",
            "reason": "bounce",
            "delivery-status": {
                "code": 550,
                "message": "5.1.1 The email account that you tried to reach does not exist.",
                "description": "",
                "attempt-no": 1,
            },
        },
        "opened": {
            **common,
            "ip": "192.0.2.44",
            "geolocation": {"country": "US", "region": "CA", "city": "San Francisco"},
            "client-info": {
                "client-type": "browser",
                "client-os": "OS X",
                "device-type": "desktop",
                "client-name": "Chrome",
                "user-agent": "Mozilla/5.0",
            },
        },
    }
    default = {
        "signature": {"timestamp": timestamp, "token": token, "signature": ""},
        "event-data": event_data_by_template.get(template, event_data_by_template["delivered"]),
    }
    return _Built(
        body=_payload(override, default),
        content_type=_JSON,
        headers={"user-agent": "Mailgun-Webhooks/1.0"},
    )


def _calendly(template: str, event: str, now_iso: str, override: Any) -> _Built:
    api = "https://api.calendly.com"
    event_uri = f"{api}/scheduled_events/{_random_uuid()}"
    tracking = {
        "utm_campaign": None,
        "utm_source": None,
        "utm_medium": None,
        "utm_content": None,
        "utm_term": None,
        "salesforce_uuid": None,
    }
    questions_and_answers = [
        {"question": "What would you like to discuss?", "answer": "Webhook testing", "position": 0}
    ]

    def invitee(canceled: bool) -> dict[str, Any]:
        invitee_id = _random_uuid()
        status = "canceled" if canceled else "active"
        out: dict[str, Any] = {
            "uri": f"{event_uri}/invitees/{invitee_id}",
            "email": "ada@example.com",
            "name": "Ada",
            "first_name": None,
            "last_name": None,
            "status": status,
            "timezone": "Europe/Copenhagen",
            "event": event_uri,
            "created_at": now_iso,
            "updated_at": now_iso,
            "cancel_url": f"https://calendly.com/cancellations/{invitee_id}",
            "reschedule_url": f"https://calendly.com/reschedulings/{invitee_id}",
            "rescheduled": False,
            "old_invitee": None,
            "new_invitee": None,
            "questions_and_answers": questions_and_answers,
            "tracking": tracking,
            "text_reminder_number": None,
            "scheduled_event": {
                "uri": event_uri,
                "name": "30 Minute Meeting",
                "status": status,
                "start_time": now_iso,
                "end_time": now_iso,
            },
        }
        if canceled:
            out["cancellation"] = {
                "canceled_by": "Ada",
                "reason": "Something came up",
                "canceler_type": "invitee",
                "created_at": now_iso,
            }
        return out

    payloads: dict[str, Any] = {
        "invitee.created": invitee(False),
        "invitee.canceled": invitee(True),
        "routing_form_submission.created": {
            "uri": f"{api}/routing_form_submissions/{_random_uuid()}",
            "routing_form": f"{api}/routing_forms/{_random_uuid()}",
            "submitter": f"{event_uri}/invitees/{_random_uuid()}",
            "submitter_type": "Invitee",
            "questions_and_answers": [
                {
                    "question_uuid": _random_uuid(),
                    "question": "What is your team size?",
                    "answer": "11-50",
                }
            ],
            "tracking": tracking,
            "result": {"type": "event_type", "value": f"{api}/event_types/{_random_uuid()}"},
            "created_at": now_iso,
            "updated_at": now_iso,
        },
    }
    default = {
        "created_at": now_iso,
        "created_by": f"{api}/users/{_random_hex(16).upper()}",
        "event": event,
        "payload": payloads.get(template, payloads["invitee.created"]),
    }
    return _Built(
        body=_payload(override, default),
        content_type=_JSON,
        headers={"user-agent": "Calendly-Webhooks/1.0"},
    )


def _mux(template: str, event: str, now_sec: int, now_iso: str, override: Any) -> _Built:
    # `object` names what the event is about and `data` is that object, so
    # data.id equals object.id. Upload events carry the direct upload.
    is_upload = template == "video.upload.asset_created"
    object_id = _random_hex(20)
    asset_id = _random_hex(20)

    def asset_data(status: str) -> dict[str, Any]:
        data: dict[str, Any] = {
            "id": object_id,
            "status": status,
            "playback_ids": [{"id": _random_hex(20), "policy": "public"}],
            "mp4_support": "none",
            "master_access": "none",
            "encoding_tier": "smart",
            "created_at": str(now_sec),
        }
        if status == "ready":
            data.update({"duration": 23.84, "aspect_ratio": "16:9", "max_stored_frame_rate": 29.97})
        return data

    default: dict[str, Any] = {
        "type": event,
        "object": {"type": "upload" if is_upload else "asset", "id": object_id},
        "id": _random_uuid(),
        "environment": {"name": "Production", "id": _random_hex(6)},
        "data": {
            "id": object_id,
            "status": "asset_created",
            "asset_id": asset_id,
            "timeout": 3600,
            "cors_origin": "*",
            "new_asset_settings": {"playback_policies": ["public"]},
        }
        if is_upload
        else asset_data("ready" if template == "video.asset.ready" else "preparing"),
        "created_at": now_iso,
        "attempts": [],
        "accessor_source": None,
        "accessor": None,
        "request_id": None,
    }
    return _Built(
        body=_payload(override, default),
        content_type=_JSON,
        headers={"user-agent": "Mux-Webhooks/1.0"},
    )


def _resend(template: str, event: str, now_iso: str, override: Any) -> _Built:
    # Resend events are { type, created_at, data } with no top-level id: the delivery
    # id travels in the svix-id header. Shapes follow Resend's webhook event docs.
    email = {
        "created_at": now_iso,
        "email_id": _random_uuid(),
        "message_id": f"<{_random_uuid()}@email.example.com>",
        "from": "Acme <onboarding@resend.dev>",
        "to": ["delivered@resend.dev"],
        "subject": "Sending this example",
        "tags": {"category": "confirm_email"},
    }
    data_by_template: dict[str, Any] = {
        "email.sent": email,
        "email.delivered": email,
        "email.bounced": {
            **email,
            "bounce": {
                "message": (
                    "The recipient's email address is on the suppression list because it has "
                    "a recent history of producing hard bounces."
                ),
                "subType": "Suppressed",
                "type": "Permanent",
            },
        },
        "email.clicked": {
            **email,
            "click": {
                "ipAddress": "122.115.53.11",
                "link": "https://resend.com",
                "timestamp": now_iso,
                "userAgent": (
                    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 "
                    "(KHTML, like Gecko) Version/16.1 Safari/605.1.15"
                ),
            },
        },
        "contact.created": {
            "id": _random_uuid(),
            "audience_id": _random_uuid(),
            "segment_ids": [],
            "created_at": now_iso,
            "updated_at": now_iso,
            "email": "ada@example.com",
            "first_name": None,
            "last_name": None,
            "unsubscribed": False,
        },
    }
    default = {"type": event, "created_at": now_iso, "data": data_by_template.get(template)}
    return _Built(
        body=_payload(override, default),
        content_type=_JSON,
        headers={"user-agent": "Svix-Webhooks/1.0"},
    )


def _workos(template: str, event: str, now_iso: str, override: Any) -> _Built:
    # WorkOS events are { event, id, data, created_at, context }. IDs are prefixed
    # ULIDs; uppercase hex is a subset of the ULID alphabet.
    def ulid() -> str:
        return f"01{_random_hex(24).upper()}"

    organization_id = f"org_{ulid()}"
    user_id = f"user_{ulid()}"
    user_agent = (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/94.0.4606.81 Safari/537.36"
    )
    data_by_template: dict[str, Any] = {
        "user.created": {
            "object": "user",
            "id": user_id,
            "email": "todd@example.com",
            "first_name": "Todd",
            "last_name": "Rundgren",
            "name": "Todd Rundgren",
            "email_verified": False,
            "profile_picture_url": None,
            "last_sign_in_at": None,
            "locale": "en-US",
            "external_id": None,
            "metadata": {},
            "created_at": now_iso,
            "updated_at": now_iso,
        },
        "dsync.user.created": {
            "id": f"directory_user_{ulid()}",
            "directory_id": f"directory_{ulid()}",
            "organization_id": organization_id,
            "idp_id": _random_digits(4),
            "email": "lela.block@example.com",
            "first_name": "Lela",
            "last_name": "Block",
            "name": "Lela Block",
            "state": "active",
            "created_at": now_iso,
            "updated_at": now_iso,
            "custom_attributes": {
                "department": "Engineering",
                "job_title": "Software Engineer",
                "username": "lela.block@example.com",
            },
            "role": {"slug": "member"},
            "roles": [{"slug": "member"}],
        },
        "connection.activated": {
            "object": "connection",
            "id": f"conn_{ulid()}",
            "organization_id": organization_id,
            "state": "active",
            "connection_type": "OktaSAML",
            "name": "Foo Corp's Connection",
            "created_at": now_iso,
            "updated_at": now_iso,
            "domains": [
                {
                    "id": f"org_domain_{ulid()}",
                    "object": "connection_domain",
                    "domain": "foo-corp.com",
                }
            ],
        },
        "session.created": {
            "object": "session",
            "id": f"session_{ulid()}",
            "user_id": user_id,
            "organization_id": organization_id,
            "ip_address": "192.0.2.1",
            "user_agent": user_agent,
            "created_at": now_iso,
            "updated_at": now_iso,
        },
        "organization.created": {
            "object": "organization",
            "id": organization_id,
            "name": "Foo Corp",
            "external_id": None,
            "domains": [
                {
                    "object": "organization_domain",
                    "id": f"org_domain_{ulid()}",
                    "organization_id": organization_id,
                    "domain": "foo-corp.com",
                    "state": "verified",
                    "verification_strategy": "manual",
                    "created_at": now_iso,
                    "updated_at": now_iso,
                }
            ],
            "metadata": {},
            "stripe_customer_id": None,
            "created_at": now_iso,
            "updated_at": now_iso,
        },
    }
    # Events from AuthKit (users and sessions) name the client in `context`.
    context = (
        {"client_id": f"client_{ulid()}"}
        if event.startswith("user.") or event.startswith("session.")
        else {}
    )
    default: dict[str, Any] = {
        "event": event,
        "id": f"event_{ulid()}",
        "data": data_by_template.get(template),
        "created_at": now_iso,
        "context": context,
    }
    return _Built(body=_payload(override, default), content_type=_JSON, headers={})


def _sentry(template: str, now_sec: int, now_iso: str, override: Any) -> _Built:
    # The body's resource (issue or error) and action must agree with the
    # sentry-hook-resource header and the selected template.
    org = "acme"
    project = {"id": _random_digits(7), "name": "acme-web", "slug": "acme-web"}
    issue_id = _random_digits(10)
    api_base = "https://sentry.io/api/0"
    issue_url = f"{api_base}/organizations/{org}/issues/{issue_id}/"
    issue_web_url = f"https://{org}.sentry.io/issues/{issue_id}/"

    def issue_data(status: str) -> dict[str, Any]:
        return {
            "issue": {
                "id": issue_id,
                "shortId": "ACME-WEB-1A",
                "title": "TypeError: undefined is not a function",
                "culprit": "app/main",
                "level": "error",
                "status": status,
                "url": issue_url,
                "web_url": issue_web_url,
                "project_url": f"https://{org}.sentry.io/issues/?project={project['id']}",
                "project": project,
                "firstSeen": now_iso,
                "lastSeen": now_iso,
            }
        }

    event_id = _random_hex(32)
    sentry_app = {"type": "application", "id": "sentry", "name": "Sentry"}
    payloads = {
        "issue.created": {
            "action": "created",
            "installation": {"uuid": _random_uuid()},
            "data": issue_data("unresolved"),
            "actor": sentry_app,
        },
        "issue.resolved": {
            "action": "resolved",
            "installation": {"uuid": _random_uuid()},
            "data": issue_data("resolved"),
            "actor": {"type": "user", "id": _random_digits(7), "name": "webhooks-cc-bot"},
        },
        "error.created": {
            "action": "created",
            "installation": {"uuid": _random_uuid()},
            "data": {
                "error": {
                    "event_id": event_id,
                    "issue_id": issue_id,
                    "project": int(project["id"]),
                    "title": "TypeError: undefined is not a function",
                    "level": "error",
                    "culprit": "app/main",
                    "url": f"{api_base}/projects/{org}/{project['slug']}/events/{event_id}/",
                    "web_url": f"{issue_web_url}events/{event_id}/",
                    "issue_url": f"{api_base}/issues/{issue_id}/",
                    "datetime": now_iso,
                }
            },
            "actor": sentry_app,
        },
    }
    return _Built(
        body=_payload(override, payloads.get(template, payloads["issue.created"])),
        content_type=_JSON,
        headers={
            "user-agent": "Sentry-Webhooks/1.0",
            "sentry-hook-timestamp": str(now_sec),
            "request-id": _random_uuid(),
        },
    )


def _bitbucket(template: str, now_iso: str, override: Any) -> _Built:
    # `repo:push` and `pullrequest:*` events have entirely different payload
    # shapes; emit the one matching the selected template so PR consumers get a
    # `pullrequest` object rather than a misleading `push.changes` body.
    full_name = "webhooks-cc/demo-repo"
    web = f"https://bitbucket.org/{full_name}"
    api = f"https://api.bitbucket.org/2.0/repositories/{full_name}"

    def braced() -> str:
        return f"{{{_random_uuid()}}}"

    repository = {
        "type": "repository",
        "name": "demo-repo",
        "full_name": full_name,
        "uuid": braced(),
        "is_private": True,
        "links": {"html": {"href": web}, "self": {"href": api}},
    }
    actor = {
        "type": "user",
        "display_name": "webhooks-cc-bot",
        "uuid": braced(),
        "account_id": _random_hex(24),
        "nickname": "webhooks-cc-bot",
        "links": {"html": {"href": "https://bitbucket.org/%7Bwebhooks-cc-bot%7D/"}},
    }

    def commit(commit_hash: str, message: str) -> dict[str, Any]:
        return {
            "type": "commit",
            "hash": commit_hash,
            "message": message,
            "date": now_iso,
            "author": {"type": "author", "raw": "webhooks-cc-bot <bot@webhooks.cc>", "user": actor},
            "links": {
                "html": {"href": f"{web}/commits/{commit_hash}"},
                "self": {"href": f"{api}/commit/{commit_hash}"},
            },
        }

    old_hash = _random_hex(40)
    new_hash = _random_hex(40)
    new_commit = commit(new_hash, "Update webhook integration tests\n")

    def pull_request(state: str) -> dict[str, Any]:
        return {
            "pullrequest": {
                "type": "pullrequest",
                "id": _random_number(4),
                "title": "Add tier-2 webhook providers",
                "state": state,
                "source": {"branch": {"name": "feature/tier-2"}},
                "destination": {"branch": {"name": "main"}},
                "author": actor,
                "created_on": now_iso,
                "updated_on": now_iso,
            },
            "repository": repository,
            "actor": actor,
        }

    payloads = {
        "repo:push": {
            "push": {
                "changes": [
                    {
                        "new": {
                            "type": "branch",
                            "name": "main",
                            "target": new_commit,
                            "links": {"html": {"href": f"{web}/branch/main"}},
                        },
                        "old": {
                            "type": "branch",
                            "name": "main",
                            "target": commit(old_hash, "Add webhook retries\n"),
                            "links": {"html": {"href": f"{web}/branch/main"}},
                        },
                        "links": {
                            "html": {"href": f"{web}/branches/compare/{new_hash}..{old_hash}"},
                            "diff": {"href": f"{api}/diff/{new_hash}..{old_hash}"},
                            "commits": {
                                "href": f"{api}/commits?include={new_hash}&exclude={old_hash}"
                            },
                        },
                        "created": False,
                        "closed": False,
                        "forced": False,
                        "truncated": False,
                        "commits": [new_commit],
                    }
                ]
            },
            "repository": repository,
            "actor": actor,
        },
        "pullrequest:created": pull_request("OPEN"),
        "pullrequest:fulfilled": pull_request("MERGED"),
    }
    return _Built(
        body=_payload(override, payloads.get(template, payloads["repo:push"])),
        content_type=_JSON,
        headers={
            "user-agent": "Bitbucket-Webhooks/2.0",
            "x-hook-uuid": _random_uuid(),
            "x-request-uuid": _random_uuid(),
            "x-attempt-number": "1",
        },
    )


def _docusign(template: str, event: str, now_iso: str, override: Any) -> _Built:
    # Connect JSON (SIM): the envelope's state is in data.envelopeSummary.
    status_by_template = {
        "envelope-completed": "completed",
        "envelope-declined": "declined",
        "recipient-completed": "sent",
    }
    account_id = _random_uuid()
    user_id = _random_uuid()
    envelope_id = _random_uuid()
    status = status_by_template.get(template, "completed")
    summary: dict[str, Any] = {
        "status": status,
        "emailSubject": "Please sign: Acme service agreement",
        "envelopeId": envelope_id,
        "sender": {
            "userName": "Acme Sales",
            "userId": user_id,
            "accountId": account_id,
            "email": "sales@example.com",
        },
        "sentDateTime": now_iso,
        "statusChangedDateTime": now_iso,
    }
    if status == "completed":
        summary["completedDateTime"] = now_iso
    if status == "declined":
        summary["declinedDateTime"] = now_iso
    data: dict[str, Any] = {"accountId": account_id, "userId": user_id, "envelopeId": envelope_id}
    if template == "recipient-completed":
        data["recipientId"] = "1"
    data["envelopeSummary"] = summary
    default = {
        "event": event,
        "apiVersion": "v2.1",
        "uri": f"/restapi/v2.1/accounts/{account_id}/envelopes/{envelope_id}",
        "retryCount": 0,
        "configurationId": _random_number(8),
        "generatedDateTime": now_iso,
        "data": data,
    }
    return _Built(
        body=_payload(override, default),
        content_type=_JSON,
        headers={"user-agent": "DocuSign Connect"},
    )


def _adyen(event: str, now_iso: str, override: Any) -> _Built:
    item = {
        "additionalData": {"hmacSignature": ""},
        "amount": {"value": 500 if event == "REFUND" else 1130, "currency": "EUR"},
        "pspReference": _random_digits(16),
        "originalReference": "" if event == "AUTHORISATION" else _random_digits(16),
        "eventCode": event,
        "eventDate": now_iso,
        "merchantAccountCode": "TestMerchant",
        "merchantReference": f"TestPayment-{_random_digits(13)}",
        "paymentMethod": "visa",
        "success": "true",
    }
    default = {"live": "false", "notificationItems": [{"NotificationRequestItem": item}]}
    return _Built(
        body=_payload(override, default),
        content_type=_JSON,
        headers={"user-agent": "Adyen-Webhooks/1.0"},
    )


def _paypal(template: str, event: str, now_iso: str, override: Any) -> _Built:
    resource_type_by_template = {
        "PAYMENT.CAPTURE.COMPLETED": "capture",
        "CHECKOUT.ORDER.APPROVED": "checkout-order",
        "BILLING.SUBSCRIPTION.CREATED": "subscription",
    }
    api = "https://api.sandbox.paypal.com"
    event_id = f"WH-{_random_hex(8).upper()}-{_random_hex(16).upper()}"
    order_id = _random_hex(17).upper()
    payer = {
        "name": {"given_name": "Ada", "surname": "Lovelace"},
        "email_address": "ada@example.com",
        "payer_id": _random_hex(13).upper(),
    }
    capture_id = _random_hex(17).upper()
    subscription_id = f"I-{_random_hex(12).upper()}"
    resources: dict[str, dict[str, Any]] = {
        "PAYMENT.CAPTURE.COMPLETED": {
            "id": capture_id,
            "amount": {"currency_code": "USD", "value": "10.00"},
            "final_capture": True,
            "status": "COMPLETED",
            "supplementary_data": {"related_ids": {"order_id": order_id}},
            "create_time": now_iso,
            "update_time": now_iso,
            "links": [
                {
                    "href": f"{api}/v2/payments/captures/{capture_id}",
                    "rel": "self",
                    "method": "GET",
                },
                {
                    "href": f"{api}/v2/payments/captures/{capture_id}/refund",
                    "rel": "refund",
                    "method": "POST",
                },
                {"href": f"{api}/v2/checkout/orders/{order_id}", "rel": "up", "method": "GET"},
            ],
        },
        "CHECKOUT.ORDER.APPROVED": {
            "id": order_id,
            "intent": "CAPTURE",
            "status": "APPROVED",
            "purchase_units": [
                {"reference_id": "default", "amount": {"currency_code": "USD", "value": "10.00"}}
            ],
            "payer": payer,
            "create_time": now_iso,
            "links": [
                {"href": f"{api}/v2/checkout/orders/{order_id}", "rel": "self", "method": "GET"},
                {
                    "href": f"{api}/v2/checkout/orders/{order_id}/capture",
                    "rel": "capture",
                    "method": "POST",
                },
            ],
        },
        "BILLING.SUBSCRIPTION.CREATED": {
            "id": subscription_id,
            "plan_id": f"P-{_random_hex(24).upper()}",
            "status": "APPROVAL_PENDING",
            "start_time": now_iso,
            "quantity": "1",
            "subscriber": {"name": payer["name"], "email_address": payer["email_address"]},
            "create_time": now_iso,
            "links": [
                {
                    "href": "https://www.sandbox.paypal.com/webapps/billing/subscriptions"
                    f"?ba_token=BA-{_random_hex(17).upper()}",
                    "rel": "approve",
                    "method": "GET",
                },
                {
                    "href": f"{api}/v1/billing/subscriptions/{subscription_id}",
                    "rel": "self",
                    "method": "GET",
                },
            ],
        },
    }
    default = {
        "id": event_id,
        "event_version": "1.0",
        "create_time": now_iso,
        "resource_type": resource_type_by_template.get(event, "resource"),
        "resource_version": "2.0",
        "event_type": event,
        "summary": f"Mock PayPal {event} event",
        "resource": resources.get(template, resources["PAYMENT.CAPTURE.COMPLETED"]),
        "links": [
            {
                "href": f"{api}/v1/notifications/webhooks-events/{event_id}",
                "rel": "self",
                "method": "GET",
            },
            {
                "href": f"{api}/v1/notifications/webhooks-events/{event_id}/resend",
                "rel": "resend",
                "method": "POST",
            },
        ],
    }
    return _Built(
        body=_payload(override, default),
        content_type=_JSON,
        headers={"user-agent": "PayPal/AUHD-214.0-56782998"},
    )


def _slack(template: str, now_sec: int, override: Any) -> _Built:
    user_agent = {"user-agent": "Slackbot 1.0 (+https://api.slack.com/robots)"}
    team_id = f"T{_random_hex(8).upper()}"
    event_callback = {
        "token": _random_hex(24),
        "team_id": team_id,
        "context_team_id": team_id,
        "context_enterprise_id": None,
        "api_app_id": f"A{_random_hex(8).upper()}",
        "event": {
            "type": "app_mention",
            "user": f"U{_random_hex(8).upper()}",
            "text": "hello from webhooks.cc",
            "ts": f"{now_sec}.000100",
            "channel": f"C{_random_hex(8).upper()}",
            "event_ts": f"{now_sec}.000100",
        },
        "type": "event_callback",
        "event_id": f"Ev{_random_hex(12).upper()}",
        "event_time": now_sec,
        # Slack replaced `authed_users` with `authorizations`: the installation
        # the event is delivered for.
        "authorizations": [
            {
                "enterprise_id": None,
                "team_id": team_id,
                "user_id": f"U{_random_hex(8).upper()}",
                "is_bot": True,
                "is_enterprise_install": False,
            }
        ],
        "is_ext_shared_channel": False,
        "event_context": f"4-{_random_hex(48)}",
    }
    verification = {
        "token": _random_hex(24),
        "challenge": _random_hex(16),
        "type": "url_verification",
    }
    slash_command = {
        "token": _random_hex(24),
        "team_id": f"T{_random_hex(8).upper()}",
        "team_domain": "webhooks-cc",
        "channel_id": f"C{_random_hex(8).upper()}",
        "channel_name": "general",
        "user_id": f"U{_random_hex(8).upper()}",
        "user_name": "webhooks-bot",
        "command": "/webhook-test",
        "text": "hello world",
        "response_url": "https://hooks.slack.com/commands/demo",
        "trigger_id": _random_hex(12),
    }

    if template == "slash_command":
        if override is None:
            body = _form_encode(slash_command)
        elif isinstance(override, str):
            body = override
        else:
            params = _as_string_record(override)
            if params is None:
                raise ValueError("Slack slash_command body override must be a string or an object")
            body = _form_encode(params)
        return _Built(body=body, content_type=_FORM, headers=user_agent)

    default = verification if template == "url_verification" else event_callback
    return _Built(body=_payload(override, default), content_type=_JSON, headers=user_agent)


def _paddle(template: str, now_iso: str, override: Any) -> _Built:
    product_id = f"pro_{_random_hex(26)}"
    price_id = f"pri_{_random_hex(26)}"

    def event(kind: str, data: dict[str, Any]) -> dict[str, Any]:
        return {
            "event_id": f"evt_{_random_hex(26)}",
            "event_type": kind,
            "occurred_at": now_iso,
            "notification_id": f"ntf_{_random_hex(26)}",
            "data": data,
        }

    payloads = {
        "transaction.completed": event(
            "transaction.completed",
            {
                "id": f"txn_{_random_hex(26)}",
                "status": "completed",
                "customer_id": f"ctm_{_random_hex(26)}",
                "subscription_id": None,
                "origin": "web",
                "collection_mode": "automatic",
                "currency_code": "USD",
                # Paddle has no top-level total: amounts are strings in the lowest
                # unit of the currency, under details.totals.
                "items": [
                    {
                        "price": {
                            "id": price_id,
                            "product_id": product_id,
                            "description": "Acme Pro, monthly",
                            "unit_price": {"amount": "4900", "currency_code": "USD"},
                            "billing_cycle": {"interval": "month", "frequency": 1},
                            "status": "active",
                        },
                        "quantity": 1,
                    }
                ],
                "details": {
                    "totals": {
                        "subtotal": "4900",
                        "discount": "0",
                        "tax": "0",
                        "total": "4900",
                        "credit": "0",
                        "credit_to_balance": "0",
                        "balance": "0",
                        "grand_total": "4900",
                        "grand_total_tax": "0",
                        "fee": "295",
                        "earnings": "4605",
                        "currency_code": "USD",
                    }
                },
                "created_at": now_iso,
                "updated_at": now_iso,
                "billed_at": now_iso,
            },
        ),
        "subscription.created": event(
            "subscription.created",
            {
                "id": f"sub_{_random_hex(26)}",
                "status": "active",
                "customer_id": f"ctm_{_random_hex(26)}",
                "currency_code": "USD",
                "next_billed_at": now_iso,
            },
        ),
        "subscription.updated": event(
            "subscription.updated",
            {
                "id": f"sub_{_random_hex(26)}",
                "status": "past_due",
                "customer_id": f"ctm_{_random_hex(26)}",
                "currency_code": "USD",
                "next_billed_at": now_iso,
            },
        ),
    }
    return _Built(
        body=_payload(override, payloads.get(template)),
        content_type=_JSON,
        headers={"user-agent": "Paddle/1.0"},
    )


def _linear(template: str, now_ms: int, now_iso: str, override: Any) -> _Built:
    # Linear's envelope: who acted, when, the entity's URL and the webhook that
    # delivered it. webhookTimestamp is Unix milliseconds, a number.
    issue_id = _random_uuid()
    issue_url = "https://linear.app/acme/issue/ENG-42/investigate-webhook-retry-regression"

    def envelope(kind: str, action: str, url: str) -> dict[str, Any]:
        return {
            "action": action,
            "actor": {"id": _random_uuid(), "name": "Ada Lovelace", "type": "user"},
            "createdAt": now_iso,
            "type": kind,
            "url": url,
            "organizationId": _random_uuid(),
            "webhookTimestamp": now_ms,
            "webhookId": _random_uuid(),
        }

    payloads = {
        "issue.create": {
            **envelope("Issue", "create", issue_url),
            "data": {
                "id": issue_id,
                "identifier": "ENG-42",
                "title": "Investigate webhook retry regression",
                "description": "Created from the webhooks.cc Linear template",
                "url": issue_url,
            },
        },
        "issue.update": {
            **envelope("Issue", "update", issue_url),
            "data": {
                "id": issue_id,
                "identifier": "ENG-42",
                "title": "Investigate webhook retry regression",
                "state": {"name": "In Progress"},
                "url": issue_url,
            },
            # The previous values of the fields that changed.
            "updatedFrom": {"updatedAt": now_iso, "stateId": _random_uuid()},
        },
        "comment.create": {
            **envelope("Comment", "create", f"{issue_url}#comment-{_random_hex(8)}"),
            "data": {
                "id": _random_uuid(),
                "body": "Looks good from the webhook sandbox.",
                "issue": {
                    "id": issue_id,
                    "identifier": "ENG-42",
                    "title": "Investigate webhook retry regression",
                },
                "user": {"id": _random_uuid(), "name": "webhooks.cc bot"},
            },
        },
    }
    return _Built(
        body=_payload(override, payloads.get(template)),
        content_type="application/json; charset=utf-8",
        headers={
            "user-agent": "Linear-Webhook",
            "linear-delivery": _random_uuid(),
            "linear-event": "Comment" if template.startswith("comment.") else "Issue",
            "linear-timestamp": str(now_ms),
        },
    )


def _clerk(template: str, now_sec: int, override: Any) -> _Built:
    user_id = f"user_{_random_hex(24)}"
    now_ms = now_sec * 1000

    def envelope(kind: str, data: dict[str, Any]) -> dict[str, Any]:
        # Every Clerk event names the instance and, when a request caused it, the
        # client's address and user agent.
        return {
            "data": data,
            "event_attributes": {
                "http_request": {
                    "client_ip": "192.0.2.1",
                    "user_agent": (
                        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                        "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
                    ),
                }
            },
            "instance_id": f"ins_{_random_hex(24)}",
            "object": "event",
            "timestamp": now_ms,
            "type": kind,
        }

    email_address = {
        "id": f"idn_{_random_hex(24)}",
        "object": "email_address",
        "email_address": "user@example.com",
        "verification": {"status": "verified", "strategy": "email_code"},
    }

    def user(last_name: str) -> dict[str, Any]:
        return {
            "id": user_id,
            "object": "user",
            "email_addresses": [email_address],
            "primary_email_address_id": email_address["id"],
            "first_name": "Jane",
            "last_name": last_name,
            "created_at": now_ms,
            "updated_at": now_ms,
        }

    payloads = {
        "user.created": envelope("user.created", user("Doe")),
        "user.updated": envelope("user.updated", user("Smith")),
        "user.deleted": envelope(
            "user.deleted", {"id": user_id, "object": "user", "deleted": True}
        ),
        "session.created": envelope(
            "session.created",
            {
                "id": f"sess_{_random_hex(24)}",
                "object": "session",
                "user_id": user_id,
                "client_id": f"client_{_random_hex(24)}",
                "status": "active",
                "created_at": now_ms,
                "updated_at": now_ms,
                "last_active_at": now_ms,
                "expire_at": (now_sec + 7 * 86400) * 1000,
                "abandon_at": (now_sec + 30 * 86400) * 1000,
            },
        ),
        "organization.created": envelope(
            "organization.created",
            {
                "id": f"org_{_random_hex(24)}",
                "object": "organization",
                "name": "Acme Inc",
                "slug": "acme-inc",
                "image_url": "https://img.clerk.com/acme",
                "has_image": False,
                "created_by": user_id,
                "max_allowed_memberships": 5,
                "admin_delete_enabled": True,
                "public_metadata": {},
                "private_metadata": {},
                "created_at": now_ms,
                "updated_at": now_ms,
            },
        ),
    }
    return _Built(
        body=_payload(override, payloads.get(template)),
        content_type=_JSON,
        headers={"user-agent": "Svix-Webhooks/1.0"},
    )


def _vercel(template: str, now_sec: int, override: Any) -> _Built:
    # Vercel's payloads carry ids for the team, user and project, links to the
    # dashboard, and the deployment's target, plan and regions.
    deployment_id = f"dpl_{_random_hex(20)}"
    project_id = f"prj_{_random_hex(20)}"
    team_id = f"team_{_random_hex(20)}"
    user_id = _random_hex(24)

    def deployment_payload(kind: str, **extra: Any) -> dict[str, Any]:
        return {
            "id": _random_uuid(),
            "type": kind,
            "createdAt": now_sec * 1000,
            "region": "iad1",
            "payload": {
                "team": {"id": team_id},
                "user": {"id": user_id},
                "deployment": {
                    "id": deployment_id,
                    "meta": {
                        "githubCommitRef": "main",
                        "githubCommitSha": _random_hex(40),
                        "githubCommitMessage": "Update webhook templates",
                    },
                    "url": f"acme-web-{_random_hex(8)}-acme.vercel.app",
                    "name": "acme-web",
                },
                "links": {
                    "deployment": f"https://vercel.com/acme/acme-web/{deployment_id[4:]}",
                    "project": "https://vercel.com/acme/acme-web",
                },
                "target": "production",
                "project": {"id": project_id},
                "plan": "pro",
                "regions": ["iad1"],
                **extra,
            },
        }

    payloads = {
        "deployment.created": deployment_payload(
            "deployment.created", alias=["acme-web.vercel.app"]
        ),
        "deployment.succeeded": deployment_payload("deployment.succeeded"),
        "deployment.error": deployment_payload("deployment.error"),
    }
    return _Built(
        body=_payload(override, payloads.get(template)),
        content_type=_JSON,
        headers={"user-agent": "Vercel/1.0"},
    )


def _gitlab(template: str, now_iso: str, override: Any) -> _Built:
    project_id = _random_number(7)
    user_id = _random_number(5)
    web = "https://gitlab.com/webhooks-cc/demo-repo"
    ssh = "git@gitlab.com:webhooks-cc/demo-repo.git"
    project = {
        "id": project_id,
        "name": "demo-repo",
        "description": "",
        "web_url": web,
        "avatar_url": None,
        "git_ssh_url": ssh,
        "git_http_url": f"{web}.git",
        "namespace": "webhooks-cc",
        "visibility_level": 0,
        "path_with_namespace": "webhooks-cc/demo-repo",
        "default_branch": "main",
        "homepage": web,
        "url": ssh,
        "ssh_url": ssh,
        "http_url": f"{web}.git",
    }
    before = _random_hex(40)
    after = _random_hex(40)
    user = {
        "id": user_id,
        "name": "webhooks-cc-bot",
        "username": "webhooks-cc-bot",
        "avatar_url": "https://gitlab.com/uploads/-/system/user/avatar/1/avatar.png",
        "email": "[REDACTED]",
    }
    payloads = {
        "push": {
            "object_kind": "push",
            "event_name": "push",
            "before": before,
            "after": after,
            "ref": "refs/heads/main",
            "ref_protected": True,
            "checkout_sha": after,
            "message": None,
            "user_id": user_id,
            "user_name": "webhooks-cc-bot",
            "user_username": "webhooks-cc-bot",
            "user_email": "bot@webhooks.cc",
            "user_avatar": user["avatar_url"],
            "project_id": project_id,
            "project": project,
            "commits": [
                {
                    "id": after,
                    "message": "Update webhook integration tests\n",
                    "title": "Update webhook integration tests",
                    "timestamp": now_iso,
                    "url": f"{web}/-/commit/{after}",
                    "author": {"name": "webhooks-cc-bot", "email": "bot@webhooks.cc"},
                    "added": [],
                    "modified": ["src/webhooks.ts"],
                    "removed": [],
                }
            ],
            "total_commits_count": 1,
            "push_options": {},
            "repository": {
                "name": "demo-repo",
                "url": project["url"],
                "description": "",
                "homepage": web,
                "git_http_url": project["git_http_url"],
                "git_ssh_url": project["git_ssh_url"],
                "visibility_level": 0,
            },
        },
        "merge_request": {
            "object_kind": "merge_request",
            "event_type": "merge_request",
            "user": user,
            "project": project,
            "object_attributes": {
                "id": _random_number(7),
                "iid": 42,
                "title": "Add webhook retry logic",
                "description": "This MR improves retry handling for inbound webhooks.",
                "state": "opened",
                "action": "open",
                "source_branch": "feature/webhook-retries",
                "target_branch": "main",
                "author_id": user_id,
                "created_at": now_iso,
                "updated_at": now_iso,
                "url": f"{web}/-/merge_requests/42",
            },
            "labels": [],
            "changes": {},
            "repository": {
                "name": "demo-repo",
                "url": project["url"],
                "description": "",
                "homepage": web,
            },
            "assignees": [user],
            "reviewers": [],
        },
    }
    return _Built(
        body=_payload(override, payloads.get(template)),
        content_type=_JSON,
        headers={
            "x-gitlab-event": "Merge Request Hook" if template == "merge_request" else "Push Hook",
            "x-gitlab-instance": "https://gitlab.com",
            "x-gitlab-webhook-uuid": _random_uuid(),
            "x-gitlab-event-uuid": _random_uuid(),
            "user-agent": "GitLab/19.6.0",
        },
    )


def _typeform(template: str, event: str, now_iso: str, override: Any) -> _Built:
    form_id = _random_hex(6).upper()
    token = _random_hex(32)
    event_type = "form_response" if template == "payment" else event
    # Fields a completed response carries beside its answers.
    completed = {
        "response_url": (
            f"https://admin.typeform.com/form/{form_id}/results?responseId={token}#responses"
        ),
        "calculated": {"score": 0},
        "variables": [{"key": "score", "type": "number", "number": 0}],
    }
    ending = {"id": _random_hex(12), "ref": _random_uuid()}

    def field(field_id: str, ref: str, kind: str) -> dict[str, Any]:
        return {"id": field_id, "ref": ref, "type": kind}

    payloads = {
        "form_response": {
            "event_id": _random_uuid(),
            "event_type": event_type,
            "form_response": {
                "form_id": form_id,
                "token": token,
                **completed,
                "landed_at": now_iso,
                "submitted_at": now_iso,
                "hidden": {"source": "webhooks-cc"},
                "definition": {
                    "id": form_id,
                    "title": "Webhook test form",
                    "fields": [
                        {
                            **field("field_name", "name", "short_text"),
                            "title": "What is your name?",
                        },
                        {**field("field_email", "email", "email"), "title": "What is your email?"},
                    ],
                },
                "answers": [
                    {
                        "type": "text",
                        "text": "Ada Lovelace",
                        "field": field("field_name", "name", "short_text"),
                    },
                    {
                        "type": "email",
                        "email": "ada@example.com",
                        "field": field("field_email", "email", "email"),
                    },
                ],
                "ending": ending,
            },
        },
        "form_response_partial": {
            "event_id": _random_uuid(),
            "event_type": event_type,
            "form_response": {
                "form_id": form_id,
                "token": token,
                "landed_at": now_iso,
                "submitted_at": None,
                "definition": {
                    "id": form_id,
                    "title": "Webhook test form",
                    "fields": [
                        {**field("field_email", "email", "email"), "title": "What is your email?"}
                    ],
                },
                "answers": [
                    {
                        "type": "email",
                        "email": "partial@example.com",
                        "field": field("field_email", "email", "email"),
                    }
                ],
            },
        },
        "payment": {
            "event_id": _random_uuid(),
            "event_type": event_type,
            "form_response": {
                "form_id": form_id,
                "token": token,
                **completed,
                "landed_at": now_iso,
                "submitted_at": now_iso,
                "definition": {
                    "id": form_id,
                    "title": "Order form",
                    "fields": [
                        {**field("field_payment", "payment", "payment"), "title": "Payment"}
                    ],
                },
                "answers": [
                    {
                        "type": "payment",
                        "payment": {
                            "amount": "1999",
                            "last4": "4242",
                            "name": "Ada Lovelace",
                            "success": True,
                        },
                        "field": field("field_payment", "payment", "payment"),
                    }
                ],
                "ending": ending,
            },
        },
    }
    return _Built(
        body=_payload(override, payloads.get(template)),
        content_type=_JSON,
        headers={"user-agent": "Typeform Webhooks"},
    )


def _twilio(template: str, override: Any) -> _Built:
    headers = {"user-agent": "TwilioProxy/1.1"}
    if override is not None:
        if isinstance(override, str):
            return _Built(
                body=override,
                content_type=_FORM,
                headers=headers,
                twilio_params=_form_decode(override),
            )
        params = _as_string_record(override)
        if params is None:
            raise ValueError("Twilio template body override must be a string or an object")
    else:
        params = _default_twilio_params(template)
    return _Built(
        body=_form_encode(params),
        content_type=_FORM,
        headers=headers,
        twilio_params=list(params.items()),
    )


def _default_twilio_params(template: str) -> dict[str, str]:
    if template == "messaging.status_callback":
        return {
            "AccountSid": _random_sid("AC"),
            "ApiVersion": "2010-04-01",
            "MessageSid": _random_sid("SM"),
            "SmsSid": _random_sid("SM"),
            "MessageStatus": "delivered",
            "SmsStatus": "delivered",
            "To": "+14155559876",
            "From": "+14155550123",
            "ErrorCode": "",
        }
    if template == "voice.incoming_call":
        return {
            "AccountSid": _random_sid("AC"),
            "ApiVersion": "2010-04-01",
            "CallSid": _random_sid("CA"),
            "CallStatus": "ringing",
            "Direction": "inbound",
            "From": "+14155550123",
            "To": "+14155559876",
            "CallerCity": "SAN FRANCISCO",
            "CallerState": "CA",
            "CallerCountry": "US",
            "CallerZip": "94105",
            "CalledCity": "",
            "CalledState": "",
            "CalledCountry": "US",
            "CalledZip": "",
        }
    return {
        "AccountSid": _random_sid("AC"),
        "ApiVersion": "2010-04-01",
        "MessageSid": _random_sid("SM"),
        "SmsSid": _random_sid("SM"),
        "SmsMessageSid": _random_sid("SM"),
        "From": "+14155550123",
        "To": "+14155559876",
        "Body": "Hello from webhooks.cc",
        "NumMedia": "0",
        "NumSegments": "1",
        "MessageStatus": "received",
        "SmsStatus": "received",
        "FromCity": "SAN FRANCISCO",
        "FromState": "CA",
        "FromCountry": "US",
        "FromZip": "94105",
        "ToCity": "",
        "ToState": "",
        "ToCountry": "US",
        "ToZip": "",
    }


def _build_payload(provider: str, template: str, event: str, now_ms: int, override: Any) -> _Built:
    now_sec = now_ms // 1000
    now_iso = _iso(now_ms)
    if provider == "stripe":
        return _stripe(template, event, now_sec, now_iso, override)
    if provider == "github":
        return _github(template, now_iso, override)
    if provider == "shopify":
        return _shopify(template, now_iso, override)
    if provider == "meta":
        return _meta(template, now_sec, override)
    if provider == "lemonsqueezy":
        return _lemonsqueezy(template, event, now_iso, override)
    if provider == "coinbase-commerce":
        return _coinbase(event, now_iso, override)
    if provider == "razorpay":
        return _razorpay(template, event, now_sec, override)
    if provider == "cal":
        return _cal(template, event, now_iso, override)
    if provider == "intercom":
        return _intercom(event, now_sec, override)
    if provider == "telegram":
        return _telegram(template, now_sec, override)
    if provider == "square":
        return _square(template, now_iso, override)
    if provider == "hubspot":
        return _hubspot(event, now_sec, override)
    if provider == "mailgun":
        return _mailgun(template, event, now_sec, override)
    if provider == "calendly":
        return _calendly(template, event, now_iso, override)
    if provider == "mux":
        return _mux(template, event, now_sec, now_iso, override)
    if provider == "resend":
        return _resend(template, event, now_iso, override)
    if provider == "workos":
        return _workos(template, event, now_iso, override)
    if provider == "sentry":
        return _sentry(template, now_sec, now_iso, override)
    if provider == "bitbucket":
        return _bitbucket(template, now_iso, override)
    if provider == "docusign":
        return _docusign(template, event, now_iso, override)
    if provider == "adyen":
        return _adyen(event, now_iso, override)
    if provider == "paypal":
        return _paypal(template, event, now_iso, override)
    if provider == "slack":
        return _slack(template, now_sec, override)
    if provider == "paddle":
        return _paddle(template, now_iso, override)
    if provider == "linear":
        return _linear(template, now_ms, now_iso, override)
    if provider == "clerk":
        return _clerk(template, now_sec, override)
    if provider == "vercel":
        return _vercel(template, now_sec, override)
    if provider == "gitlab":
        return _gitlab(template, now_iso, override)
    if provider == "typeform":
        return _typeform(template, event, now_iso, override)
    if provider == "twilio":
        return _twilio(template, override)
    raise ValueError(f"Unsupported provider: {provider}")


# --- Signing ----------------------------------------------------------------------------


def _hmac(algorithm: str, secret: str, payload: str) -> bytes:
    return hmac_digest("sha1" if algorithm == "sha1" else "sha256", secret, payload)


def _template_headers(provider: str, template: str) -> dict[str, str]:
    return {
        "x-webhooks-cc-template-provider": provider,
        "x-webhooks-cc-template-template": template,
        "x-webhooks-cc-template-event": template,
    }


def _sign_mailgun(body: str, secret: str, timestamp: float | None) -> str:
    """Sign the body's ``timestamp + token`` and write the signature object back into it."""
    parsed = _parse_json(body)
    if not isinstance(parsed, (dict, list)):
        raise ValueError("Mailgun template body must be a JSON object")
    signature = parsed.get("signature") if isinstance(parsed, dict) else None
    signed_timestamp = signature.get("timestamp") if isinstance(signature, dict) else None
    if signed_timestamp is None:
        signed_timestamp = js_string(timestamp if timestamp is not None else _now_seconds())
    token = signature.get("token") if isinstance(signature, dict) else None
    if token is None:
        token = _random_hex(50)
    digest = to_hex(_hmac("sha256", secret, f"{_js_str(signed_timestamp)}{_js_str(token)}"))
    if isinstance(parsed, dict):
        # An array keeps its items: JSON.stringify drops a property set on an array.
        parsed["signature"] = {"timestamp": signed_timestamp, "token": token, "signature": digest}
    return js_json(parsed)


def _spread(value: Any) -> dict[str, Any]:
    """``{...value}`` for the values JSON can hold."""
    if isinstance(value, Mapping):
        return dict(value)
    if isinstance(value, (list, str)):
        return {str(index): item for index, item in enumerate(value)}
    return {}


def _sign_adyen(body: str, secret: str) -> str:
    """Sign every notification item in the body; each must carry its own signature."""
    parsed = _parse_json(body)
    if parsed is None:
        raise ValueError("Adyen template body must be a JSON object")
    items = parsed.get("notificationItems") if isinstance(parsed, dict) else None
    if items is None or isinstance(items, str):
        return body
    if not isinstance(items, list):
        raise ValueError("Adyen notificationItems must be an array")
    signed_any = False
    for wrapper in items:
        item = wrapper.get("NotificationRequestItem") if isinstance(wrapper, dict) else None
        if isinstance(item, list):
            # JSON.stringify drops the property TS sets on an array; the key is still checked.
            adyen_hmac({}, secret)
            signed_any = True
            continue
        if not isinstance(item, dict):
            continue
        signature = adyen_hmac(item, secret)
        item["additionalData"] = {**_spread(item.get("additionalData")), "hmacSignature": signature}
        signed_any = True
    return js_json(parsed) if signed_any else body


def _snowflake() -> str:
    """A Discord snowflake: a 64-bit id written as a decimal string."""
    return f"1{_random_digits(18)}"


def _discord_payloads(timestamp_sec: float) -> dict[str, Any]:
    """Discord template bodies.

    Interactions follow the Interaction object (ids are decimal strings);
    ``application_authorized`` is a Webhook Event, which wraps the event in
    ``{version, application_id, type: 1, event}``.
    """
    application_id = _snowflake()
    guild_id = _snowflake()
    channel_id = _snowflake()
    iso = _iso(math.trunc(timestamp_sec * 1000))
    user = {
        "id": _snowflake(),
        "username": "ada",
        "global_name": "Ada",
        "avatar": None,
        "discriminator": "0",
        "public_flags": 0,
    }
    member: dict[str, Any] = {
        "user": user,
        "roles": [],
        "nick": None,
        "avatar": None,
        "joined_at": iso,
        "premium_since": None,
        "deaf": False,
        "mute": False,
        "flags": 0,
        "pending": False,
        "permissions": "2248473465835073",
    }

    def guild_interaction(kind: int) -> dict[str, Any]:
        # What every interaction from a server carries beside its own data.
        return {
            "id": _snowflake(),
            "application_id": application_id,
            "type": kind,
            "guild": {"id": guild_id, "locale": "en-US", "features": []},
            "guild_id": guild_id,
            "guild_locale": "en-US",
            "channel_id": channel_id,
            "member": member,
            "token": _random_hex(40),
            "version": 1,
            "app_permissions": "2248473465835073",
            "locale": "en-US",
            "entitlements": [],
            "authorizing_integration_owners": {"0": guild_id},
            "context": 0,
            "attachment_size_limit": 10485760,
        }

    return {
        "interaction_create": {
            **guild_interaction(2),
            "data": {"id": _snowflake(), "name": "webhook-test", "type": 1, "guild_id": guild_id},
        },
        "message_component": {
            **guild_interaction(3),
            "data": {"custom_id": "click_me", "component_type": 2},
            "message": {
                "id": _snowflake(),
                "channel_id": channel_id,
                "type": 0,
                "content": "Click the button to test the webhook.",
                "author": {
                    "id": application_id,
                    "username": "Acme Bot",
                    "global_name": None,
                    "avatar": None,
                    "discriminator": "0",
                    "public_flags": 0,
                    "bot": True,
                },
                "components": [
                    {
                        "type": 1,
                        "components": [
                            {"type": 2, "style": 1, "label": "Click me", "custom_id": "click_me"}
                        ],
                    }
                ],
                "timestamp": iso,
                "edited_timestamp": None,
                "flags": 0,
            },
        },
        "ping": {
            "id": _snowflake(),
            "application_id": application_id,
            "type": 1,
            "token": _random_hex(40),
            "version": 1,
        },
        "application_authorized": {
            "version": 1,
            "application_id": application_id,
            "type": 1,
            "event": {
                "type": "APPLICATION_AUTHORIZED",
                "timestamp": iso,
                "data": {
                    "integration_type": 0,
                    "scopes": ["applications.commands", "bot"],
                    "user": user,
                    "guild": {
                        "id": guild_id,
                        "name": "Acme",
                        "icon": None,
                        "owner_id": user["id"],
                        "features": [],
                    },
                },
            },
        },
    }


def _paypal_time(timestamp: float | None) -> str:
    if timestamp:
        return _iso(math.trunc(timestamp * 1000))
    return _iso(_now_ms())


def build_template_request(
    url: str,
    *,
    provider: str,
    secret: str | None = None,
    template: str | None = None,
    event: str | None = None,
    body: Any = None,
    method: str | None = None,
    headers: Mapping[str, str] | None = None,
    timestamp: int | None = None,
    message_id: str | None = None,
) -> BuiltRequest:
    """Build a webhook request the way ``provider`` sends it, signed with ``secret``.

    ``body`` is sent as is when it is a string (or UTF-8 bytes) and as JSON
    otherwise; without it the template's sample payload is used. ``timestamp`` (Unix seconds) and
    ``message_id`` (Standard Webhooks, Clerk, Resend) make signatures
    repeatable in tests. ``headers`` are added last and override the built ones.

    Raises ``ValueError`` for an unknown provider or template, or a missing
    secret for a provider that signs with one.
    """
    if provider not in TEMPLATE_METADATA:
        raise ValueError(f"Unsupported provider: {provider}")
    if isinstance(body, (bytes, bytearray, memoryview)):
        # Providers sign text; bytes are taken as the UTF-8 text they hold.
        try:
            body = bytes(body).decode("utf-8")
        except UnicodeDecodeError as error:
            raise ValueError("A signed body given as bytes must be UTF-8 text") from error
    extra = dict(headers or {})
    resolved_method = (method if method is not None else "POST").upper()

    def require_secret() -> str:
        if not secret:
            raise ValueError(f'Provider "{provider}" templates require a non-empty secret')
        return secret

    def seconds() -> float:
        return timestamp if timestamp is not None else _now_seconds()

    if provider == "standard-webhooks":
        payload = json_body({} if body is None else body)
        msg_id = message_id
        if msg_id is None:
            msg_id = f"msg_{event}_{_random_hex(8)}" if event else f"msg_{_random_hex(16)}"
        ts = js_string(seconds())
        key = decode_standard_webhook_secret(require_secret())
        signature = to_base64(hmac_digest("sha256", key, f"{msg_id}.{ts}.{payload}"))
        return BuiltRequest(
            method=resolved_method,
            url=url,
            headers={
                "content-type": _JSON,
                "webhook-id": msg_id,
                "webhook-timestamp": ts,
                "webhook-signature": f"v1,{signature}",
                **extra,
            },
            body=payload,
        )

    if provider == "sendgrid":
        resolved_template = _ensure_template(provider, template)
        now_sec = _now_seconds()

        def sendgrid_event(email: str, kind: str, **fields: Any) -> list[dict[str, Any]]:
            return [
                {
                    "sg_event_id": _random_hex(22),
                    "sg_message_id": f"{_random_hex(20)}.{_random_digits(4)}",
                    "email": email,
                    "timestamp": now_sec,
                    "event": kind,
                    **fields,
                }
            ]

        sendgrid_payloads = {
            "delivered": sendgrid_event(
                "recipient@example.com",
                "delivered",
                **{"smtp-id": f"<{_random_hex(20)}@example.com>"},
                ip="168.1.1.1",
                response="250 OK",
                category=["webhooks-cc-test"],
            ),
            "open": sendgrid_event(
                "recipient@example.com",
                "open",
                sg_machine_open=False,
                ip="72.14.199.28",
                useragent="Mozilla/5.0",
                category=["webhooks-cc-test"],
            ),
            "bounce": sendgrid_event(
                "bounced@example.com",
                "bounce",
                **{"smtp-id": f"<{_random_hex(20)}@example.com>"},
                type="bounce",
                bounce_classification="Invalid Address",
                status="5.1.1",
                reason="550 5.1.1 The email account does not exist.",
                ip="168.1.1.1",
                category=["webhooks-cc-test"],
            ),
            "spam_report": sendgrid_event(
                "complainant@example.com",
                "spamreport",
                **{"smtp-id": f"<{_random_hex(20)}@example.com>"},
                category=["webhooks-cc-test"],
            ),
        }
        return BuiltRequest(
            method=resolved_method,
            url=url,
            headers={
                "content-type": _JSON,
                "user-agent": "SendGrid/1.0",
                **_template_headers(provider, resolved_template),
                **extra,
            },
            body=_payload(body, sendgrid_payloads[resolved_template]),
        )

    if provider == "discord":
        resolved_template = _ensure_template(provider, template)
        ts = js_string(seconds())
        discord_payloads = _discord_payloads(seconds())
        return BuiltRequest(
            method=resolved_method,
            url=url,
            headers={
                "content-type": _JSON,
                "x-signature-timestamp": ts,
                **_template_headers(provider, resolved_template),
                **extra,
            },
            body=_payload(body, discord_payloads[resolved_template]),
        )

    if provider == "plaid":
        # Real Plaid verification fetches Plaid's JWK with API credentials, so
        # generated payloads carry a JWT-shaped placeholder and are not signed.
        resolved_template = _ensure_template(provider, template)
        plaid_payloads = {
            # Shapes follow the examples in Plaid's webhook reference.
            "TRANSACTIONS": {
                "webhook_type": "TRANSACTIONS",
                "webhook_code": "SYNC_UPDATES_AVAILABLE",
                "item_id": _random_plaid_id(),
                "user_id": f"usr_{_random_plaid_id()[:14]}",
                "initial_update_complete": True,
                "historical_update_complete": False,
                "environment": "sandbox",
            },
            "ITEM": {
                "webhook_type": "ITEM",
                "webhook_code": "ERROR",
                "item_id": _random_plaid_id(),
                "user_id": f"usr_{_random_plaid_id()[:14]}",
                "error": {
                    "error_type": "ITEM_ERROR",
                    "error_code": "ITEM_LOGIN_REQUIRED",
                    "error_code_reason": None,
                    "error_message": (
                        "the login details of this item have changed (credentials, MFA, or "
                        "required user action) and a user login is required to update this "
                        "information. use Link's update mode to restore the item to a good state"
                    ),
                    "display_message": (
                        "The given credentials are no longer valid. "
                        "Please update the credentials to continue."
                    ),
                    "request_id": _random_plaid_id()[:15],
                    "causes": [],
                    "status": 400,
                    "documentation_url": "https://plaid.com/docs/errors/item/#item_login_required",
                    "suggested_action": None,
                },
                "environment": "sandbox",
            },
            "AUTH": {
                "webhook_type": "AUTH",
                "webhook_code": "AUTOMATICALLY_VERIFIED",
                "item_id": _random_plaid_id(),
                "account_id": _random_plaid_id(),
                "environment": "sandbox",
                "error": None,
            },
        }
        payload = _payload(body, plaid_payloads[resolved_template])
        jwt_header = to_base64url(
            utf8(js_json({"alg": "ES256", "kid": f"mock-{_random_hex(8)}", "typ": "JWT"}))
        )
        jwt_payload = to_base64url(
            utf8(js_json({"iat": seconds(), "request_body_sha256": "mock-template-not-verifiable"}))
        )
        return BuiltRequest(
            method=resolved_method,
            url=url,
            headers={
                "content-type": _JSON,
                "plaid-verification": f"{jwt_header}.{jwt_payload}.mock-signature",
                **_template_headers(provider, resolved_template),
                **extra,
            },
            body=payload,
        )

    # PayPal's placeholder signature takes no secret.
    signing_secret = "" if provider == "paypal" else require_secret()
    resolved_template = _ensure_template(provider, template)
    resolved_event = event if event is not None else _default_event(provider, resolved_template)
    built = _build_payload(provider, resolved_template, resolved_event, _now_ms(), body)

    out: dict[str, str] = {
        "content-type": built.content_type,
        "x-webhooks-cc-template-provider": provider,
        "x-webhooks-cc-template-template": resolved_template,
        "x-webhooks-cc-template-event": resolved_event,
        **built.headers,
    }

    if provider == "stripe":
        ts = js_string(seconds())
        digest = to_hex(_hmac("sha256", signing_secret, f"{ts}.{built.body}"))
        out["stripe-signature"] = f"t={ts},v1={digest}"

    if provider == "github":
        out["x-github-event"] = resolved_event
        out["x-github-delivery"] = _random_uuid()
        out["x-hub-signature-256"] = f"sha256={to_hex(_hmac('sha256', signing_secret, built.body))}"
        # GitHub still sends the legacy SHA-1 signature beside the SHA-256 one.
        out["x-hub-signature"] = f"sha1={to_hex(_hmac('sha1', signing_secret, built.body))}"

    if provider == "shopify":
        out["x-shopify-topic"] = resolved_event
        out["x-shopify-hmac-sha256"] = to_base64(_hmac("sha256", signing_secret, built.body))

    if provider == "twilio":
        signed = (
            build_twilio_signature_payload(url, built.twilio_params)
            if built.twilio_params is not None
            else f"{url}{built.body}"
        )
        out["x-twilio-signature"] = to_base64(_hmac("sha1", signing_secret, signed))

    if provider == "slack":
        ts = js_string(seconds())
        digest = to_hex(_hmac("sha256", signing_secret, f"v0:{ts}:{built.body}"))
        out["x-slack-request-timestamp"] = ts
        out["x-slack-signature"] = f"v0={digest}"

    if provider == "paddle":
        ts = js_string(seconds())
        digest = to_hex(_hmac("sha256", signing_secret, f"{ts}:{built.body}"))
        out["paddle-signature"] = f"ts={ts};h1={digest}"

    if provider == "linear":
        # Linear sends bare hex, with no `sha256=` prefix.
        out["linear-signature"] = to_hex(_hmac("sha256", signing_secret, built.body))

    if provider == "clerk":
        msg_id = message_id if message_id is not None else f"msg_{_random_hex(16)}"
        ts = js_string(seconds())
        key = decode_standard_webhook_secret(signing_secret)
        signature = f"v1,{to_base64(hmac_digest('sha256', key, f'{msg_id}.{ts}.{built.body}'))}"
        # Clerk delivers through Svix, which sends only the svix-* headers.
        out["svix-id"] = msg_id
        out["svix-timestamp"] = ts
        out["svix-signature"] = signature

    if provider == "vercel":
        out["x-vercel-signature"] = to_hex(_hmac("sha1", signing_secret, built.body))

    if provider == "gitlab":
        # Every GitLab delivery carries webhook-id (also sent as Idempotency-Key)
        # and webhook-timestamp. A signing token (whsec_, GitLab 19.0 and later,
        # generally available in 19.1) signs them
        # with the body the Standard Webhooks way; a secret token is sent as is.
        msg_id = message_id if message_id is not None else _random_uuid()
        ts = js_string(seconds())
        out["webhook-id"] = msg_id
        out["idempotency-key"] = msg_id
        out["webhook-timestamp"] = ts
        if signing_secret.startswith("whsec_"):
            key = decode_standard_webhook_secret(signing_secret)
            digest = to_base64(hmac_digest("sha256", key, f"{msg_id}.{ts}.{built.body}"))
            out["webhook-signature"] = f"v1,{digest}"
        else:
            out["x-gitlab-token"] = signing_secret

    if provider == "typeform":
        out["typeform-signature"] = (
            f"sha256={to_base64(_hmac('sha256', signing_secret, built.body))}"
        )

    if provider == "meta":
        out["x-hub-signature-256"] = f"sha256={to_hex(_hmac('sha256', signing_secret, built.body))}"

    if provider == "lemonsqueezy":
        out["x-signature"] = to_hex(_hmac("sha256", signing_secret, built.body))

    if provider == "coinbase-commerce":
        out["x-cc-webhook-signature"] = to_hex(_hmac("sha256", signing_secret, built.body))

    if provider == "razorpay":
        out["x-razorpay-signature"] = to_hex(_hmac("sha256", signing_secret, built.body))

    if provider == "cal":
        out["x-cal-signature-256"] = to_hex(_hmac("sha256", signing_secret, built.body))

    if provider == "intercom":
        out["x-hub-signature"] = f"sha1={to_hex(_hmac('sha1', signing_secret, built.body))}"

    if provider == "telegram":
        out["x-telegram-bot-api-secret-token"] = signing_secret

    if provider == "square":
        # Square signs the notification URL followed by the raw body.
        out["x-square-hmacsha256-signature"] = to_base64(
            _hmac("sha256", signing_secret, f"{url}{built.body}")
        )

    if provider == "hubspot":
        # HubSpot v3 signs method + decoded URI + body + timestamp in milliseconds.
        ts = js_string(seconds() * 1000)
        base = f"{resolved_method}{decode_hubspot_uri(url)}{built.body}{ts}"
        out["x-hubspot-request-timestamp"] = ts
        out["x-hubspot-signature-v3"] = to_base64(_hmac("sha256", signing_secret, base))
        # HubSpot also sends the v1 signature on subscription deliveries: the hex
        # SHA-256 (a plain hash, not an HMAC) of the client secret and the body.
        out["x-hubspot-signature"] = hashlib.sha256(
            utf8(f"{signing_secret}{built.body}")
        ).hexdigest()
        out["x-hubspot-signature-version"] = "v1"

    if provider == "mailgun":
        built.body = _sign_mailgun(built.body, signing_secret, timestamp)

    if provider == "calendly":
        ts = js_string(seconds())
        digest = to_hex(_hmac("sha256", signing_secret, f"{ts}.{built.body}"))
        out["calendly-webhook-signature"] = f"t={ts},v1={digest}"

    if provider == "mux":
        ts = js_string(seconds())
        digest = to_hex(_hmac("sha256", signing_secret, f"{ts}.{built.body}"))
        out["mux-signature"] = f"t={ts},v1={digest}"

    if provider == "resend":
        # Resend delivers through Svix and sends only the svix-* headers.
        msg_id = message_id if message_id is not None else f"msg_{_random_hex(24)}"
        ts = js_string(seconds())
        key = decode_standard_webhook_secret(signing_secret)
        digest = to_base64(hmac_digest("sha256", key, f"{msg_id}.{ts}.{built.body}"))
        out["svix-id"] = msg_id
        out["svix-timestamp"] = ts
        out["svix-signature"] = f"v1,{digest}"

    if provider == "workos":
        # WorkOS signs `${t}.${body}` with t in milliseconds, and the header puts a space
        # after the comma.
        ts = js_string(timestamp * 1000) if timestamp is not None else str(_now_ms())
        digest = to_hex(_hmac("sha256", signing_secret, f"{ts}.{built.body}"))
        out["workos-signature"] = f"t={ts}, v1={digest}"

    if provider == "sentry":
        out["sentry-hook-signature"] = to_hex(_hmac("sha256", signing_secret, built.body))
        out["sentry-hook-resource"] = resolved_event.split(".")[0]

    if provider == "bitbucket":
        out["x-event-key"] = resolved_event
        out["x-hub-signature"] = f"sha256={to_hex(_hmac('sha256', signing_secret, built.body))}"

    if provider == "docusign":
        out["x-docusign-signature-1"] = to_base64(_hmac("sha256", signing_secret, built.body))
        out["x-authorization-digest"] = "HMACSHA256"

    if provider == "adyen":
        built.body = _sign_adyen(built.body, signing_secret)

    if provider == "paypal":
        out["paypal-transmission-id"] = _random_uuid()
        out["paypal-transmission-time"] = _paypal_time(timestamp)
        out["paypal-cert-url"] = (
            f"https://api.sandbox.paypal.com/v1/notifications/certs/CERT-{_random_hex(16)}"
        )
        out["paypal-auth-algo"] = "SHA256withRSA"
        # PayPal signs with its own private key, which a test cannot hold. This
        # placeholder keeps generated requests provider-shaped for detection and
        # never verifies; real PayPal signatures verify against PayPal's certificate.
        out["paypal-transmission-sig"] = to_base64url(
            utf8(f"mock-paypal-signature:{out['paypal-transmission-id']}")
        )

    return BuiltRequest(method=resolved_method, url=url, headers={**out, **extra}, body=built.body)
