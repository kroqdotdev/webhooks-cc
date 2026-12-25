# webhooks.cc Go SDK

[![Go Reference](https://pkg.go.dev/badge/webhooks.cc/go.svg)](https://pkg.go.dev/webhooks.cc/go)

Capture webhooks and email in your Go tests, wait for them, send signed webhooks to your own handlers, and verify provider and forwarding signatures, with [webhooks.cc](https://webhooks.cc). Standard library only.

```bash
go get webhooks.cc/go
```

Go 1.25 or later.

## Without an account

Signing and checking need no API key: `webhookscc.BuildRequest` builds a provider's test event, signed with your secret, to send to your own handler, and the [`verify` package](#verify-signatures) checks signatures.

```go
built, err := webhookscc.BuildRequest("http://localhost:8080/webhooks/stripe", webhookscc.SendOptions{
	Provider: "stripe",
	Secret:   "whsec_test_secret",
	Template: "checkout.session.completed",
})
req, err := http.NewRequest(built.Method, built.URL, bytes.NewReader(built.Body))
for name, value := range built.Headers {
	req.Header.Set(name, value)
}
response, err := http.DefaultClient.Do(req)
```

To capture webhooks without an account, use [the sandbox](#no-account-the-agent-sandbox): 3 endpoints, 25 requests each and 100 in all, for 24 hours, and 5 new sandboxes an hour per IP address. `sandbox.CaptureDuring(ctx, ...)` works as the client's does, and the matchers work on what it captures. Shared CI runners share addresses, so give CI an API key.

Coding agents can install the webhooks.cc skill with `npx skills add kroqdotdev/webhooks-cc`.

## API key

Create an API key at [webhooks.cc/account/api-keys](https://webhooks.cc/account/api-keys) and set `WHK_API_KEY`.

## Wait for a webhook

```go
import (
	"testing"
	"time"

	webhookscc "webhooks.cc/go"
	"webhooks.cc/go/whktest"
)

func TestCheckoutSendsAWebhook(t *testing.T) {
	client := whktest.Client(t)             // skipped when WHK_API_KEY is not set, failed when WHK_REQUIRE_API_KEY is
	endpoint := whktest.Endpoint(t, client) // deleted when the test ends

	triggerCheckout(endpoint.URL)

	request, err := client.Requests.WaitFor(t.Context(), endpoint.Slug, webhookscc.WaitOptions{
		Timeout: 30 * time.Second,
		Match:   webhookscc.MatchBodyPath("type", "checkout.session.completed"),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Log(request.Body)
}
```

The API allows 30 new endpoints per account in 10 minutes. When a suite uses them up, `whktest.Endpoint` (and `WithTemporaryEndpoint`) waits as the API's Retry-After asks, for up to a minute, then fails the test with one line saying so. A suite with more tests than that can share one endpoint, made in `TestMain`, and tell its tests apart with a `Match` or `Since`:

```go
var shared *webhookscc.Endpoint

func TestMain(m *testing.M) {
	client, err := webhookscc.New()
	if err != nil {
		os.Exit(m.Run()) // no key: the tests skip themselves
	}
	code := 1
	err = client.WithTemporaryEndpoint(context.Background(), webhookscc.CreateEndpointOptions{Name: "go test"}, func(endpoint *webhookscc.Endpoint) error {
		shared = endpoint
		code = m.Run()
		return nil
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, "webhooks.cc:", err) // e.g. rate limited past the wait
	}
	os.Exit(code)
}
```

Wait functions ask the server to hold each call open for up to 20 seconds until a request or email arrives. If a held call fails, for example because a proxy cuts it or times it out, the wait polls at the poll interval for the rest of its time, so you normally don't need to change anything. If a proxy breaks calls that stay open, set `WHK_LONG_POLL=0` to make every wait poll from the start, or pass `WithLongPoll(false)` to the client where there are no environment variables, such as Cloudflare Workers; the option wins over the variable. A `Match` function can see the same request more than once. In `WaitFor` and the other wait functions, it sees a request again only when a field that arrives late changes (the signature check's result, the response sent, the local app's answer from a live tunnel, an email's parsed fields), and never again once it matched. In `CaptureDuring`, every request, including those that already matched, is passed to `Match` again at each poll interval while any request does not match. So `Match` should only look at the request and never count or collect.

`WaitFor` and `WaitForAll` return the first matching requests from the last five minutes (or after `Since`), oldest first, skipping none. From Go SDK 0.14 on, waits return the first matching requests. Versions before 0.14 check only the newest 100, so after an upgrade a wait can return older requests than it did before. Set `Since` for new requests only. A polling wait (older server, proxy breaking held calls, holding off) starts at the newest 100, or twice the count if more (max 1,000), then skips none unless over 1,000 arrive between polls. With no match, a wait downloads all waiting requests with bodies, a lot of data for a large backlog; `Since` limits that too.

A held wait keeps one connection busy, so a client passed to `WithHTTPClient` that allows only one connection per host blocks the client's other calls and other waits for up to 20 seconds at a time. Allow one connection more than the waits you run at the same time, or use `WithLongPoll(false)` (the default client needs neither).

## Favourite endpoints

```go
favorite, err := client.Endpoints.Favorite(ctx, endpoint.Slug)  // true
favorite, err = client.Endpoints.Unfavorite(ctx, endpoint.Slug) // false
```

A favourite is yours alone, on your own endpoints and team-shared ones alike; the dashboard lists favourites first. Both calls are idempotent, and `Endpoint.Favorite` is set on what `Endpoints.List` and `Endpoints.Get` return. They need an account, so a sandbox has neither.

## Test email

```go
address, _ := client.Emails.Address(endpoint.Slug, "signup-42")
signUp(address)

email, err := client.Emails.WaitFor(ctx, endpoint.Slug, webhookscc.EmailQuery{Tag: "signup-42"})
code, _ := webhookscc.ExtractCode(email)
```

## Email fields, reply text and provider shapes

An endpoint can pick up to 20 named fields out of every email it captures. Each reads the `subject`, `text`, `html`, `from`, `to` or one `header`, and the first group of its RE2 pattern is the value:

```go
_, err := client.Endpoints.Update(ctx, endpoint.Slug, webhookscc.UpdateEndpointOptions{
	EmailFields: webhookscc.Value([]webhookscc.EmailField{{Name: "invoice", From: "subject", Pattern: `(INV-\d+)`}}),
})
email, err := client.Emails.WaitFor(ctx, endpoint.Slug, webhookscc.EmailQuery{Tag: run})
fmt.Println(email.EmailFields["invoice"]) // "INV-2041", or "" when the pattern found nothing
fmt.Println(email.ReplyText)              // what a reply says above the quoted message, without the signature
```

Forwarding templates read the fields as `{{ fields.invoice }}`. `webhookscc.EmailFieldIssues` checks a list before you save it (the API checks the patterns themselves).

To test a handler you wrote for an inbound mail provider, render a captured email in that provider's shape and post it there:

```go
rendered, err := client.Emails.Render(ctx, email.ID, webhookscc.RenderEmailOptions{Format: webhookscc.FormatPostmark})
response, err := client.SendTo(ctx, "http://localhost:8080/inbound/postmark", webhookscc.SendOptions{
	Body:    rendered.Body,
	Headers: rendered.Headers,
})
```

`Format` is `FormatPostmark`, `FormatSendGrid`, `FormatMailgun` (set `MailgunSigningKey` to sign the form as Mailgun does) or `FormatCloudMailin`, or `FormatJSON` for the `email.received` JSON.

## Send signed webhooks to your handler

```go
response, err := client.SendTo(ctx, "http://localhost:8080/webhooks/stripe", webhookscc.SendOptions{
	Provider: "stripe",
	Secret:   "whsec_test_secret",
	Template: "checkout.session.completed",
})
```

Adyen's `Secret` is your HMAC key in hex, as Adyen shows it. PayPal templates need no `Secret`: PayPal signs with its own RSA key, so a template carries a placeholder signature that verifies nowhere; real PayPal deliveries verify against PayPal's certificate with your webhook ID (`verify.Signature` with provider `paypal`). A GitLab `Secret` that starts with `whsec_` is a signing token (GitLab 19.0 and later, generally available in 19.1): the request is signed with Standard Webhooks headers instead of carrying `X-Gitlab-Token`. The old template names `partial_response` (Typeform) and `contact.created` (Intercom) still build `form_response_partial` and `contact.user.created`.

## Mock responses and response rules

An endpoint answers with its `MockResponse` instead of a plain 200 OK, or with the first of its `ResponseRules` whose conditions match the request (method, path, header, query, body, body_path, content_type or size). Bodies and header values may hold `{{ placeholders }}` filled in from each request, such as `{{ json.id }}`. Check what a sender would get back without sending anything:

```go
preview, err := client.Endpoints.PreviewResponse(ctx, endpoint.Slug, webhookscc.PreviewResponseOptions{
	ResponseRules: webhookscc.Value([]webhookscc.ResponseRule{{
		Conditions: []webhookscc.ResponseRuleCondition{{Field: "body_path", Path: "type", Op: "eq", Value: "ping"}},
		Response:   webhookscc.MockResponse{Status: 202, Body: `{"pong":"{{ json.id }}"}`},
	}}),
})
```

It runs against the endpoint's newest HTTP request unless you set `RequestID`, and uses the saved settings unless you set `MockResponse` or `ResponseRules` (`webhookscc.Null` tries none at all). `Endpoints.Update` saves them.

## Forwarding destinations

An endpoint forwards what it captures to up to 10 destinations, each with its own kinds, filter, format, headers, retries, throttle, delay and signing secret:

```go
destination, err := client.Destinations.Create(ctx, endpoint.Slug, webhookscc.DestinationInput{
	URL:   webhookscc.Value("https://hooks.example.com/invoices"),
	Email: webhookscc.Value(false),
	Filter: webhookscc.Value(webhookscc.DestinationFilter{
		Conditions: []webhookscc.ResponseRuleCondition{{Field: "body_path", Path: "type", Op: "eq", Value: "invoice.paid"}},
	}),
	Format:       webhookscc.Value(webhookscc.FormatTemplate),
	BodyTemplate: webhookscc.Value(json.RawMessage(`{"invoice":"{{ json.data.object.id }}"}`)),
})
preview, err := client.Destinations.Preview(ctx, endpoint.Slug, webhookscc.PreviewDestinationOptions{DestinationID: destination.ID})
```

Filters take the conditions of response rules, plus `kind`, `email` (with `Name` subject, from, to, text or tag), `spam_score`, `email_auth` (with `Name` spf, dkim or dmarc) and `signature`. `Format` may also be an inbound mail provider's shape (`FormatPostmark`, `FormatSendGrid`, `FormatMailgun` or `FormatCloudMailin`): emails go out as that provider posts them and HTTP requests as received. `MailgunSigningKey` signs the Mailgun form; it is never returned, and `HasMailgunSigningKey` says whether one is saved. `Preview` is a dry run: whether the filter lets a captured request through and the exact request the destination would send. `Update` changes only the fields set with `Value` or `Null`, `Test` sends one delivery now, and `List`, `Get`, `Delete`, `Reorder`, `Secret` and `RotateSecret` do what they say.

## Search

`Requests.Search` finds requests you still have by a substring of their path, headers or body (for an email also its decoded subject, text and addresses), across your endpoints:

```go
found, err := client.Requests.Search(ctx, webhookscc.SearchOptions{Slug: endpoint.Slug, Query: "invoice.paid", Limit: 20})

page, err := client.Requests.SearchPage(ctx, webhookscc.SearchOptions{Query: "invoice.paid"}, "")
for err == nil && !page.Complete && page.Cursor != "" {
	page, err = client.Requests.SearchPage(ctx, webhookscc.SearchOptions{Query: "invoice.paid"}, page.Cursor)
}
```

There is no text index behind search, so the server reads a long history in pages of about two seconds each. `Search` and `Count` follow them for up to 25 seconds and return what they found by then (`Limit` matches at most, 50 by default). `SearchPage` and `CountPage` read one page and say how far it got: `Complete` (or `Exact`), `SearchedUntil` and the `Cursor` that reads on with the same options. A cursor the server did not issue matches `ErrInvalidCursor`.

## Share a local port

`Share` puts a port (or, with `Path`, a folder or HTML file; Go SDK 0.13.0 and whk 1.23 or later) on this computer at a public link on sharehooks.cc by running the [whk CLI](https://webhooks.cc/docs/share) (`whk share`), and returns once the link works. `client.Shares.Start` does the same as the client's account:

```go
live, err := client.Shares.Start(ctx, webhookscc.ShareOptions{Port: 3000})
if err != nil {
	return err // whk's own words, or ErrWhkNotInstalled with how to install it
}
defer live.Stop(context.Background())
fmt.Println(live.URL) // https://sample-preview-1234-free.sharehooks.cc

for event := range live.Events() { // visitor requests, notices, the ending
	fmt.Println(event.Event, event.Method, event.Path, event.Status)
}
```

The share runs until `Stop`, the context ends, the plan's time limit, or a stop from webhooks.cc, and never outlives the program. A `Password` goes to whk through the environment, never the command line. `client.Shares.List` returns your previews and live tunnels with the plan's limits, this month's data, where you stand on names and `Hints`: the next step as a whk command. `client.Shares.Stop` (its `StopResult` says whether it had already ended) and `client.Shares.Requests` (the last visitor requests) take a share's ID, and `client.Names` lists, reserves (optionally inside a team, by its ID or name), releases and puts passwords on reserved names. Requests relayed by `whk tunnel --live` carry the app's answer in `Request.LiveResponse`.

## No account: the agent sandbox

An AI agent can capture webhooks before anyone signs up. `NewSandbox` registers through [auth.md](https://webhooks.cc/auth.md) with a few seconds of proof of work and gives it up to 3 endpoints, 25 captured requests each and 100 in all, for 24 hours:

```go
sandbox, err := webhookscc.NewSandbox(ctx, webhookscc.WithClientName("my-agent"))
endpoint, err := sandbox.Endpoints.Create(ctx)
request, err := sandbox.Requests.WaitFor(ctx, endpoint.Slug, webhookscc.WaitOptions{Timeout: time.Minute})

attempt, err := sandbox.Claim(ctx, "dev@example.com") // show attempt.VerificationURI and attempt.UserCode
client, err := sandbox.WaitForClaim(ctx)               // a *webhookscc.Client for that account
```

The registration and, once a human connects the agent, the connection are kept in the agent credential file the MCP server, the CLI and the other SDKs share (`WHK_AGENT_FILE`, or `whk/agent.json` in the config directory; `WithAgentFile("")` leaves it alone). The next `NewSandbox` reuses the sandbox, and without an API key `webhookscc.New()` and `webhookscc.Connected(ctx)` act for the connected account. `webhookscc.Connect(ctx, email)` connects an agent without a sandbox, and the `agent` package runs each protocol step on its own.

## Verify signatures

```go
import "webhooks.cc/go/verify"

valid, err := verify.Signature("stripe", body, r.Header, verify.Options{Secret: secret})
event, err := verify.ForwardedEmail(body, r.Header, forwardingSecret)
paid, err := verify.ForwardedJSON(body, r.Header, destinationSecret) // a destination's own JSON
```

The `verify` package needs no client or API key, so it fits production handlers too. Stripe, Calendly, Mux and WorkOS signatures never expire unless you set `Options.Tolerance`, so a captured request still verifies later; set it in a production handler (Stripe's own libraries use `5 * time.Minute`). Any other provider returns an error for it.

`Signature` reads whatever else a provider sends beside its signature: Twilio's `X-Twilio-Webhooks-Signature-Settings` (HMAC-SHA1 or HMAC-SHA256) and `bodySHA256` for JSON posts, every `X-DocuSign-Signature-N`, Adyen's `hmacsignature` for webhooks without `notificationItems`, HubSpot's v1 and v2 `X-HubSpot-Signature` when there is no v3 one and `Options.HubSpotLegacy` names that version (`"v2"` for workflow actions and CRM cards, `"v1"`, or `"any"`; off by default: without a timestamp, a request that carried both could be replayed with v3 removed, and v1 covers the body alone), and Mailgun's `parent-signature` and Routes form posts sent as `application/x-www-form-urlencoded` (messages without attachments; multipart Routes posts and JSON forwards to a URL ending in `json` are not checked). A GitLab `whsec_` signing token is checked as Standard Webhooks, and a Standard Webhooks `whpk_` public key checks the asymmetric `v2a` and `v1a` signatures (give the endpoint ID as `whpk_<key>:<endpoint id>` or `Options.EndpointID`).

## Documentation

- Guide: [webhooks.cc/docs/sdk/go](https://webhooks.cc/docs/sdk/go)
- API reference: [pkg.go.dev/webhooks.cc/go](https://pkg.go.dev/webhooks.cc/go)

The module lives in [`packages/sdk-go`](https://github.com/kroqdotdev/webhooks-cc/tree/main/packages/sdk-go) of the webhooks.cc repository and passes the TypeScript SDK's conformance vectors (`packages/sdk/conformance`) for signing, verification and matchers. Run its tests with `go test ./...` from this directory.

MIT licensed.
