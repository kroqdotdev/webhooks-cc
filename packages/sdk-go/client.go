package webhookscc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"webhooks.cc/go/agent"
	"webhooks.cc/go/internal/agentfile"
	"webhooks.cc/go/internal/jsonx"
	"webhooks.cc/go/internal/templates"
	"webhooks.cc/go/internal/webtext"
)

// Defaults and the environment variables New reads.
const (
	DefaultBaseURL    = "https://webhooks.cc"
	DefaultWebhookURL = "https://go.webhooks.cc"

	APIKeyEnv     = "WHK_API_KEY"
	BaseURLEnv    = "WHK_BASE_URL"
	WebhookURLEnv = "WHK_WEBHOOK_URL"
	// AgentFileEnv names the agent credential file in full (see WithAgentFile).
	AgentFileEnv = agentfile.Env

	// DefaultClientName is the name agents register under without WithClientName.
	DefaultClientName = "webhooks-cc-go"
)

const (
	defaultTimeout = 30 * time.Second
	// maxResponseBody caps what a send reads of the response it gets back.
	maxResponseBody = 10 << 20
)

var allowedMethods = []string{"GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"}

// Client is a webhooks.cc API client. It is safe for concurrent use.
type Client struct {
	apiKey string
	// tokens, when set, authenticates as an agent instead of with apiKey.
	tokens *tokenSource
	// sandbox makes refusals SandboxErrors: the client behind a Sandbox.
	sandbox      bool
	clientName   string
	agentFile    string
	agentFileSet bool

	baseURL     string
	webhookURL  string
	timeout     time.Duration
	longPoll    bool
	retry       RetryOptions
	emailDomain string
	http        *http.Client

	// Endpoints creates, reads, changes and deletes endpoints.
	Endpoints *EndpointsService
	// Requests lists, waits for, streams, replays and downloads captured requests.
	Requests *RequestsService
	// Emails reads and waits for captured email.
	Emails *EmailsService
	// Forwarding reads and rotates forwarding signing secrets.
	Forwarding *ForwardingService
	// Destinations manages where an endpoint's captures go.
	Destinations *DestinationsService
	// Shares reads, stops and starts previews of local ports (whk share)
	// and live tunnels (whk tunnel --live).
	Shares *SharesService
	// Names manages reserved preview names.
	Names *NamesService
	// Billing makes checkout links for the person to pay.
	Billing *BillingService
}

// RetryOptions controls how API calls are retried. By default they are not
// (MaxAttempts 1).
//
// Network errors, timeouts and the statuses in RetryOn are retried for GET,
// HEAD, OPTIONS, PUT and DELETE, whose repeat is harmless. Other calls
// (creating an endpoint, sending a test email) are retried only after a 429,
// which the API sends before doing anything: one that timed out or failed
// with a 5xx may have gone through.
type RetryOptions struct {
	// MaxAttempts is the number of tries, the first included.
	MaxAttempts int
	// Backoff is the wait before the first retry, doubled for each further
	// one up to 30 seconds (default 1 second). A 429's Retry-After takes
	// precedence.
	Backoff time.Duration
	// RetryOn lists the statuses to retry (default 429, 500, 502, 503 and 504).
	RetryOn []int
}

// idempotentMethods are the methods whose repeat is harmless (RFC 9110), so
// a network error, a timeout or a 5xx is retried for them. Any other method
// is retried only after a 429: a POST that timed out may have gone through,
// and repeating POST /endpoints would leave an extra endpoint.
var idempotentMethods = map[string]bool{
	http.MethodGet: true, http.MethodHead: true, http.MethodOptions: true,
	http.MethodPut: true, http.MethodDelete: true,
}

// Option configures a Client.
type Option func(*Client)

// WithAPIKey sets the API key (default: the WHK_API_KEY environment variable).
func WithAPIKey(key string) Option { return func(c *Client) { c.apiKey = key } }

// WithBaseURL sets the API's base URL (default: WHK_BASE_URL, or https://webhooks.cc).
func WithBaseURL(baseURL string) Option { return func(c *Client) { c.baseURL = baseURL } }

// WithWebhookURL sets the capture host (default: WHK_WEBHOOK_URL, or https://go.webhooks.cc).
func WithWebhookURL(webhookURL string) Option {
	return func(c *Client) { c.webhookURL = webhookURL }
}

// WithTimeout sets the timeout of each API call and send (default 30 seconds).
func WithTimeout(timeout time.Duration) Option { return func(c *Client) { c.timeout = timeout } }

