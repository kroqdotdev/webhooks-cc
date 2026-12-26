"""The webhooks.cc API client.

.. code-block:: python

    from webhooks_cc import WebhooksCC, match_body_path

    with WebhooksCC() as client:  # reads WHK_API_KEY
        endpoint = client.endpoints.create(name="checkout test")
        request = client.requests.wait_for(
            endpoint.slug, timeout="30s", match=match_body_path("type", "invoice.paid")
        )
"""

from __future__ import annotations

import base64
import binascii
import builtins
import json
import math
import os
import re
import socket
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import suppress
from contextvars import ContextVar
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from functools import partial
from typing import TYPE_CHECKING, Any, Literal, NoReturn
from urllib.parse import unquote, urlsplit

import httpx

from . import __version__
from ._agent_tokens import AgentTokens, SlotBinding, cached_token
from ._crypto import json_body
from ._js import JS_SPACE, js_to_number, js_trim
from ._sentinel import UNSET
from ._sse import parse_sse, sse_lines
from .agent import AccessToken, AgentAuthError
from .credentials import AgentCredentialStore, parse_timestamp
from .durations import Duration, parse_duration
from .email import (
    DEFAULT_EMAIL_DOMAIN,
    INBOUND_EMAIL_FORMATS,
    email_address,
    email_field_issues,
    is_valid_email_tag,
)
from .errors import (
    CheckoutExpiredError,
    CheckoutSupersededError,
    InvalidCursorError,
    NotFoundError,
    RateLimitError,
    TimeoutError,
    UnauthorizedError,
    WebhooksCCError,
    _format_ms,
    wait_timeout_message,
)
from .matchers import Matcher, is_email_request, match_email
from .models import (
    AttachmentDownload,
    BuiltRequest,
    CheckoutExpiredReason,
    CheckoutLink,
    CountPage,
    Destination,
    DestinationAttachments,
    DestinationFilter,
    DestinationFormat,
    DestinationPreview,
    DestinationTestResult,
    EmailField,
    Endpoint,
    EndpointSite,
    Layout,
    LayoutsPreview,
    RenderedEmail,
    Request,
    RequestKind,
    RequestPage,
    ResponsePreview,
    SearchPage,
    SendTestEmailResult,
    TunnelName,
    TunnelNameList,
    TunnelShareList,
    TunnelStopResult,
    TunnelVisits,
    UsageInfo,
)
from .share import LiveShare, ShareEvent, ShareRequestEvent, share
from .templates import TEMPLATE_METADATA, build_template_request

if TYPE_CHECKING:
    from .sandbox import PendingConnection, SandboxClient

DEFAULT_BASE_URL = "https://webhooks.cc"
DEFAULT_WEBHOOK_URL = "https://go.webhooks.cc"
API_KEY_ENV = "WHK_API_KEY"
"""The environment variable the client reads its API key from when none is passed."""
BASE_URL_ENV = "WHK_BASE_URL"
WEBHOOK_URL_ENV = "WHK_WEBHOOK_URL"

_DEFAULT_TIMEOUT_MS = 30_000
# How long a destination's test may take: the server gives a file drop's test a
# minute to connect, log in and write its file, past the default timeout.
_DESTINATION_TEST_TIMEOUT_MS = 90_000
_WAIT_FOR_LOOKBACK_MS = 5 * 60 * 1000
# How far before the newest request a wait's next poll starts. The receiver stamps
# receivedAt before the capture commits, and a capture can wait its turn behind
# others for the same account.
_WAIT_POLL_OVERLAP_MS = 30 * 1000
# Methods whose repeat is harmless (RFC 9110), so a network error, a timeout or a
# 5xx is retried for them. Any other method is retried only after a 429, which the
# API sends before doing anything: a POST that timed out may have gone through, and
# repeating POST /endpoints would leave an extra endpoint.
_IDEMPOTENT_METHODS = frozenset({"GET", "HEAD", "OPTIONS", "PUT", "DELETE"})
_MIN_POLL_INTERVAL_MS = 10
_MAX_POLL_INTERVAL_MS = 60_000
_MAX_WAIT_ITERATIONS = 10_000
# How long a wait asks the server to hold one call open. Under the 30 s many
# proxies give a silent connection; the server caps it too.
_MAX_HOLD_MS = 20_000
# How long a wait looks again at requests that did not match.
_RELOOK_MS = 30_000
# How long requests.search() and requests.count() keep following the cursor. Each
# page reads for about two seconds on the server.
_SEARCH_DEADLINE_MS = 25_000
_SEARCH_DEFAULT_LIMIT = 50
# What a page of theirs, its retries included, may run past that deadline.
_SEARCH_DEADLINE_GRACE_MS = 5_000
_STREAM_CONNECT_TIMEOUT_S = 30.0
_STREAM_DEDUP_WINDOW = 1000
_STREAM_RAPID_ROTATION_MS = 5000
_STREAM_RAPID_ROTATION_LIMIT = 2

_SAFE_SEGMENT = re.compile(r"^[a-zA-Z0-9_-]+$")
_ALLOWED_METHODS = ("GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS")
# Not replayed: hop-by-hop headers, credentials, and headers our proxies added.
_REPLAY_SKIPPED_HEADERS = frozenset(
    {
        "host",
        "connection",
        "content-length",
        "transfer-encoding",
        "keep-alive",
        "te",
        "trailer",
        "upgrade",
        "authorization",
        "cookie",
        "proxy-authorization",
        "set-cookie",
        "cdn-loop",
        "cf-connecting-ip",
        "cf-ipcountry",
        "cf-ray",
        "cf-visitor",
        "via",
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
        "x-real-ip",
        "true-client-ip",
    }
)


@dataclass(frozen=True)
class RetryOptions:
    """How API calls are retried. By default they are not (``max_attempts=1``).

    Network errors, timeouts and the statuses in ``retry_on`` are retried for GET,
    HEAD, OPTIONS, PUT and DELETE, whose repeat is harmless. Other calls (creating
    an endpoint, sending a test email) are retried only after a 429, which the API
    sends before doing anything: one that timed out or failed with a 5xx may have
    gone through. A retry waits ``backoff`` doubled for each attempt, or what a
    429's ``Retry-After`` says.
    """

    max_attempts: int = 1
    backoff: Duration = 1000
    retry_on: Sequence[int] = (429, 500, 502, 503, 504)


def _now_ms() -> float:
    return time.time() * 1000


def _sleep_ms(ms: float) -> None:
    if ms > 0:
        time.sleep(ms / 1000)


#: A late payment is only possible for a link the person opened, and only this
#: long after it expired (a read holds a link whose Polar checkout is still
#: open for 15 minutes past its expiry).
_CHECKOUT_LATE_PAYMENT_MS = 20 * 60_000


def _may_still_be_paid(checkout: CheckoutLink) -> bool:
    """Whether an expired checkout link may still turn paid: one the person
    opened, expired under 20 minutes ago. A server from before ``opened`` is
    given the benefit of the doubt."""
    if checkout.opened is False:
        return False
    expired = parse_timestamp(checkout.expires_at)
    return expired is None or _now_ms() - expired < _CHECKOUT_LATE_PAYMENT_MS


def _validate_segment(value: str, name: str) -> None:
    if not isinstance(value, str) or not _SAFE_SEGMENT.fullmatch(value):
        raise ValueError(
            f"Invalid {name}: must contain only alphanumeric characters, hyphens, and underscores"
        )


def _validate_url(url: str, name: str = "URL") -> None:
    try:
        parts = urlsplit(url)
    except ValueError as error:
        raise ValueError(f'Invalid {name}: "{url}" is not a valid URL') from error
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise ValueError(f"Invalid {name}: only http and https URLs are supported")


def _int_header(headers: httpx.Headers, name: str) -> int | None:
    value = headers.get(name)
    if value is None:
        return None
    match = re.match(rf"^{JS_SPACE}*([0-9]+)", value)
    return int(match.group(1)) if match else None


def _not_found_hint(path: str) -> str:
    """What to try after a short 404, by the route that answered: each resource
    points at its own list, and endpoints are the default."""
    if re.search(r"/api/endpoints/[^/]+/destinations", path):
        return "use client.destinations.list(slug) to see the endpoint's destinations"
    if "/api/requests" in path:
        return (
            "use client.requests.list(slug) to see an endpoint's requests; "
            "requests past retention are gone"
        )
    if "/api/shares" in path:
        return "use client.shares.list() to see your shares"
    if "/api/tunnel-names" in path:
        return "use client.names.list() to see the names you can use"
    if "/api/billing/checkouts" in path:
        return "use client.billing.create_checkout() to make a new checkout link"
    return "use client.endpoints.list() to see your endpoints"


def _map_error(
    status: int, message: str, headers: httpx.Headers, path: str = "", body: str | None = None
) -> WebhooksCCError:
    """``message`` is the plain text; ``body`` the whole answer, to find its code in."""
    raw = message if body is None else body
    # Short in UTF-16 units, as the TypeScript SDK counts them.
    generic = len(message.encode("utf-16-le", "surrogatepass")) // 2 < 30
    if status == 401:
        return UnauthorizedError(
            f"{message}. Get an API key at https://webhooks.cc/account/api-keys"
            if generic
            else message
        )
    if status == 400 and _error_code(raw) == "invalid_cursor":
        return InvalidCursorError(ERROR_CODE_SENTENCES["invalid_cursor"])
    if status == 404:
        return NotFoundError(f"{message}: {_not_found_hint(path)}" if generic else message)
    if status == 429:
        limit = _int_header(headers, "x-ratelimit-limit")
        remaining = _int_header(headers, "x-ratelimit-remaining")
        reset = _int_header(headers, "x-ratelimit-reset")
        complete = None not in (limit, remaining, reset)
        return RateLimitError(
            _int_header(headers, "retry-after"),
            limit=limit if complete else None,
            remaining=remaining if complete else None,
            reset=reset if complete else None,
            code=_error_code(raw),
            api_message=None if generic else message,
        )
    return WebhooksCCError(status, message)


def _error_code(message: str) -> str | None:
    """The ``error`` of a JSON error body, when it is a code (``invalid_cursor``),
    not a sentence."""
    try:
        parsed = json.loads(message)
    except ValueError:
        return None
    code = parsed.get("error") if isinstance(parsed, dict) else None
    return code if isinstance(code, str) and _BARE_CODE.fullmatch(code) else None


# Longest text taken from a JSON error body, so one answer cannot make a huge message.
_MAX_ERROR_TEXT = 1_000


# An error code rather than text: lower case, digits and underscores.
_BARE_CODE = re.compile(r"[a-z][a-z0-9_]*")

_STATUS_TEXT = {
    400: "Bad request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not found",
    409: "Conflict",
    429: "Too many requests",
}


def _status_text(status: int) -> str:
    """A short plain sentence for an error status, for a body that names only a code."""
    if status in _STATUS_TEXT:
        return _STATUS_TEXT[status]
    return "Server error" if status >= 500 else f"Request failed with HTTP {status}"


#: Sentences for the codes the request, search and email routes answer with
#: alone, so a message says what to change rather than naming a code. The same
#: table as the TypeScript SDK's ``ERROR_CODE_SENTENCES``; the shared error
#: vectors check it.
ERROR_CODE_SENTENCES: dict[str, str] = {
    "invalid_cursor": "Invalid search cursor: start the search again without a cursor",
    "invalid_since": "Invalid since: give a time in milliseconds since 1970, at least 0",
    "invalid_limit": "Invalid limit: give a whole number of at least 1",
    "invalid_kind": 'Invalid kind: give "http" or "email"',
    "invalid_extracts": "Invalid extracts: give true or false",
    "invalid_from": (
        'Invalid from: give a time in milliseconds or a duration back from now, such as "1h"'
    ),
    "invalid_to": (
        'Invalid to: give a time in milliseconds or a duration back from now, such as "1h"'
    ),
    "invalid_q": "Invalid search term: at most 1000 characters",
    "invalid_index": "Invalid attachment index: give a whole number from 0",
    "not_an_email": "The request is not an email",
}


def _code_text(status: int, code: str) -> str:
    """The text for a body that names only ``code``: the code's sentence when it
    has one (see ``ERROR_CODE_SENTENCES``), else the status in words, alone when
    the code just names the status (``not_found`` on a 404), else with the code
    in brackets, since it says what went wrong (``Conflict (slug_exists)``)."""
    if code in ERROR_CODE_SENTENCES:
        return ERROR_CODE_SENTENCES[code]
    words = _status_text(status)
    return words if code.replace("_", " ") == words.lower() else f"{words} ({code})"


def _error_text(body: str) -> str | None:
    """The plain text of a JSON error body: its string ``message``, else its
    string ``error``; None when the body is not a JSON object naming either."""
    try:
        parsed = json.loads(body)
    except ValueError:
        return None
    if not isinstance(parsed, dict):
        return None
    for key in ("message", "error"):
        text = parsed.get(key)
        # Blank as JavaScript's trim() sees it (U+FEFF too), as the TypeScript SDK reads it.
        if isinstance(text, str) and js_trim(text):
            return text[:_MAX_ERROR_TEXT] + "..." if len(text) > _MAX_ERROR_TEXT else text
    return None


def _plain_error_text(status: int, text: str) -> str:
    """What the API said, as plain text, before any hint: the text of a JSON
    error body (see ``_error_text``), else the body itself cut to 200 characters."""
    plain = _error_text(text)
    if plain is None:
        return text[:200] + "..." if len(text) > 200 else text
    if _BARE_CODE.fullmatch(plain):
        # A bare code ({"error": "not_found"}) is no sentence: say the status (see _code_text).
        return _code_text(status, plain)
    return plain


def _error_from_response(response: httpx.Response) -> WebhooksCCError:
    text = response.text
    try:
        path = response.request.url.path
    except RuntimeError:  # a response built without its request
        path = ""
    plain = _plain_error_text(response.status_code, text)
    return _map_error(response.status_code, plain, response.headers, path, text)


class _RecentIds:
    """The last ``capacity`` ids seen, oldest evicted first."""

    def __init__(self, capacity: int) -> None:
        self._ids: OrderedDict[str, None] = OrderedDict()
        self._capacity = max(1, capacity)

    def __contains__(self, request_id: object) -> bool:
        return request_id in self._ids

    def add(self, request_id: str) -> None:
        if request_id in self._ids:
            return
        self._ids[request_id] = None
        if len(self._ids) > self._capacity:
            self._ids.popitem(last=False)


def _stream_request(data: str) -> Request | None:
    try:
        parsed = json.loads(data)
    except ValueError:
        return None
    if (
        not isinstance(parsed, dict)
        or not isinstance(parsed.get("endpointId"), str)
        or not isinstance(parsed.get("method"), str)
        or isinstance(parsed.get("receivedAt"), bool)
        or not isinstance(parsed.get("receivedAt"), (int, float))
        or not isinstance(parsed.get("headers"), dict)
    ):
        return None
    return Request.from_dict(parsed)


def _server_date_ms(headers: httpx.Headers) -> float | None:
    raw = headers.get("date")
    if not raw:
        return None
    try:
        return parsedate_to_datetime(raw).timestamp() * 1000
    except (TypeError, ValueError):
        return None


