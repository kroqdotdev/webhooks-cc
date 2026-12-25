# webhooks-cc

Python SDK for [webhooks.cc](https://webhooks.cc): capture webhooks and email in your tests, wait for them, send signed webhooks to your own handlers, and verify provider signatures.

```bash
pip install webhooks-cc
pip install "webhooks-cc[crypto]"  # also verify Discord and asymmetric Standard Webhooks (Ed25519) and PayPal (RSA) signatures
```

Python 3.10 or later.

## Without an account

Signing and checking need no API key: `build_template_request()` builds a provider's test event, signed with your secret, to send to your own handler, and `verify_signature()` and the functions in `webhooks_cc.verify` check signatures ([how old they may be](#verify-signatures)).

```python
import httpx
from webhooks_cc import build_template_request

built = build_template_request(
    "http://localhost:8000/webhooks/stripe",
    provider="stripe",
    secret="whsec_test_secret",
    template="checkout.session.completed",
)
httpx.request(built.method, built.url, headers=built.headers, content=built.body)
```

To capture webhooks without an account, use [the sandbox](#no-account-the-agent-sandbox): 3 endpoints, 25 requests each and 100 in all, for 24 hours, and 5 new sandboxes an hour per IP address. `capture_during(sandbox, ...)` and `temporary_endpoint(sandbox)` take one, and the matchers work on what it captures. Shared CI runners share addresses, so give CI an API key.

Coding agents can install the webhooks.cc skill with `npx skills add kroqdotdev/webhooks-cc`.

## API key

Get an API key at [webhooks.cc/account/api-keys](https://webhooks.cc/account/api-keys) and set `WHK_API_KEY`, or pass `api_key=`.

## Wait for a webhook

```python
from webhooks_cc import WebhooksCC, match_body_path, temporary_endpoint

with WebhooksCC() as client:
    # Deleted when the block ends, even when the test fails.
    with temporary_endpoint(client, "checkout test") as endpoint:
        trigger_checkout(webhook_url=endpoint.url)

        request = client.requests.wait_for(
            endpoint.slug,
            timeout="30s",
            match=match_body_path("type", "checkout.session.completed"),
        )
        assert request.json()["data"]["object"]["amount_total"] == 2000
```

Durations take `"500ms"`, `"30s"`, `"5m"`, `"2h"`, `"7d"`, a `timedelta`, or a number of milliseconds (the unit every webhooks.cc SDK uses, so prefer a string where you mean seconds). Times such as `since` and `Request.received_at` are milliseconds since the epoch.

Matchers combine with `match_all()` and `match_any()`, and any function that takes a `Request` and returns a bool works too: `match_method`, `match_path` (globs: `*` within a segment, `**` across segments, `?` for one character), `match_header`, `match_query_param`, `match_body_path`, `match_body_subset`, `match_content_type`, `match_verified`, `match_unverified` and `match_email`.

Wait functions ask the server to hold each call open for up to 20 seconds until a request or email arrives. If a held call fails, for example because a proxy cuts it or times it out, the wait polls at the poll interval for the rest of its time, so you normally don't need to change anything. If a proxy breaks calls that stay open, set `WHK_LONG_POLL=0` to make every wait poll from the start, or pass `long_poll=False` to the client where there are no environment variables, such as Cloudflare Workers; the option wins over the variable. A `match` function can see the same request more than once. In `wait_for` and the other wait functions, it sees a request again only when a field that arrives late changes (the signature check's result, the response sent, the local app's answer from a live tunnel, an email's parsed fields), and never again once it matched. In `capture_during`, every request, including those that already matched, is passed to `match` again at each poll interval while any request does not match. So `match` should only look at the request and never count or collect.

`wait_for` and `wait_for_all` return the first matching requests from the last five minutes (or after `since`), oldest first, skipping none. From Python SDK 0.14 on, waits return the first matching requests. Versions before 0.14 check only the newest 100, so after an upgrade a wait can return older requests than it did before. Pass `since` for new requests only. A polling wait (older server, proxy breaking held calls, holding off) starts at the newest 100, or twice the count if more (max 1,000), then skips none unless over 1,000 arrive between polls. With no match, a wait downloads all waiting requests with bodies, a lot of data for a large backlog; `since` limits that too.

A held wait keeps one connection busy, so an `http_client` limited to one connection per host blocks the client's other calls and other waits for up to 20 seconds at a time. Allow one connection more than the waits you run at the same time, or pass `long_poll=False` (the default client needs neither).

## Favourite endpoints

```python
client.endpoints.favorite(endpoint.slug)    # True: listed first in the dashboard
client.endpoints.unfavorite(endpoint.slug)  # False
```

Both are idempotent and work on your own endpoints and those a team shares with you; a favourite is yours alone. `Endpoint.favorite` is set by `endpoints.list()` and `endpoints.get()`, and `None` on what `create()` and `update()` return. The sandbox client has neither method.

## pytest

Installing the package adds two fixtures. Tests that use them are skipped when `WHK_API_KEY` is not set, and fail instead when `WHK_REQUIRE_API_KEY=1` is set, as it should be in CI, so a run without the secret cannot pass. The [`pytest-webhooks-cc`](https://pypi.org/project/pytest-webhooks-cc/) plugin brings this package and the same fixtures with `pip install pytest-webhooks-cc`, and says how many tests a missing key skips.

```python
def test_sends_a_receipt_webhook(webhooks_cc, webhooks_cc_endpoint):
    place_order(webhook_url=webhooks_cc_endpoint.url)

    request = webhooks_cc.requests.wait_for(webhooks_cc_endpoint.slug, timeout="30s")
    assert request.method == "POST"
```

`webhooks_cc` is a client for the session; `webhooks_cc_endpoint` is a new endpoint for each test, deleted afterwards. Outside pytest, `temporary_endpoint(client)` is the same as a context manager, and `capture_during(client, action)` runs `action(endpoint)` and returns what it sent.

The API allows 30 new endpoints per account in 10 minutes. When a suite uses them up, `webhooks_cc_endpoint` (and `temporary_endpoint`) waits as the API's Retry-After asks, for up to a minute (`rate_limit_wait`), then fails the test with one line saying so. A suite with more tests than that can use `webhooks_cc_session_endpoint`, one endpoint for the whole run: its tests share it, so each waits only for what it sent (a `match`, or a `since` taken before it acts).

## Test email: codes and links

Every endpoint receives email at `{slug}@mailhooks.cc`, and at `{slug}+{tag}@mailhooks.cc` for any tag. Use a fresh tag per test run to find your own email. webhooks.cc finds the one-time codes and links in each email, the same ones its dashboard shows.

```python
import uuid
from webhooks_cc import extract_code, extract_link

run = f"signup-{uuid.uuid4().hex[:8]}"
sign_up(email=client.emails.address(endpoint, run))

email = client.emails.wait_for(endpoint.slug, tag=run, subject="Confirm your email")
code = extract_code(email)          # "482913"
link = extract_link(email)          # "https://app.example.com/confirm?token=..."
```

`email.email` holds the parsed message: `subject`, `from_`, `to`, `text`, `html`, attachments, and the SPF, DKIM and DMARC results.

## Email fields, reply text and provider shapes

An endpoint can pick up to 20 named fields out of every email it captures. Each reads the `subject`, `text`, `html`, `from`, `to` or one `header`, and the first group of its RE2 pattern is the value:

```python
client.endpoints.update(
    endpoint.slug,
    email_fields=[{"name": "invoice", "from": "subject", "pattern": r"(INV-\d+)"}],
)
email = client.emails.wait_for(endpoint.slug, tag=run)
email.email_fields  # {"invoice": "INV-2041"}, None for a field that found nothing
email.reply_text    # what a reply says above the quoted message, without the signature
```

Forwarding templates read the fields as `{{ fields.invoice }}`. `email_field_issues()` checks a list before you save it (the API checks the patterns themselves).

To test a handler you wrote for an inbound mail provider, render a captured email in that provider's shape and post it there:

```python
rendered = client.emails.render(email.id, format="postmark")
response = client.send_to(
    "http://localhost:8000/inbound/postmark", body=rendered.body, headers=rendered.headers
)
```

`format` is `"postmark"`, `"sendgrid"`, `"mailgun"` (pass `mailgun_signing_key` to sign the form as Mailgun does) or `"cloudmailin"`, or `"json"` for the `email.received` JSON.

## Send signed webhooks to your handler

Test your own webhook handler, on localhost or anywhere else, with requests signed the way the provider signs them:

```python
response = client.send_to(
    "http://localhost:8000/webhooks/stripe",
    provider="stripe",
    secret="whsec_test_secret",
    template="checkout.session.completed",
)
assert response.status_code == 200
```

Leave out `body` to send the provider's sample payload, or pass your own: a string or bytes go as they are, anything else as JSON. `timestamp` (seconds) and `message_id` make the signature repeatable. `build_request()` returns the method, URL, headers and body without sending. Redirects are never followed, even by an `http_client` of your own, so signed requests only reach the host you named. `client.endpoints.send_template(slug, ...)` sends the same to a webhooks.cc endpoint. `TEMPLATE_PROVIDERS` lists the 34 providers.

Adyen's `secret` is your HMAC key in hex, as Adyen shows it. PayPal templates need no `secret`: PayPal signs with its own RSA key, so a template carries a placeholder signature that verifies nowhere; real PayPal deliveries verify against PayPal's certificate with your webhook ID (`verify_signature("paypal", ..., secret=webhook_id)`).

## Verify signatures

```python
from webhooks_cc import verify_signature

valid = verify_signature(
    "stripe",
    body=request.body,          # the exact bytes or text received
    headers=request.headers,    # any mapping; names match in any case
    secret="whsec_...",
)
```

Twilio, Square and HubSpot also need `url` (HubSpot v1 does not); HubSpot also `method`. Discord takes `public_key`. Stripe, Calendly, Mux and WorkOS signatures never expire unless you pass `tolerance_seconds`, so a captured request still verifies later; set it in a production handler (Stripe's own libraries use 300). Any other provider raises `ValueError` on it. One function per provider is in `webhooks_cc.verify`.

A few providers sign more than one way, and `verify_signature()` picks the scheme from the request or the secret:

- Twilio: form posts are signed over the URL and the sorted fields, JSON posts over the URL with its `bodySHA256` parameter (the body's hash is checked too). With a SharedKey, the `x-twilio-webhooks-signature-settings` header names `HMAC_SHA1` or `HMAC_SHA256`; pass the SharedKey's secret. The URL is tried as given, without its port, and with the default port added when it has none, and a field repeated with the same value is signed once, as Twilio's own SDK does both.
- GitLab: a `whsec_` secret is a signing token, checked as Standard Webhooks (`webhook-signature`); any other secret is compared with `x-gitlab-token`.
- Standard Webhooks: a `whsec_` secret checks `v1` (HMAC) signatures; a `whpk_` public key checks `v1a` (Ed25519), and `v2a` when the endpoint ID follows the key (`whpk_<key>:<endpoint_id>`) or is passed as `endpoint_id` to `verify_standard_webhook_signature()` or `verify_signature()` (it wins over the suffix; an empty one counts as not given). Ed25519 needs the `crypto` extra.
- HubSpot: with `hubspot_legacy`, a request without `x-hubspot-signature-v3` is checked against the older `x-hubspot-signature` (v1 or v2, as `x-hubspot-signature-version` says) when it is the version named: `"v2"` for workflow actions and CRM cards, which HubSpot signs with v2 alone, `"v1"` for older formats, `"any"` for either. `verify_hubspot_legacy_signature()` checks it directly. Only v3 expires (after five minutes): v1 and v2 carry no timestamp, so they are off by default, since a request that carried both could be replayed with its v3 headers removed; and v1 covers the body alone, so name the version you expect rather than `"any"`.
- Mailgun: the body's `signature`, or `parent-signature` on a subaccount's events; Routes that forward or store a message post the same fields as a form, which is read too when it is `application/x-www-form-urlencoded` (messages without attachments); multipart Routes posts (with attachments) and JSON forwards to a URL ending in `json` are not checked.
- DocuSign: every `x-docusign-signature-<n>` header is checked; one match is enough.
- Adyen: standard notifications carry the HMAC in each item; other webhooks sign the raw body in the `hmacsignature` header (protocol `HmacSHA256`), which `verify_adyen_signature()` takes as `hmac_signature` and `protocol`.

When webhooks.cc forwards requests or email to your server, check that they came from it with the destination's signing secret (`client.destinations.secret(slug, destination_id)`, or `client.forwarding.secret(slug)` for the endpoint's primary destination):

```python
from webhooks_cc import WebhookVerificationError, verify_forwarded_email

try:
    event = verify_forwarded_email(body, headers, secret)
except WebhookVerificationError as error:
    return 400 if error.code == "invalid_payload" else 401
print(event["data"]["subject"], event["data"]["replyText"], event["data"].get("fields"))
```

`verify_forwarded_request()` checks a request forwarded as JSON, `verify_forwarded_json()` a destination's own JSON (it returns the parsed body, whatever its shape), and `verify_relayed_request()` one relayed as it was received.

## Forwarding destinations

An endpoint forwards what it captures to up to 10 destinations, each with its own kinds, filter, format, headers, retries, throttle, delay and signing secret:

```python
destination = client.destinations.create(
    endpoint.slug,
    url="https://hooks.example.com/invoices",
    email=False,
    filter={
        "conditions": [{"field": "body_path", "path": "type", "op": "eq", "value": "invoice.paid"}]
    },
    format="template",
    body_template={
        "invoice": "{{ json.data.object.id }}",
        "amount": "{{ json.data.object.amount_paid }}",
    },
)
preview = client.destinations.preview(endpoint.slug, destination_id=destination.id)
print(preview.filter_passes, preview.delivery.body if preview.delivery else preview.error)
```

Filters take the conditions of response rules, plus `kind`, `email` (with `name` `subject`, `from`, `to`, `text` or `tag`), `spam_score`, `email_auth` (with `name` `spf`, `dkim` or `dmarc`) and `signature`. `format` may also be an inbound mail provider's shape (`"postmark"`, `"sendgrid"`, `"mailgun"` or `"cloudmailin"`): emails go out as that provider posts them and HTTP requests as received. `mailgun_signing_key` signs the Mailgun form; it is never returned, and `has_mailgun_signing_key` says whether one is saved. `preview()` is a dry run: pass a saved `destination_id`, unsaved fields in `destination` (the names `create()` takes), or both. `update()` changes only the arguments you pass, `test()` sends one delivery now and reports the answer, and `list()` (with `summary=True` for the last 24 hours), `get()`, `delete()`, `reorder()`, `secret()` and `rotate_secret()` do what they say.

## Mock responses and response rules

An endpoint answers with `mock_response` instead of a plain 200 OK, or with the first of its `response_rules` whose conditions match the request (method, path, header, query, body, body_path, content_type or size). Bodies and header values may hold `{{ placeholders }}` filled in from each request, such as `{{ json.id }}`. Check what a sender would get back without sending anything:

```python
preview = client.endpoints.preview_response(
    endpoint.slug,
    response_rules=[
        {
            "conditions": [{"field": "body_path", "path": "type", "op": "eq", "value": "ping"}],
            "response": {"status": 202, "body": '{"pong": "{{ json.id }}"}', "headers": {}},
        }
    ],
)
print(preview.rule, preview.response.status if preview.response else 200)
```

It runs against the endpoint's newest HTTP request unless you pass `request_id`, and uses the saved settings unless you pass `mock_response` or `response_rules` (`None` tries none at all). `client.endpoints.update(slug, response_rules=[...])` saves them.

## Search

`requests.search()` finds requests you still have by a substring of their path, headers or body (for an email also its decoded subject, text and addresses), across your endpoints:

```python
found = client.requests.search(slug=endpoint.slug, q="invoice.paid", limit=20)

page = client.requests.search_page(q="invoice.paid")
while not page.complete and page.cursor:
    page = client.requests.search_page(q="invoice.paid", cursor=page.cursor)
```

There is no text index behind search, so the server reads a long history in pages of about two seconds each. `search()` and `count()` follow them for up to 25 seconds and return what they found by then (`limit` matches at most, 50 by default). `search_page()` and `count_page()` read one page and say how far it got: `complete` (or `exact`), `searched_until` (ms since the epoch) and the `cursor` that reads on with the same filters. A cursor the server did not issue raises `InvalidCursorError`.

## Stream requests as they arrive

```python
for request in client.requests.subscribe(endpoint.slug, timeout="10m", reconnect=True):
    print(request.method, request.path)
```

## Share a local site

`client.shares.start()` puts a port (or, with `path=`, a folder or HTML file; Python SDK 0.13.0 and whk 1.23 or later) on this computer at a public link on sharehooks.cc by running the `whk` CLI ([install it](https://webhooks.cc/docs/cli)), as the client's own account (its API key, or the connected agent's credential file). It returns once the link works; leaving the `with` block stops the share.

```python
with client.shares.start(3000) as live:
    print(live.url)  # https://sample-preview-1234-free.sharehooks.cc on Free
    for event in live.events():  # visitor requests, notices, reconnects
        print(event.event, event.data)
```

`webhooks_cc.share(3000)` does the same with `WHK_API_KEY` (passed to whk with `WHK_AUTH=key`) or whk's own login. A password (Pro and Business) goes to whk through the environment, never the command line. `client.shares.list()` gives your previews and live tunnels with this month's data, your plan's limits and `hints` (next steps as `whk` commands); `client.shares.stop(id)` and `client.shares.requests(id)` stop one (its result says whether it had already ended) and read its visitor log. `client.names` reserves names (`reserve("acme-demo")`, or `team=` for a team's), releases them and sets their passwords. A request relayed by `whk tunnel --live` carries the app's answer in `request.live_response`.

## No account: the agent sandbox

An AI agent can capture webhooks before anyone signs up. `WebhooksCC.sandbox()` registers through [auth.md](https://webhooks.cc/auth.md), solves a short proof of work (a few seconds of CPU) and returns a sandbox: up to 3 endpoints, 25 captured requests each and 100 in all, for 24 hours. Sandbox endpoints only capture: no mock responses, forwarding or email.

```python
from webhooks_cc import WebhooksCC

with WebhooksCC.sandbox(client_name="my-agent") as sandbox:
    endpoint = sandbox.endpoints.create()
    trigger_checkout(webhook_url=endpoint.url)
    request = sandbox.requests.wait_for(endpoint.slug, timeout="60s")

    # To keep the endpoints, a human connects the agent to their account.
    claim = sandbox.claim("dev@example.com")
    print(f"Open {claim.verification_uri} and enter {claim.user_code}")
    client = sandbox.wait_for_claim()  # a WebhooksCC for that account
```

The registration is saved in the agent credential file the MCP server, the other SDKs and the `whk` CLI share: `~/.config/whk/agent.json` on Linux (in `$XDG_CONFIG_HOME` when that is set), `~/Library/Application Support/whk/agent.json` on macOS, `%APPDATA%\whk\agent.json` on Windows, or the path in `WHK_AGENT_FILE`. The next `WebhooksCC.sandbox()` reuses a live sandbox instead of registering again, and `credentials_file=False` leaves the file alone. The claim token is never saved, so only the process that registered moves the sandbox endpoints into the account; a sandbox reused from the file starts a new code for the email instead (`claim.moves_endpoints` is false), and its endpoints stay in the sandbox until they expire.

A connection lasts 90 days, and any process picks it up:

```python
client = WebhooksCC.connected()  # None when no agent is connected
client = WebhooksCC()            # without WHK_API_KEY, acts for the connected account
```

`WebhooksCC.connect(email)` connects an agent without a sandbox: show the human `pending.verification_uri` and `pending.user_code`, then `pending.wait()` returns the client. An API key always wins over the file. A refused sandbox call raises `SandboxError` with the server's `code`; the protocol steps themselves are in `webhooks_cc.agent`.

## Errors

API errors raise `WebhooksCCError` with a `status_code`, or one of its subclasses: `UnauthorizedError` (401), `NotFoundError` (404), `InvalidCursorError` (400, a search cursor the server did not issue), `RateLimitError` (429, with `retry_after`) and `TimeoutError`, which is also Python's built-in `TimeoutError`. Network failures raise httpx's exceptions. Retries are off unless you pass `retry=RetryOptions(max_attempts=3)`. They repeat GET, PUT and DELETE calls after a network error, a timeout or a status in `retry_on` (429, 500, 502, 503 and 504 by default), and any call after a 429; a POST or PATCH that failed any other way may have gone through, so it is not repeated, and neither is `requests.clear()` without `before`. A call the server holds open is never retried, and the wait goes on by polling instead. Retries of the wait's other calls stop when the wait's timeout is reached.

## Same behaviour as the TypeScript SDK

This SDK passes the same conformance vectors as [`@webhooks-cc/sdk`](https://www.npmjs.com/package/@webhooks-cc/sdk): signing, signature verification, forwarding signatures, matchers and durations. They live in [`packages/sdk/conformance`](https://github.com/kroqdotdev/webhooks-cc/tree/main/packages/sdk/conformance).

## License

MIT