// WithRetry turns on retries for API calls.
func WithRetry(retry RetryOptions) Option { return func(c *Client) { c.retry = retry } }

// WithEmailDomain sets the domain of endpoint email addresses (default mailhooks.cc).
func WithEmailDomain(domain string) Option { return func(c *Client) { c.emailDomain = domain } }

// WithLongPoll says whether a wait asks the server to hold each call open until
// something arrives (default true, or false with WHK_LONG_POLL=0). Pass false
// when a proxy breaks calls that stay open, so every wait polls at the poll
// interval from the start. The option wins over the variable.
func WithLongPoll(on bool) Option { return func(c *Client) { c.longPoll = on } }

// WithHTTPClient sets the HTTP client to send with. The SDK never follows
// redirects, whatever the client's CheckRedirect says, so an API key or a
// signed request only reaches the host it was meant for.
func WithHTTPClient(client *http.Client) Option { return func(c *Client) { c.http = client } }

// WithClientName sets the name an agent registers under, which the human
// sees as self-reported when connecting it (default webhooks-cc-go, at most
// 64 characters). Used by NewSandbox and Connect.
func WithClientName(name string) Option { return func(c *Client) { c.clientName = name } }

// WithAgentFile sets the agent credential file, shared with the webhooks.cc
// MCP server, the whk CLI and the other SDKs (default: WHK_AGENT_FILE, or
// whk/agent.json in the user's config directory). An empty path turns it
// off: nothing is read or written, and a sandbox registers anew each time.
func WithAgentFile(path string) Option {
	return func(c *Client) { c.agentFile, c.agentFileSet = path, true }
}

// New returns a client. Without WithAPIKey it reads WHK_API_KEY. With
// neither, it acts for the account an agent was connected to (see Connect
// and Sandbox.WaitForClaim) when the agent credential file holds a live
// connection for the base URL, and otherwise fails with ErrMissingAPIKey.
// New reads that file but sends nothing; the first call exchanges the
// connection's assertion for a token when no cached one is usable.
func New(opts ...Option) (*Client, error) {
	c, err := configure(opts)
	if err != nil {
		return nil, err
	}
	if c.apiKey == "" {
		// An explicit API key always wins; only without one is the file read.
		claimed := c.agentStore().Load(c.issuer(), time.Now()).Claimed
		if claimed == nil {
			return nil, ErrMissingAPIKey
		}
		c.tokens = c.newTokenSource(agentfile.Claimed, *claimed)
	}
	return c, nil
}