def _decode_base64(value: str) -> bytes | None:
    try:
        return base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        return None


def _body_bytes_or_text(body: Any) -> str | bytes:
    """A body to send as it is: bytes and strings unchanged, anything else as JSON."""
    if isinstance(body, (bytes, bytearray, memoryview)):
        return bytes(body)
    return json_body(body)


class WebhooksCC:
    """Client for the webhooks.cc API.

    ``api_key``, ``base_url`` and ``webhook_url`` default to the ``WHK_API_KEY``,
    ``WHK_BASE_URL`` and ``WHK_WEBHOOK_URL`` environment variables. Use the
    client as a context manager, or call :meth:`close`, to release its
    connections. Durations (``timeout``, ``poll_interval``) take ``"30s"``,
    ``"500ms"``, ``"5m"``, a ``timedelta``, or a number of milliseconds.

    Pass ``long_poll=False``, or set ``WHK_LONG_POLL=0``, when a proxy breaks calls that
    stay open: every wait then polls at the poll interval from the start. The argument wins
    over the variable.

    Without ``api_key`` and ``WHK_API_KEY``, the client acts for the account an AI
    agent was connected to (see :meth:`connect`), when the shared agent credential
    file holds such a connection.
    """

    _api_key: str | None
    _tokens: AgentTokens | None
    _base_url: str
    _http: httpx.Client
    _timeout_ms: float
    _long_poll: bool

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str | None = None,
        webhook_url: str | None = None,
        timeout: Duration = _DEFAULT_TIMEOUT_MS,
        retry: RetryOptions | None = None,
        email_domain: str = DEFAULT_EMAIL_DOMAIN,
        http_client: httpx.Client | None = None,
        long_poll: bool | None = None,
    ) -> None:
        # Stripped, because httpx quotes a header with a stray newline in its error.
        key = (api_key if api_key is not None else os.environ.get(API_KEY_ENV, "")).strip()
        resolved_base = (base_url or os.environ.get(BASE_URL_ENV) or DEFAULT_BASE_URL).rstrip("/")
        # Without a key, an agent a human connected to their account acts for it.
        store = AgentCredentialStore.resolve() if not key and api_key is None else None
        slot = store.load(resolved_base).claimed if store is not None else None
        if not key and slot is None:
            raise ValueError(
                f"Missing API key: pass api_key or set {API_KEY_ENV}. "
                "Get one at https://webhooks.cc/account/api-keys. Without an account, "
                "WebhooksCC.sandbox() captures webhooks for 24 hours; "
                "WebhooksCC.connect(email) connects an agent to your account."
            )
        if re.search(r"[^\x20-\x7e]", key):
            # Refused here, because the HTTP client's own error quotes the key.
            raise ValueError(
                "The API key has a character in it that cannot be sent, such as a line break. "
                "This usually happens when copying and pasting. "
                "Copy the key again from https://webhooks.cc/account/api-keys."
            )
        self._configure(
            base_url=resolved_base,
            webhook_url=webhook_url,
            timeout=timeout,
            retry=retry,
            email_domain=email_domain,
            http_client=http_client,
        )
        if long_poll is not None:
            self._long_poll = long_poll
        self._api_key = key or None
        if store is not None and slot is not None:
            self._tokens = AgentTokens(
                base_url=self._base_url,
                assertion=slot.identity_assertion,
                http=self._http,
                timeout_ms=self._timeout_ms,
                token=cached_token(slot),
                binding=SlotBinding(store, self._base_url, "claimed", slot.registration_id),
            )

    def _configure(
        self,
        *,
        base_url: str | None,
        webhook_url: str | None,
        timeout: Duration,
        retry: RetryOptions | None,
        email_domain: str,
        http_client: httpx.Client | None,
    ) -> None:
        self._api_key = None
        self._tokens = None
        self._base_url = (base_url or os.environ.get(BASE_URL_ENV) or DEFAULT_BASE_URL).rstrip("/")
        self._webhook_url = (
            webhook_url or os.environ.get(WEBHOOK_URL_ENV) or DEFAULT_WEBHOOK_URL
        ).rstrip("/")
        self._timeout_ms = parse_duration(timeout)
        self._long_poll = _long_polls_by_default()
        self._retry = retry or RetryOptions()
        self._backoff_ms = parse_duration(self._retry.backoff)
        self._email_domain = email_domain
        self._owns_http = http_client is None
        self._http = http_client or httpx.Client(
            headers={"User-Agent": f"webhooks-cc-python/{__version__}"}
        )
        self.endpoints = Endpoints(self)
        self.requests = Requests(self)
        self.emails = Emails(self)
        self.forwarding = Forwarding(self)
        self.destinations = Destinations(self)
        self.shares = Shares(self)
        self.names = Names(self)
        self.billing = Billing(self)

    @classmethod
    def _for_agent(
        cls,
        *,
        assertion: str,
        token: AccessToken | None,
        binding: SlotBinding | None,
        base_url: str | None,
        webhook_url: str | None = None,
        timeout: Duration | None = None,
        retry: RetryOptions | None = None,
        email_domain: str = DEFAULT_EMAIL_DOMAIN,
        http_client: httpx.Client | None = None,
    ) -> WebhooksCC:
        """A client acting for an account through a claimed agent's assertion."""
        client = cls.__new__(cls)
        client._configure(
            base_url=base_url,
            webhook_url=webhook_url,
            timeout=timeout if timeout is not None else _DEFAULT_TIMEOUT_MS,
            retry=retry,
            email_domain=email_domain,
            http_client=http_client,
        )
        client._tokens = AgentTokens(
            base_url=client._base_url,
            assertion=assertion,
            http=client._http,
            timeout_ms=client._timeout_ms,
            token=token,
            binding=binding,
        )
        return client

    def __enter__(self) -> WebhooksCC:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def close(self) -> None:
        """Close the HTTP connections (only those of a client the SDK created)."""
        if self._owns_http:
            self._http.close()

    # --- agents without an API key ----------------------------------------------------

    @staticmethod
    def sandbox(
        *,
        client_name: str | None = None,
        base_url: str | None = None,
        webhook_url: str | None = None,
        timeout: Duration | None = None,
        credentials_file: bool | str | os.PathLike[str] = True,
        http_client: httpx.Client | None = None,
    ) -> SandboxClient:
        """Webhook capture without an account, for AI agents (auth.md v0.6).

        .. code-block:: python

            with WebhooksCC.sandbox(client_name="my-agent") as sandbox:
                endpoint = sandbox.endpoints.create()
                request = sandbox.requests.wait_for(endpoint.slug, timeout="60s")

                claim = sandbox.claim("dev@example.com")
                print(f"Open {claim.verification_uri} and enter {claim.user_code}")
                client = sandbox.wait_for_claim()  # a WebhooksCC for that account

        Reuses the live sandbox in the shared agent credential file
        (:func:`~webhooks_cc.credentials.agent_credentials_path`), or registers
        a new one with a few seconds of proof of work and saves it there. A
        sandbox holds 3 endpoints, 25 captured requests each and 100 in all, for
        24 hours. ``credentials_file=False`` leaves the file alone; a path uses
        that file instead. ``client_name`` defaults to ``webhooks-cc-python``.
        """
        from .sandbox import create_sandbox

        return create_sandbox(
            client_name=client_name,
            base_url=base_url,
            webhook_url=webhook_url,
            timeout=timeout,
            credentials_file=credentials_file,
            http_client=http_client,
        )

    @classmethod
    def connected(
        cls,
        *,
        base_url: str | None = None,
        webhook_url: str | None = None,
        timeout: Duration = _DEFAULT_TIMEOUT_MS,
        retry: RetryOptions | None = None,
        email_domain: str = DEFAULT_EMAIL_DOMAIN,
        credentials_file: bool | str | os.PathLike[str] = True,
        http_client: httpx.Client | None = None,
    ) -> WebhooksCC | None:
        """A client for the account an agent was connected to, or ``None``.

        Reads the live ``claimed`` slot of the shared agent credential file, which
        :meth:`connect`, :meth:`SandboxClient.wait_for_claim
        <webhooks_cc.sandbox.SandboxClient.wait_for_claim>` and the other
        webhooks.cc tools write. Returns ``None`` when there is none, or when the
        human disconnected the agent (the slot is removed then), which one
        :meth:`usage` call finds out. Other errors from that call are raised.
        """
        store = AgentCredentialStore.resolve(credentials_file)
        resolved_base = (base_url or os.environ.get(BASE_URL_ENV) or DEFAULT_BASE_URL).rstrip("/")
        slot = store.load(resolved_base).claimed if store is not None else None
        if store is None or slot is None:
            return None
        client = cls._for_agent(
            assertion=slot.identity_assertion,
            token=cached_token(slot),
            binding=SlotBinding(store, resolved_base, "claimed", slot.registration_id),
            base_url=resolved_base,
            webhook_url=webhook_url,
            timeout=timeout,
            retry=retry,
            email_domain=email_domain,
            http_client=http_client,
        )
        try:
            # The cheapest authenticated call. A disconnected agent's cached token gets a
            # 401, and the exchange that follows answers invalid_grant.
            client.usage()
        except BaseException as error:
            client.close()
            revoked = client._tokens is not None and client._tokens.revoked
            if revoked and isinstance(error, UnauthorizedError):
                return None
            raise
        return client

    @staticmethod
    def connect(
        email: str,
        *,
        client_name: str | None = None,
        base_url: str | None = None,
        webhook_url: str | None = None,
        timeout: Duration | None = None,
        credentials_file: bool | str | os.PathLike[str] = True,
        http_client: httpx.Client | None = None,
    ) -> PendingConnection:
        """Start connecting an agent to the account of the human at ``email``.

        .. code-block:: python

            pending = WebhooksCC.connect("dev@example.com", client_name="my-agent")
            print(f"Open {pending.verification_uri} and enter {pending.user_code}")
            client = pending.wait()  # a WebhooksCC for that account

        The human signs in (or signs up) as ``email`` and types the code. The
        connection is saved in the shared agent credential file, so
        :meth:`connected` and ``WebhooksCC()`` without an API key pick it up
        later, in this process or another.
        """
        from .sandbox import PendingConnection

        return PendingConnection._start(
            email,
            client_name=client_name,
            base_url=base_url,
            webhook_url=webhook_url,
            timeout=timeout,
            credentials_file=credentials_file,
            http_client=http_client,
        )

    # --- plumbing ---------------------------------------------------------------------

    @property
    def _timeout_s(self) -> float:
        return self._timeout_ms / 1000

    def _bearer(self, force_refresh: bool = False, timeout_ms: float | None = None) -> str:
        """The API key, or an agent's access token. A refused token is a 401, which
        ends a wait; a 429 or 5xx stays what it is, which does not. One that took longer
        than ``timeout_ms`` (when given) is a ``TimeoutError``."""
        if self._tokens is None:
            return self._api_key or ""
        try:
            return self._tokens.get(force_refresh, timeout_ms)
        except AgentAuthError as error:
            message = f"Could not get an access token: {error}"
            if error.status >= 500:
                raise WebhooksCCError(error.status, message) from error
            raise UnauthorizedError(message) from error

    def _auth(self, timeout_ms: float | None = None) -> dict[str, str]:
        return {"Authorization": f"Bearer {self._bearer(timeout_ms=timeout_ms)}"}

    def _agent_file(self) -> str | None:
        """The credential file of the connected agent this client acts for, if any, so
        ``shares.start()`` runs whk on that same connection."""
        binding = self._tokens._binding if self._tokens is not None else None
        if binding is None or binding.name != "claimed":
            return None
        return str(binding.store.path)

    def _api(
        self,
        method: str,
        path: str,
        *,
        body: Any = None,
        params: Mapping[str, str] | None = None,
        repeatable: bool | None = None,
        deadline_ms: float | None = None,
        attempt_timeout_ms: float | None = None,
        retries_until_ms: float | None = None,
        once_within_ms: float | None = None,
        on_headers: Callable[[httpx.Headers], object] | None = None,
    ) -> Any:
        """Call the API and return its JSON. ``repeatable`` overrides whether a network
        error, a timeout or a 5xx is retried, for a call whose method says otherwise;
        ``deadline_ms`` is a time on the monotonic clock the call must end by and
        ``attempt_timeout_ms`` a longer timeout for each try; ``retries_until_ms`` and
        ``once_within_ms`` are for the calls of a wait (see :meth:`_call`).
        ``on_headers`` is given the answer's headers."""
        response = self._call(
            method,
            path,
            body=body,
            params=params,
            repeatable=repeatable,
            deadline_ms=deadline_ms,
            attempt_timeout_ms=attempt_timeout_ms,
            retries_until_ms=retries_until_ms,
            once_within_ms=once_within_ms,
        )
        if on_headers is not None:
            on_headers(response.headers)
        if response.status_code == 204 or response.headers.get("content-length") == "0":
            return None
        content_type = response.headers.get("content-type")
        if content_type and "application/json" not in content_type:
            raise WebhooksCCError(response.status_code, f"Unexpected content type: {content_type}")
        return response.json()

    def _download(self, path: str) -> AttachmentDownload:
        """A binary download with the client's auth, for raw messages and attachments."""
        response = self._call("GET", path)
        # Redirects are not followed (the token must not go with them): a 3xx
        # is an error here, not the file.
        if not 200 <= response.status_code < 300:
            raise _error_from_response(response)
        disposition = response.headers.get("content-disposition") or ""
        plain = re.search(r'filename="([^"]*)"', disposition, re.IGNORECASE)
        filename = plain.group(1) if plain else None
        encoded = re.search(r"filename\*=UTF-8''([^;]+)", disposition, re.IGNORECASE)
        # A cut or invalid escape keeps the plain name, as decodeURIComponent would throw.
        if encoded and not re.search(r"%(?![0-9A-Fa-f]{2})", encoded.group(1)):
            with suppress(UnicodeDecodeError):
                filename = unquote(encoded.group(1), errors="strict")
        return AttachmentDownload(
            content=response.content,
            filename=filename,
            content_type=response.headers.get("content-type") or "application/octet-stream",
        )

    def _call(
        self,
        method: str,
        path: str,
        *,
        body: Any = None,
        params: Mapping[str, str] | None = None,
        repeatable: bool | None = None,
        deadline_ms: float | None = None,
        attempt_timeout_ms: float | None = None,
        retries_until_ms: float | None = None,
        once_within_ms: float | None = None,
    ) -> httpx.Response:
        """Call the API with retries; the response, once it is a success.

        With ``deadline_ms`` (a time on the monotonic clock, in ms) the call ends by
        then: each try times out at the deadline when that is sooner than the
        client's timeout, and a retry whose wait would end after it is not made, so
        the error goes to the caller instead. Getting an agent's access token is
        bounded the same way. ``attempt_timeout_ms`` lets each try take longer than
        the client's timeout, for a route that does slow work while the caller waits.

        ``retries_until_ms`` is the end of the wait a call is for: ``deadline_ms`` for
        whatever follows the first try, a retry or the repeat with a renewed token.
        ``once_within_ms`` is for a held call: one try of that long, whatever ``retry``
        says.
        """
        try_timeout_ms = (
            max(self._timeout_ms, attempt_timeout_ms)
            if attempt_timeout_ms is not None
            else self._timeout_ms
        )
        if once_within_ms is not None:
            try_timeout_ms = once_within_ms
        timeout_ms = try_timeout_ms

        def time_left() -> float:
            """What a try, or a token exchange, may take: no longer than the deadline."""
            assert deadline_ms is not None
            return min(try_timeout_ms, max(deadline_ms - time.monotonic() * 1000, 1.0))

        def may_retry_after(wait_ms: float) -> bool:
            end_ms = deadline_ms if deadline_ms is not None else retries_until_ms
            return end_ms is None or time.monotonic() * 1000 + wait_ms < end_ms

        url = f"{self._base_url}/api{path}"
        attempts = max(1, int(self._retry.max_attempts)) if once_within_ms is None else 1
        if repeatable is None:
            repeatable = method.upper() in _IDEMPOTENT_METHODS
        attempt = 0
        refreshed = False
        # Why the try before failed, for the timeout of a repeat the deadline cuts short.
        failure: Exception | None = None

        def timed_out(error: TimeoutError) -> NoReturn:
            error._at_deadline = deadline_ms is not None and error.timeout_ms < try_timeout_ms
            raise error from (failure if error._at_deadline else None)

        while True:
            attempt += 1
            backoff = self._backoff_ms * 2 ** (attempt - 1)
            if attempt > 1 and deadline_ms is None:
                deadline_ms = retries_until_ms
            if deadline_ms is not None:
                timeout_ms = time_left()
            try:
                # Never followed, even with an http_client configured to: the API does
                # not redirect, the token stays with the host named, and a download
                # never returns a redirect's page as the file.
                headers = {
                    **self._auth(timeout_ms if deadline_ms is not None else None),
                    "Content-Type": "application/json",
                }
                if deadline_ms is not None:
                    timeout_ms = time_left()
                response = self._http.request(
                    method,
                    url,
                    params=params,
                    content=json.dumps(body) if body is not None else None,
                    headers=headers,
                    timeout=timeout_ms / 1000,
                    follow_redirects=False,
                )
            except TimeoutError as late:
                timed_out(late)
            except httpx.TimeoutException:
                if attempt < attempts and repeatable and may_retry_after(backoff):
                    failure = TimeoutError(timeout_ms)
                    _sleep_ms(backoff)
                    continue
                timed_out(TimeoutError(timeout_ms))
            except httpx.TransportError as lost:
                if attempt < attempts and repeatable and may_retry_after(backoff):
                    failure = lost
                    _sleep_ms(backoff)
                    continue
                raise

            # An agent's token that expired or was revoked: exchange once more and retry.
            if response.status_code == 401 and self._tokens is not None and not refreshed:
                refreshed = True
                if deadline_ms is None:
                    deadline_ms = retries_until_ms
                try:
                    self._bearer(
                        force_refresh=True,
                        timeout_ms=time_left() if deadline_ms is not None else None,
                    )
                except TimeoutError as late:
                    timed_out(late)
                attempt -= 1
                continue

            # A 3xx too: redirects are not followed, so it is no answer to the call
            # (a delete that "succeeded" against a redirecting base URL did nothing).
            if response.status_code >= 300:
                error = _error_from_response(response)
                if (
                    attempt < attempts
                    and response.status_code in self._retry.retry_on
                    and (repeatable or response.status_code == 429)
                ):
                    retry_after = error.retry_after if isinstance(error, RateLimitError) else None
                    wait_ms = retry_after * 1000 if retry_after is not None else backoff
                    if may_retry_after(wait_ms):
                        failure = error
                        _sleep_ms(wait_ms)
                        continue
                raise error
            return response

    def _send(
        self, method: str, url: str, headers: Mapping[str, str], body: str | bytes | None
    ) -> httpx.Response:
        try:
            # Never follow a redirect, even with an http_client configured to: signature
            # and captured headers must only reach the host the caller named.
            return self._http.request(
                method,
                url,
                headers=dict(headers),
                content=body,
                timeout=self._timeout_s,
                follow_redirects=False,
            )
        except httpx.TimeoutException:
            raise TimeoutError(self._timeout_ms) from None

    # --- top-level operations ----------------------------------------------------------

    def usage(self) -> UsageInfo:
        """Requests used and left in the current period."""
        return UsageInfo.from_dict(self._api("GET", "/usage"))

    def build_request(
        self,
        url: str,
        *,
        provider: str | None = None,
        secret: str | None = None,
        body: Any = None,
        headers: Mapping[str, str] | None = None,
        method: str | None = None,
        template: str | None = None,
        event: str | None = None,
        timestamp: int | None = None,
        message_id: str | None = None,
    ) -> BuiltRequest:
        """What :meth:`send_to` would send, signatures included, without sending it.

        With ``provider``, the request is signed like that provider signs its
        webhooks (``secret`` required unless the provider does not sign), and
        ``body=None`` sends the provider's template payload. ``timestamp``
        (seconds) and ``message_id`` make signatures repeatable in tests.

        ``body`` may be a string or bytes, sent as they are, or anything else,
        sent as JSON. Redirects are not followed, so signature headers never
        travel to a host you did not name.
        """
        _validate_url(url)
        if provider is not None:
            info = TEMPLATE_METADATA.get(provider)
            if (info is None or info.secret_required) and not secret:
                raise ValueError(
                    f'build_request with provider "{provider}" requires a non-empty secret'
                )
            return build_template_request(
                url,
                provider=provider,
                secret=secret,
                template=template,
                event=event,
                body=body,
                method=method,
                headers=headers,
                timestamp=timestamp,
                message_id=message_id,
            )
        upper = (method or "POST").upper()
        if upper not in _ALLOWED_METHODS:
            raise ValueError(
                f'Invalid HTTP method: "{method}". Must be one of: {", ".join(_ALLOWED_METHODS)}'
            )
        out_headers = dict(headers or {})
        if body is not None and not any(key.lower() == "content-type" for key in out_headers):
            out_headers["Content-Type"] = "application/json"
        return BuiltRequest(
            method=upper,
            url=url,
            headers=out_headers,
            body=_body_bytes_or_text(body) if body is not None else None,
        )

    def send_to(
        self,
        url: str,
        *,
        provider: str | None = None,
        secret: str | None = None,
        body: Any = None,
        headers: Mapping[str, str] | None = None,
        method: str | None = None,
        template: str | None = None,
        event: str | None = None,
        timestamp: int | None = None,
        message_id: str | None = None,
    ) -> httpx.Response:
        """Send a webhook straight to any URL, signed like ``provider`` signs them.

        For testing your own handler, on localhost or anywhere else, without
        going through webhooks.cc. Takes the same arguments as :meth:`build_request`.
        """
        built = self.build_request(
            url,
            provider=provider,
            secret=secret,
            body=body,
            headers=headers,
            method=method,
            template=template,
            event=event,
            timestamp=timestamp,
            message_id=message_id,
        )
        return self._send(built.method, built.url, built.headers, built.body)


