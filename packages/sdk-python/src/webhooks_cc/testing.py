"""Helpers for tests: temporary endpoints, and capturing what a piece of code sends."""

from __future__ import annotations

import re
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from typing import TYPE_CHECKING, Any

import httpx

from ._sentinel import UNSET
from .client import (
    _after_held_failure,
    _failed_check_note,
    _Hold,
    _holding,
    _received_at,
    _rest_before_next,
    _why_checks_fail,
)
from .durations import Duration, parse_duration
from .errors import RateLimitError, TimeoutError, WebhooksCCError, wait_timeout_message
from .matchers import Matcher
from .models import Endpoint, Request
from .sandbox import SandboxClient

if TYPE_CHECKING:
    from .client import WebhooksCC

_MIN_POLL_INTERVAL_MS = 10
_CAPTURE_LIMIT = 100

#: How long, in all, the helpers wait out the limit on new endpoints.
DEFAULT_RATE_LIMIT_WAIT_MS = 60_000


def create_test_endpoint(
    client: WebhooksCC | SandboxClient,
    name: str | None = None,
    *,
    rate_limit_wait: Duration = DEFAULT_RATE_LIMIT_WAIT_MS,
    **options: Any,
) -> Endpoint:
    """Create an endpoint for a test, waiting out the limit on new endpoints.

    The API allows 30 new endpoints per account in 10 minutes by default, so a
    suite that makes one per test can reach it. This waits as the API's
    Retry-After asks, for up to ``rate_limit_wait`` in all, and otherwise raises
    :class:`~webhooks_cc.errors.RateLimitError` with one line saying what to do.
    For large suites, share one endpoint between tests (the
    ``webhooks_cc_session_endpoint`` fixture) instead. ``options`` go to
    ``client.endpoints.create()``.
    """
    budget_ms = parse_duration(rate_limit_wait)
    started = time.monotonic()
    while True:
        try:
            if isinstance(client, SandboxClient):
                # Sandbox endpoints have no name; any other option raises a TypeError naming it.
                return client.endpoints.create(**{k: v for k, v in options.items() if v})
            return client.endpoints.create(name, **options)
        except RateLimitError as error:
            # A 429 without Retry-After is another limit (the site-wide cap
            # on demo endpoints), whose own message says what happened.
            if error.retry_after is None:
                if error.api_message:
                    passed_on = RateLimitError(
                        None,
                        limit=error.limit,
                        remaining=error.remaining,
                        reset=error.reset,
                        code=error.code,
                        api_message=error.api_message,
                    )
                    passed_on.message = f"webhooks.cc: {error.api_message}"
                    passed_on.args = (passed_on.message,)
                    raise passed_on from None
                raise
            wait_ms = error.retry_after * 1000
            if (time.monotonic() - started) * 1000 + wait_ms > budget_ms:
                raise _endpoint_rate_limit_error(error) from None
            time.sleep(wait_ms / 1000)


def _endpoint_rate_limit_error(error: RateLimitError) -> RateLimitError:
    """The 429 from creating an endpoint, saying what to do about it."""
    limited = RateLimitError(
        error.retry_after,
        limit=error.limit,
        remaining=error.remaining,
        reset=error.reset,
        code=error.code,
    )
    message = "webhooks.cc: too many new endpoints"
    if error.limit is not None:
        message += f": the limit is {error.limit} in a rolling window"
    if error.retry_after is not None:
        message += f"; the next one is free in {error.retry_after}s"
    message += (
        ". Share one endpoint between tests (the webhooks_cc_session_endpoint fixture), "
        "or run fewer tests that create one."
    )
    limited.message = message
    limited.args = (message,)
    return limited


@contextmanager
def temporary_endpoint(
    client: WebhooksCC | SandboxClient,
    name: str | None = None,
    *,
    ephemeral: bool = False,
    expires_in: Duration | None = None,
    mock_response: Mapping[str, Any] | None = None,
    response_rules: Sequence[Mapping[str, Any]] | None = None,
    rate_limit_wait: Duration = DEFAULT_RATE_LIMIT_WAIT_MS,
) -> Iterator[Endpoint]:
    """An endpoint that is deleted when the ``with`` block ends, however it ends.

    When creating endpoints is rate limited it waits as the API asks, for up
    to ``rate_limit_wait`` in all (see :func:`create_test_endpoint`).

    .. code-block:: python

        with temporary_endpoint(client, name="checkout test") as endpoint:
            trigger_checkout(endpoint.url)
            request = client.requests.wait_for(endpoint.slug, timeout="30s")
    """
    endpoint = create_test_endpoint(
        client,
        name,
        rate_limit_wait=rate_limit_wait,
        ephemeral=ephemeral,
        expires_in=expires_in,
        mock_response=mock_response,
        response_rules=response_rules,
    )
    try:
        yield endpoint
    finally:
        try:
            client.endpoints.delete(endpoint.slug)
        except WebhooksCCError as error:
            # By status: a sandbox answers with an error class of its own.
            if error.status_code != 404:
                raise