// configure applies the options and defaults, without checking credentials.
func configure(opts []Option) (*Client, error) {
	c := &Client{
		apiKey:      os.Getenv(APIKeyEnv),
		baseURL:     envOr(BaseURLEnv, DefaultBaseURL),
		webhookURL:  envOr(WebhookURLEnv, DefaultWebhookURL),
		timeout:     defaultTimeout,
		emailDomain: DefaultEmailDomain,
		clientName:  DefaultClientName,
		longPoll:    longPollsByDefault(),
	}
	for _, opt := range opts {
		opt(c)
	}
	if c.timeout <= 0 {
		return nil, errors.New("webhooks.cc: the timeout must be positive")
	}
	c.baseURL = strings.TrimRight(c.baseURL, "/")
	c.webhookURL = strings.TrimRight(c.webhookURL, "/")
	if c.retry.MaxAttempts < 1 {
		c.retry.MaxAttempts = 1
	}
	if c.retry.Backoff <= 0 {
		c.retry.Backoff = time.Second
	}
	if c.retry.RetryOn == nil {
		c.retry.RetryOn = []int{429, 500, 502, 503, 504}
	}
	// A copy that never follows redirects, so the caller's client is left alone.
	var base http.Client
	if c.http != nil {
		base = *c.http
	}
	base.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	c.http = &base

	c.Endpoints = &EndpointsService{c: c}
	c.Requests = &RequestsService{c: c}
	c.Emails = &EmailsService{c: c}
	c.Forwarding = &ForwardingService{c: c}
	c.Destinations = &DestinationsService{c: c}
	c.Shares = &SharesService{c: c}
	c.Names = &NamesService{c: c}
	c.Billing = &BillingService{c: c}
	return c, nil
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

var userAgent = "webhooks-cc-go/" + Version

// issuer is the base URL as the agent credential file keys it.
func (c *Client) issuer() string { return agentfile.NormalizeIssuer(c.baseURL) }

// agentStore is the agent credential file, or nil when it is turned off or
// there is no config directory.
func (c *Client) agentStore() *agentfile.Store {
	return agentfile.Open(c.agentFile, !c.agentFileSet)
}

// agentSteps sends the registration steps with this client's settings.
func (c *Client) agentSteps() *agent.Client {
	return &agent.Client{BaseURL: c.baseURL, HTTPClient: c.http, Timeout: c.timeout, UserAgent: userAgent}
}

// bearer is the credential for the next call: the API key, or an agent's
// access token.
func (c *Client) bearer(ctx context.Context) (string, error) {
	if c.tokens == nil {
		return c.apiKey, nil
	}
	return c.tokens.token(ctx)
}

// bearerByDeadline is bearer, bounded by the context's call deadline when it
// has one (see withCallDeadline): an agent's token exchange that the deadline
// cut short is a *TimeoutError, like a try it cut short.
func (c *Client) bearerByDeadline(ctx context.Context) (string, error) {
	deadline, ok := ctx.Value(callDeadlineKey{}).(time.Time)
	if !ok || c.tokens == nil {
		return c.bearer(ctx)
	}
	left := max(time.Until(deadline), time.Millisecond)
	tokenCtx, cancel := context.WithTimeout(ctx, left)
	defer cancel()
	bearer, err := c.bearer(tokenCtx)
	if err != nil && ctx.Err() == nil && errors.Is(tokenCtx.Err(), context.DeadlineExceeded) {
		return "", &TimeoutError{After: left, atDeadline: true}
	}
	return bearer, err
}

// api calls an API route and decodes the JSON response into out (when not nil).
func (c *Client) api(ctx context.Context, method, path string, query url.Values, body, out any) error {
	return c.apiRetrying(ctx, method, path, query, body, out, idempotentMethods[method])
}

// apiRetrying is api with repeatable saying whether a network error, a
// timeout or a 5xx is retried, for a call whose method says otherwise.
func (c *Client) apiRetrying(ctx context.Context, method, path string, query url.Values, body, out any, repeatable bool) error {
	response, err := c.call(ctx, method, path, query, body, repeatable)
	if err != nil {
		return err
	}
	return response.decode(out)
}

// decode reads the response's JSON into out (when not nil).
func (response *apiResponse) decode(out any) error {
	if out == nil || response.status == http.StatusNoContent || len(response.body) == 0 {
		return nil
	}
	if contentType := response.header.Get("Content-Type"); contentType != "" && !strings.Contains(contentType, "application/json") {
		return &Error{StatusCode: response.status, Message: "unexpected content type: " + contentType}
	}
	if err := json.Unmarshal(response.body, out); err != nil {
		return fmt.Errorf("webhooks.cc: reading the response: %w", err)
	}
	return nil
}

// call sends an API request, retrying as c.retry says, and returns the
// response once it is a success.
func (c *Client) call(ctx context.Context, method, path string, query url.Values, body any, repeatable bool) (*apiResponse, error) {
	endpoint := c.baseURL + "/api" + path
	if len(query) > 0 {
		endpoint += "?" + query.Encode()
	}
	var payload []byte
	if body != nil {
		var err error
		if payload, err = json.Marshal(body); err != nil {
			return nil, err
		}
	}
	refreshed := false
	// Why the try before failed, for the timeout of a repeat the deadline cuts
	// short.
	var failure error
	cutShort := func(err error) error {
		var timeout *TimeoutError
		if errors.As(err, &timeout) && timeout.atDeadline {
			timeout.earlier = failure
		}
		return err
	}
	attempts, repeats := c.retry.MaxAttempts, ctx
	if wait, ok := ctx.Value(waitCallKey{}).(waitCall); ok {
		repeats = withCallDeadline(ctx, wait.until)
		if wait.once > 0 {
			attempts = 1
		}
	}
	for attempt := 1; ; attempt++ {
		backoff := backoffDelay(c.retry.Backoff, attempt)
		more := attempt < attempts
		// An agent token that cannot be had is never retried as a network error.
		bearer, err := c.bearerByDeadline(ctx)
		if err != nil {
			return nil, cutShort(err)
		}
		response, err := c.apiOnce(ctx, method, endpoint, payload, bearer)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if more && repeatable && mayRetryAfter(repeats, backoff) {
				if err := sleep(ctx, backoff); err != nil {
					return nil, err
				}
				ctx, failure = repeats, err
				continue
			}
			return nil, cutShort(err)
		}
		// An agent token expired or was revoked: exchange once more, right away.
		if response.status == http.StatusUnauthorized && c.tokens != nil && !refreshed {
			refreshed = true
			c.tokens.reject(bearer)
			attempt--
			ctx = repeats
			continue
		}
		if response.status >= 300 {
			apiErr := errorFromResponse(response, path)
			if more && slices.Contains(c.retry.RetryOn, response.status) &&
				(repeatable || response.status == http.StatusTooManyRequests) {
				wait := backoff
				if apiErr.RetryAfter > 0 {
					wait = apiErr.RetryAfter
				}
				if mayRetryAfter(repeats, wait) {
					if err := sleep(ctx, wait); err != nil {
						return nil, err
					}
					ctx, failure = repeats, apiErr
					continue
				}
			}
			if c.sandbox && response.status != http.StatusTooManyRequests {
				refusal := sandboxErrorFromResponse(response)
				// Claimed, revoked or expired elsewhere: the registration is over.
				if refusal.Code == "sandbox_closed" && c.tokens != nil {
					c.tokens.forgetSlot()
				}
				return nil, refusal
			}
			return nil, apiErr
		}
		return response, nil
	}
}