# GitHub's rules, as the API checks them (apps/web/lib/fix-prompt.ts).
_AGENT_REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}")


def _agent_repo(value: str | None) -> str | None:
    """An agent repository as the API takes it: ``owner/name``, or ``None`` to clear."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("agent_repo must be a GitHub repository as owner/name")
    repo = value.strip()
    if repo.lower().endswith(".git"):
        repo = repo[:-4]
    if repo == "":
        return None
    if not _AGENT_REPO.fullmatch(repo) or repo.lower().endswith((".", ".git")):
        raise ValueError("agent_repo must be a GitHub repository as owner/name")
    return repo


class Endpoints:
    """Create, read, change and delete endpoints, and send test webhooks to them."""

    def __init__(self, client: WebhooksCC) -> None:
        self._client = client

    def create(
        self,
        name: str | None = None,
        *,
        ephemeral: bool = False,
        expires_in: Duration | None = None,
        mock_response: Mapping[str, Any] | None = None,
        notification_url: str | None = None,
        response_rules: Sequence[Mapping[str, Any]] | None = None,
        site: EndpointSite | None = None,
    ) -> Endpoint:
        """Create an endpoint. ``expires_in`` (or ``ephemeral=True``) makes it temporary.

        ``site`` says which site's dashboard lists it: ``"webhooks"``,
        ``"mailhooks"`` or ``"both"`` (the default). Only the listing: the endpoint
        keeps its HTTP URL and email address either way.

        ``mock_response`` is what the endpoint answers instead of a plain 200 OK:
        ``{"status": 201, "body": "...", "headers": {...}, "delay": 0}``, the delay
        in milliseconds. Its body and header values may hold ``{{ placeholders }}``
        the receiver fills in from each request, such as ``{{ json.id }}`` or
        ``{{ headers.user-agent }}``; see
        https://webhooks.cc/docs/mock-responses#placeholders.

        ``response_rules`` are ordered rules, first match wins (at most 50). Each
        has ``conditions`` (1 to 10, all of them by default, any with
        ``"logic": "or"``), a ``response`` shaped like ``mock_response``, and
        optionally ``name`` and ``enabled``. A condition is a dict with ``field``,
        ``op`` and, for every op but ``exists`` and ``not_exists``, a string
        ``value``:

        - ``method``: ``eq``, ``neq``.
        - ``path``: ``eq``, ``neq``, ``contains``, ``not_contains``,
          ``starts_with``, ``ends_with``, ``matches`` (a glob, as in
          :func:`~webhooks_cc.matchers.match_path`) and ``regex`` (RE2 syntax).
        - ``header`` and ``query`` (with ``name``), ``body_path`` (with ``path``,
          a dot path such as ``data.items.0.id``): ``exists``, ``not_exists``,
          the ``path`` ops, and ``gt``, ``gte``, ``lt``, ``lte``.
        - ``body``: ``contains``, ``not_contains``, ``regex``. ``body_contains``:
          ``contains``.
        - ``content_type``: ``eq``, ``neq``, ``contains``, ``not_contains``,
          ``starts_with``, ``regex``.
        - ``size`` (bytes): ``eq``, ``neq``, ``gt``, ``gte``, ``lt``, ``lte``.

        ``gt``, ``gte``, ``lt`` and ``lte`` compare numbers, so their value must be
        one; ``matches`` and ``regex`` patterns are at most 500 characters. The API
        refuses rules that break these limits. Try rules before saving them with
        :meth:`preview_response`.
        """
        body: dict[str, Any] = {}
        if name is not None:
            body["name"] = name
        if mock_response is not None:
            body["mockResponse"] = dict(mock_response)
        if notification_url is not None:
            body["notificationUrl"] = notification_url
        if response_rules is not None:
            body["responseRules"] = [dict(rule) for rule in response_rules]
        if site is not None:
            body["site"] = site
        if ephemeral or expires_in is not None:
            body["isEphemeral"] = True
        if expires_in is not None:
            ms = parse_duration(expires_in)
            if ms <= 0:
                raise ValueError("expires_in must be greater than 0")
            body["expiresAt"] = int(_now_ms() + ms)
        return Endpoint.from_dict(self._client._api("POST", "/endpoints", body=body))

    def list(self) -> builtins.list[Endpoint]:
        """Your endpoints, then those shared with you through teams."""
        response = self._client._api("GET", "/endpoints")
        return [
            Endpoint.from_dict(item)
            for item in [*(response.get("owned") or []), *(response.get("shared") or [])]
        ]

    def get(self, slug: str) -> Endpoint:
        _validate_segment(slug, "slug")
        return Endpoint.from_dict(self._client._api("GET", f"/endpoints/{slug}"))

    def update(
        self,
        slug: str,
        *,
        name: str | None = UNSET,
        mock_response: Mapping[str, Any] | None = UNSET,
        notification_url: str | None = UNSET,
        response_rules: Sequence[Mapping[str, Any]] | None = UNSET,
        signing_provider: str | None = UNSET,
        signing_secret: str | None = UNSET,
        signing_header: str | None = UNSET,
        show_email_extracts: bool = UNSET,
        site: EndpointSite = UNSET,
        email_fields: Sequence[Mapping[str, Any] | EmailField] | None = UNSET,
        forward_enabled: bool = UNSET,
        forward_url: str | None = UNSET,
        retention_days: int | None = UNSET,
        delete_after_delivery: bool = UNSET,
        layouts: Sequence[Mapping[str, Any] | Layout] | None = UNSET,
        agent_repo: str | None = UNSET,
    ) -> Endpoint:
        """Change an endpoint's settings.

        Only the arguments you pass change; ``None`` clears a setting.
        ``mock_response`` and ``response_rules`` take what :meth:`create` takes.

        ``email_fields`` replaces the named fields picked out of every email the
        endpoint captures (owner only, at most 20), each an
        :class:`~webhooks_cc.models.EmailField` or a dict such as
        ``{"name": "invoice", "from": "subject", "pattern": r"(INV-\\d+)"}``. A list
        :func:`~webhooks_cc.email.email_field_issues` finds fault with is refused
        before anything is sent.

        ``retention_days`` keeps requests fewer days than the plan does (``None``
        for the plan's); ``delete_after_delivery`` deletes each once every delivery
        is settled. ``layouts`` replaces how the endpoint reads its emails, as
        :class:`~webhooks_cc.models.Layout` objects or dicts in the shape the API
        takes (see https://webhooks.cc/docs/layouts); the server checks them, RE2
        included. All three are owner only, as is ``site``, which site's
        dashboard lists the endpoint (see :meth:`create`).

        ``agent_repo`` is the GitHub repository (``owner/name``) a coding agent
        fixes the endpoint's failed deliveries in (``None`` clears it, owner
        only): the dashboard's Open in T3 Code opens there, and delivery-failure
        alert emails link to a fix prompt. One that is not ``owner/name`` is
        refused before anything is sent.
        """
        _validate_segment(slug, "slug")
        if agent_repo is not UNSET:
            agent_repo = _agent_repo(agent_repo)
        if email_fields is not UNSET and email_fields is not None:
            issues = email_field_issues(email_fields)
            if issues:
                raise ValueError(f"email_fields: {issues[0]}")
            email_fields = [
                item.to_dict() if isinstance(item, EmailField) else dict(item)
                for item in email_fields
            ]
        fields: dict[str, Any] = {
            "name": name,
            "mockResponse": dict(mock_response)
            if isinstance(mock_response, Mapping)
            else mock_response,
            "notificationUrl": notification_url,
            "responseRules": [dict(rule) for rule in response_rules]
            if response_rules
            else response_rules,
            "signingProvider": signing_provider,
            "signingSecret": signing_secret,
            "signingHeader": signing_header,
            "showEmailExtracts": show_email_extracts,
            "site": site,
            "emailFields": email_fields,
            "forwardEnabled": forward_enabled,
            "forwardUrl": forward_url,
            "retentionDays": retention_days,
            "deleteAfterDelivery": delete_after_delivery,
            "agentRepo": agent_repo,
            "layouts": _layouts_body(layouts)
            if layouts is not UNSET and layouts is not None
            else layouts,
        }
        body = {key: value for key, value in fields.items() if value is not UNSET}
        return Endpoint.from_dict(self._client._api("PATCH", f"/endpoints/{slug}", body=body))

    def preview_layouts(
        self,
        slug: str,
        *,
        layouts: Sequence[Mapping[str, Any] | Layout] = UNSET,
        request_id: str | None = None,
    ) -> LayoutsPreview:
        """Which layout a captured email matches, with its fields and line items.

        Runs on ``request_id`` (by default the endpoint's newest email) with the
        saved layouts, or with ``layouts`` you have not saved. Nothing is saved and
        no pages are used: attachments show an earlier parse, never a new one.
        """
        _validate_segment(slug, "slug")
        body: dict[str, Any] = {}
        if request_id is not None:
            body["requestId"] = request_id
        if layouts is not UNSET:
            body["layouts"] = _layouts_body(layouts)
        return LayoutsPreview.from_dict(
            self._client._api("POST", f"/endpoints/{slug}/layouts/preview", body=body)
        )

    def preview_response(
        self,
        slug: str,
        *,
        request_id: str | None = None,
        mock_response: Mapping[str, Any] | None = UNSET,
        response_rules: Sequence[Mapping[str, Any]] | None = UNSET,
    ) -> ResponsePreview:
        """What a sender would get back for a captured request, without sending anything.

        Runs the response rules against the request ``request_id`` (by default the
        endpoint's newest HTTP request, or a sample when it has none) and fills in
        the placeholders. ``mock_response`` and ``response_rules`` try settings you
        have not saved, in the form :meth:`create` takes; ``None`` tries none at
        all, and leaving them out uses the saved ones.

        .. code-block:: python

            preview = client.endpoints.preview_response(
                endpoint.slug,
                response_rules=[
                    {
                        "conditions": [
                            {"field": "header", "name": "x-event", "op": "eq", "value": "ping"}
                        ],
                        "response": {"status": 202, "body": "{{ json.id }}", "headers": {}},
                    }
                ],
            )
            print(preview.rule, preview.response)
        """
        _validate_segment(slug, "slug")
        body: dict[str, Any] = {}
        if request_id is not None:
            body["requestId"] = request_id
        if mock_response is not UNSET:
            body["mockResponse"] = dict(mock_response) if mock_response is not None else None
        if response_rules is not UNSET:
            body["responseRules"] = (
                [dict(rule) for rule in response_rules] if response_rules is not None else None
            )
        return ResponsePreview.from_dict(
            self._client._api("POST", f"/endpoints/{slug}/responses/preview", body=body)
        )

    def delete(self, slug: str) -> None:
        """Delete an endpoint and everything it captured."""
        _validate_segment(slug, "slug")
        self._client._api("DELETE", f"/endpoints/{slug}")

    def favorite(self, slug: str) -> bool:
        """Mark an endpoint, your own or one a team shares with you, as a favourite.

        The dashboard lists favourites first and opens the first one by default. A
        favourite is yours alone: marking a shared endpoint changes nothing for anyone
        else. Idempotent; returns ``True``. Needs an account, so a sandbox token is
        refused (403)."""
        _validate_segment(slug, "slug")
        response = self._client._api("PUT", f"/endpoints/{slug}/favorite")
        return isinstance(response, Mapping) and response.get("favorite") is True

    def unfavorite(self, slug: str) -> bool:
        """Remove an endpoint from your favourites. Idempotent; returns ``False``, the
        endpoint's favourite state now."""
        _validate_segment(slug, "slug")
        response = self._client._api("DELETE", f"/endpoints/{slug}/favorite")
        return isinstance(response, Mapping) and response.get("favorite") is True

    def send(
        self,
        slug: str,
        *,
        method: str = "POST",
        headers: Mapping[str, str] | None = None,
        body: Any = None,
    ) -> httpx.Response:
        """Send a test request to an endpoint's capture URL."""
        _validate_segment(slug, "slug")
        upper = method.upper()
        if upper not in _ALLOWED_METHODS:
            raise ValueError(
                f'Invalid HTTP method: "{method}". Must be one of: {", ".join(_ALLOWED_METHODS)}'
            )
        out_headers = dict(headers or {})
        if body is not None and not any(key.lower() == "content-type" for key in out_headers):
            out_headers["Content-Type"] = "application/json"
        return self._client._send(
            upper,
            f"{self._client._webhook_url}/w/{slug}",
            out_headers,
            _body_bytes_or_text(body) if body is not None else None,
        )

    def send_template(
        self,
        slug: str,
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
    ) -> httpx.Response:
        """Send a provider's template webhook to an endpoint, signed with ``secret``."""
        _validate_segment(slug, "slug")
        info = TEMPLATE_METADATA.get(provider)
        if (info is None or info.secret_required) and not secret:
            raise ValueError(f'send_template requires a non-empty secret for provider "{provider}"')
        built = build_template_request(
            f"{self._client._webhook_url}/w/{slug}",
            provider=provider,
            secret=secret,
            template=template,
            event=event,
            body=body,
            method=method,
            headers=headers,
            timestamp=timestamp,
            message_id=message_id,
        )
        return self._client._send(built.method, built.url, built.headers, built.body)


class Requests:
    """Captured requests: list, wait for, stream, replay, download and delete them."""

    def __init__(self, client: WebhooksCC) -> None:
        self._client = client

    def list(
        self,
        slug: str,
        *,
        limit: int | None = None,
        since: float | None = None,
        kind: RequestKind | None = None,
        bodies: bool = True,
    ) -> builtins.list[Request]:
        """Requests an endpoint captured, newest first. ``since`` is in ms since the epoch.

        ``bodies=False`` leaves the bodies out, for a much smaller and faster answer:
        ``body_omitted`` is then true, ``size`` still gives the body's length and
        ``get`` returns the body.
        """
        _validate_segment(slug, "endpoint slug")
        params = {"extracts": "true"}
        if limit is not None:
            params["limit"] = str(int(limit))
        if since is not None:
            params["since"] = str(int(since))
        if kind is not None:
            params["kind"] = kind
        if not bodies:
            params["bodies"] = "false"
        hold = _HOLD.get()
        once_within_ms: float | None = None
        if hold is not None and hold.ms is not None and self._client._long_poll:
            hold.sent = True
            hold.ms = min(hold.ms, _hold_within(self._client._timeout_ms))
            once_within_ms = hold.ms + _answer_room(self._client._timeout_ms)
            params["wait"] = f"{math.ceil(hold.ms) / 1000:.3f}"
            if hold.cursor:
                params["cursor"] = hold.cursor
            else:
                # From the oldest on: an answer that starts at the newest may lack room
                # for the others.
                params.setdefault("since", "0")
        headers = httpx.Headers()
        try:
            items = self._client._api(
                "GET",
                f"/endpoints/{slug}/requests",
                params=params,
                retries_until_ms=hold.until_ms if hold is not None else None,
                once_within_ms=once_within_ms,
                on_headers=headers.update,
            )
        except TimeoutError as error:
            if hold is not None:
                hold.cut = error._at_deadline
            raise
        if hold is not None and hold.sent:
            hold.next = headers.get("X-Wait-Cursor") or None
        return [Request.from_dict(item) for item in items or []]

    def list_paginated(
        self,
        slug: str,
        *,
        limit: int | None = None,
        cursor: str | None = None,
        kind: RequestKind | None = None,
        bodies: bool = True,
    ) -> RequestPage:
        """One page of captured requests; pass the returned ``cursor`` for the next.

        ``bodies=False`` leaves the bodies out, as in ``list``.
        """
        _validate_segment(slug, "endpoint slug")
        params = {"extracts": "true"}
        if limit is not None:
            params["limit"] = str(int(limit))
        if cursor is not None:
            params["cursor"] = cursor
        if kind is not None:
            params["kind"] = kind
        if not bodies:
            params["bodies"] = "false"
        page = self._client._api("GET", f"/endpoints/{slug}/requests/paginated", params=params)
        return RequestPage(
            items=[Request.from_dict(item) for item in page.get("items") or []],
            cursor=page.get("cursor") if isinstance(page.get("cursor"), str) else None,
            has_more=page.get("hasMore") is True,
        )

    def get(self, request_id: str) -> Request:
        _validate_segment(request_id, "request id")
        return Request.from_dict(
            self._client._api("GET", f"/requests/{request_id}", params={"extracts": "true"})
        )

    def raw(self, request_id: str) -> bytes:
        """A captured email's exact message (RFC 5322 bytes).

        Whatever its size when the email was kept in storage (``email.stored``);
        otherwise only when the message was at most 1 MiB. Raises
        :class:`~webhooks_cc.errors.NotFoundError` when the message was not kept, and
        :class:`~webhooks_cc.errors.WebhooksCCError` (400) for an HTTP request.
        """
        _validate_segment(request_id, "request id")
        return self._client._download(f"/requests/{request_id}/raw").content

    def attachment(self, request_id: str, index: int) -> AttachmentDownload:
        """One attachment of a stored email (``email.stored``), by its index in
        ``email.attachments`` (0 to 99): its bytes, file name and type.

        Raises :class:`~webhooks_cc.errors.NotFoundError` when the email has no such
        attachment or its contents were not kept.
        """
        _validate_segment(request_id, "request id")
        if isinstance(index, bool) or not isinstance(index, int) or not 0 <= index <= 99:
            raise ValueError("index must be a whole number from 0 to 99")
        return self._client._download(f"/requests/{request_id}/attachments/{index}")

    def wait_for(
        self,
        slug: str,
        *,
        timeout: Duration = _DEFAULT_TIMEOUT_MS,
        poll_interval: Duration = 500,
        match: Matcher | None = None,
        since: float | None = None,
    ) -> Request:
        """Wait until a request (matching ``match``, if given) arrives.

        Looks back five minutes unless ``since`` (ms since the epoch) is
        given, so a request that arrived just before waiting began counts. The
        server answers as soon as something arrives; ``poll_interval`` is the pace
        when it cannot hold the call open.
        Raises :class:`~webhooks_cc.errors.TimeoutError` when time runs out. When the
        server does not hold its calls, the wait also ends after 10,000 checks: about
        83 minutes at the default pace.
        """
        return self.wait_for_all(
            slug, count=1, timeout=timeout, poll_interval=poll_interval, match=match, since=since
        )[0]

    def wait_for_all(
        self,
        slug: str,
        *,
        count: int,
        timeout: Duration = _DEFAULT_TIMEOUT_MS,
        poll_interval: Duration = 500,
        match: Matcher | None = None,
        since: float | None = None,
    ) -> builtins.list[Request]:
        """Wait until ``count`` matching requests have arrived; returns them oldest first."""
        _validate_segment(slug, "endpoint slug")
        return _collect(
            lambda start, limit: self.list(slug, since=start, limit=limit),
            count=count,
            timeout=timeout,
            poll_interval=poll_interval,
            match=match,
            since=since,
            slug=slug,
        )

    def search(
        self,
        *,
        slug: str | None = None,
        method: str | None = None,
        kind: RequestKind | None = None,
        q: str | None = None,
        from_: float | str | None = None,
        to: float | str | None = None,
        limit: int | None = None,
        offset: int | None = None,
        order: Literal["asc", "desc"] | None = None,
    ) -> builtins.list[Request]:
        """Search retained requests: ``q`` is found as a substring of the path, the
        headers and the body, and of an email's decoded subject, text and addresses.

        Returns at most ``limit`` matches (50 by default), newest first unless
        ``order="asc"``. A search reads a long history in pages; this follows them
        until it has ``limit`` matches, the whole range was read, or 25 seconds
        have passed, so a rare term in a long history can return fewer matches
        than exist. :meth:`search_page` reads one page and says how far it got.

        When the server is busy with other searches (a 429 ``search_busy``), this
        waits as long as the server asks and tries the page again while that fits
        in the 25 seconds; after that it returns what it has, or raises
        :class:`~webhooks_cc.errors.RateLimitError` when it has read no page yet.

        Each result's ``id`` is the request's own id, as :meth:`get` takes it.
        ``from_`` and ``to`` take ms since the epoch, or a duration ago (``"1h"``).
        """
        params = _search_params(slug, method, kind, q, from_, to)
        if order is not None:
            params["order"] = order
        wanted = _SEARCH_DEFAULT_LIMIT if limit is None else max(1, int(limit))
        deadline = time.monotonic() * 1000 + _SEARCH_DEADLINE_MS
        found: builtins.list[Request] = []
        cursor: str | None = None
        while True:
            page_params = dict(params)
            if limit is not None or found:
                page_params["limit"] = str(wanted - len(found))
            # The cursor carries what is left of the offset.
            if offset is not None and cursor is None:
                page_params["offset"] = str(int(offset))
            try:
                page = self._search_page(page_params, cursor, deadline + _SEARCH_DEADLINE_GRACE_MS)
            except TimeoutError as error:
                # Cut short by the deadline, not by the client's own timeout: the
                # search ends with what it has.
                if cursor is None or error.timeout_ms >= self._client._timeout_ms:
                    raise
                break
            except RateLimitError as error:
                # Only a busy search server is waited out, and only a wait that no
                # longer fits ends the search with what it has.
                if error.code != "search_busy":
                    raise
                if _wait_out_busy_search(error, deadline):
                    continue
                if cursor is None:
                    raise
                break
            found.extend(page.requests)
            cursor = page.cursor
            if (
                len(found) >= wanted
                or page.complete
                or cursor is None
                or time.monotonic() * 1000 >= deadline
            ):
                break
        return found[:wanted]

    def search_page(
        self,
        *,
        slug: str | None = None,
        method: str | None = None,
        kind: RequestKind | None = None,
        q: str | None = None,
        from_: float | str | None = None,
        to: float | str | None = None,
        limit: int | None = None,
        offset: int | None = None,
        order: Literal["asc", "desc"] | None = None,
        cursor: str | None = None,
    ) -> SearchPage:
        """One page of a search, and how far it read.

        The server reads for about two seconds and answers with what it found, so
        a page can be short or empty without being the end: ``complete`` says
        whether the whole range was read, and ``cursor`` reads on. Pass the same
        filters with the ``cursor`` of the page before; ``offset`` belongs to the
        first page only and is left out with a cursor (the cursor carries what is
        left of it). ``limit`` is at most 200 a page (50 by default).

        Raises :class:`~webhooks_cc.errors.InvalidCursorError` for a cursor the
        server did not issue for this search. Keep the bounds of ``from_`` and
        ``to`` the same across pages: pass times, since a duration is counted
        back from each call.
        """
        cursor = cursor or None  # an empty cursor is no cursor
        params = _search_params(slug, method, kind, q, from_, to)
        if limit is not None:
            params["limit"] = str(int(limit))
        if offset is not None and cursor is None:
            params["offset"] = str(int(offset))
        if order is not None:
            params["order"] = order
        return self._search_page(params, cursor)

    def _search_page(
        self, params: dict[str, str], cursor: str | None, deadline_ms: float | None = None
    ) -> SearchPage:
        params = {**params, "paged": "true"}
        if cursor is not None:
            params["cursor"] = cursor
        response = self._client._call(
            "GET", "/search/requests", params=params, deadline_ms=deadline_ms
        )
        items = response.json() if response.content else []
        next_cursor = response.headers.get("x-search-cursor") or None
        complete = response.headers.get("x-search-complete")
        return SearchPage(
            requests=[Request.from_dict(item) for item in items or []],
            # A server that sends no progress has nothing more to give.
            complete=js_trim(complete).lower() == "true"
            if complete is not None
            else next_cursor is None,
            searched_until=_int_header(response.headers, "x-search-searched-until"),
            cursor=next_cursor,
        )

    def count(
        self,
        *,
        slug: str | None = None,
        method: str | None = None,
        kind: RequestKind | None = None,
        q: str | None = None,
        from_: float | str | None = None,
        to: float | str | None = None,
    ) -> int:
        """How many retained requests match the search.

        Without ``q`` and ``method`` the count is exact. With them the server
        counts a long history in stretches; this adds them up until the count is
        exact or 25 seconds have passed, and then returns what it counted, which
        is a lower bound. :meth:`count_page` says whether a count is exact. A busy
        server (a 429 ``search_busy``) is waited out as :meth:`search` does.
        """
        params = _search_params(slug, method, kind, q, from_, to)
        deadline = time.monotonic() * 1000 + _SEARCH_DEADLINE_MS
        total = 0
        cursor: str | None = None
        while True:
            try:
                page = self._count_page(params, cursor, deadline + _SEARCH_DEADLINE_GRACE_MS)
            except TimeoutError as error:
                if cursor is None or error.timeout_ms >= self._client._timeout_ms:
                    raise
                return total
            except RateLimitError as error:
                if error.code != "search_busy":
                    raise
                if _wait_out_busy_search(error, deadline):
                    continue
                if cursor is None:
                    raise
                return total
            total += page.count
            cursor = page.cursor
            if page.exact or cursor is None or time.monotonic() * 1000 >= deadline:
                return total

    def count_page(
        self,
        *,
        slug: str | None = None,
        method: str | None = None,
        kind: RequestKind | None = None,
        q: str | None = None,
        from_: float | str | None = None,
        to: float | str | None = None,
        cursor: str | None = None,
    ) -> CountPage:
        """One count, and whether it is exact.

        Without ``q`` and ``method`` a count is always exact. With them, the
        server counts for about two seconds: when ``exact`` is ``False``,
        ``count`` covers the requests back to ``searched_until``, and the same
        filters with ``cursor`` count the next stretch (the counts add up).

        Raises :class:`~webhooks_cc.errors.InvalidCursorError` for a cursor the
        server did not issue for this search.
        """
        return self._count_page(_search_params(slug, method, kind, q, from_, to), cursor or None)

    def _count_page(
        self, params: dict[str, str], cursor: str | None, deadline_ms: float | None = None
    ) -> CountPage:
        params = {**params, "paged": "true"}
        if cursor is not None:
            params["cursor"] = cursor
        data = self._client._api(
            "GET", "/search/requests/count", params=params, deadline_ms=deadline_ms
        )
        if not isinstance(data, Mapping):
            data = {}
        until = data.get("searchedUntil")
        count = data.get("count")
        next_cursor = data.get("cursor")
        next_cursor = next_cursor if isinstance(next_cursor, str) and next_cursor else None
        exact = data.get("exact")
        return CountPage(
            count=int(count)
            if isinstance(count, (int, float)) and not isinstance(count, bool)
            else 0,
            # A server that does not say counted everything it will.
            exact=exact if isinstance(exact, bool) else next_cursor is None,
            searched_until=int(until)
            if isinstance(until, (int, float)) and not isinstance(until, bool)
            else None,
            cursor=next_cursor,
        )

    def clear(self, slug: str, *, before: float | str | None = None) -> None:
        """Delete an endpoint's requests: all of them, or those ``before`` a time.

        ``before`` takes ms since the epoch, or a duration ago (``"1h"``).
        """
        _validate_segment(slug, "endpoint slug")
        params = {}
        if before is not None:
            params["before"] = str(int(_resolve_time(before)))
        # Without ``before`` the server clears up to its own clock, so a repeat after a
        # clear that went through would delete what arrived since.
        self._client._api(
            "DELETE", f"/endpoints/{slug}/requests", params=params, repeatable=before is not None
        )

    def replay(self, request_id: str, target_url: str) -> httpx.Response:
        """Send a captured request again, to any URL, with its method, headers and exact body.

        Hop-by-hop headers, credentials and headers added by proxies are left out.
        """
        _validate_segment(request_id, "request id")
        _validate_url(target_url, "target_url")
        captured = self.get(request_id)
        if captured.is_email:
            raise ValueError(
                f"Request {request_id} is a captured email, which cannot be replayed as an "
                "HTTP request. Turn on forwarding to deliver emails to a URL."
            )
        headers = {
            key: value
            for key, value in captured.headers.items()
            if key.lower() not in _REPLAY_SKIPPED_HEADERS
        }
        body: str | bytes | None = None
        if captured.method.upper() not in ("GET", "HEAD"):
            raw = _decode_base64(captured.body_raw) if captured.body_raw else None
            body = raw if raw is not None else captured.body
        return self._client._send(captured.method, target_url, headers, body)

    def subscribe(
        self,
        slug: str,
        *,
        timeout: Duration | None = None,
        reconnect: bool = False,
        max_reconnect_attempts: int = 5,
        reconnect_backoff: Duration = 1000,
        idle_timeout: Duration = 90_000,
        on_reconnect: Callable[[int], None] | None = None,
    ) -> Iterator[Request]:
        """Requests as they arrive, over a server-sent event stream.

        .. code-block:: python

            for request in client.requests.subscribe(slug, timeout="5m", reconnect=True):
                print(request.method, request.path)

        The iterator ends at ``timeout``, when the endpoint is deleted, or when
        you stop iterating. The server rotates every connection after 30
        minutes; with ``reconnect=True`` the stream follows, resuming after
        the last request so none is missed, and also recovers from dropped
        connections (``max_reconnect_attempts`` in a row, backing off from
        ``reconnect_backoff``). Without it, the iterator ends at the first
        rotation. ``idle_timeout`` (default 90 s, three keepalives) drops a
        connection that went silent; without ``reconnect`` that raises
        :class:`~webhooks_cc.errors.TimeoutError`.

        Streamed requests carry no parsed email; read it with ``client.emails.get(request.id)``.
        """
        _validate_segment(slug, "slug")
        return _subscribe(
            self._client,
            slug,
            timeout_ms=parse_duration(timeout) if timeout is not None else None,
            reconnect=reconnect,
            max_attempts=max(0, int(max_reconnect_attempts)),
            backoff_ms=parse_duration(reconnect_backoff),
            idle_ms=parse_duration(idle_timeout),
            on_reconnect=on_reconnect,
        )


class Emails:
    """Email captured at ``{slug}@mailhooks.cc`` and ``{slug}+{tag}@mailhooks.cc``.

    Use a fresh tag per test run to find your own email:

    .. code-block:: python

        run = f"signup-{uuid.uuid4().hex[:8]}"
        sign_up(client.emails.address(slug, run))
        email = client.emails.wait_for(slug, tag=run)
        code = extract_code(email)
    """

    def __init__(self, client: WebhooksCC) -> None:
        self._client = client

    def address(self, endpoint: str | Endpoint, tag: str | None = None) -> str:
        """The address an endpoint receives email at, optionally with a tag.

        Pass the :class:`Endpoint` to use the address the server reports; a
        slug uses the client's ``email_domain``.
        """
        if isinstance(endpoint, Endpoint) and endpoint.email_address:
            if tag is None:
                return endpoint.email_address
            local, _, domain = endpoint.email_address.rpartition("@")
            if not is_valid_email_tag(tag, local):
                raise ValueError(f'Invalid email tag: "{tag}"')
            return f"{local}+{tag}@{domain}"
        slug = endpoint.slug if isinstance(endpoint, Endpoint) else endpoint
        return email_address(slug, tag, self._client._email_domain)

    def list(
        self,
        slug: str,
        *,
        tag: str | None = UNSET,
        subject: str | re.Pattern[str] | None = None,
        from_: str | re.Pattern[str] | None = None,
        to: str | re.Pattern[str] | None = None,
        limit: int = 50,
        since: float | None = None,
    ) -> builtins.list[Request]:
        """Emails an endpoint captured, newest first, filtered like :func:`match_email`."""
        matches = match_email(tag=tag, subject=subject, from_=from_, to=to)
        return [
            request
            for request in self._client.requests.list(slug, kind="email", limit=limit, since=since)
            if matches(request)
        ]

    def get(self, request_id: str) -> Request:
        """One captured email, with the endpoint's named fields (``email_fields``) and the
        reply text (``reply_text``). Raises :class:`NotFoundError` for anything else."""
        request = self._client.requests.get(request_id)
        if not is_email_request(request):
            raise NotFoundError(f"Request {request_id} is not a captured email")
        return request

    def latest(
        self,
        slug: str,
        *,
        tag: str | None = UNSET,
        subject: str | re.Pattern[str] | None = None,
        from_: str | re.Pattern[str] | None = None,
        to: str | re.Pattern[str] | None = None,
    ) -> Request | None:
        """The newest email matching the criteria, or ``None``."""
        emails = self.list(slug, tag=tag, subject=subject, from_=from_, to=to, limit=100)
        return max(emails, key=lambda email: email.received_at, default=None)

    def wait_for(
        self,
        slug: str,
        *,
        tag: str | None = UNSET,
        subject: str | re.Pattern[str] | None = None,
        from_: str | re.Pattern[str] | None = None,
        to: str | re.Pattern[str] | None = None,
        timeout: Duration = 60_000,
        poll_interval: Duration = 1000,
        since: float | None = None,
        match: Matcher | None = None,
    ) -> Request:
        """Wait until an email matching the criteria arrives (default timeout 60 s).

        Looks back five minutes unless ``since`` is given.
        """
        return self.wait_for_all(
            slug,
            count=1,
            tag=tag,
            subject=subject,
            from_=from_,
            to=to,
            timeout=timeout,
            poll_interval=poll_interval,
            since=since,
            match=match,
        )[0]

    def wait_for_all(
        self,
        slug: str,
        *,
        count: int,
        tag: str | None = UNSET,
        subject: str | re.Pattern[str] | None = None,
        from_: str | re.Pattern[str] | None = None,
        to: str | re.Pattern[str] | None = None,
        timeout: Duration = 60_000,
        poll_interval: Duration = 1000,
        since: float | None = None,
        match: Matcher | None = None,
    ) -> builtins.list[Request]:
        """Wait until ``count`` matching emails have arrived; returns them oldest first."""
        _validate_segment(slug, "endpoint slug")
        criteria = match_email(tag=tag, subject=subject, from_=from_, to=to)
        return _collect(
            lambda start, limit: self._client.requests.list(
                slug, since=start, limit=limit, kind="email"
            ),
            count=count,
            timeout=timeout,
            poll_interval=poll_interval,
            match=lambda request: criteria(request) and (match is None or match(request)),
            since=since,
            noun="email",
            slug=slug,
            criteria=_describe_email_criteria(tag=tag, subject=subject, from_=from_, to=to),
            filtered=match is not None,
        )

    def send_test(self, slug: str, *, tag: str | None = None) -> SendTestEmailResult:
        """Deliver a sample email (with a code and a link) to an endpoint.

        It is captured and counted like any other email, but does not travel
        over SMTP, so no sender checks run on it.
        """
        _validate_segment(slug, "endpoint slug")
        if tag is not None and not is_valid_email_tag(tag, slug):
            raise ValueError(f'Invalid email tag: "{tag}"')
        body: dict[str, Any] = {"slug": slug}
        if tag is not None:
            body["tag"] = tag
        result = self._client._api("POST", "/send-test-email", body=body)
        return SendTestEmailResult(
            status=str(result.get("status") or ""),
            request_id=result.get("requestId")
            if isinstance(result.get("requestId"), str)
            else None,
            raw=dict(result),
        )

    def render(
        self,
        request_id: str,
        *,
        format: Literal["json", "postmark", "sendgrid", "mailgun", "cloudmailin"],
        mailgun_signing_key: str | None = None,
        body_encoding: Literal["base64"] | None = None,
    ) -> RenderedEmail:
        """A captured email in an inbound mail provider's shape, rendered by webhooks.cc.

        ``format`` is ``"postmark"`` (Postmark's inbound JSON), ``"sendgrid"``
        (SendGrid's Inbound Parse form), ``"mailgun"`` (a Mailgun route's form, its
        ``signature`` computed with ``mailgun_signing_key`` when you pass your Mailgun
        HTTP webhook signing key) or ``"cloudmailin"`` (CloudMailin's JSON
        Normalized format), or ``"json"`` for the ``email.received`` JSON, unsigned,
        with the endpoint's named fields. Post it to the handler you wrote for that
        provider to test it against real mail. The body is text, so SendGrid and
        Mailgun forms leave binary attachments out; with ``body_encoding="base64"``
        it is the exact bytes, every file included, and ``rendered.content`` is
        what to post:

        .. code-block:: python

            rendered = client.emails.render(email.id, format="postmark")
            response = client.send_to(
                "http://localhost:8000/inbound/postmark",
                body=rendered.body,
                headers=rendered.headers,
            )
        """
        _validate_segment(request_id, "request id")
        if format != "json" and format not in INBOUND_EMAIL_FORMATS:
            raise ValueError(f'Unknown inbound format: "{format}"')
        body: dict[str, Any] = {"format": format}
        if mailgun_signing_key:
            body["mailgunSigningKey"] = mailgun_signing_key
        if body_encoding is not None:
            if body_encoding != "base64":
                raise ValueError('body_encoding must be "base64" or None')
            body["bodyEncoding"] = body_encoding
        return RenderedEmail.from_dict(
            self._client._api("POST", f"/requests/{request_id}/render", body=body)
        )


class Forwarding:
    """The signing secret of an endpoint's forwarding, for verifying what it delivers.

    It is the secret of the endpoint's primary destination; :class:`Destinations`
    reads and rotates each destination's own.
    """

    def __init__(self, client: WebhooksCC) -> None:
        self._client = client

    def secret(self, slug: str) -> str:
        """The endpoint's ``whsec_`` signing secret.

        Raises :class:`NotFoundError` until a forwarding URL was saved.
        """
        _validate_segment(slug, "endpoint slug")
        return str(self._client._api("GET", f"/endpoints/{slug}/forwarding")["secret"])

    def rotate_secret(self, slug: str) -> str:
        """Replace the signing secret.

        Every delivery from now on, retries included, uses the new one.
        """
        _validate_segment(slug, "endpoint slug")
        return str(self._client._api("POST", f"/endpoints/{slug}/forwarding")["secret"])


_UUID = re.compile(r"^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$")


class Shares:
    """Previews of local sites (``whk share``) and live tunnels (``whk tunnel --live``).

    Previews are served at ``<name>.sharehooks.cc``; Free previews get a random
    name ending in ``-free`` and a time limit. Everything here works with an API
    key or a connected agent, so an agent never needs the dashboard.
    """

    def __init__(self, client: WebhooksCC) -> None:
        self._client = client

    def list(self, state: Literal["live", "ended"] | None = None) -> TunnelShareList:
        """Your previews and live tunnels (live first, then the latest that ended),
        with this month's data, your limits, where you stand on names, and ``hints``:
        next steps as ``whk`` commands."""
        if state is not None and state not in ("live", "ended"):
            raise ValueError('state must be "live" or "ended"')
        params = {"state": state} if state else None
        return TunnelShareList.from_dict(self._client._api("GET", "/shares", params=params))

    def stop(self, share_id: str) -> TunnelStopResult:
        """Stop a preview or live tunnel. Its CLI is told why and exits.

        ``stopped`` is False when it had already ended; ``edge_reached`` is
        False when the edge could not be told at once (it ends at the next
        sync)."""
        _validate_segment(share_id, "share id")
        answer = self._client._api("POST", f"/shares/{share_id}/stop", body={})
        return TunnelStopResult.from_dict(answer if isinstance(answer, Mapping) else {})

    def requests(self, share_id: str) -> TunnelVisits:
        """The last visitor requests to a preview (no addresses, a number per
        visitor), newest first."""
        _validate_segment(share_id, "share id")
        return TunnelVisits.from_dict(self._client._api("GET", f"/shares/{share_id}/requests"))

    def start(
        self,
        port: int | None = None,
        *,
        path: str | None = None,
        name: str | None = None,
        password: str | None = None,
        whk_path: str | None = None,
        tunnel_url: str | None = None,
        on_event: Callable[[ShareEvent], None] | None = None,
        on_request: Callable[[ShareRequestEvent], None] | None = None,
        on_notice: Callable[[str], None] | None = None,
        timeout: float = 60.0,
    ) -> LiveShare:
        """Share a local port, a folder or an HTML file at a public link with this client's
        account, by running the whk CLI (see :func:`webhooks_cc.share`). Returns once the
        link works.

        A client with an API key passes it to whk; one acting for a connected agent
        has whk read the same agent credential file, so the share belongs to the
        account this client sees, never this machine's own whk login.
        """
        client = self._client
        common: dict[str, Any] = {
            "path": path,
            "name": name,
            "password": password,
            "whk_path": whk_path,
            "base_url": client._base_url,
            "tunnel_url": tunnel_url,
            "on_event": on_event,
            "on_request": on_request,
            "on_notice": on_notice,
            "timeout": timeout,
        }
        if client._api_key:
            return share(port, api_key=client._api_key, **common)
        agent_file = client._agent_file()
        if agent_file is not None:
            return share(port, auth="agent", agent_file=agent_file, **common)
        raise WebhooksCCError(
            0,
            "shares.start() needs a client with an API key or one from "
            "WebhooksCC.connected(): whk must share as the same account.",
        )


class Names:
    """Reserved preview names (Pro and Business): ``<name>.sharehooks.cc``.

    Your own names count against your plan; a team's names count against the team
    (the plan's names per seat times its seats).
    """

    def __init__(self, client: WebhooksCC) -> None:
        self._client = client

    def list(self) -> TunnelNameList:
        """Your names and your teams' names, with how many each may keep."""
        return TunnelNameList.from_dict(self._client._api("GET", "/tunnel-names"))

    def reserve(self, name: str, *, team: str | None = None) -> TunnelName:
        """Reserve a name. With ``team`` (a team id, or the name of one of your teams)
        it belongs to that team and every member may share under it."""
        _validate_segment(name, "name")
        body: dict[str, Any] = {"name": name}
        if team:
            body["team"] = self._team_id(team)
        data = self._client._api("POST", "/tunnel-names", body=body)
        shown = data.get("name") if isinstance(data, Mapping) else None
        return TunnelName.from_dict(shown if isinstance(shown, Mapping) else {"name": name})

    def release(self, name: str) -> None:
        """Release a name you reserved (or, for a team name, as the team's owner).
        Previews running under it stop."""
        _validate_segment(name, "name")
        self._client._api("DELETE", f"/tunnel-names/{name}")

    def set_password(self, name: str, password: str) -> None:
        """Put a password on every preview under this name (8 to 200 characters)."""
        _validate_segment(name, "name")
        if not isinstance(password, str) or not 8 <= len(password) <= 200:
            raise ValueError("password must be 8 to 200 characters")
        self._client._api("PUT", f"/tunnel-names/{name}/password", body={"password": password})

    def clear_password(self, name: str) -> None:
        """Remove the name's password."""
        _validate_segment(name, "name")
        self._client._api("DELETE", f"/tunnel-names/{name}/password")

    def _team_id(self, team: str) -> str:
        """A team id as given, or the id of the one team of yours with that name."""
        if _UUID.match(team):
            return team
        teams = self._client._api("GET", "/teams")
        rows = teams if isinstance(teams, builtins.list) else []
        exact = [t for t in rows if isinstance(t, Mapping) and t.get("id") == team]
        if exact:
            return str(exact[0]["id"])
        named = [
            t
            for t in rows
            if isinstance(t, Mapping) and str(t.get("name") or "").lower() == team.lower()
        ]
        if len(named) == 1:
            return str(named[0]["id"])
        if not named:
            raise ValueError(f"No team of yours is called {team!r}")
        raise ValueError(f"Several of your teams are called {team!r}: pass the team id")


class Billing:
    """Checkout links: paying stays with the person, and an agent hands them a ready
    checkout instead of sending them to find the right page.

    A link charges nothing until the person enters their own card on Polar's page,
    so no approval is asked for. At most 5 links an hour and 3 open at once per
    account; a team's purchases need the team's owner.
    """

    def __init__(self, client: WebhooksCC) -> None:
        self._client = client

    def create_checkout(
        self,
        kind: Literal["plan", "team_plan", "blocks", "monthly_blocks", "overage"],
        *,
        plan: Literal["pro", "business", "team", "team_business"] | None = None,
        interval: Literal["month", "year"] | None = None,
        seats: int | None = None,
        blocks: int | None = None,
        resource: Literal["requests", "pages", "domains"] | None = None,
        team_id: str | None = None,
    ) -> CheckoutLink:
        """A Polar checkout link for something the account (or a team you own) can buy.

        ``kind`` is ``"plan"`` (``plan`` pro or business), ``"team_plan"`` (``team_id``,
        ``seats``, ``plan`` team or team_business), ``"blocks"`` (one-time, ``blocks``),
        ``"monthly_blocks"`` (``blocks`` in all, only ever more than now) or
        ``"overage"``. Show the person ``url``: they open it signed in as the
        account's owner (the team's owner for a team) and pay on Polar's page.
        Then call :meth:`wait_for_checkout`.
        """
        body: dict[str, Any] = {"kind": kind}
        for key, value in (
            ("plan", plan),
            ("interval", interval),
            ("seats", seats),
            ("blocks", blocks),
            ("resource", resource),
            ("teamId", team_id),
        ):
            if value is not None:
                body[key] = value
        data = self._client._api("POST", "/billing/checkouts", body=body)
        return CheckoutLink.from_dict(_checkout_of(data))

    def get_checkout(self, checkout_id: str) -> CheckoutLink:
        """Where a checkout link stands: open, paid, expired or superseded, what it
        buys and, once paid, what was bought (``bought``, ``matches``)."""
        _validate_segment(checkout_id, "checkout id")
        data = self._client._api("GET", f"/billing/checkouts/{checkout_id}")
        return CheckoutLink.from_dict(_checkout_of(data))

    def wait_for_checkout(
        self,
        checkout_id: str,
        *,
        timeout: Duration | None = None,
        poll_interval: Duration = 3000,
        expired_grace: Duration = 60_000,
    ) -> CheckoutLink:
        """Wait until the person pays and return the paid link. Raises
        :class:`CheckoutExpiredError` when it expires first (for a link the
        person opened that expired under 20 minutes ago, after polling for
        ``expired_grace`` more, a minute by default, since a payment Polar
        confirms late can still turn it paid; at once otherwise),
        :class:`CheckoutSupersededError` when its purchase was undone as a duplicate,
        and :class:`TimeoutError` when ``timeout`` passes first (default:
        until it expires). The expired error's ``reason`` is ``"unsettled"`` when
        the person may have paid, ``"cancelled"`` when the link was cancelled. A
        poll that fails for now (a 5xx, a 429, a network error or a timed-out
        poll) is tried again until the deadline;
        without a ``timeout``, the tenth such failure in a row is raised, so a
        wait cannot retry for good. Any other failure is raised at once. Polls at
        least a second apart. ``matches`` ``None`` on the paid link is not known
        yet, never a mismatch."""
        _validate_segment(checkout_id, "checkout id")
        interval = max(1000.0, parse_duration(poll_interval))
        grace = max(0.0, parse_duration(expired_grace))
        timeout_ms = None if timeout is None else parse_duration(timeout)
        deadline = None if timeout_ms is None else time.monotonic() * 1000 + timeout_ms
        # When the link first read expired, while it may still turn paid, and
        # how it read then.
        expired_at: float | None = None
        reason: CheckoutExpiredReason | None = None
        # Polls that failed for now in a row.
        failures = 0

        def expired_error() -> CheckoutExpiredError:
            return CheckoutExpiredError(checkout_id, reason=reason)

        def timed_out() -> Exception:
            if expired_at is not None:
                return expired_error()
            return TimeoutError(timeout_ms or 0, "Timed out waiting for the checkout to be paid")

        while True:
            if deadline is not None and time.monotonic() * 1000 >= deadline:
                raise timed_out()
            wait = interval
            try:
                answer = self._client._api(
                    "GET", f"/billing/checkouts/{checkout_id}", deadline_ms=deadline
                )
            except (httpx.TransportError, TimeoutError, RateLimitError, WebhooksCCError) as error:
                if not _fails_for_now(error):
                    raise
                # Without a deadline, a failure that keeps coming back is no
                # longer for now.
                failures += 1
                if deadline is None and failures >= _CHECKOUT_WAIT_MAX_FAILURES:
                    raise
                # Our side, a rate limit or the network: poll again until the
                # deadline, after as long as the server asked.
                if isinstance(error, RateLimitError) and error.retry_after is not None:
                    wait = max(interval, error.retry_after * 1000.0)
                if deadline is not None:
                    left = deadline - time.monotonic() * 1000
                    if left <= 0:
                        raise timed_out() from None
                    wait = min(wait, left)
                _sleep_ms(wait)
                continue
            failures = 0
            checkout = CheckoutLink.from_dict(_checkout_of(answer))
            if checkout.status == "paid":
                return checkout
            if checkout.status == "superseded":
                raise CheckoutSupersededError(checkout_id)
            if checkout.status == "expired":
                reason = checkout.expired_reason
                if not _may_still_be_paid(checkout):
                    raise expired_error()
                now = time.monotonic() * 1000
                if expired_at is None:
                    expired_at = now
                if now - expired_at >= grace:
                    raise expired_error()
            else:
                expired_at = None
                reason = None
            if deadline is not None:
                left = deadline - time.monotonic() * 1000
                if left <= 0:
                    raise timed_out()
                wait = min(interval, left)
            _sleep_ms(wait)

    def cancel_checkout(self, checkout_id: str) -> CheckoutLink:
        """Cancel a checkout link the person has not opened yet, so it can no longer
        be paid, and return it (now ``expired``). One already opened has a Polar
        checkout that cannot be ended, so the server answers 409 (it expires on its
        own), as it does for a paid link."""
        _validate_segment(checkout_id, "checkout id")
        data = self._client._api("DELETE", f"/billing/checkouts/{checkout_id}")
        return CheckoutLink.from_dict(_checkout_of(data))


# How many polls in a row a wait with no deadline lets fail for now before it
# raises the last failure (wait_for_checkout()).
_CHECKOUT_WAIT_MAX_FAILURES = 10


def _fails_for_now(error: Exception) -> bool:
    """Whether a failed poll is worth asking again until the wait's deadline: our
    side (5xx), a rate limit, a poll that timed out, or the network. The API's
    refusals (a 401, a 404 and the like) are final."""
    if isinstance(error, (httpx.TransportError, TimeoutError, RateLimitError)):
        return True
    return isinstance(error, WebhooksCCError) and error.status_code >= 500


def _checkout_of(data: Any) -> Mapping[str, Any]:
    checkout = data.get("checkout") if isinstance(data, Mapping) else None
    return checkout if isinstance(checkout, Mapping) else {}


def _layouts_body(layouts: Sequence[Mapping[str, Any] | Layout]) -> list[dict[str, Any]]:
    """Layouts as the API takes them."""
    if isinstance(layouts, (str, Mapping)):
        raise ValueError("layouts must be a list of layouts")
    return [item.to_dict() if isinstance(item, Layout) else dict(item) for item in layouts]


# The keyword arguments of Destinations.create() and update(), and the JSON fields they set.
_DESTINATION_FIELDS = {
    "url": "url",
    "name": "name",
    "enabled": "enabled",
    "http": "http",
    "email": "email",
    "format": "format",
    "filter": "filter",
    "body_template": "bodyTemplate",
    "message_template": "messageTemplate",
    "mailgun_signing_key": "mailgunSigningKey",
    "headers": "headers",
    "append_path": "appendPath",
    "retry_seconds": "retrySeconds",
    "keep_order": "keepOrder",
    "sent_field": "sentField",
    "throttle_seconds": "throttleSeconds",
    "delay_seconds": "delaySeconds",
    "attachments": "attachments",
    "position": "position",
}


def _destination_filter(value: Any) -> dict[str, Any] | None:
    """A filter as the API takes it. Its conditions are checked by the API."""
    if value is None:
        return None
    if isinstance(value, DestinationFilter):
        return {"logic": value.logic, "conditions": [dict(item) for item in value.conditions]}
    if not isinstance(value, Mapping):
        raise ValueError("filter must be {'logic': ..., 'conditions': [...]} or None")
    logic = value.get("logic")
    if logic is not None and logic not in ("and", "or"):
        raise ValueError('filter logic must be "and" or "or"')
    conditions = value.get("conditions")
    if not isinstance(conditions, (list, tuple)) or not all(
        isinstance(item, Mapping) for item in conditions
    ):
        raise ValueError("filter conditions must be a list of dicts")
    out: dict[str, Any] = {"conditions": [dict(item) for item in conditions]}
    if logic is not None:
        out["logic"] = logic
    return out


# The API's names for the destination fields, back to this SDK's.
_DESTINATION_FIELDS_BY_WIRE = {wire: key for key, wire in _DESTINATION_FIELDS.items()}


def _destination_body(fields: Mapping[str, Any]) -> dict[str, Any]:
    """The JSON a destination's fields are sent as: those given, in camelCase.

    A mapping may name a field as :meth:`Destinations.create` does
    (``body_template``) or as the API does (``bodyTemplate``)."""
    body: dict[str, Any] = {}
    for given, value in fields.items():
        if value is UNSET:
            continue
        key = _DESTINATION_FIELDS_BY_WIRE.get(given, given)
        wire = _DESTINATION_FIELDS.get(key)
        if wire is None:
            raise ValueError(f'Unknown destination field "{given}"')
        if wire in body:
            raise ValueError(f'Destination field "{key}" is given twice')
        if key == "filter":
            value = _destination_filter(value)
        elif key == "headers" and value is not None:
            value = [dict(header) for header in value]
        body[wire] = value
    return body


class Destinations:
    """Where an endpoint's captures go: up to 10 destinations per endpoint.

    Each one has its own URL, what it gets (HTTP requests, emails, and a filter
    of conditions), how it is sent (as received, signed JSON, a JSON template
    with ``{{ placeholders }}``, a chat message, or emails in an inbound mail
    provider's shape), its own signing secret and headers, retries, order, and
    optional throttling and delay. Only the endpoint's owner can manage them.

    .. code-block:: python

        destination = client.destinations.create(
            endpoint.slug,
            url="https://hooks.example.com/invoices",
            email=False,
            filter={
                "conditions": [
                    {"field": "body_path", "path": "type", "op": "eq", "value": "invoice.paid"}
                ]
            },
            format="template",
            body_template={"invoice": "{{ json.data.object.id }}"},
        )
        preview = client.destinations.preview(endpoint.slug, destination_id=destination.id)
        print(preview.filter_passes, preview.delivery)
    """

    def __init__(self, client: WebhooksCC) -> None:
        self._client = client

    def list(self, slug: str, *, summary: bool = False) -> builtins.list[Destination]:
        """The endpoint's destinations in order, header values masked.

        ``summary=True`` adds each one's deliveries of the last 24 hours and what is waiting.
        """
        _validate_segment(slug, "endpoint slug")
        params = {"summary": "true"} if summary else None
        items = self._client._api("GET", f"/endpoints/{slug}/destinations", params=params)
        return [Destination.from_dict(item) for item in items or [] if isinstance(item, Mapping)]

    def get(self, slug: str, destination_id: str) -> Destination:
        _validate_segment(slug, "endpoint slug")
        _validate_segment(destination_id, "destination id")
        return Destination.from_dict(
            self._client._api("GET", f"/endpoints/{slug}/destinations/{destination_id}")
        )

    def create(
        self,
        slug: str,
        *,
        url: str,
        name: str | None = UNSET,
        enabled: bool = UNSET,
        http: bool = UNSET,
        email: bool = UNSET,
        format: DestinationFormat = UNSET,
        filter: Mapping[str, Any] | DestinationFilter | None = UNSET,
        body_template: Any = UNSET,
        message_template: str | None = UNSET,
        mailgun_signing_key: str | None = UNSET,
        headers: Sequence[Mapping[str, str | None]] = UNSET,
        append_path: bool = UNSET,
        retry_seconds: Literal[0, 3600, 86400] = UNSET,
        keep_order: bool = UNSET,
        sent_field: str | None = UNSET,
        throttle_seconds: int = UNSET,
        delay_seconds: int = UNSET,
        attachments: DestinationAttachments = UNSET,
        position: int = UNSET,
    ) -> Destination:
        """Add a destination; it is on unless ``enabled=False`` and gets a signing secret.

        - ``url``: an https URL on a public host name, or a Slack or Discord webhook.
        - ``http`` and ``email``: which kinds it takes (default both).
        - ``filter``: ``{"logic": "and" | "or", "conditions": [...]}``, sends only the
          captures that match; see :class:`~webhooks_cc.models.DestinationFilter`.
        - ``format``: ``"auto"`` (default), ``"as_received"``, ``"json"``, ``"template"``
          (``body_template``: the JSON to send, its strings holding ``{{ placeholders }}``),
          ``"chat"`` (``message_template``: your own message text), or an inbound mail
          provider's shape for emails: ``"postmark"``, ``"sendgrid"``, ``"mailgun"`` or
          ``"cloudmailin"`` (HTTP requests to such a destination go as received).
        - ``mailgun_signing_key``: for ``"mailgun"``, your Mailgun HTTP webhook signing
          key, so the form's ``signature`` verifies. It is stored encrypted and never
          returned; ``has_mailgun_signing_key`` says whether one is saved.
        - ``headers``: your own headers, at most 10, as ``{"name": ..., "value": ...}``.
        - ``retry_seconds``: retry failed deliveries for 86400 (default), 3600 or 0 seconds.
        - ``throttle_seconds``: at most one delivery every so many seconds (0 to 3600).
        - ``delay_seconds``: wait this long after the capture before sending (0 to 3600).
        - ``attachments``: how the attachments of emails kept in storage travel:
          ``"links"`` (default, a signed ``url`` each), ``"inline"`` (base64 ``content``
          up to 1 MB per delivery) or ``"none"`` (names only).
        - ``append_path``, ``keep_order``, ``sent_field`` and ``position`` work as for
          forwarding.
        """
        _validate_segment(slug, "endpoint slug")
        body = _destination_body(
            {
                "url": url,
                "name": name,
                "enabled": enabled,
                "http": http,
                "email": email,
                "format": format,
                "filter": filter,
                "body_template": body_template,
                "message_template": message_template,
                "mailgun_signing_key": mailgun_signing_key,
                "headers": headers,
                "append_path": append_path,
                "retry_seconds": retry_seconds,
                "keep_order": keep_order,
                "sent_field": sent_field,
                "throttle_seconds": throttle_seconds,
                "delay_seconds": delay_seconds,
                "attachments": attachments,
                "position": position,
            }
        )
        return Destination.from_dict(
            self._client._api("POST", f"/endpoints/{slug}/destinations", body=body)
        )

    def update(
        self,
        slug: str,
        destination_id: str,
        *,
        url: str = UNSET,
        name: str | None = UNSET,
        enabled: bool = UNSET,
        http: bool = UNSET,
        email: bool = UNSET,
        format: DestinationFormat = UNSET,
        filter: Mapping[str, Any] | DestinationFilter | None = UNSET,
        body_template: Any = UNSET,
        message_template: str | None = UNSET,
        mailgun_signing_key: str | None = UNSET,
        headers: Sequence[Mapping[str, str | None]] = UNSET,
        append_path: bool = UNSET,
        retry_seconds: Literal[0, 3600, 86400] = UNSET,
        keep_order: bool = UNSET,
        sent_field: str | None = UNSET,
        throttle_seconds: int = UNSET,
        delay_seconds: int = UNSET,
        attachments: DestinationAttachments = UNSET,
        position: int = UNSET,
    ) -> Destination:
        """Change a destination; only the arguments you pass change.

        ``None`` clears ``name``, ``filter``, ``body_template``, ``message_template``,
        ``sent_field`` and ``mailgun_signing_key``. ``headers`` replaces the whole
        list; a ``None`` value keeps the value stored under that name. Switching it
        off or taking a kind away marks what is waiting for it as failed.
        """
        _validate_segment(slug, "endpoint slug")
        _validate_segment(destination_id, "destination id")
        body = _destination_body(
            {
                "url": url,
                "name": name,
                "enabled": enabled,
                "http": http,
                "email": email,
                "format": format,
                "filter": filter,
                "body_template": body_template,
                "message_template": message_template,
                "mailgun_signing_key": mailgun_signing_key,
                "headers": headers,
                "append_path": append_path,
                "retry_seconds": retry_seconds,
                "keep_order": keep_order,
                "sent_field": sent_field,
                "throttle_seconds": throttle_seconds,
                "delay_seconds": delay_seconds,
                "attachments": attachments,
                "position": position,
            }
        )
        return Destination.from_dict(
            self._client._api(
                "PATCH", f"/endpoints/{slug}/destinations/{destination_id}", body=body
            )
        )

    def delete(self, slug: str, destination_id: str) -> None:
        """Remove a destination. What is still waiting for it is marked failed; its log stays."""
        _validate_segment(slug, "endpoint slug")
        _validate_segment(destination_id, "destination id")
        self._client._api("DELETE", f"/endpoints/{slug}/destinations/{destination_id}")

    def reorder(self, slug: str, destination_ids: Sequence[str]) -> builtins.list[Destination]:
        """Put the destinations in this order (every id, once) and return them."""
        _validate_segment(slug, "endpoint slug")
        if isinstance(destination_ids, str):
            raise ValueError("destination_ids must be a list of destination ids")
        items = self._client._api(
            "PUT", f"/endpoints/{slug}/destinations/order", body={"ids": list(destination_ids)}
        )
        return [Destination.from_dict(item) for item in items or [] if isinstance(item, Mapping)]

    def secret(self, slug: str, destination_id: str) -> str:
        """The destination's ``whsec_`` signing secret."""
        _validate_segment(slug, "endpoint slug")
        _validate_segment(destination_id, "destination id")
        path = f"/endpoints/{slug}/destinations/{destination_id}/secret"
        return str(self._client._api("GET", path)["secret"])

    def rotate_secret(self, slug: str, destination_id: str) -> str:
        """Replace the destination's signing secret; deliveries use the new one at once."""
        _validate_segment(slug, "endpoint slug")
        _validate_segment(destination_id, "destination id")
        path = f"/endpoints/{slug}/destinations/{destination_id}/secret"
        return str(self._client._api("POST", path)["secret"])

    def test(
        self,
        slug: str,
        destination_id: str,
        *,
        kind: RequestKind | None = None,
        request_id: str | None = None,
    ) -> DestinationTestResult:
        """Send one delivery to the destination now, as a real one would go out.

        It sends ``request_id``, or the newest request of ``kind``, or a sample
        when none has arrived. The filter is reported (``filter_passes``), not
        applied; nothing is queued or retried. It may take up to 90 seconds (a file
        drop's test logs in and writes a file), whatever the client's own timeout.
        """
        _validate_segment(slug, "endpoint slug")
        _validate_segment(destination_id, "destination id")
        body: dict[str, Any] = {}
        if kind is not None:
            body["kind"] = kind
        if request_id is not None:
            body["requestId"] = request_id
        return DestinationTestResult.from_dict(
            self._client._api(
                "POST",
                f"/endpoints/{slug}/destinations/{destination_id}/test",
                body=body,
                attempt_timeout_ms=_DESTINATION_TEST_TIMEOUT_MS,
            )
        )

    def preview(
        self,
        slug: str,
        *,
        destination_id: str | None = None,
        destination: Mapping[str, Any] | None = None,
        request_id: str | None = None,
    ) -> DestinationPreview:
        """A dry run: whether a destination's filter lets a captured request through,
        and the exact request it would send. Nothing is sent.

        ``destination_id`` starts from a saved destination; ``destination`` holds
        unsaved fields, named as :meth:`create` takes them (``body_template``) or
        as the API does (``bodyTemplate``), on top of the saved destination, or on
        their own with a ``url``. It runs against
        ``request_id``, or the newest request of a kind the destination takes, or
        a sample.
        """
        _validate_segment(slug, "endpoint slug")
        body: dict[str, Any] = {}
        if destination_id is not None:
            body["destinationId"] = destination_id
        if destination is not None:
            body["destination"] = _destination_body(destination)
        if request_id is not None:
            body["requestId"] = request_id
        return DestinationPreview.from_dict(
            self._client._api("POST", f"/endpoints/{slug}/destinations/preview", body=body)
        )


# --- waiting ---------------------------------------------------------------------------


def _describe_email_criteria(
    *,
    tag: object,
    subject: str | re.Pattern[str] | None,
    from_: str | re.Pattern[str] | None,
    to: str | re.Pattern[str] | None,
) -> str | None:
    """An email wait's criteria in words: ``tag "run1", subject "Confirm"``."""

    def quoted(value: str | re.Pattern[str]) -> str:
        return json.dumps(value) if isinstance(value, str) else f"/{value.pattern}/"

    parts: list[str] = []
    if isinstance(tag, str):
        parts.append(f"tag {quoted(tag)}")
    elif tag is None:
        parts.append("no tag")
    for name, value in (("subject", subject), ("from", from_), ("to", to)):
        if value is not None:
            parts.append(f"{name} {quoted(value)}")
    return ", ".join(parts) or None


#: The most requests the API lists at once.
_MAX_LIST_LIMIT = 1000


def _wait_list_limit(count: int) -> int:
    """The page size a wait polls with: twice the count, between 100 and 1000."""
    return min(_MAX_LIST_LIMIT, max(100, max(1, int(count)) * 2))


def _hold_within(timeout_ms: float) -> float:
    """How long a client with this request timeout lets the server hold a call: short
    enough to leave the answer room, so a held call never outlasts it."""
    return min(_MAX_HOLD_MS, timeout_ms - _answer_room(timeout_ms))


def _answer_room(timeout_ms: float) -> float:
    """What a held call's answer gets of the client's timeout, once the hold is over."""
    return min(10_000, timeout_ms / 2)


def _long_polls_by_default() -> bool:
    """``WHK_LONG_POLL=0`` makes every wait poll, for a network that breaks held calls."""
    return os.environ.get("WHK_LONG_POLL") not in ("0", "false")


@dataclass
class _Hold:
    """What a wait asks of ``Requests.list``."""

    until_ms: float
    """When the wait is over, on the monotonic clock: the client's retries of the call end
    by then."""
    ms: float | None = None
    """How long at most the server may hold the call until something new arrives; ``list``
    shortens it to what the client's timeout allows. A held call is never retried: the
    time it was held for is gone. ``None``: a plain list."""
    cursor: str | None = None
    """From an answer before: what this wait was given."""
    sent: bool = False
    """Set by ``list``: it asked the server to hold the call."""
    next: str | None = None
    """Set by ``list``: the answer's cursor, which only a server that holds calls gives."""
    cut: bool = False
    """Set by ``list``: the end of the wait cut the call short, which is no failed check."""


# Waits go through the public ``Requests.list``, so a test that replaces it still decides
# what they see. The hold travels beside its arguments: such a test sees the arguments
# alone, and a ``list`` that knows nothing of holds is polled.
_HOLD: ContextVar[_Hold | None] = ContextVar("webhooks_cc_hold", default=None)


def _holding(hold: _Hold, fetch: Callable[[], list[Request]]) -> list[Request]:
    """Runs ``fetch`` with a hold for ``Requests.list`` to find."""
    token = _HOLD.set(hold)
    try:
        return fetch()
    finally:
        _HOLD.reset(token)


def _after_held_failure(error: Exception) -> Literal["now", "rest", "once"] | None:
    """What a wait does after a held call failed. Something between here and the server
    may cut, time out or refuse a call for being held, and still answer a plain list: from
    then on the wait polls, ``now`` after a refusal, which a plain list tells from one of
    the API's own, else after a ``rest``. After a rate limit only the next call is a
    plain one (``once``), which the client's ``retry`` can wait out. ``None`` when holding
    had no part in it."""
    status = getattr(error, "status_code", 0)
    if status in (401, 404):
        return None
    if status == 429:
        return "once"
    return "now" if 400 <= status < 500 else "rest"


def _rest_before_next(
    *,
    cursor: str | None,
    given: int,
    fresh: int,
    took_ms: float,
    hold_ms: float,
    poll_ms: float,
) -> float:
    """How long a wait sleeps before it asks again. Not at all after an answer with a
    request it had not seen (``fresh``). After an empty one that was held for all of its
    time, what is left of the poll interval, so a client whose short timeout allows only
    short holds asks no more often than it would polling. Otherwise the poll interval: the
    server does not hold calls, holds as many as it may, or repeats itself."""
    if not cursor:
        return poll_ms
    if fresh > 0:
        return 0.0
    if given > 0 or took_ms < hold_ms:
        return poll_ms
    return max(0.0, poll_ms - took_ms)


def _relook_in(known_ms: float, poll_ms: float) -> float | None:
    """When to look again at requests that did not match: a signature verdict, a layout's
    result or the local app's answer can still come, and a server that holds calls gives
    each request once. Each gap is as long as the newest of them has been known, at least
    a poll interval; ``None`` once that is 30 s."""
    return max(poll_ms, known_ms) if known_ms < _RELOOK_MS else None


def _why_checks_fail(hold: _Hold, error: Exception, before: Exception | None) -> Exception | None:
    """Why a wait's last check failed, now that this one did after ``before``. One that
    only the end of the wait cut short says nothing: the failure of its try before (its
    cause), or else of the check before, still counts."""
    if not hold.cut:
        return error
    return error.__cause__ if isinstance(error.__cause__, Exception) else before


def _failed_check_note(error: Exception | None) -> str:
    """What a wait's timeout adds when its last check failed."""
    if error is None:
        return ""
    return (
        f". The last check failed, so a match may have arrived without being seen: "
        f"{str(error) or type(error).__name__}"
    )


def _received_at(request: Request) -> float:
    return request.received_at


def _late_fields(request: Request) -> tuple[object, ...]:
    """What can still change after a request was captured. A test's stand-in for a request
    may lack any of it."""
    raw = getattr(request, "raw", None) or {}
    return (
        getattr(request, "signature_verified", None),
        getattr(request, "signature_error", None),
        getattr(request, "signing_provider", None),
        raw.get("responseStatus"),
        raw.get("responseRule"),
        getattr(request, "live_response", None),
        getattr(request, "parsed", None),
    )


def _collect(
    fetch: Callable[[float, int], list[Request]],
    *,
    count: int,
    timeout: Duration,
    poll_interval: Duration,
    match: Matcher | None,
    since: float | None,
    noun: Literal["request", "email"] = "request",
    slug: str = "",
    criteria: str | None = None,
    filtered: bool | None = None,
) -> list[Request]:
    """Ask for new requests until ``count`` of them pass ``match``.

    A server that holds calls answers the moment something arrives, so the next call
    follows at once. One that does not (older, or holding as many as it may) answers
    right away, and ``poll_interval`` sets the pace. ``noun``, ``slug``, ``criteria``
    and ``filtered`` (default: whether there is a ``match``) only word the timeout."""
    timeout_ms = parse_duration(timeout)
    poll_ms = min(_MAX_POLL_INTERVAL_MS, max(_MIN_POLL_INTERVAL_MS, parse_duration(poll_interval)))
    wanted = max(1, int(count))
    limit = _wait_list_limit(count)
    start = _now_ms()
    last_checked = since if since is not None else start - _WAIT_FOR_LOOKBACK_MS
    collected: list[Request] = []
    # Each request by id, with its late fields as match last saw them, or None once it was
    # collected.
    seen: dict[str, tuple[object, ...] | None] = {}
    cursor: str | None = None
    # Once a held call failed, the rest of the wait polls.
    holds = True
    plain_once = False
    until_ms = time.monotonic() * 1000 + timeout_ms
    newest_seen_at = start
    relook_at: float | None = None
    iterations = 0
    last_error: Exception | None = None

    while _now_ms() - start < timeout_ms and iterations < _MAX_WAIT_ITERATIONS:
        iterations += 1
        requests: list[Request] = []
        asked_at = _now_ms()
        # Polling lists the last requests every time; only a cursor leaves them out.
        relooks = False
        hold_ms = max(0.0, timeout_ms - (asked_at - start))
        if cursor is not None and relook_at is not None and len(seen) > len(collected):
            relooks = asked_at >= relook_at
            if relooks:
                gap = _relook_in(asked_at - newest_seen_at, poll_ms)
                relook_at = None if gap is None else asked_at + gap
            else:
                hold_ms = min(hold_ms, relook_at - asked_at)
        plain = relooks or plain_once or not holds
        hold = _Hold(until_ms, None if plain else hold_ms, cursor)
        plain_once = False
        rest_ms = poll_ms
        failed = True
        try:
            fetched = _holding(hold, partial(fetch, last_checked, limit))
            requests = sorted(fetched, key=_received_at)
            failed, last_error = False, None
        except (WebhooksCCError, httpx.TransportError) as error:
            last_error = _why_checks_fail(hold, error, last_error)
            after = _after_held_failure(error) if hold.sent else None
            if after == "once":
                plain_once = True
            elif after is not None:
                holds, cursor = False, None
                if after == "now":
                    continue
            # A poll that timed out is retried like a network blip or a server error.
            elif (
                isinstance(error, WebhooksCCError)
                and error.status_code < 500
                and not isinstance(error, (RateLimitError, TimeoutError))
            ):
                raise

        full, widest = len(requests) >= limit, limit == _MAX_LIST_LIMIT
        limit = _wait_list_limit(count)
        passed_over = False
        if cursor is not None and not hold.sent:
            # A plain list has the newest requests. While a cursor leads through a backlog,
            # those the wait was not given yet come later, in their turn.
            given = len(requests)
            requests = [request for request in requests if request.id in seen]
            passed_over = len(requests) < given
        elif full and not widest and not hold.next and seen and requests[0].id not in seen:
            # Without one, a full list may leave out some between the last look and its
            # oldest: ask for as many as there can be.
            limit, cursor = _MAX_LIST_LIMIT, None
            continue

        # The next poll starts a little before the newest request seen, on the server's
        # clock. A boundary taken from the local clock would skip whatever arrives in the
        # gap when this machine's clock runs ahead of the server's; the overlap also
        # catches a capture that committed after a newer one. Repeats are skipped by id.
        for request in requests:
            if math.isfinite(request.received_at):
                last_checked = max(last_checked, request.received_at - _WAIT_POLL_OVERLAP_MS)

        took_ms = _now_ms() - asked_at
        fresh = 0
        for request in requests:
            late = _late_fields(request)
            if request.id in seen:
                if seen[request.id] in (None, late):
                    continue
            else:
                fresh += 1
                newest_seen_at = _now_ms()
                due = newest_seen_at + poll_ms
                relook_at = due if relook_at is None else min(relook_at, due)
            seen[request.id] = late
            if match is not None and not match(request):
                continue
            seen[request.id] = None
            collected.append(request)
            if len(collected) >= wanted:
                # A capture can become visible after one received later.
                return sorted(collected, key=_received_at)

        if not failed and hold.sent:
            cursor = hold.next
            rest_ms = _rest_before_next(
                cursor=cursor,
                given=len(requests),
                fresh=fresh,
                took_ms=took_ms,
                hold_ms=hold.ms or 0.0,
                poll_ms=poll_ms,
            )
            if cursor is not None and relook_at is not None and len(seen) > len(collected):
                rest_ms = min(rest_ms, relook_at - _now_ms())
        elif not failed and (relooks or passed_over):
            rest_ms = 0.0
        rest_ms = min(rest_ms, timeout_ms - (_now_ms() - start))
        if rest_ms > 0:
            _sleep_ms(rest_ms)

    # Less than was asked for when it stopped at _MAX_WAIT_ITERATIONS.
    waited_ms = _now_ms() - start
    if waited_ms < timeout_ms:
        timeout_ms = round(waited_ms)
    raise TimeoutError(
        timeout_ms,
        wait_timeout_message(
            timeout_ms,
            noun=noun,
            slug=slug,
            wanted=wanted,
            matched=len(collected),
            seen=len(seen),
            criteria=criteria,
            filtered=match is not None if filtered is None else filtered,
        )
        + _failed_check_note(last_error),
    )


# --- searching -------------------------------------------------------------------------


def _resolve_time(value: float | str) -> float:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value
    text = js_trim(str(value))
    if not text:
        raise ValueError("Invalid timestamp filter: value cannot be empty")
    number = js_to_number(text)
    if not math.isnan(number):
        return number
    return _now_ms() - parse_duration(text)


def _wait_out_busy_search(error: RateLimitError, deadline_ms: float) -> bool:
    """Sleep as long as a busy search server asked (a second at least), when that
    still fits before the deadline; ``False`` when it does not."""
    wait_ms = max(error.retry_after or 0, 1) * 1000
    if time.monotonic() * 1000 + wait_ms >= deadline_ms:
        return False
    _sleep_ms(wait_ms)
    return True


def _search_params(
    slug: str | None,
    method: str | None,
    kind: RequestKind | None,
    q: str | None,
    from_: float | str | None,
    to: float | str | None,
) -> dict[str, str]:
    params: dict[str, str] = {}
    if slug is not None:
        _validate_segment(slug, "slug")
        params["slug"] = slug
    if method is not None:
        params["method"] = method
    if kind is not None:
        params["kind"] = kind
    if q is not None:
        params["q"] = q
    if from_ is not None:
        params["from"] = str(int(_resolve_time(from_)))
    if to is not None:
        params["to"] = str(int(_resolve_time(to)))
    return params


# --- streaming -------------------------------------------------------------------------


def _end_stream_at(response: httpx.Response, seconds: float) -> threading.Timer:
    """End a stream after ``seconds``, even in the middle of a blocked read.

    Closing a socket from another thread does not wake a thread reading from
    it; shutting it down does, and the read then sees the end of the stream.
    """

    def stop() -> None:
        stream = response.extensions.get("network_stream")
        sock = stream.get_extra_info("socket") if stream is not None else None
        # On HTTP/2 the socket carries other requests too: leave it to the read timeout.
        if response.http_version in ("HTTP/1.0", "HTTP/1.1") and isinstance(sock, socket.socket):
            with suppress(OSError):
                sock.shutdown(socket.SHUT_RDWR)
        else:
            with suppress(Exception):
                response.close()

    timer = threading.Timer(max(0.0, seconds), stop)
    timer.daemon = True
    timer.start()
    return timer


def _subscribe(
    client: WebhooksCC,
    slug: str,
    *,
    timeout_ms: float | None,
    reconnect: bool,
    max_attempts: int,
    backoff_ms: float,
    idle_ms: float,
    on_reconnect: Callable[[int], None] | None,
) -> Iterator[Request]:
    deadline = _now_ms() + timeout_ms if timeout_ms is not None else None
    attempts = 0
    last_received_at: float | None = None
    # Where a reconnect resumes before any request arrived: the server's clock at the
    # first connection, so the gap is replayed rather than skipped.
    resume_floor: float | None = None
    rapid_rotations = 0
    refreshed = False
    renew = False
    seen = _RecentIds(_STREAM_DEDUP_WINDOW)

    def expired() -> bool:
        return deadline is not None and _now_ms() >= deadline

    def back_off() -> bool:
        nonlocal attempts
        if not reconnect or attempts >= max_attempts or expired():
            return False
        attempts += 1
        if on_reconnect is not None:
            # A callback must not break the stream.
            with suppress(Exception):
                on_reconnect(attempts)
        delay = backoff_ms * 2 ** (attempts - 1)
        if deadline is not None:
            delay = min(delay, max(0.0, deadline - _now_ms()))
        _sleep_ms(delay)
        return not expired()

    while not expired():
        since = last_received_at - 1 if last_received_at is not None else resume_floor
        params = {"since": str(max(0, int(since)))} if since is not None else {}
        # Bounds the wait for headers and, where the deadline timer cannot (HTTP/2), each read.
        read_s: float | None = idle_ms / 1000 if idle_ms > 0 else None
        if deadline is not None:
            left = max(0.001, (deadline - _now_ms()) / 1000)
            read_s = left if read_s is None else min(read_s, left)
        connect_started = _now_ms()
        error: BaseException
        try:
            if renew:
                client._bearer(force_refresh=True)
                renew = False
            with client._http.stream(
                "GET",
                f"{client._base_url}/api/stream/{slug}",
                params=params,
                headers={**client._auth(), "Accept": "text/event-stream"},
                timeout=httpx.Timeout(_STREAM_CONNECT_TIMEOUT_S, read=read_s),
                follow_redirects=False,
            ) as response:
                # A 3xx too: a redirect's page is no stream.
                if response.status_code >= 300:
                    response.read()
                    raise _error_from_response(response)
                connected_at = _now_ms()
                if resume_floor is None:
                    resume_floor = _server_date_ms(response.headers) or connect_started - 1000
                # Keepalives reset httpx's read timeout, so the deadline needs a timer of its own.
                deadline_timer = (
                    _end_stream_at(response, (deadline - _now_ms()) / 1000)
                    if deadline is not None
                    else None
                )
                rotated = False
                try:
                    for frame in parse_sse(sse_lines(response.iter_bytes())):
                        if expired():
                            return
                        if frame.event == "request":
                            request = _stream_request(frame.data)
                            if request is None:
                                continue
                            # A delivered request proves the stream healthy.
                            attempts = 0
                            if request.id and request.id in seen:
                                continue
                            if request.id:
                                seen.add(request.id)
                            last_received_at = (
                                request.received_at
                                if last_received_at is None
                                else max(last_received_at, request.received_at)
                            )
                            rapid_rotations = 0
                            yield request
                        elif frame.event == "timeout":
                            # The server's scheduled rotation (every 30 minutes): not a failure.
                            rapid = _now_ms() - connected_at < _STREAM_RAPID_ROTATION_MS
                            rapid_rotations = rapid_rotations + 1 if rapid else 0
                            rotated = True
                            break
                        elif frame.event == "endpoint_deleted":
                            return
                        elif frame.event == "comment":
                            attempts = 0  # a keepalive: the connection is healthy
                finally:
                    if deadline_timer is not None:
                        # Wait for a shutdown already under way before the connection is released.
                        deadline_timer.cancel()
                        deadline_timer.join()
            if expired():
                return
            if rotated:
                if not reconnect:
                    return
                if rapid_rotations >= _STREAM_RAPID_ROTATION_LIMIT and not back_off():
                    return
                continue
            # The stream ended without a terminal event (network drop, server restart).
            if back_off():
                continue
            return
        except UnauthorizedError:
            # An agent's token that expired or was revoked: exchange once more.
            if client._tokens is None or refreshed:
                raise
            refreshed = renew = True
            continue
        except NotFoundError:
            raise
        except (WebhooksCCError, httpx.TransportError) as caught:
            # The deadline timer ends a read with an error; that is the normal end.
            if expired():
                return
            if isinstance(caught, httpx.ReadTimeout):
                error = TimeoutError(
                    idle_ms,
                    f"Stream idle for {_format_ms(idle_ms)}ms: no data or keepalive received",
                )
            elif isinstance(caught, httpx.ConnectTimeout):
                error = TimeoutError(
                    _STREAM_CONNECT_TIMEOUT_S * 1000,
                    f"Stream connection timed out after {_STREAM_CONNECT_TIMEOUT_S * 1000:g}ms",
                )
            elif (
                isinstance(caught, WebhooksCCError)
                and not isinstance(caught, TimeoutError)
                and caught.status_code != 429
                and caught.status_code < 500
            ):
                raise
            else:
                error = caught
        if back_off():
            continue
        if expired():
            return
        raise error