def capture_during(
    client: WebhooksCC | SandboxClient,
    action: Callable[[Endpoint], object],
    *,
    timeout: Duration = 30_000,
    poll_interval: Duration = 200,
    count: int = 1,
    match: Matcher | None = None,
    name: str | None = None,
) -> list[Request]:
    """Run ``action`` with a temporary endpoint and return the requests it sent there.

    Waits until ``count`` requests (matching ``match``, if given) have
    arrived, returns them oldest first, and deletes the endpoint. ``match`` can be called
    any number of times for the same request, also for one that matched: while some do
    not, all of them are looked at again every ``poll_interval``. So it should only look
    at the request, and never count or collect.

    .. code-block:: python

        [request] = capture_during(client, lambda endpoint: notify(endpoint.url))
        assert request.json()["event"] == "order.paid"
    """
    timeout_ms = parse_duration(timeout)
    poll_ms = max(_MIN_POLL_INTERVAL_MS, parse_duration(poll_interval))
    wanted = max(1, int(count))
    limit = max(_CAPTURE_LIMIT, wanted * 5)

    with temporary_endpoint(client, name) as endpoint:
        until_ms = time.monotonic() * 1000 + timeout_ms
        action(endpoint)
        if isinstance(client, SandboxClient):
            # The sandbox allows 120 reads a minute, and its own wait sits that out.
            return client.requests.wait_for_all(
                endpoint.slug,
                count=wanted,
                timeout=timeout_ms,
                poll_interval=max(poll_ms, 500),
                since=endpoint.created_at,
                match=match,
            )
        requests: list[Request] = []
        matched: list[Request] = []
        # Set while everything listed matched: then only a new request helps, and the server
        # holds the call until one comes. One that did not match may still (a signature
        # verdict, a parse), so then all of them are listed, and shown to match, again every
        # poll interval: with a plain list, since a held call's answer may not have room for
        # all.
        cursor: str | None = None
        relist = False
        # Once a held call failed, the rest of the wait polls.
        holds = True
        plain_once = False
        last_error: Exception | None = None

        while (asked_ms := time.monotonic() * 1000) < until_ms:
            held = holds and not plain_once and not relist
            hold = _Hold(until_ms, until_ms - asked_ms if held else None, cursor)
            plain_once = False
            rest_ms = poll_ms
            try:
                listed = _holding(hold, lambda: client.requests.list(endpoint.slug, limit=limit))
            except (WebhooksCCError, httpx.TransportError) as error:
                after = _after_held_failure(error) if hold.sent else None
                # A call that ran past the end of the wait is the wait's own timeout.
                over = isinstance(error, TimeoutError) and time.monotonic() * 1000 >= until_ms
                if after is None and not over and not hold.cut:
                    raise
                last_error = _why_checks_fail(hold, error, last_error)
                if after is None:
                    break
                cursor = None
                plain_once = holds = after == "once"
                if after == "now":
                    rest_ms = 0.0
            else:
                last_error = None
                known = {request.id for request in requests}
                fresh = [request for request in listed if request.id not in known]
                looked = fresh if cursor else listed
                accepted = [request for request in looked if match is None or match(request)]
                requests = [*requests, *fresh] if cursor else listed
                matched = sorted([*matched, *accepted] if cursor else accepted, key=_received_at)
                if len(matched) >= wanted:
                    return matched[:wanted]
                relist = len(matched) < len(requests)
                cursor = None if relist else hold.next
                rest_ms = _rest_before_next(
                    cursor=cursor,
                    given=len(listed),
                    fresh=len(fresh),
                    took_ms=time.monotonic() * 1000 - asked_ms,
                    hold_ms=hold.ms or 0.0,
                    poll_ms=poll_ms,
                )
            rest_ms = min(rest_ms, until_ms - time.monotonic() * 1000)
            if rest_ms > 0:
                time.sleep(rest_ms / 1000)
        raise TimeoutError(
            timeout_ms,
            wait_timeout_message(
                timeout_ms,
                noun="request",
                slug=endpoint.slug,
                wanted=wanted,
                matched=len(matched),
                seen=len(requests),
                filtered=match is not None,
            )
            + _failed_check_note(last_error),
        )


def capture_email_during(
    client: WebhooksCC,
    action: Callable[[str, Endpoint], object],
    *,
    tag: str | None = UNSET,
    subject: str | re.Pattern[str] | None = None,
    from_: str | re.Pattern[str] | None = None,
    to: str | re.Pattern[str] | None = None,
    timeout: Duration = 60_000,
    poll_interval: Duration = 1000,
    count: int = 1,
    match: Matcher | None = None,
    name: str | None = None,
) -> list[Request]:
    """Run ``action`` with a temporary endpoint's email address and return the email it sent.

    With ``tag``, the address carries it and only mail to that tag counts.

    .. code-block:: python

        [email] = capture_email_during(
            client, lambda address, endpoint: sign_up(address), subject="Confirm your email"
        )
        assert extract_code(email)
    """
    with temporary_endpoint(client, name) as endpoint:
        action(client.emails.address(endpoint, tag if isinstance(tag, str) else None), endpoint)
        return client.emails.wait_for_all(
            endpoint.slug,
            count=count,
            tag=tag,
            subject=subject,
            from_=from_,
            to=to,
            timeout=timeout,
            poll_interval=poll_interval,
            # A new endpoint: everything it received counts, measured on the server's clock.
            since=endpoint.created_at,
            match=match,
        )