// callDeadlineKey carries the time an API call must end by (see
// withCallDeadline).
type callDeadlineKey struct{}

// withCallDeadline makes API calls on the context end by deadline: each try
// times out at the deadline when that is sooner than the client's timeout,
// and a retry whose wait would end after it is not made, so the error goes to
// the caller instead. Unlike a context deadline, a try it cuts short is a
// *TimeoutError.
func withCallDeadline(ctx context.Context, deadline time.Time) context.Context {
	return context.WithValue(ctx, callDeadlineKey{}, deadline)
}

// waitCallKey carries what a wait asks of its API calls (see waitCall).
type waitCallKey struct{}

// waitCall is for the calls of a wait that ends at until: whatever follows the
// first try, a retry or the repeat with a renewed token, ends by then (see
// withCallDeadline). When once is set, for a held call, there is a single try
// of that long, whatever the client's retry options say.
type waitCall struct {
	until time.Time
	once  time.Duration
}

// attemptTimeoutKey carries a longer timeout for each try of the API calls
// on a context (see withAttemptTimeout).
type attemptTimeoutKey struct{}

// withAttemptTimeout lets each try of the API calls on the context take up to
// timeout when that is longer than the client's own, for a route that does
// slow work while the caller waits.
func withAttemptTimeout(ctx context.Context, timeout time.Duration) context.Context {
	return context.WithValue(ctx, attemptTimeoutKey{}, timeout)
}

// mayRetryAfter reports whether a retry after wait still fits the context's
// call deadline, if it has one.
func mayRetryAfter(ctx context.Context, wait time.Duration) bool {
	deadline, ok := ctx.Value(callDeadlineKey{}).(time.Time)
	return !ok || time.Now().Add(wait).Before(deadline)
}

type apiResponse struct {
	status int
	header http.Header
	body   []byte
}

func (c *Client) apiOnce(ctx context.Context, method, endpoint string, payload []byte, bearer string) (*apiResponse, error) {
	timeout, held := c.timeout, false
	if longer, ok := ctx.Value(attemptTimeoutKey{}).(time.Duration); ok {
		timeout = max(timeout, longer)
	}
	if wait, ok := ctx.Value(waitCallKey{}).(waitCall); ok && wait.once > 0 {
		timeout, held = wait.once, true
	}
	atDeadline := false
	if deadline, ok := ctx.Value(callDeadlineKey{}).(time.Time); ok {
		if left := max(time.Until(deadline), time.Millisecond); left < timeout {
			timeout, atDeadline = left, true
		}
	}
	callCtx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	timer := time.AfterFunc(timeout, func() { cancel(context.DeadlineExceeded) })
	defer timer.Stop()
	if held {
		callCtx = withoutLateRepeat(callCtx, cancel)
	}
	var reader io.Reader
	if payload != nil {
		reader = bytes.NewReader(payload)
	}
	request, err := http.NewRequestWithContext(callCtx, method, endpoint, reader)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Authorization", "Bearer "+bearer)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("User-Agent", userAgent)
	response, err := c.http.Do(request)
	if err != nil {
		return nil, timeoutOr(ctx, callCtx, &TimeoutError{After: timeout, atDeadline: atDeadline}, err)
	}
	defer response.Body.Close()
	var body io.Reader = response.Body
	if held {
		// Its answer can be large and the line slow, so only a silence ends it.
		body = &heardReader{body, timer, answerRoom(c.timeout)}
		timer.Reset(answerRoom(c.timeout))
	}
	data, err := io.ReadAll(body)
	if err != nil {
		return nil, timeoutOr(ctx, callCtx, &TimeoutError{After: timeout, atDeadline: atDeadline}, err)
	}
	return &apiResponse{status: response.StatusCode, header: response.Header, body: data}, nil
}

