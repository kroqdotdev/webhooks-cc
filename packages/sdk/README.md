# @webhooks-cc/sdk

TypeScript SDK for [webhooks.cc](https://webhooks.cc). Create webhook endpoints, capture and search requests, wait for emails and read their codes and links, forward requests and emails to your server or Slack, send signed test webhooks, verify provider signatures, and build webhook tests with less boilerplate.

It also tests signup, magic link and one-time code emails in Playwright and other end-to-end tests (with an account): see [Emails](#emails) and the [Playwright guide](https://webhooks.cc/docs/guides/test-signup-emails-playwright).

## Install

```bash
pnpm add @webhooks-cc/sdk
```

The package also ships a testing entrypoint, and an email entrypoint with no network code:

```typescript
import { captureDuring, captureEmailDuring, assertRequest } from "@webhooks-cc/sdk/testing";
import { extractCode, type EmailReceivedEvent } from "@webhooks-cc/sdk/email";
```

## Without an account

Signing and checking need no API key: `buildTemplateSendOptions()` builds a provider's test event, signed with your secret, to send to your own handler; `verifySignature()` and the `verify*Signature()` helpers check signatures ([how old they may be](#signature-verification)); the matchers test any request; and `extractCode()` and `extractLink()` read an email you already have.

```typescript
import { buildTemplateSendOptions } from "@webhooks-cc/sdk";

const url = "http://localhost:3000/webhooks/stripe";
const { method, headers, body } = await buildTemplateSendOptions(url, {
  provider: "stripe",
  template: "checkout.session.completed",
  secret: "whsec_test_secret",
});
await fetch(url, { method, headers, body: body as string });
```

To capture webhooks without an account, use [the sandbox](#without-an-api-key-ai-agents): 3 endpoints, 25 requests each and 100 in all, for 24 hours, and 5 new sandboxes an hour per IP address. `captureDuring(sandbox, ...)` and `withEndpoint(sandbox, ...)` take one; it only captures, so mock responses, rules and email need an account. Shared CI runners share addresses, so give CI an API key.

Coding agents can install the webhooks.cc skill with `npx skills add kroqdotdev/webhooks-cc`.

## API key setup

The client needs an API key in `whcc_...` format, unless it is a [sandbox or uses a saved connection](#without-an-api-key-ai-agents). You can pass the key directly, but most projects load it from `WHK_API_KEY` so the same code works locally and in CI.

For local development, set the env var in your shell or `.env.local`:

```bash
export WHK_API_KEY=whcc_...
```

For GitHub Actions, store the key as a repository secret and expose it in the workflow:

```yaml
# .github/workflows/test.yml
env:
  WHK_API_KEY: ${{ secrets.WHK_API_KEY }}
```

## Without an API key (AI agents)

An agent can capture webhooks before anyone signs up. `WebhooksCC.sandbox()` registers through [auth.md](https://webhooks.cc/auth.md), solves a short proof of work (a few seconds of CPU) and returns a sandbox: up to 3 endpoints, 25 captured requests each and 100 in all, for 24 hours. The sandbox is saved in [the agent credential file](#the-agent-credential-file), so the next `WebhooksCC.sandbox()`, in this process or a later one, reuses it instead of registering again. Pass `credentialsFile: false` to keep it in memory only.

```ts
import { WebhooksCC } from "@webhooks-cc/sdk";

const sandbox = await WebhooksCC.sandbox({ clientName: "my-agent" });
const endpoint = await sandbox.endpoints.create();
const request = await sandbox.requests.waitFor(endpoint.slug, { timeout: "60s" });

// Connect it to a human's account: they open the link, sign in and enter the code.
const { verificationUri, userCode, movesEndpoints } = await sandbox.claim({
  email: "dev@example.com",
});
console.log(`Open ${verificationUri}, sign in, and enter ${userCode}`);
const client = await sandbox.waitForClaim(); // a WebhooksCC for that account, saved to the file
```

Use the email the human signs in to webhooks.cc with. `movesEndpoints` is `true` when the sandbox endpoints, with what they captured, move into the account. It is `false` for a sandbox read back from the file: only the process that registered holds the claim token, so the agent is connected through a new registration and the sandbox endpoints stay where they are until they expire. `waitForClaim()` rejects with an `AgentAuthError` whose `code` is `expired_token` (call `claim()` again), `access_denied` or `timeout`.

The connection lasts 90 days, and every later process picks it up:

```ts
// The saved connection, checked with one request; null when there is none
// or the human has disconnected the agent since.
const client = (await WebhooksCC.connected()) ?? (await WebhooksCC.sandbox());
```

`WebhooksCC.fromSavedConnection()` is the synchronous variant: it reads the file without a request, and `onRevoked` says when the first request finds the agent disconnected.

To connect an agent without a sandbox, start with the human's email:

```ts
const pending = await WebhooksCC.connect({ email: "dev@example.com", clientName: "my-agent" });
console.log(`Open ${pending.verificationUri}, sign in, and enter ${pending.userCode}`);
const client = await pending.wait(); // saved, so WebhooksCC.connected() finds it next time
```

`pending.restart()` gets a new code when the old one ran out. `WebhooksCC.agent.*` exposes the auth.md steps one by one. See [AI Agents](https://webhooks.cc/docs/agents).

### The agent credential file

The sandbox and the connection live in `~/.config/whk/agent.json` (`$XDG_CONFIG_HOME/whk/agent.json` when set; `~/Library/Application Support/whk/agent.json` on macOS; `%APPDATA%\whk\agent.json` on Windows). `WHK_AGENT_FILE` or the `credentialsFile` option points elsewhere, and `agentCredentialsPath()` returns the default. The [MCP server](https://webhooks.cc/docs/mcp), the [Python](https://webhooks.cc/docs/sdk/python) and [Go](https://webhooks.cc/docs/sdk/go) SDKs and the [`whk` CLI](https://webhooks.cc/docs/cli/commands#sandbox) share the file, so a human approves an agent once for all of them. It is written atomically with mode `0600` and never holds the claim token. An API key always wins: `new WebhooksCC({ apiKey })` never reads the file. The format is described in [AI agents](https://webhooks.cc/docs/agents#the-agent-credential-file) and specified in [agent-credentials.md](https://github.com/kroqdotdev/webhooks-cc/blob/main/packages/sdk/conformance/agent-credentials.md).

### Deprecated: the auth.md v0.1 helpers

`registerAnonymous`, `registerWithEmail`, `confirmEmailOtp`, `registerWithIdJag`, `pollClaim` and `waitForClaim` (the standalone functions, also under `WebhooksCC.register`) use auth.md v0.1, which webhooks.cc retired. They log one warning per process and will be removed in the next major version. The server answers them with `410 endpoint_moved`, except the email flow (`registerWithEmail`, `confirmEmailOtp`), which works until November 30, 2026. Use `WebhooksCC.sandbox()` or `WebhooksCC.connect()` instead.

## Quick start

```typescript
import { WebhooksCC, matchAll, matchHeader, matchMethod } from "@webhooks-cc/sdk";

const client = new WebhooksCC({ apiKey: process.env.WHK_API_KEY! });

const endpoint = await client.endpoints.create({
  name: "stripe-test",
  expiresIn: "1h",
});

await yourApp.registerWebhook(endpoint.url!);
await yourApp.triggerCheckout();

const request = await client.requests.waitFor(endpoint.slug, {
  timeout: "30s",
  match: matchAll(matchMethod("POST"), matchHeader("stripe-signature")),
});

console.log(request.body);

await client.endpoints.delete(endpoint.slug);
```

## Client options

```typescript
const client = new WebhooksCC({
  apiKey: "whcc_...",
  retry: {
    maxAttempts: 3,
    backoffMs: 500,
  },
  hooks: {
    onRequest: ({ method, url }) => console.log(method, url),
    onResponse: ({ status, durationMs }) => console.log(status, durationMs),
    onError: ({ error }) => console.error(error),
  },
});
```

| Option        | Type           | Default                  | Notes                                                                    |
| ------------- | -------------- | ------------------------ | ------------------------------------------------------------------------ |
| `apiKey`      | `string`       | required                 | API key in `whcc_...` format. Often read from `process.env.WHK_API_KEY`. |
| `baseUrl`     | `string`       | `https://webhooks.cc`    | API base URL                                                             |
| `webhookUrl`  | `string`       | `https://go.webhooks.cc` | receiver base URL used by `endpoints.send()`                             |
| `timeout`     | `number`       | `30000`                  | request timeout in milliseconds                                          |
| `retry`       | `RetryOptions` | `1` attempt              | retries transient failures (see below)                                   |
| `hooks`       | `ClientHooks`  | none                     | lifecycle callbacks for request logging                                  |
| `emailDomain` | `string`       | `mailhooks.cc`           | domain `emails.address()` builds addresses on                            |
| `userAgent`   | `string`       | none                     | your product token, sent before `webhooks-cc-sdk/<version>`              |
| `longPoll`    | `boolean`      | `true`                   | hold wait calls open until something arrives; false polls from the start |

With `retry`, GET, PUT and DELETE calls are repeated after a network error, a timeout or a status in `retryOn` (429, 500, 502, 503 and 504 by default), and any call after a 429, which the API sends before doing anything. A POST or PATCH that failed any other way is not repeated: it may have gone through, and a second `endpoints.create()` would leave an extra endpoint. Nor is `requests.clear()` without `before`, whose repeat would also delete what arrived in between. A call the server holds open is never retried, and the wait goes on by polling instead. Retries of the wait's other calls stop when the wait's timeout is reached.

Wait functions ask the server to hold each call open for up to 20 seconds until a request or email arrives. If a held call fails, for example because a proxy cuts it or times it out, the wait polls at the poll interval for the rest of its time, so you normally don't need to change anything. If a proxy breaks calls that stay open, set `WHK_LONG_POLL=0` to make every wait poll from the start, or pass `longPoll: false` to the client where there are no environment variables, such as Cloudflare Workers; the option wins over the variable. A `match` function can see the same request more than once. In `waitFor` and the other wait functions, it sees a request again only when a field that arrives late changes (the signature check's result, the response sent, the local app's answer from a live tunnel, an email's parsed fields), and never again once it matched. In `captureDuring`, every request, including those that already matched, is passed to `match` again at each poll interval while any request does not match. So `match` should only look at the request and never count or collect. If `match` throws, the wait stops at once and rejects with that error.

`waitFor`, `waitForAll` and email waits return the first matching requests from the last five minutes (or after `since`), oldest first, skipping none. From TypeScript SDK 1.36 on, waits return the first matching requests. Versions before 1.36 check only the newest 100, so after an upgrade a wait can return older requests than it did before. Pass `since` for new requests only. A polling wait (older server, proxy breaking held calls, holding off) starts at the newest 100, or twice the count if more (max 1,000), then skips none unless over 1,000 arrive between polls. With no match, a wait downloads all waiting requests with bodies, a lot of data for a large backlog; `since` limits that too.

## API overview

- `client.endpoints`: `create`, `list`, `get`, `update`, `delete`, `favorite`, `unfavorite`, `redeliver`, `previewLayouts`, `previewEmailFields`, `layoutTemplates`, `addLayoutTemplate`, `previewResponse`, `send`, `sendTemplate`
- `client.requests`: `list`, `listPaginated`, `get`, `raw`, `attachment`, `redeliver`, `waitFor`, `waitForAll`, `subscribe`, `replay`, `search`, `searchPage`, `count`, `countPage`, `clear`, `export`
- `client.emails`: `address`, `list`, `get`, `latest`, `waitFor`, `waitForAll`, `sendTest`, `toJson`, `toInbound`, `render`
- `client.forwarding`: `configure`, `secret`, `rotateSecret`, `test`, `deliveries`, `summary`, `requestDeliveries`, `emailDeliveries`, `redeliver`, `redeliverFailed`
- `client.destinations`: `list`, `get`, `create`, `update`, `delete`, `reorder`, `secret`, `rotateSecret`, `test`, `preview`
- `client.alerts`: `get`, `update`
- `client.templates`: `listProviders`, `get`
- `client.teams`: `list`, `members`, `create`, `rename`, `delete`, `removeMember`, `leave`, `share`, `unshare`, `invite`, `withdrawInvite`, `invites.list`, `invites.accept`, `invites.decline`
- `client.apiKeys`: `list`, `create`, `revoke`
- `client.billing`: `get`, `capacity`, `quoteTeamPlan`, `quoteTeamSeats`, `changePlan`, `keepPlan`, `setSeats`, `setMonthlyBlocks`, `buyBlocks`, `setOverage`, `cancel`, `resubscribe`, `createCheckout`, `getCheckout`, `waitForCheckout`, `cancelCheckout`, `getBudget`, `setBudget`
- `client.approvals`: `get`, `wait`
- `client.shares` (`whk share` previews): `list`, `stop`, `requests`, `start`
- `client.names` (reserved preview names): `list`, `reserve`, `release`, `setPassword`, `clearPassword`
- `client.shareLinks` (frozen copies of a request at `/s/{token}`): `list`, `forRequest`, `create`, `revoke`
- `client.domains` (your own inbound email domains): `list`, `add`, `verify`, `route`, `remove`
- `client.google` (Google Sheets destinations): `connections`, `connect`, `pick`, `tabs`, `createSpreadsheet`, `disconnect`
- `client.agents` (connected agents): `list`, `disconnect`
- `client.ai` (AI setup for email fields and layouts): `status`, `setup`
- `client.account`: `rename`
- top-level client methods: `usage()`, `sendTo()`, `buildRequest()`, `flow()`, `describe()`

## Endpoints

Create persistent or ephemeral endpoints. You can also attach a mock response at creation time.

```typescript
const endpoint = await client.endpoints.create({
  name: "billing-webhooks",
  expiresIn: "12h",
  mockResponse: {
    status: 202,
    body: '{"queued":true}',
    headers: { "x-webhooks-cc": "mock" },
  },
});

const fetched = await client.endpoints.get(endpoint.slug);
console.log(fetched.isEphemeral, fetched.expiresAt);

await client.endpoints.update(endpoint.slug, {
  name: "billing-webhooks-renamed",
  mockResponse: null,
});

// Your own favourites, shared endpoints included; list() and get() carry `favorite`
await client.endpoints.favorite(endpoint.slug);
await client.endpoints.unfavorite(endpoint.slug);
```

Answer differently per request with response rules, and echo the request with placeholders. `previewResponse` shows what a captured request would get back without sending anything:

```typescript
await client.endpoints.update(endpoint.slug, {
  responseRules: [
    {
      name: "Payment failed",
      conditions: [{ field: "body_path", op: "eq", path: "type", value: "invoice.payment_failed" }],
      response: { status: 422, body: '{"event": "{{ json.id }}"}', headers: {} },
    },
  ],
  mockResponse: { status: 200, body: '{"id": "{{ uuid }}"}', headers: {} },
});

const preview = await client.endpoints.previewResponse(endpoint.slug);
console.log(preview.rule?.index, preview.response?.body);
```

Send plain test requests through the hosted receiver:

```typescript
await client.endpoints.send(endpoint.slug, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: { event: "invoice.paid" },
});
```

## Requests

List, paginate, wait, stream, replay, export, and clear captured requests.

```typescript
const recent = await client.requests.list(endpoint.slug, {
  limit: 50,
  since: Date.now() - 60_000,
  kind: "http", // or "email"; omit for both
});

const page1 = await client.requests.listPaginated(endpoint.slug, { limit: 100 });
const page2 = page1.cursor
  ? await client.requests.listPaginated(endpoint.slug, { limit: 100, cursor: page1.cursor })
  : { items: [], hasMore: false };

const firstMatch = await client.requests.waitFor(endpoint.slug, {
  timeout: "20s",
  match: matchHeader("stripe-signature"),
});

const allMatches = await client.requests.waitForAll(endpoint.slug, {
  count: 3,
  timeout: "30s",
  match: matchMethod("POST"),
});

for await (const request of client.requests.subscribe(endpoint.slug, { reconnect: true })) {
  console.log(request.method, request.path);
}
```

`subscribe()` streams over SSE. The server rotates every stream connection after 30 minutes: it
sends a `timeout` event and closes. With `reconnect: true` the client follows that rotation
transparently, reconnecting immediately, resuming from the last received request, and deduplicating
replayed events, so the loop above runs until you break out of it, abort the `signal`, the `timeout`
expires, or the endpoint is deleted. Rotations do not count against `maxReconnectAttempts`
(default 5), which only limits recovery from unexpected stream ends and transient errors (with
exponential backoff from `reconnectBackoffMs`). Without `reconnect`, the loop ends at the first
rotation, after at most 30 minutes.

An idle watchdog (`idleTimeout`, default `"90s"`, three server keepalive intervals) detects
half-open sockets: if nothing arrives within that window while waiting, the connection is dropped.
With `reconnect: true` it is reconnected (counted as a reconnect attempt, with backoff); without it,
the iterator throws `TimeoutError`. Pass `idleTimeout: 0` to disable the watchdog.

```typescript
for await (const request of client.requests.subscribe(endpoint.slug, {
  reconnect: true,
  maxReconnectAttempts: 10,
  idleTimeout: "2m",
  onReconnect: (attempt) => console.warn(`stream reconnect #${attempt}`),
})) {
  console.log(request.method, request.path);
}
```

Replay, export, and clear requests:

```typescript
await client.requests.replay(firstMatch.id, "http://localhost:3001/webhooks");

const curlExport = await client.requests.export(endpoint.slug, {
  format: "curl",
  limit: 10,
});

const harExport = await client.requests.export(endpoint.slug, {
  format: "har",
  since: Date.now() - 3_600_000,
});

await client.requests.clear(endpoint.slug, { before: "24h" });
```

Search and count read every retained request of the account, across endpoints:

```typescript
const retained = await client.requests.search({
  slug: endpoint.slug,
  q: "checkout.session.completed",
  from: "7d",
  limit: 20,
});

const total = await client.requests.count({
  slug: endpoint.slug,
  q: "checkout.session.completed",
  from: "7d",
});
```

`search()` returns `SearchResult[]`; each `id` is the request's own, valid for `requests.get()` and `requests.replay()`. `q` is a substring match on the path, headers, body and decoded email fields.

A search reads back through history in pages of about two seconds. `search()` follows the cursor until it has `limit` matches (default 50), the whole range was read, or 25 seconds passed; `count()` adds the pages up the same way. To see how far a search got, or to continue one yourself, read a page at a time:

```typescript
let page = await client.requests.searchPage({ q: "checkout.session.completed", limit: 20 });
while (!page.complete && page.cursor && page.requests.length === 0) {
  // page.searchedUntil is how far back this page read (Unix ms)
  page = await client.requests.searchPage(
    { q: "checkout.session.completed", limit: 20 },
    { cursor: page.cursor }
  );
}

const counted = await client.requests.countPage({ q: "checkout.session.completed" });
// { count, exact, searchedUntil, cursor }: when exact is false, count covers
// history back to searchedUntil, and the next page's count adds to it
```

Pass the same filters with a cursor, with `from` and `to` as timestamps (a duration like `"7d"` is counted from each call's clock). A cursor the server did not issue fails with a `WebhooksCCError` whose `code` is `"invalid_cursor"`; when the account already runs two searches the error is a `RateLimitError` with `code` `"search_busy"`, which `search()` and `count()` wait out.

`requests.list()`, `listPaginated()`, `search()` and `count()` take `kind: "http" | "email"`.
`waitFor()` and `waitForAll()` look back five minutes by default, so a request that arrived just
before the call is found; pass `since` to change that.

## Emails

Every endpoint on an account also receives email at `<slug>@mailhooks.cc`, and at
`<slug>+<tag>@mailhooks.cc` for any tag. Guest endpoints receive none. A captured email is a
request with `kind: "email"`, `method: "EMAIL"`, the recipient address as `path`, the raw message
as `body`, and the parsed message as `email` (typed `EmailRequest`). Each email counts as one
request against your quota.

Give each test run its own tag, wait for its email, and pull out the code or link:

```typescript
import { extractCode, extractLink } from "@webhooks-cc/sdk";

const runId = `signup-${Date.now()}`;
await yourApp.signUp({ email: client.emails.address(endpoint.slug, runId) });

const email = await client.emails.waitFor(endpoint.slug, { tag: runId, timeout: "60s" });
console.log(email.email.subject, email.email.from[0]?.address);

const code = extractCode(email); // "482913", or null
const link = extractLink(email); // the confirm, verify, reset or sign-in link, or null
```

`client.emails` methods:

- `address(endpointOrSlug, tag?)`: the address, optionally tagged. Pass the endpoint object to use
  the address the server reports; a slug uses the `emailDomain` client option
- `list(slug, { tag, subject, from, to, limit, since })`: emails newest first. `limit` (default 50)
  is how many of the newest emails are fetched before the filters apply
- `get(requestId)`: one email; throws `NotFoundError` for anything else
- `latest(slug, criteria)`: the newest matching email among the 100 newest, or `null`
- `waitFor(slug, { ...criteria, timeout, pollInterval, since, match })`: waits until a matching
  email arrives (defaults: 60 s timeout, 1 s interval, looking back five minutes)
- `waitForAll(slug, { count, ...options })`: waits until `count` matching emails arrived, oldest
  first
- `sendTest(slug, { tag? })`: delivers a sample email with a six-digit code and a link. It counts as
  one request and skips SMTP, so no sender checks run on it
- `toJson(email, { endpoint?, includeExtracts? })`: the `email.received` JSON forwarding would post
- `toInbound(email, format, { mailgunSigningKey? })`: the email in an inbound mail provider's shape
  (`"postmark"`, `"sendgrid"`, `"mailgun"` or `"cloudmailin"`), built locally: post `body` with
  `contentType` to the handler you wrote for that provider. A Mailgun form is signed when you pass
  your Mailgun signing key. Attachments go only when the email carries their contents
- `render(requestId, { format, mailgunSigningKey? })`: the same shapes (or `"json"`), rendered by
  webhooks.cc with the attachments' contents (up to 1 MB): `{ method, headers, body }` to send.
  Mailgun and SendGrid post an email with attachments as multipart/form-data with a file part each
  (`attachment-count` and `attachment-1`..., or `attachments`, `attachment-info` and
  `attachment1`...), as the providers do; a file that is not UTF-8 text goes base64 with
  `Content-Transfer-Encoding: base64`

The criteria are `tag` (exact and case-sensitive; `null` matches untagged mail), `subject` (a
substring or a RegExp), `from` and `to` (an address, compared case-insensitively, or a RegExp tested
against `Name <address>`). `to` also matches the address the email was delivered to.

`extractFromEmail(email.email)` returns every code and link found (`{ codes, links }`).
`extractLink(email)` returns the confirm, verify, reset or sign-in link when there is one, otherwise
the first link worth keeping; pass `{ actionOnly: true }` to accept only an action link.

`matchEmail(criteria)` does the same filtering as a matcher for `requests.waitFor()` or
`captureDuring()`, and `isEmailRequest(request)` narrows a request to `EmailRequest`. Requests from
`requests.subscribe()` carry `kind` but not the parsed `email`; fetch it with
`client.emails.get(request.id)`. `requests.replay()` throws for emails, `requests.export()` skips
them, and provider detection ignores them.

The `@webhooks-cc/sdk/email` entry point exports the email types, `extractCode`, `extractLink`,
`extractFromEmail`, `htmlToText`, `buildEmailJson`, `emailAddress` and `isValidEmailTag`. It has
no network code, so it fits in a browser bundle.

## Forwarding

Forwarding sends what an endpoint captures to up to 10 destinations: your servers, Slack or Discord
channels, or tools such as Zapier and n8n. Each destination has its own kinds, conditions, format
(as received, signed JSON, your own JSON with `{{ placeholders }}`, or a chat message), throttle,
delay and signing secret, and is queued, retried and logged. Only the endpoint's owner can manage
it.

```typescript
// Only paid invoices, as the JSON your tool wants.
const zap = await client.destinations.create(endpoint.slug, {
  url: "https://hooks.zapier.com/hooks/catch/123/abc",
  email: false,
  filter: { conditions: [{ field: "body_path", op: "eq", path: "type", value: "invoice.paid" }] },
  format: "template",
  bodyTemplate: {
    invoice: "{{ json.data.object.id }}",
    amount: "{{ json.data.object.amount_paid }}",
  },
});

// What it would send for the newest request, without sending it.
const preview = await client.destinations.preview(endpoint.slug, { destinationId: zap.id });
console.log(preview.filterPasses, preview.delivery?.body);

// Send one for real, and read its signing secret for your handler.
const test = await client.destinations.test(endpoint.slug, zap.id);
const secret = await client.destinations.secret(endpoint.slug, zap.id); // "whsec_..."
```

`client.destinations` also has `list(slug, { summary })`, `get`, `update` (only the fields you
pass), `delete`, `reorder` and `rotateSecret`. A Slack or Discord destination with
`format: "chat"` takes an optional `messageTemplate`, and `throttleSeconds: 1` makes it a heads-up;
`delaySeconds` (up to an hour) makes any destination a callback that arrives later.

`client.forwarding` manages the endpoint's primary destination with `configure()`, `secret()`,
`rotateSecret()` and `test()`, and reads the log of all of them: `deliveries(slug, { limit, status,
destinationId, before })`, `summary(slug)`, `requestDeliveries(requestId)` (every try of one
request), `redeliver(requestId, { destinationId })` and `redeliverFailed(slug, { destinationId })`.

In your handler, verify relayed requests with `verifyRelayedRequest()` (the
`webhooks-cc-signature` header), signed JSON with `verifyForwardedRequest()` or
`verifyForwardedEmail()`, and your own JSON with `verifyForwardedJson()`. For a forwarded email, `verifyForwardedEmail()` checks the Standard Webhooks
signature and that the timestamp is within five minutes, then returns the typed event. Pass the raw
body (string, `Uint8Array`/`Buffer` or `ArrayBuffer`) and the headers as a Fetch `Headers`, a plain
object such as Express's `req.headers`, or name and value pairs:

```typescript
import { verifyForwardedEmail, WebhookVerificationError } from "@webhooks-cc/sdk";

export async function POST(request: Request) {
  try {
    const event = await verifyForwardedEmail(
      await request.text(),
      request.headers,
      process.env.FORWARD_SECRET!
    );
    console.log(event.data.subject, event.data.codes);
    return new Response(null, { status: 204 });
  } catch (error) {
    if (error instanceof WebhookVerificationError) {
      // error.code: missing_headers | timestamp_out_of_range | invalid_signature | invalid_payload
      return new Response(error.message, { status: error.code === "invalid_payload" ? 400 : 401 });
    }
    throw error;
  }
}
```

To test a handler on your machine without forwarding, post a captured email to it, signed with your
secret:

```typescript
const email = await client.emails.latest(endpoint.slug);
if (email) {
  await client.sendTo("http://localhost:3000/hooks/email", {
    provider: "standard-webhooks",
    secret: process.env.FORWARD_SECRET!,
    body: client.emails.toJson(email),
  });
}
```

## Templates, sendTo, and buildRequest

The SDK can generate provider-shaped webhook payloads (signed where the provider uses a shared
secret or public test key flow) for:

- `stripe`
- `github`
- `shopify`
- `twilio`
- `slack`
- `paddle`
- `linear`
- `sendgrid`
- `clerk`
- `discord`
- `vercel`
- `gitlab`
- `typeform`
- `standard-webhooks`
- `meta`
- `lemonsqueezy`
- `coinbase-commerce`
- `razorpay`
- `cal`
- `intercom`
- `telegram`
- `square`
- `hubspot`
- `mailgun`
- `calendly`
- `mux`
- `sentry`
- `bitbucket`
- `docusign`
- `adyen`
- `paypal`
- `plaid`
- `resend`
- `workos`

`sendgrid`, `discord`, `paypal`, and `plaid` templates are intentionally not shared-secret signed
and need no `secret` (`secretRequired: false`): SendGrid, Discord and PayPal
sign with their own private keys, and Plaid verification uses Plaid JWT/JWK lookup. The PayPal and
Plaid templates carry placeholder signatures that verify nowhere, and the SendGrid and Discord
templates carry none. Real PayPal deliveries verify against PayPal's
certificate (the `paypal-cert-url` header) with your webhook ID as `secret`:
`verifySignature(request, { provider: "paypal", secret: webhookId })`.

Adyen's `secret` is your HMAC key in hex, as Adyen's Customer Area shows it; any other text is
refused. An unknown provider throws an error naming the providers there are.

Inspect the static provider metadata:

```typescript
const providers = client.templates.listProviders();
const stripe = client.templates.get("stripe");

console.log(providers);
console.log(stripe.signatureHeader, stripe.templates);
```

If you prefer a static export, import `TEMPLATE_METADATA` from `@webhooks-cc/sdk`.

Send a signed provider template through a hosted endpoint:

```typescript
await client.endpoints.sendTemplate(endpoint.slug, {
  provider: "slack",
  template: "slash_command",
  secret: process.env.SLACK_SIGNING_SECRET!,
});
```

Build or send a signed request directly to any URL:

```typescript
const preview = await client.buildRequest("http://localhost:3001/webhooks", {
  provider: "stripe",
  template: "checkout.session.completed",
  secret: "whsec_test_123",
});

await client.sendTo("http://localhost:3001/webhooks", {
  provider: "github",
  template: "push",
  secret: "github_secret",
});
```

## Signature verification

The SDK includes provider-specific verification helpers and a provider-agnostic `verifySignature()`.

Provider-specific helpers such as `verifyStripeSignature()` and `verifyDiscordSignature()` are also exported.

Supported verification providers:

- `stripe`
- `github`
- `shopify`
- `twilio`
- `slack`
- `paddle`
- `linear`
- `clerk`
- `discord`
- `vercel`
- `gitlab`
- `typeform`
- `standard-webhooks`
- `meta`
- `lemonsqueezy`
- `coinbase-commerce`
- `razorpay`
- `cal`
- `intercom`
- `telegram`
- `square`
- `hubspot`
- `mailgun`
- `calendly`
- `mux`
- `sentry`
- `bitbucket`
- `docusign`
- `adyen`
- `paypal`
- `resend`
- `workos`

`sendgrid` and `plaid` are template-only for verification: SendGrid signs Event Webhooks with ECDSA, which
the SDK does not verify yet, and Plaid JWT/JWK verification requires Plaid API credentials.

```typescript
import { isDiscordWebhook, verifySignature } from "@webhooks-cc/sdk";

if (isDiscordWebhook(request)) {
  const result = await verifySignature(request, {
    provider: "discord",
    publicKey: process.env.DISCORD_PUBLIC_KEY!,
  });

  console.log(result.valid);
}
```

For Twilio, Square, and HubSpot, pass the original signed URL. HubSpot v3 also signs the HTTP method, so pass `method` too:

```typescript
const result = await verifySignature(request, {
  provider: "twilio",
  secret: process.env.TWILIO_AUTH_TOKEN!,
  url: "https://example.com/webhooks/twilio",
});

// HubSpot v3 signs `method + url + body + timestamp` and rejects stale timestamps
const hubspot = await verifySignature(request, {
  provider: "hubspot",
  secret: process.env.HUBSPOT_CLIENT_SECRET!,
  url: "https://example.com/webhooks/hubspot",
  method: "POST",
});
```

HubSpot v3 is the one signature that expires by itself (after five minutes); the older v1 and v2
signatures have no timestamp, so they can be replayed. Stripe, Calendly, Mux and WorkOS sign a
timestamp too, but their signatures never expire unless you pass `toleranceSeconds`, so a captured
request still verifies later. Set it in a production handler (Stripe's own libraries use 300):
`verifySignature(request, { provider: "stripe", secret, toleranceSeconds: 300 })`, or
`{ toleranceSeconds: 300 }` as the last argument of `verifyStripeSignature()` and the Calendly, Mux
and WorkOS helpers. Any other provider throws on it. Pass `now` (milliseconds)
to check a stored request or a test vector against a fixed clock:
`verifySignature(request, { provider: "hubspot", secret, url, method: "POST", now: receivedAt })`.
An unknown provider throws an error naming the supported ones rather than answering invalid.

With `hubspotLegacy` (`"v2"`, `"v1"` or `"any"`), HubSpot requests without `x-hubspot-signature-v3`
are checked against the older `x-hubspot-signature` when it is the version named. It is off by
default, because a request that carried both could be replayed with its v3 headers removed. Pass
`"v2"` for workflow actions and CRM cards, which HubSpot signs with v2 alone, rather than `"any"`:
v1 covers the body alone, so a v1 request captured from another endpoint would pass.
`verifyHubSpotLegacySignature()` checks those directly.

Mailgun is the exception with no signature header: it embeds `signature.{timestamp,token,signature}` in the request body, so `verifyMailgunSignature` reads the body directly and never throws on malformed input. Routes that forward or store a message post the same fields as a form, which it reads too when the form is `application/x-www-form-urlencoded` (messages without attachments; multipart Routes posts with attachments and JSON forwards to a URL ending in `json` are not checked), and an event on a subaccount verifies through either `signature` or `parent-signature`.

A few providers sign more than one way, and `verifySignature()` picks the scheme from the request or
the secret:

- Twilio: form posts are signed over the URL and the sorted fields, JSON posts over the URL with its
  `bodySHA256` parameter (the body's hash is checked too). With a SharedKey, the
  `x-twilio-webhooks-signature-settings` header names `HMAC_SHA1` or `HMAC_SHA256`; pass the
  SharedKey's secret. The URL is tried as given, without its port, and with the default port added
  when it has none, and a field repeated with the same value is signed once, as Twilio's own SDK does both.
- GitLab: a `whsec_` secret is a signing token, checked as Standard Webhooks (`webhook-signature`);
  any other secret is compared with `x-gitlab-token`.
- Standard Webhooks: a `whsec_` secret checks `v1` (HMAC) signatures; a `whpk_` public key checks
  `v1a` (Ed25519), and `v2a` when the endpoint id follows the key (`whpk_<key>:<endpoint_id>`) or is
  passed as `endpointId` to `verifyStandardWebhookSignature()` (its options) or `verifySignature()`
  (it wins over the suffix; an empty one counts as not given).
- DocuSign: every `x-docusign-signature-<n>` header is checked; one match is enough.
- Adyen: standard notifications carry the HMAC in each item; other webhooks sign the raw body in the
  `hmacsignature` header (protocol `HmacSHA256`), which `verifyAdyenSignature()` takes as its third
  argument.

SendGrid signs Event Webhooks with ECDSA (`X-Twilio-Email-Event-Webhook-Signature`), which the SDK does not verify yet.

Request detection helpers are exported for every supported provider:

```text
isStripeWebhook        isGitHubWebhook         isShopifyWebhook     isSlackWebhook
isTwilioWebhook        isPaddleWebhook         isLinearWebhook      isSendGridWebhook
isClerkWebhook         isDiscordWebhook        isVercelWebhook      isGitLabWebhook
isTypeformWebhook      isStandardWebhook       isMetaWebhook        isLemonSqueezyWebhook
isCoinbaseCommerceWebhook  isRazorpayWebhook   isCalWebhook         isIntercomWebhook
isTelegramWebhook      isSquareWebhook         isHubSpotWebhook     isMailgunWebhook
isCalendlyWebhook      isMuxWebhook            isSentryWebhook      isBitbucketWebhook
isDocuSignWebhook      isAdyenWebhook          isPayPalWebhook      isPlaidWebhook
isResendWebhook        isWorkOSWebhook
```

## Payload schemas

Generate types for a handler from captured requests: TypeScript interfaces, Zod schemas, Pydantic
models, or JSON Schema. Pass several requests of the same event: a field missing from some samples
becomes optional, one that is sometimes `null` becomes nullable.

```typescript
import { generateRequestSchema } from "@webhooks-cc/sdk";

const requests = await client.requests.list(endpoint.slug, { limit: 20 });
const { code, samples } = generateRequestSchema(requests, {
  format: "zod", // "typescript" (default), "zod", "pydantic", or "json-schema"
  name: "InvoicePaidEvent",
});
```

`generatePayloadSchema(values, options)` does the same from parsed values. Both work offline, and
`@webhooks-cc/sdk/schema` exports them without the client, for browser bundles.

## Matchers, parsing, and diffing

Use matchers with `waitFor()` or `waitForAll()`:

```typescript
import {
  matchAll,
  matchBodySubset,
  matchContentType,
  matchHeader,
  matchPath,
  matchQueryParam,
} from "@webhooks-cc/sdk";

const request = await client.requests.waitFor(endpoint.slug, {
  match: matchAll(
    matchPath("/webhooks/stripe"),
    matchHeader("stripe-signature"),
    matchContentType("application/json"),
    matchQueryParam("tenant", "acme"),
    matchBodySubset({ type: "checkout.session.completed" })
  ),
});
```

`matchAny()`, `matchBodyPath()`, and `matchJsonField()` are available when you need looser matching.
`matchEmail({ tag, subject, from, to })` matches captured emails; see [Emails](#emails).

Parse request bodies and diff captures:

```typescript
import { diffRequests, extractJsonField, parseBody, parseFormBody } from "@webhooks-cc/sdk";

const parsed = parseBody(request);
const form = parseFormBody(request);
const eventType = extractJsonField<string>(request, "type");

const diff = diffRequests(previousRequest, request, {
  ignoreHeaders: ["date", "x-request-id"],
});

console.log(parsed, form, eventType, diff.matches);
```

## Testing helpers

`@webhooks-cc/sdk/testing` adds a small test-oriented layer:

- `createTestEndpoint()`
- `withEndpoint()`
- `withEphemeralEndpoint()`
- `captureDuring()`
- `captureEmailDuring()`
- `assertRequest()`

```typescript
import { matchHeader, WebhooksCC } from "@webhooks-cc/sdk";
import { assertRequest, captureDuring } from "@webhooks-cc/sdk/testing";

const client = new WebhooksCC({ apiKey: process.env.WHK_API_KEY! });

const [request] = await captureDuring(
  client,
  async (endpoint) => {
    await yourApp.registerWebhook(endpoint.url!);
    await yourApp.triggerCheckout();
  },
  {
    expiresIn: "1h",
    timeout: "20s",
    match: matchHeader("stripe-signature"),
  }
);

assertRequest(
  request,
  {
    method: "POST",
    bodyJson: { type: "checkout.session.completed" },
  },
  { throwOnFailure: true }
);
```

`captureEmailDuring()` creates a temporary endpoint, runs your action with its email address, waits
for the email, and deletes the endpoint:

```typescript
import { extractCode } from "@webhooks-cc/sdk";
import { captureEmailDuring } from "@webhooks-cc/sdk/testing";

const [email] = await captureEmailDuring(
  client,
  async (address) => {
    await yourApp.signUp({ email: address });
  },
  { subject: "Confirm your email", timeout: "30s" }
);

console.log(extractCode(email));
```

It takes the email criteria (`tag`, `subject`, `from`, `to`), `count` (default 1), `timeout`
(default 60 s), `pollInterval`, `match`, and the options of `endpoints.create()`.

The API allows 30 new endpoints per account in 10 minutes. When a suite uses them up, the helpers
that create one (`createTestEndpoint`, `withEndpoint`, `captureDuring`, `captureEmailDuring`) wait
as the API's Retry-After asks, for up to `rateLimitWait` in all (default 60 s), then throw a
`RateLimitError` with one line saying so. A suite with more tests than that can share one endpoint:
create it in `beforeAll` with `createTestEndpoint()`, and tell tests apart with `match` or `since`. Vitest and Jest end a test after 5 s and a hook after 10 s by default, so raise the timeout of a test or hook that creates endpoints (for example `beforeAll(fn, 90_000)`), or lower `rateLimitWait`, so the one-line message arrives instead of a generic timeout.

A wait that runs out says what it waited for: `Timed out after 30000ms waiting for an email with
subject "Confirm" on endpoint "acme" (2 did not match)`.

## Flow builder

`client.flow()` composes the common test sequence into one chain: create endpoint, optionally set a mock, send a request, wait for capture, verify the signature, replay the request, and clean up.

```typescript
const result = await client
  .flow()
  .createEndpoint({ expiresIn: "1h" })
  .sendTemplate({
    provider: "github",
    template: "push",
    secret: "github_secret",
  })
  .waitForCapture({ timeout: "15s" })
  .verifySignature({
    provider: "github",
    secret: "github_secret",
  })
  .cleanup()
  .run();

console.log(result.request?.id, result.verification?.valid, result.cleanedUp);
```

## Teams

A key has exactly the team access of the account it belongs to. Endpoints shared with you through a subscribed team appear in `endpoints.list()` with `fromTeam` set and work with every request method by slug except `requests.clear`, which stays with the owner. The `teams` namespace manages the teams themselves:

```typescript
const teams = await client.teams.list();
// [{ id, name, role, seats, requestsUsed, requestLimit, periodEnd, suspended, ... }]

// Only endpoints tied to one team (id or name), shared either way
const payments = await client.endpoints.list({ team: "Payments" });

// Owner-only: share an endpoint you own, by slug. Its requests then bill the team pool.
await client.teams.share(teams[0].id, "my-stripe");
await client.teams.unshare(teams[0].id, "my-stripe");

const { members, pendingInvites } = await client.teams.members(teams[0].id);

// Invites: sending one emails the address; accepting claims a paid seat.
await client.teams.invite(teams[0].id, "dev@example.com");
const invites = await client.teams.invites.list();
await client.teams.invites.accept(invites[0].id);
```

## Destinations and alerts

An endpoint sends what it captures to up to 10 destinations, each with its own URL, kinds, filter,
format, template, secret, throttle and delay. `forwarding.configure()` is the older single-target
form of the same thing.

```typescript
const destination = await client.destinations.create(endpoint.slug, {
  url: "https://hooks.example.com/invoices",
  email: false,
  filter: { conditions: [{ field: "body_path", path: "type", op: "eq", value: "invoice.paid" }] },
  format: "template",
  bodyTemplate: { invoice: "{{ json.data.object.id }}" },
});

// A dry run: whether the filter lets a request through, and what would be sent.
const preview = await client.destinations.preview(endpoint.slug, {
  destinationId: destination.id,
});
console.log(preview.filterPasses, preview.delivery);
```

`client.alerts.get(slug)` returns the endpoint's alert settings and its alerts, open and resolved;
`update(slug, settings)` changes them: alerts when emails miss required fields, when no email
arrives for some hours, or when a delivery fails for good, sent by email or to destinations.

## Account, keys, billing and approvals

Some changes need the account owner's say. Asked with an API key or an agent token, they answer
with an approval instead of acting: show the person `url` (the page shows `code` to compare), then
`await approval.wait()` for the result, which is collected once. A browser session acts at once.

```typescript
const approval = await client.apiKeys.create({ name: "CI", expiresInDays: 90 });
console.log(`Approve at ${approval.url} (code ${approval.code})`);
const { key } = await approval.wait(); // shown once, never stored
```

- `apiKeys.list()` returns `{ id, name, keyPrefix, createdAt, expiresAt, lastUsedAt }` (the
  snake_case fields the API sends are kept too, and deprecated); `revoke(id)` revokes one
- `approvals.get(id)` reads an approval's state; `approvals.wait(id)` waits for its result and throws
  `ApprovalDeniedError` when it is refused and `ApprovalExpiredError` when it runs out
- `billing.get()` is the plan, subscription and add-ons, and every team's; `changePlan`, `setSeats`,
  `setMonthlyBlocks`, `buyBlocks`, `setOverage`, `cancel` and `resubscribe` change them (with a
  quote first from `quoteTeamPlan` and `quoteTeamSeats`); `getBudget` and `setBudget` are the agent
  budget that lets some of those changes through without asking. `createCheckout(item)` returns a
  link to hand the person, and `waitForCheckout(id)` waits until it is paid
- `account.rename(name)` renames the account (an approval)
- `shareLinks.create(requestId, { expiresInDays, hideSensitive })` makes a link to a frozen copy of
  a request (an approval); `list()`, `forRequest(requestId)` and `revoke(id)` manage them
- `domains.add(domain)`, `verify(id)`, `route(id, { catchAllEndpointId, routes })` and
  `remove(id)` manage your own inbound email domains (Business)
- `google.connect()` (an approval, finished in the browser), `pick(connectionId)`, `tabs()`,
  `createSpreadsheet()` and `disconnect()` set up Google Sheets destinations
- `agents.list()` and `disconnect(id)` manage the agents connected to the account
- `shares.list()`, `stop(id)`, `requests(id)` and `start(options)` (`{ port }`, or `{ path }` for a folder or HTML file, SDK 1.35.0 and whk 1.23 or later) manage `whk share` previews;
  `names.reserve(name)`, `release`, `setPassword` and `clearPassword` manage reserved preview names

### AI setup

`client.ai.setup(slug, { ask, requestIds })` asks the AI to propose email fields or a layout from 1
to 5 of the endpoint's emails (`requestIds`). Asked with an API key or agent token it is an
approval, because the emails go to Anthropic: the page lists them for the person to agree to.
`ask` is one of:

- `{ kind: "field", name, description }`: one named field, such as
  `{ kind: "field", name: "total", description: "The invoice total, with its currency" }`
- `{ kind: "layout", description? }`: a whole layout: its fields and a condition to pick it
- `{ kind: "repair", field }`: fix a saved field (an `EmailField`) that stopped finding its value

```typescript
const approval = await client.ai.setup(endpoint.slug, {
  ask: { kind: "field", name: "total", description: "The invoice total" },
  requestIds: [email.id],
});
const proposal = await approval.wait();
console.log(proposal.fields); // [{ field, values }], each value as found in each email
```

Nothing is saved: apply the proposed fields with `endpoints.update(slug, { emailFields })`, or a
layout with `endpoints.update(slug, { layouts })`. `ai.status(slug)` says whether AI setup is offered and how many assists are left in 30 days.

## Usage and self-description

Check quota state from code:

```typescript
const usage = await client.usage();
console.log(usage.used, usage.limit, usage.remaining, usage.plan);
```

Ask the client what it supports without making an API call:

```typescript
const description = client.describe();
console.log(description.requests.waitForAll);
```

## Errors

API failures throw typed errors:

- `WebhooksCCError`
- `UnauthorizedError`
- `NotFoundError`
- `TimeoutError` (also thrown by `requests.subscribe()` when the idle watchdog trips without `reconnect`)
- `RateLimitError`

A short 404 adds a hint that points at the list for the resource (`client.apiKeys.list()`,
`client.destinations.list(slug)` and so on). An answer that is only a code reads as a sentence where
the SDK knows the code (`Invalid search cursor: start the search again without a cursor`); the code
itself is on `error.code`.

`verifyForwardedEmail()` throws `WebhookVerificationError`, whose `code` is `missing_headers`,
`timestamp_out_of_range`, `invalid_signature` or `invalid_payload`.

`ApiError` is still exported as a legacy alias of `WebhooksCCError`.

## License

MIT