// heardReader sets the timer again for each piece that arrives.
type heardReader struct {
	io.Reader
	timer *time.Timer
	quiet time.Duration
}

func (r *heardReader) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if n > 0 {
		r.timer.Reset(r.quiet)
	}
	return n, err
}

// repeatWithin is how soon after a call was sent net/http may send it again.
const repeatWithin = time.Second

var errHeldCallCut = errors.New("webhooks.cc: the connection was lost while the server held the call")

// withoutLateRepeat makes a call that net/http sends a second time later than
// repeatWithin fail instead. net/http repeats a GET by itself when a connection
// it used before ends without an answer. That is right for one that had gone
// stale, which shows at once, but a held call that was cut would be held again
// for all of its time, past the end of the wait.
func withoutLateRepeat(ctx context.Context, cancel context.CancelCauseFunc) context.Context {
	var sent atomic.Pointer[time.Time]
	return httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		WroteRequest: func(info httptrace.WroteRequestInfo) {
			if now := time.Now(); info.Err == nil {
				sent.CompareAndSwap(nil, &now)
			}
		},
		// Also called again for a call that was never sent, such as one of
		// several that wait for the same HTTP/2 connection.
		GetConn: func(string) {
			if at := sent.Load(); at != nil && time.Since(*at) > repeatWithin {
				cancel(errHeldCallCut)
			}
		},
	})
}

// timeoutOr is timeout for an error the per-call timeout caused, else err.
func timeoutOr(parent, call context.Context, timeout *TimeoutError, err error) error {
	if parent.Err() == nil && errors.Is(context.Cause(call), context.DeadlineExceeded) {
		return timeout
	}
	return err
}

// headerDigits returns the digits a header starts with, if it starts with
// any, after the whitespace parseInt skips. The bytes are read as Latin-1,
// as fetch reads them, so 0xA0 is a no-break space.
func headerDigits(header http.Header, name string) (string, bool) {
	value := header.Get(name)
	start := 0
	for start < len(value) && strings.ContainsRune(webtext.JSWhitespace, rune(value[start])) {
		start++
	}
	end := start
	for end < len(value) && value[end] >= '0' && value[end] <= '9' {
		end++
	}
	if end == start {
		return "", false
	}
	return value[start:end], true
}

// headerInt reads a header as a count or a number of seconds. Anything past
// 32 bits reads as absent, so the value fits an int and a time.Duration.
func headerInt(header http.Header, name string) (int, bool) {
	digits, ok := headerDigits(header, name)
	if !ok {
		return 0, false
	}
	value, err := strconv.ParseInt(digits, 10, 32)
	return int(value), err == nil
}

// headerInt64 reads a header as a 64-bit number, such as a Unix time.
func headerInt64(header http.Header, name string) (int64, bool) {
	digits, ok := headerDigits(header, name)
	if !ok {
		return 0, false
	}
	value, err := strconv.ParseInt(digits, 10, 64)
	return value, err == nil
}

// notFoundHint is what to try after a short 404, by the route that
// answered: each resource points at its own list, and endpoints are the
// default.
func notFoundHint(path string) string {
	switch {
	case destinationsPath.MatchString(path):
		return "Use Destinations.List to see the endpoint's destinations"
	case strings.HasPrefix(path, "/requests"):
		return "Use Requests.List to see an endpoint's requests; requests past retention are gone"
	case strings.HasPrefix(path, "/shares"):
		return "Use Shares.List to see your shares"
	case strings.HasPrefix(path, "/tunnel-names"):
		return "Use Names.List to see the names you can use"
	case strings.HasPrefix(path, "/billing/checkouts"):
		return "Use Billing.CreateCheckout to make a new checkout link"
	default:
		return "Use Endpoints.List to see your endpoints"
	}
}

// destinationsPath is an endpoint's destinations route.
var destinationsPath = regexp.MustCompile(`^/endpoints/[^/]+/destinations`)

// maxErrorText caps the text taken from a JSON error body, so one answer
// cannot make a huge message.
const maxErrorText = 1000

// bareCode is an error code rather than text: lower case, digits and underscores.
var bareCode = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)

// statusText is a short plain sentence for an error status, for a body
// that names only a code.
func statusText(status int) string {
	switch status {
	case http.StatusBadRequest:
		return "Bad request"
	case http.StatusUnauthorized:
		return "Unauthorized"
	case http.StatusForbidden:
		return "Forbidden"
	case http.StatusNotFound:
		return "Not found"
	case http.StatusConflict:
		return "Conflict"
	case http.StatusTooManyRequests:
		return "Too many requests"
	}
	if status >= 500 {
		return "Server error"
	}
	return fmt.Sprintf("Request failed with HTTP %d", status)
}

// errorCodeSentences are sentences for the codes the request, search and
// email routes answer with alone, so a message says what to change rather
// than naming a code. The same table as the TypeScript SDK's
// ERROR_CODE_SENTENCES; the shared error vectors check it.
var errorCodeSentences = map[string]string{
	"invalid_cursor":   "Invalid search cursor: start the search again without a cursor",
	"invalid_since":    "Invalid since: give a time in milliseconds since 1970, at least 0",
	"invalid_limit":    "Invalid limit: give a whole number of at least 1",
	"invalid_kind":     `Invalid kind: give "http" or "email"`,
	"invalid_extracts": "Invalid extracts: give true or false",
	"invalid_from":     `Invalid from: give a time in milliseconds or a duration back from now, such as "1h"`,
	"invalid_to":       `Invalid to: give a time in milliseconds or a duration back from now, such as "1h"`,
	"invalid_q":        "Invalid search term: at most 1000 characters",
	"invalid_index":    "Invalid attachment index: give a whole number from 0",
	"not_an_email":     "The request is not an email",
}

// codeText is the text for a body that names only code: the code's
// sentence when it has one (see errorCodeSentences), else the status in
// words, alone when the code just names the status (not_found on a 404),
// else with the code in brackets, since it says what went wrong
// ("Conflict (slug_exists)").
func codeText(status int, code string) string {
	if sentence, ok := errorCodeSentences[code]; ok {
		return sentence
	}
	words := statusText(status)
	if strings.ReplaceAll(code, "_", " ") == strings.ToLower(words) {
		return words
	}
	return words + " (" + code + ")"
}

// errorText is the plain text of a JSON error body: its string "message",
// else its string "error"; false when the body is not a JSON object naming
// either.
func errorText(body []byte) (string, bool) {
	var fields map[string]any
	if json.Unmarshal(body, &fields) != nil || fields == nil {
		return "", false
	}
	for _, key := range []string{"message", "error"} {
		// Blank as JavaScript's trim() sees it (U+FEFF too), as the TypeScript SDK reads it.
		if text, ok := fields[key].(string); ok && webtext.JSTrim(text) != "" {
			if utf8.RuneCountInString(text) > maxErrorText {
				text = string([]rune(text)[:maxErrorText]) + "..."
			}
			return text, true
		}
	}
	return "", false
}

// withHint adds a recovery hint to a short message: "Not found: Use
// Endpoints.List ...", with the separators the TypeScript and Python SDKs
// use. Unlike them, Go trims the message (as JavaScript's trim() does)
// before it adds the hint.
func withHint(message, separator, hint string) string {
	message = webtext.JSTrim(message)
	if message == "" {
		return hint
	}
	return message + separator + hint
}

// plainErrorText is what the API said, as plain text, before any hint: the
// text of a JSON error body (see errorText), else the body itself cut to 200
// characters.
func plainErrorText(status int, body []byte) string {
	message, ok := errorText(body)
	if !ok {
		message = string(body)
		if utf8.RuneCountInString(message) > 200 {
			message = string([]rune(message)[:200]) + "..."
		}
	} else if bareCode.MatchString(message) {
		// A bare code ({"error": "not_found"}) is no sentence: say the status (see codeText).
		message = codeText(status, message)
	}
	return message
}

func errorFromResponse(response *apiResponse, path string) *Error {
	message := plainErrorText(response.status, response.body)
	// Short in UTF-16 units, as the TypeScript SDK counts them.
	generic := len(utf16.Encode([]rune(message))) < 30
	apiErr := &Error{StatusCode: response.status, Message: message}
	var coded struct {
		Error string `json:"error"`
	}
	// Only a code (invalid_cursor), never a sentence.
	if json.Unmarshal(response.body, &coded) == nil && bareCode.MatchString(coded.Error) {
		apiErr.code = coded.Error
	}
	switch response.status {
	case http.StatusUnauthorized:
		if generic {
			apiErr.Message = withHint(message, ". ", "Get an API key at https://webhooks.cc/account/api-keys")
		}
	case http.StatusNotFound:
		if generic {
			apiErr.Message = withHint(message, ": ", notFoundHint(path))
		}
	case http.StatusTooManyRequests:
		if seconds, ok := headerInt(response.header, "Retry-After"); ok {
			apiErr.RetryAfter = time.Duration(seconds) * time.Second
		}
		limit, okLimit := headerInt(response.header, "X-RateLimit-Limit")
		remaining, okRemaining := headerInt(response.header, "X-RateLimit-Remaining")
		reset, okReset := headerInt64(response.header, "X-RateLimit-Reset")
		if okLimit && okRemaining && okReset {
			apiErr.RateLimit = &RateLimit{Limit: limit, Remaining: remaining, Reset: reset}
		}
		if !generic {
			apiErr.serverMessage = message
		}
		if apiErr.RetryAfter > 0 {
			apiErr.Message = fmt.Sprintf("rate limited, retry after %s", apiErr.RetryAfter)
		} else {
			apiErr.Message = "rate limited"
		}
	}
	return apiErr
}

// maxBackoff caps retry and reconnect delays; doubling without a cap would
// overflow time.Duration after a few dozen attempts.
const maxBackoff = 30 * time.Second

// backoffDelay is base doubled for each attempt after the first, at most
// maxBackoff (or base, when that is longer).
func backoffDelay(base time.Duration, attempt int) time.Duration {
	delay := base
	for i := 1; i < attempt && delay < maxBackoff; i++ {
		delay *= 2
	}
	return min(delay, max(base, maxBackoff))
}

func sleep(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Usage returns the requests used and left in the current period.
func (c *Client) Usage(ctx context.Context) (*Usage, error) {
	var usage Usage
	if err := c.api(ctx, http.MethodGet, "/usage", nil, nil, &usage); err != nil {
		return nil, err
	}
	return &usage, nil
}

// --- sending -----------------------------------------------------------------------

// SendOptions describes a request for SendTo, BuildRequest and Endpoints.Send.
//
// With Provider, the request is signed the way that provider signs its
// webhooks (Secret is required unless the provider does not sign), and a nil
// Body sends the provider's sample payload for Template (or its default).
type SendOptions struct {
	// Provider is a TemplateProviders name, such as "stripe" or "github".
	Provider string
	Secret   string
	// Body is sent as it is when it is a string, []byte or json.RawMessage,
	// and as JSON otherwise.
	Body any
	// Headers are added last and override the ones the SDK sets.
	Headers map[string]string
	// Method defaults to POST.
	Method string
	// Template picks one of the provider's sample payloads.
	Template string
	// Event sets the event name, for providers that send one.
	Event string
	// Timestamp and MessageID make signatures repeatable in tests. A zero
	// Timestamp means now.
	Timestamp time.Time
	MessageID string
}

// BuiltRequest is a request built but not sent: what SendTo would send.
type BuiltRequest struct {
	Method  string
	URL     string
	Headers map[string]string
	Body    []byte
}

// Response is what a send got back. The body is read in full, up to 10 MiB.
type Response struct {
	StatusCode int
	Header     http.Header
	Body       []byte
}

// BuildRequest returns what SendTo would send, signatures included, without
// sending it.
func BuildRequest(target string, opts SendOptions) (*BuiltRequest, error) {
	if err := validateURL(target, "URL"); err != nil {
		return nil, err
	}
	if opts.Provider != "" {
		info, ok := templates.Lookup(opts.Provider)
		if (!ok || info.SecretRequired) && opts.Secret == "" {
			return nil, fmt.Errorf("webhooks.cc: provider %q needs a non-empty secret", opts.Provider)
		}
		built, err := templates.Build(target, templates.Params{
			Provider:  opts.Provider,
			Secret:    opts.Secret,
			Template:  opts.Template,
			Event:     opts.Event,
			Body:      opts.Body,
			Method:    opts.Method,
			Headers:   opts.Headers,
			Timestamp: opts.Timestamp,
			MessageID: opts.MessageID,
		})
		if err != nil {
			return nil, fmt.Errorf("webhooks.cc: %w", err)
		}
		return &BuiltRequest{Method: built.Method, URL: built.URL, Headers: built.Headers, Body: built.Body}, nil
	}
	method, err := checkMethod(opts.Method)
	if err != nil {
		return nil, err
	}
	headers := maps.Clone(opts.Headers)
	if headers == nil {
		headers = map[string]string{}
	}
	var body []byte
	if opts.Body != nil {
		if body, err = bodyBytes(opts.Body); err != nil {
			return nil, err
		}
		if !hasHeader(headers, "Content-Type") {
			headers["Content-Type"] = "application/json"
		}
	}
	return &BuiltRequest{Method: method, URL: target, Headers: headers, Body: body}, nil
}

// SendTo sends a webhook straight to any URL, signed the way opts.Provider
// signs them: for testing your own handler, on localhost or anywhere else,
// without going through webhooks.cc. Redirects are not followed.
func (c *Client) SendTo(ctx context.Context, target string, opts SendOptions) (*Response, error) {
	built, err := BuildRequest(target, opts)
	if err != nil {
		return nil, err
	}
	return c.send(ctx, built.Method, built.URL, built.Headers, built.Body)
}

// send sends a request as it is and reads the response. It never follows a
// redirect: signatures and captured headers must only reach the host named.
func (c *Client) send(ctx context.Context, method, target string, headers map[string]string, body []byte) (*Response, error) {
	callCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	request, err := http.NewRequestWithContext(callCtx, method, target, reader)
	if err != nil {
		return nil, err
	}
	for name, value := range headers {
		if strings.EqualFold(name, "Host") {
			request.Host = value
			continue
		}
		request.Header.Set(name, value)
	}
	if request.Header.Get("User-Agent") == "" {
		request.Header.Set("User-Agent", userAgent)
	}
	response, err := c.http.Do(request)
	if err != nil {
		return nil, timeoutOr(ctx, callCtx, &TimeoutError{After: c.timeout}, err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, maxResponseBody))
	if err != nil {
		return nil, timeoutOr(ctx, callCtx, &TimeoutError{After: c.timeout}, err)
	}
	return &Response{StatusCode: response.StatusCode, Header: response.Header, Body: data}, nil
}

// bodyBytes returns a body to send as it is: strings, []byte and
// json.RawMessage unchanged, anything else as JSON.
func bodyBytes(body any) ([]byte, error) {
	switch body := body.(type) {
	case string:
		return []byte(body), nil
	case []byte:
		return body, nil
	case json.RawMessage:
		return body, nil
	}
	text, err := jsonx.Stringify(body)
	if err != nil {
		return nil, fmt.Errorf("webhooks.cc: encoding the body: %w", err)
	}
	return []byte(text), nil
}

func hasHeader(headers map[string]string, name string) bool {
	for key := range headers {
		if strings.EqualFold(key, name) {
			return true
		}
	}
	return false
}

func checkMethod(method string) (string, error) {
	if method == "" {
		return http.MethodPost, nil
	}
	upper := strings.ToUpper(method)
	if !slices.Contains(allowedMethods, upper) {
		return "", fmt.Errorf("webhooks.cc: invalid HTTP method %q: must be one of %s", method, strings.Join(allowedMethods, ", "))
	}
	return upper, nil
}

var safeSegment = regexp.MustCompile(`^[a-zA-Z0-9_-]+$`)

func validateSegment(value, name string) error {
	if !safeSegment.MatchString(value) {
		return fmt.Errorf("webhooks.cc: invalid %s %q: use only letters, digits, hyphens and underscores", name, value)
	}
	return nil
}

func validateURL(target, name string) error {
	parsed, err := url.Parse(target)
	if err != nil {
		return fmt.Errorf("webhooks.cc: invalid %s %q: %w", name, target, err)
	}
	if (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return fmt.Errorf("webhooks.cc: invalid %s %q: only http and https URLs are supported", name, target)
	}
	return nil
}

// TemplateProviderInfo describes a provider's sample payloads and how its
// requests are signed.
type TemplateProviderInfo struct {
	Provider string
	// Templates are the sample payloads the provider offers.
	Templates []string
	// DefaultTemplate is used when SendOptions.Template is empty.
	DefaultTemplate string
	// SecretRequired reports whether signing needs a secret.
	SecretRequired bool
	// SignatureHeader carries the signature ("" when it travels in the body).
	SignatureHeader    string
	SignatureAlgorithm string
}

// TemplateProviders returns the providers SendTo and BuildRequest can sign for.
func TemplateProviders() []string { return templates.Providers() }

// TemplateProvider describes a provider, and reports whether it is known.
func TemplateProvider(provider string) (TemplateProviderInfo, bool) {
	info, ok := templates.Lookup(provider)
	if !ok {
		return TemplateProviderInfo{}, false
	}
	return TemplateProviderInfo(info), true
}
