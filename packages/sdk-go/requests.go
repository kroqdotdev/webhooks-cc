package webhookscc

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	waitLookback       = 5 * time.Minute
	minPollInterval    = 10 * time.Millisecond
	maxPollInterval    = time.Minute
	defaultWaitTimeout = 30 * time.Second
	defaultWaitPoll    = 500 * time.Millisecond
	// pollOverlap is how far before the newest request a wait's next poll
	// starts. The receiver stamps receivedAt before the capture commits, and a
	// capture can wait its turn behind others for the same account.
	pollOverlap = 30 * time.Second
	// maxHold is how long a wait asks the server to hold one call open. Under
	// the 30 s many proxies give a silent connection; the server caps it too.
	maxHold = 20 * time.Second
	// relookFor is how long a wait looks again at requests that did not match.
	relookFor = 30 * time.Second
)

// maxWaitIterations is how many times a wait checks at most.
var maxWaitIterations = 10_000

// Not replayed: hop-by-hop headers, credentials, and headers our proxies added.
var replaySkippedHeaders = map[string]bool{
	"host": true, "connection": true, "content-length": true, "transfer-encoding": true,
	"keep-alive": true, "te": true, "trailer": true, "upgrade": true,
	"authorization": true, "cookie": true, "proxy-authorization": true, "set-cookie": true,
	"cdn-loop": true, "cf-connecting-ip": true, "cf-ipcountry": true, "cf-ray": true,
	"cf-visitor": true, "via": true, "x-forwarded-for": true, "x-forwarded-host": true,
	"x-forwarded-proto": true, "x-real-ip": true, "true-client-ip": true,
}

// RequestsService lists, waits for, streams, replays, downloads and deletes
// captured requests. Use it as client.Requests.
type RequestsService struct{ c *Client }

// ListOptions narrow Requests.List. All are optional.
type ListOptions struct {
	Limit int
	// Since keeps requests received after this time.
	Since time.Time
	Kind  RequestKind
	// WithoutBodies leaves the bodies out, for a much smaller and faster
	// answer: BodyOmitted is then true, Size still gives the body's length
	// and Get returns the body.
	WithoutBodies bool
}

// List returns the requests an endpoint captured, newest first.
func (s *RequestsService) List(ctx context.Context, slug string, opts ListOptions) ([]Request, error) {
	return s.list(ctx, slug, opts, nil)
}

// list is List, or a call of a wait when it is given a hold: held by the
// server until something new arrives when the hold says so.
func (s *RequestsService) list(ctx context.Context, slug string, opts ListOptions, hold *waitHold) ([]Request, error) {
	if err := validateSegment(slug, "endpoint slug"); err != nil {
		return nil, err
	}
	query := url.Values{"extracts": {"true"}}
	if opts.Limit > 0 {
		query.Set("limit", strconv.Itoa(opts.Limit))
	}
	if !opts.Since.IsZero() {
		query.Set("since", strconv.FormatInt(opts.Since.UnixMilli(), 10))
	}
	if opts.Kind != "" {
		query.Set("kind", string(opts.Kind))
	}
	if opts.WithoutBodies {
		query.Set("bodies", "false")
	}
	if hold != nil {
		wait := waitCall{until: hold.until}
		hold.sent = hold.held && s.c.longPoll
		if hold.sent {
			hold.length = min(hold.length, holdWithin(s.c.timeout))
			wait.once = hold.length + answerRoom(s.c.timeout)
		}
		ctx = context.WithValue(ctx, waitCallKey{}, wait)
	}
	if hold != nil && hold.sent {
		query.Set("wait", strconv.FormatFloat(math.Ceil(float64(hold.length)/float64(time.Millisecond))/1000, 'f', 3, 64))
		if hold.cursor != "" {
			query.Set("cursor", hold.cursor)
		} else if !query.Has("since") {
			// From the oldest on: an answer that starts at the newest may lack
			// room for the others.
			query.Set("since", "0")
		}
	}
	response, err := s.c.call(ctx, http.MethodGet, "/endpoints/"+slug+"/requests", query, nil, true)
	if err != nil {
		var timeout *TimeoutError
		if hold != nil && errors.As(err, &timeout) {
			hold.cut, hold.earlier = timeout.atDeadline, timeout.earlier
		}
		return nil, err
	}
	var requests []Request
	if err := response.decode(&requests); err != nil {
		return nil, err
	}
	if hold != nil && hold.sent {
		hold.next = response.header.Get("X-Wait-Cursor")
	}
	return requests, nil
}

// PageOptions select a page for Requests.ListPage.
type PageOptions struct {
	Limit int
	// Cursor is the previous page's Cursor; empty for the first page.
	Cursor string
	Kind   RequestKind
	// WithoutBodies leaves the bodies out, as in ListOptions.
	WithoutBodies bool
}

// ListPage returns one page of captured requests, newest first.
func (s *RequestsService) ListPage(ctx context.Context, slug string, opts PageOptions) (*RequestPage, error) {
	if err := validateSegment(slug, "endpoint slug"); err != nil {
		return nil, err
	}
	query := url.Values{"extracts": {"true"}}
	if opts.Limit > 0 {
		query.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.Cursor != "" {
		query.Set("cursor", opts.Cursor)
	}
	if opts.Kind != "" {
		query.Set("kind", string(opts.Kind))
	}
	if opts.WithoutBodies {
		query.Set("bodies", "false")
	}
	var page struct {
		Items   []Request `json:"items"`
		Cursor  *string   `json:"cursor"`
		HasMore bool      `json:"hasMore"`
	}
	if err := s.c.api(ctx, http.MethodGet, "/endpoints/"+slug+"/requests/paginated", query, nil, &page); err != nil {
		return nil, err
	}
	result := &RequestPage{Items: page.Items, HasMore: page.HasMore}
	if page.Cursor != nil {
		result.Cursor = *page.Cursor
	}
	return result, nil
}

// Get returns one captured request.
func (s *RequestsService) Get(ctx context.Context, id string) (*Request, error) {
	if err := validateSegment(id, "request id"); err != nil {
		return nil, err
	}
	var request Request
	if err := s.c.api(ctx, http.MethodGet, "/requests/"+id, url.Values{"extracts": {"true"}}, nil, &request); err != nil {
		return nil, err
	}
	return &request, nil
}

// AttachmentDownload is an attachment of a stored email, downloaded with
// RequestsService.Attachment.
type AttachmentDownload struct {
	// Body is the attachment's bytes, exactly as they were kept.
	Body []byte
	// Filename is the name the server gave the download (the attachment's
	// own, or a stand-in such as "attachment-1"); "" when it named none.
	Filename string
	// ContentType is the attachment's declared type when it is a plain media
	// type, otherwise "application/octet-stream".
	ContentType string
}

// Raw returns a captured email's exact message, its RFC 5322 bytes:
// whatever its size when the email was kept in storage (EmailCapture.Stored),
// otherwise only when the message was at most 1 MiB. A message that was not
// kept matches ErrNotFound; for an HTTP request the error is an *Error with
// status 400.
func (s *RequestsService) Raw(ctx context.Context, id string) ([]byte, error) {
	if err := validateSegment(id, "request id"); err != nil {
		return nil, err
	}
	download, err := s.c.download(ctx, "/requests/"+id+"/raw")
	if err != nil {
		return nil, err
	}
	return download.Body, nil
}

// Attachment downloads one attachment of a stored email
// (EmailCapture.Stored), by its index in EmailCapture.Attachments, from 0 to
// 99. An attachment the email does not have, or whose contents were not
// kept, matches ErrNotFound.
func (s *RequestsService) Attachment(ctx context.Context, id string, index int) (*AttachmentDownload, error) {
	if err := validateSegment(id, "request id"); err != nil {
		return nil, err
	}
	if index < 0 || index > 99 {
		return nil, fmt.Errorf("webhooks.cc: attachment index must be from 0 to 99, not %d", index)
	}
	return s.c.download(ctx, "/requests/"+id+"/attachments/"+strconv.Itoa(index))
}

// download reads a binary response with the client's auth: a raw message or
// an attachment. It is retried like any other GET.
func (c *Client) download(ctx context.Context, path string) (*AttachmentDownload, error) {
	response, err := c.call(ctx, http.MethodGet, path, nil, nil, true)
	if err != nil {
		return nil, err
	}
	contentType := response.header.Get("Content-Type")
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	return &AttachmentDownload{
		Body:        response.body,
		Filename:    dispositionFilename(response.header.Get("Content-Disposition")),
		ContentType: contentType,
	}, nil
}

var (
	plainFilename   = regexp.MustCompile(`(?i)filename="([^"]*)"`)
	encodedFilename = regexp.MustCompile(`(?i)filename\*=UTF-8''([^;]+)`)
)

// dispositionFilename reads a Content-Disposition header's file name: the
// UTF-8 filename* when it decodes, otherwise the plain filename. A name cut
// inside an escape keeps the plain one, as the TypeScript SDK does.
func dispositionFilename(disposition string) string {
	name := ""
	if match := plainFilename.FindStringSubmatch(disposition); match != nil {
		name = match[1]
	}
	if match := encodedFilename.FindStringSubmatch(disposition); match != nil {
		if decoded, err := url.PathUnescape(match[1]); err == nil && utf8.ValidString(decoded) {
			name = decoded
		}
	}
	return name
}

// WaitOptions control Requests.WaitFor and WaitForAll.
type WaitOptions struct {
	// Timeout defaults to 30 seconds. When the server does not hold its calls,
	// a wait also ends after 10,000 checks: about 83 minutes at the default
	// PollInterval.
	Timeout time.Duration
	// PollInterval is the pace when the server cannot hold a call open until
	// something arrives. It defaults to 500 milliseconds.
	PollInterval time.Duration
	// Match keeps only matching requests. Can be called more than once for the
	// same request until it matches: again when a field that arrives late
	// changes (the signature check's result, the response sent, a live
	// tunnel's answer, an email's parsed fields). So only look at the request,
	// and never count or collect.
	Match Matcher
	// Since is where the wait looks back to; by default five minutes before it
	// starts, so a request that arrived just before still counts.
	Since time.Time
}

// WaitFor waits until a request (matching opts.Match, if set) arrives. When
// time runs out it returns a TimeoutError.
func (s *RequestsService) WaitFor(ctx context.Context, slug string, opts WaitOptions) (*Request, error) {
	requests, err := s.WaitForAll(ctx, slug, 1, opts)
	if err != nil {
		return nil, err
	}
	return &requests[0], nil
}

// WaitForAll waits until count matching requests have arrived and returns
// them oldest first.
func (s *RequestsService) WaitForAll(ctx context.Context, slug string, count int, opts WaitOptions) ([]Request, error) {
	if err := validateSegment(slug, "endpoint slug"); err != nil {
		return nil, err
	}
	return collect(ctx, func(ctx context.Context, since time.Time, limit int, hold *waitHold) ([]Request, error) {
		return s.list(ctx, slug, ListOptions{Since: since, Limit: limit}, hold)
	}, count, durationOr(opts.Timeout, defaultWaitTimeout), durationOr(opts.PollInterval, defaultWaitPoll), opts.Match, opts.Since,
		waiting{noun: "request", slug: slug, filtered: opts.Match != nil})
}

// waitHold is what a wait asks of a list.
type waitHold struct {
	// until is when the wait is over: the client's retries of the call end by
	// then.
	until time.Time
	// held asks the server to hold the call until something new arrives, for
	// length at most; list shortens that to what the client's timeout allows.
	// A held call is never retried: the time it was held for is gone.
	held   bool
	length time.Duration
	// cursor, from an answer before, is what this wait was given.
	cursor string
	// sent and next are set by list: that it asked the server to hold the
	// call, and the answer's cursor, which only a server that holds calls gives.
	sent bool
	next string
	// cut is set by list: the end of the wait cut the call short, which is no
	// failed check. earlier is then why its try before failed, if there was one.
	cut     bool
	earlier error
}

// whyChecksFail is why a wait's last check failed, now that this one ended with
// err after before; nil when it did not fail. One that only the end of the wait
// cut short says nothing: the failure of its try before, or else of the check
// before, still counts.
func (h *waitHold) whyChecksFail(err, before error) error {
	if !h.cut {
		return err
	}
	return cmp.Or(h.earlier, before)
}

// holdWithin is how long a client with this call timeout lets the server hold
// a call: short enough to leave the answer room, so a held call never
// outlasts it.
func holdWithin(timeout time.Duration) time.Duration {
	return min(maxHold, timeout-answerRoom(timeout))
}

// answerRoom is what a held call's answer gets of the client's timeout, once
// the hold is over.
func answerRoom(timeout time.Duration) time.Duration { return min(10*time.Second, timeout/2) }

// longPollsByDefault is false with WHK_LONG_POLL=0, which makes every wait
// poll, for a network that breaks held calls.
func longPollsByDefault() bool {
	setting := os.Getenv("WHK_LONG_POLL")
	return setting != "0" && setting != "false"
}

// heldFailure is what a wait does after a held call failed.
type heldFailure int

const (
	holdingHadNoPart heldFailure = iota
	pollAtOnce
	pollAfterRest
	pollOnce
)

// afterHeldFailure: something between here and the server may cut, time out or
// refuse a call for being held, and still answer a plain list. From then on the
// wait polls, at once after a refusal, which a plain list tells from one of the
// API's own, else after a rest. After a rate limit only the next call is a
// plain one, which the client's retry options can wait out.
func afterHeldFailure(err error) heldFailure {
	var apiErr *Error
	if !errors.As(err, &apiErr) {
		return pollAfterRest
	}
	switch apiErr.StatusCode {
	case http.StatusUnauthorized, http.StatusNotFound:
		return holdingHadNoPart
	case http.StatusTooManyRequests:
		return pollOnce
	}
	if apiErr.StatusCode >= 400 && apiErr.StatusCode < 500 {
		return pollAtOnce
	}
	return pollAfterRest
}

// restBeforeNext is how long a wait sleeps before it asks again. Not at all
// after an answer with a request it had not seen (fresh). After an empty one
// that was held for all of its time, what is left of the poll interval, so a
// client whose short timeout allows only short holds asks no more often than
// it would polling. Otherwise the poll interval: the server does not hold
// calls, holds as many as it may, or repeats itself.
func restBeforeNext(cursor string, given, fresh int, took, hold, poll time.Duration) time.Duration {
	switch {
	case cursor == "":
		return poll
	case fresh > 0:
		return 0
	case given > 0 || took < hold:
		return poll
	}
	return max(0, poll-took)
}

func byReceived(a, b Request) int { return a.ReceivedAt.Compare(b.ReceivedAt) }

// relookIn is when to look again at requests that did not match: a signature
// verdict, a layout's result or the local app's answer can still come, and a
// server that holds calls gives each request once. Each gap is as long as the
// newest of them has been known, at least a poll interval; false once that is
// 30 s.
func relookIn(known, poll time.Duration) (time.Duration, bool) {
	return max(poll, known), known < relookFor
}

// lateFields is what can still change after a request was captured.
func lateFields(r *Request) string {
	var late struct {
		SignatureVerified, SignatureError, SigningProvider json.RawMessage
		ResponseStatus, ResponseRule, LiveResponse, Parsed json.RawMessage
	}
	if json.Unmarshal(r.Raw, &late) != nil {
		return "?"
	}
	return fmt.Sprintf("%s,%s,%s,%s,%s,%s,%s", late.SignatureVerified, late.SignatureError, late.SigningProvider,
		late.ResponseStatus, late.ResponseRule, late.LiveResponse, late.Parsed)
}

func durationOr(value, fallback time.Duration) time.Duration {
	if value > 0 {
		return value
	}
	return fallback
}

// maxListLimit is the most requests the API lists at once.
const maxListLimit = 1000

// waitListLimit is the page size a wait polls with: twice the count, between 100 and 1000.
func waitListLimit(count int) int {
	return min(maxListLimit, max(100, max(1, count)*2))
}

// waiting says what a wait is for, so its timeout can say so.
type waiting struct {
	noun string // "request" or "email"
	slug string
	// criteria in words, such as `tag "run1", subject "Confirm"`.
	criteria string
	// filtered: a match function of the caller's chose among arrivals.
	filtered bool
}

// timeoutMessage is a wait's timeout in words: `timed out after 30s waiting
// for 2 emails with subject "Confirm" on endpoint "acme" (1 arrived, 3 did
// not match)`.
func (w waiting) timeoutMessage(timeout time.Duration, wanted, matched, seen int) string {
	what := fmt.Sprintf("%d %ss", wanted, w.noun)
	if wanted == 1 {
		article := "a"
		if w.noun == "email" {
			article = "an"
		}
		what = article + " " + w.noun
	}
	if w.criteria != "" {
		what += " with " + w.criteria
	}
	if w.filtered {
		what += " accepted by Match"
	}
	var notes []string
	if matched > 0 {
		notes = append(notes, fmt.Sprintf("%d arrived", matched))
	}
	if unmatched := seen - matched; unmatched > 0 {
		notes = append(notes, fmt.Sprintf("%d did not match", unmatched))
	}
	if seen == 0 {
		notes = append(notes, "none arrived")
	}
	return fmt.Sprintf("timed out after %s waiting for %s on endpoint %q (%s)", timeout, what, w.slug, strings.Join(notes, ", "))
}

// collect asks for new requests until count of them match. A server that
// holds calls answers the moment something arrives, so the next call follows
// at once. One that does not (older, or holding as many as it may) answers
// right away, and pollInterval sets the pace.
func collect(
	ctx context.Context,
	fetch func(context.Context, time.Time, int, *waitHold) ([]Request, error),
	count int,
	timeout, pollInterval time.Duration,
	match Matcher,
	since time.Time,
	what waiting,
) ([]Request, error) {
	poll := min(maxPollInterval, max(minPollInterval, pollInterval))
	wanted := max(1, count)
	limit := waitListLimit(count)
	start := time.Now()
	lastChecked := since
	if lastChecked.IsZero() {
		lastChecked = start.Add(-waitLookback)
	}
	var collected []Request
	// Each request by ID, with its late fields as match last saw them, or
	// matched once it was collected.
	const matched = ""
	seen := map[string]string{}
	cursor := ""
	holds := true // once a held call failed, the rest of the wait polls
	plainOnce := false
	newestSeenAt := start
	var relookAt time.Time
	var lastErr error

	for iterations := 0; time.Since(start) < timeout && iterations < maxWaitIterations; iterations++ {
		askedAt := time.Now()
		// Polling lists the last requests every time; only a cursor leaves
		// them out.
		relooks := false
		length := max(0, timeout-askedAt.Sub(start))
		if cursor != "" && !relookAt.IsZero() && len(seen) > len(collected) {
			if relooks = !askedAt.Before(relookAt); relooks {
				relookAt = time.Time{}
				if gap, more := relookIn(askedAt.Sub(newestSeenAt), poll); more {
					relookAt = askedAt.Add(gap)
				}
			} else {
				length = min(length, relookAt.Sub(askedAt))
			}
		}
		hold := &waitHold{until: start.Add(timeout), held: holds && !plainOnce && !relooks, length: length, cursor: cursor}
		plainOnce = false
		requests, err := fetch(ctx, lastChecked, limit, hold)
		took := time.Since(askedAt)
		lastErr = hold.whyChecksFail(err, lastErr)
		full, widest := len(requests) >= limit, limit == maxListLimit
		limit = waitListLimit(count)
		slices.SortStableFunc(requests, byReceived)
		passedOver := false
		if err == nil && cursor != "" && !hold.sent {
			// A plain list has the newest requests. While a cursor leads
			// through a backlog, those the wait was not given yet come later,
			// in their turn.
			given := len(requests)
			requests = slices.DeleteFunc(requests, func(r Request) bool { _, known := seen[r.ID]; return !known })
			passedOver = len(requests) < given
		} else if err == nil && full && !widest && hold.next == "" && len(seen) > 0 {
			// Without one, a full list may leave out some between the last
			// look and its oldest: ask for as many as there can be.
			if _, known := seen[requests[0].ID]; !known {
				limit, cursor = maxListLimit, ""
				continue
			}
		}
		if err != nil && ctx.Err() == nil && hold.sent {
			switch afterHeldFailure(err) {
			case pollAtOnce:
				holds, cursor = false, ""
				continue
			case pollAfterRest:
				holds, cursor = false, ""
			case pollOnce:
				plainOnce = true
			}
		}
		switch {
		case err == nil:
			// The next poll starts a little before the newest request seen, on
			// the server's clock. A boundary taken from the local clock would
			// skip whatever arrives in the gap when this machine's clock runs
			// ahead of the server's; the overlap also catches a capture that
			// committed after a newer one. Repeats are skipped by id.
			for _, request := range requests {
				if boundary := request.ReceivedAt.Add(-pollOverlap); boundary.After(lastChecked) {
					lastChecked = boundary
				}
			}
		case ctx.Err() != nil:
			return nil, ctx.Err()
		case errors.Is(err, ErrUnauthorized), errors.Is(err, ErrNotFound):
			return nil, err
		case errors.Is(err, ErrRateLimited):
			// Try again at the next poll.
		default:
			var apiErr *Error
			if errors.As(err, &apiErr) && apiErr.StatusCode < 500 {
				return nil, err
			}
			// A network blip, a poll that timed out or a server error: try
			// again at the next poll.
		}
		fresh := 0
		for _, request := range requests {
			late := lateFields(&request)
			before, known := seen[request.ID]
			if known && (before == matched || before == late) {
				continue
			}
			seen[request.ID] = late
			if !known {
				fresh++
				newestSeenAt = time.Now()
				if due := newestSeenAt.Add(poll); relookAt.IsZero() || due.Before(relookAt) {
					relookAt = due
				}
			}
			if match != nil && !match(&request) {
				continue
			}
			seen[request.ID] = matched
			collected = append(collected, request)
			if len(collected) >= wanted {
				// A capture can become visible after one received later.
				slices.SortStableFunc(collected, byReceived)
				return collected, nil
			}
		}
		rest := poll
		switch {
		case err != nil:
		case hold.sent:
			cursor = hold.next
			rest = restBeforeNext(cursor, len(requests), fresh, took, hold.length, poll)
			if cursor != "" && !relookAt.IsZero() && len(seen) > len(collected) {
				rest = min(rest, time.Until(relookAt))
			}
		case relooks, passedOver:
			rest = 0
		}
		if rest = min(rest, timeout-time.Since(start)); rest <= 0 {
			continue
		}
		if err := sleep(ctx, rest); err != nil {
			return nil, err
		}
	}
	if waited := time.Since(start); waited < timeout {
		timeout = waited.Round(time.Millisecond) // it stopped at maxWaitIterations
	}
	message := what.timeoutMessage(timeout, wanted, len(collected), len(seen)) + failedCheckNote(lastErr)
	return nil, &TimeoutError{After: timeout, message: message}
}

// failedCheckNote is what a wait's timeout adds when its last check failed.
// net/http's errors name the whole address, whose query has the cursor: that
// is left out.
func failedCheckNote(err error) string {
	if err == nil {
		return ""
	}
	if failed, ok := err.(*url.Error); ok {
		address, _, _ := strings.Cut(failed.URL, "?")
		err = &url.Error{Op: failed.Op, URL: address, Err: failed.Err}
	}
	return fmt.Sprintf(". The last check failed, so a match may have arrived without being seen: %v", err)
}

// SearchOptions narrow Requests.Search, SearchPage, Count and CountPage. All
// are optional.
type SearchOptions struct {
	Slug   string
	Method string
	Kind   RequestKind
	// Query is found as a substring of the path, the headers and the body,
	// and of an email's decoded subject, text and addresses.
	Query string
	From  time.Time
	To    time.Time
	// Limit, Offset and Order ("asc" or "desc") apply to Search and
	// SearchPage only. Limit defaults to 50; one page holds at most 200.
	// Offset belongs to a search's first page: a cursor carries what is left
	// of it.
	Limit  int
	Offset int
	Order  string
}

func (o SearchOptions) values() (url.Values, error) {
	query := url.Values{}
	if o.Slug != "" {
		if err := validateSegment(o.Slug, "slug"); err != nil {
			return nil, err
		}
		query.Set("slug", o.Slug)
	}
	if o.Method != "" {
		query.Set("method", o.Method)
	}
	if o.Kind != "" {
		query.Set("kind", string(o.Kind))
	}
	if o.Query != "" {
		query.Set("q", o.Query)
	}
	if !o.From.IsZero() {
		query.Set("from", strconv.FormatInt(o.From.UnixMilli(), 10))
	}
	if !o.To.IsZero() {
		query.Set("to", strconv.FormatInt(o.To.UnixMilli(), 10))
	}
	return query, nil
}

// searchDeadline is how long Search and Count keep following the cursor. Each
// page reads for about two seconds on the server.
var searchDeadline = 25 * time.Second

const defaultSearchLimit = 50

// searchDeadlineGrace is what a page of Search or Count, its retries
// included, may run past their deadline.
var searchDeadlineGrace = 5 * time.Second

// pageContext makes one page of Search or Count, its retries included, end
// soon after their deadline, so a page started just before it cannot run long
// past it.
func pageContext(ctx context.Context, deadline time.Time) context.Context {
	return withCallDeadline(ctx, deadline.Add(searchDeadlineGrace))
}

// cutShortByDeadline reports whether err is the timeout of a page that had
// less than the client's own timeout (see pageContext), while the caller's
// context still runs.
func (c *Client) cutShortByDeadline(ctx context.Context, err error) bool {
	var timeout *TimeoutError
	return ctx.Err() == nil && errors.As(err, &timeout) && timeout.After < c.timeout
}

// isBusySearch reports whether err is the 429 of a busy search server: the
// account already runs two searches, or the server is at its limit.
func isBusySearch(err error) bool {
	var apiErr *Error
	return errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusTooManyRequests && apiErr.code == "search_busy"
}

// waitOutBusySearch sleeps as long as a busy search server asked (a second at
// least) when the wait still fits before the deadline. It reports whether it
// slept; the error is the context's, when it ended first.
func waitOutBusySearch(ctx context.Context, err error, deadline time.Time) (bool, error) {
	var apiErr *Error
	if !errors.As(err, &apiErr) {
		return false, nil
	}
	wait := max(apiErr.RetryAfter, time.Second)
	if !time.Now().Add(wait).Before(deadline) {
		return false, nil
	}
	if err := sleep(ctx, wait); err != nil {
		return false, err
	}
	return true, nil
}

// SearchPage is one page of a search, as Requests.SearchPage returns it. The
// server reads requests one stretch of time after another and answers within
// about two seconds, so a page can be short or empty without being the end.
type SearchPage struct {
	// Requests are the matches this page found. Each ID is the request's own
	// ID, the one Requests.Get and the other request calls take.
	Requests []Request
	// Complete reports whether the whole range was read. When false, older
	// requests (newer ones with Order "asc") were not searched yet: pass
	// Cursor to read on.
	Complete bool
	// SearchedUntil is how far the search read; zero when the server did not
	// say.
	SearchedUntil time.Time
	// Cursor continues the search with the same options; empty once it is
	// complete. It is opaque: pass it back as it is.
	Cursor string
}

// CountPage is one answer of Requests.CountPage.
type CountPage struct {
	// Count is the matches counted by this call.
	Count int
	// Exact reports whether the whole range was counted. When false, Count
	// covers only the requests back to SearchedUntil: pass Cursor to count
	// the next stretch and add the counts up.
	Exact bool
	// SearchedUntil is how far the count read; zero when the server did not
	// say.
	SearchedUntil time.Time
	// Cursor continues the count with the same options; empty once it is
	// exact.
	Cursor string
}

// Search searches retained requests: Query is found as a substring of the
// path, the headers and the body, and of an email's decoded subject, text and
// addresses. Each result's ID is the request's own ID, as Get takes it.
//
// It returns at most Limit matches (50 by default), newest first unless Order
// is "asc". A search reads a long history in pages; Search follows them until
// it has Limit matches, the whole range was read, or 25 seconds have passed,
// so a rare term in a long history can return fewer matches than exist.
// SearchPage reads one page and says how far it got.
//
// When the server is busy with other searches (a 429 "search_busy"), Search
// waits as long as the server asks and tries the page again while that fits
// in the 25 seconds; after that it returns what it has, or the error (matching
// ErrRateLimited) when it has read no page yet.
func (s *RequestsService) Search(ctx context.Context, opts SearchOptions) ([]Request, error) {
	query, err := opts.values()
	if err != nil {
		return nil, err
	}
	if opts.Order != "" {
		query.Set("order", opts.Order)
	}
	wanted := opts.Limit
	if wanted <= 0 {
		wanted = defaultSearchLimit
	}
	deadline := time.Now().Add(searchDeadline)
	var found []Request
	cursor := ""
	for {
		if opts.Limit > 0 || len(found) > 0 {
			query.Set("limit", strconv.Itoa(wanted-len(found)))
		}
		// The cursor carries what is left of the offset.
		if opts.Offset > 0 && cursor == "" {
			query.Set("offset", strconv.Itoa(opts.Offset))
		} else {
			query.Del("offset")
		}
		page, err := s.searchPage(pageContext(ctx, deadline), query, cursor)
		if err != nil {
			// Cut short by the deadline, not by the client's own timeout:
			// the search ends with what it has.
			if cursor != "" && s.c.cutShortByDeadline(ctx, err) {
				break
			}
			// Only a busy search server is waited out, and only a wait that
			// no longer fits ends the search with what it has.
			if !isBusySearch(err) {
				return nil, err
			}
			waited, waitErr := waitOutBusySearch(ctx, err, deadline)
			if waitErr != nil {
				return nil, waitErr
			}
			if waited {
				continue
			}
			if cursor == "" {
				return nil, err
			}
			break
		}
		found = append(found, page.Requests...)
		cursor = page.Cursor
		if len(found) >= wanted || page.Complete || cursor == "" || !time.Now().Before(deadline) {
			break
		}
	}
	if len(found) > wanted {
		found = found[:wanted]
	}
	return found, nil
}

// SearchPage reads one page of a search and reports how far it read. An
// empty cursor starts the search; to read on, pass the same options with the
// Cursor of the page before. Offset is sent with the first page only.
//
// A cursor the server did not issue for this search (one that was changed, or
// that came from a search in the other order) is an error matching
// ErrInvalidCursor. Keep From and To the same across pages.
func (s *RequestsService) SearchPage(ctx context.Context, opts SearchOptions, cursor string) (*SearchPage, error) {
	query, err := opts.values()
	if err != nil {
		return nil, err
	}
	if opts.Limit > 0 {
		query.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.Offset > 0 && cursor == "" {
		query.Set("offset", strconv.Itoa(opts.Offset))
	}
	if opts.Order != "" {
		query.Set("order", opts.Order)
	}
	return s.searchPage(ctx, query, cursor)
}

func (s *RequestsService) searchPage(ctx context.Context, query url.Values, cursor string) (*SearchPage, error) {
	query.Set("paged", "true")
	if cursor != "" {
		query.Set("cursor", cursor)
	}
	response, err := s.c.call(ctx, http.MethodGet, "/search/requests", query, nil, true)
	if err != nil {
		return nil, err
	}
	page := &SearchPage{Cursor: response.header.Get("X-Search-Cursor")}
	if len(response.body) > 0 {
		if err := json.Unmarshal(response.body, &page.Requests); err != nil {
			return nil, fmt.Errorf("webhooks.cc: reading the response: %w", err)
		}
	}
	if complete := response.header.Get("X-Search-Complete"); complete != "" {
		page.Complete = strings.EqualFold(strings.TrimSpace(complete), "true")
	} else {
		// A server that sends no progress has nothing more to give.
		page.Complete = page.Cursor == ""
	}
	if until, ok := headerInt64(response.header, "X-Search-Searched-Until"); ok {
		page.SearchedUntil = time.UnixMilli(until)
	}
	return page, nil
}

// Count returns how many retained requests match the search.
//
// Without Query and Method the count is exact. With them the server counts a
// long history in stretches; Count adds them up until the count is exact or
// 25 seconds have passed, and then returns what it counted, which is a lower
// bound. CountPage says whether a count is exact. A busy server (a 429
// "search_busy") is waited out as Search does.
func (s *RequestsService) Count(ctx context.Context, opts SearchOptions) (int, error) {
	query, err := opts.values()
	if err != nil {
		return 0, err
	}
	deadline := time.Now().Add(searchDeadline)
	total := 0
	cursor := ""
	for {
		page, err := s.countPage(pageContext(ctx, deadline), query, cursor)
		if err != nil {
			// Cut short by the deadline, not by the client's own timeout:
			// the search ends with what it has.
			if cursor != "" && s.c.cutShortByDeadline(ctx, err) {
				return total, nil
			}
			// Only a busy search server is waited out, and only a wait that
			// no longer fits ends the search with what it has.
			if !isBusySearch(err) {
				return 0, err
			}
			waited, waitErr := waitOutBusySearch(ctx, err, deadline)
			if waitErr != nil {
				return 0, waitErr
			}
			if waited {
				continue
			}
			if cursor == "" {
				return 0, err
			}
			return total, nil
		}
		total += page.Count
		cursor = page.Cursor
		if page.Exact || cursor == "" || !time.Now().Before(deadline) {
			return total, nil
		}
	}
}

// CountPage counts once and reports whether the count is exact. Without Query
// and Method it always is. With them the server counts for about two seconds:
// when Exact is false, Count covers the requests back to SearchedUntil, and
// the same options with Cursor count the next stretch (the counts add up).
//
// A cursor the server did not issue for this search is an error matching
// ErrInvalidCursor.
func (s *RequestsService) CountPage(ctx context.Context, opts SearchOptions, cursor string) (*CountPage, error) {
	query, err := opts.values()
	if err != nil {
		return nil, err
	}
	return s.countPage(ctx, query, cursor)
}

func (s *RequestsService) countPage(ctx context.Context, query url.Values, cursor string) (*CountPage, error) {
	query.Set("paged", "true")
	if cursor != "" {
		query.Set("cursor", cursor)
	}
	var response struct {
		Count         int     `json:"count"`
		Exact         *bool   `json:"exact"`
		SearchedUntil *int64  `json:"searchedUntil"`
		Cursor        *string `json:"cursor"`
	}
	if err := s.c.api(ctx, http.MethodGet, "/search/requests/count", query, nil, &response); err != nil {
		return nil, err
	}
	page := &CountPage{Count: response.Count}
	if response.Cursor != nil {
		page.Cursor = *response.Cursor
	}
	if response.Exact != nil {
		page.Exact = *response.Exact
	} else {
		// A server that does not say counted everything it will.
		page.Exact = page.Cursor == ""
	}
	if response.SearchedUntil != nil {
		page.SearchedUntil = time.UnixMilli(*response.SearchedUntil)
	}
	return page, nil
}

// ClearOptions narrow Requests.Clear.
type ClearOptions struct {
	// Before keeps requests received at or after this time; zero deletes all.
	Before time.Time
}

// Clear deletes an endpoint's requests.
func (s *RequestsService) Clear(ctx context.Context, slug string, opts ClearOptions) error {
	if err := validateSegment(slug, "endpoint slug"); err != nil {
		return err
	}
	query := url.Values{}
	if !opts.Before.IsZero() {
		query.Set("before", strconv.FormatInt(opts.Before.UnixMilli(), 10))
	}
	// Without Before the server clears up to its own clock, so a repeat after
	// a clear that went through would delete what arrived since.
	return s.c.apiRetrying(ctx, http.MethodDelete, "/endpoints/"+slug+"/requests", query, nil, nil, !opts.Before.IsZero())
}

// Replay sends a captured request again, to any URL, with its method, headers
// and exact body. Hop-by-hop headers, credentials and headers added by
// proxies are left out, and redirects are not followed.
func (s *RequestsService) Replay(ctx context.Context, id, targetURL string) (*Response, error) {
	if err := validateSegment(id, "request id"); err != nil {
		return nil, err
	}
	if err := validateURL(targetURL, "target URL"); err != nil {
		return nil, err
	}
	captured, err := s.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	if captured.IsEmail() {
		return nil, fmt.Errorf("webhooks.cc: request %s is a captured email, which cannot be replayed as an HTTP request; turn on forwarding to deliver emails to a URL", id)
	}
	headers := map[string]string{}
	for name, value := range captured.Headers {
		if !replaySkippedHeaders[strings.ToLower(name)] {
			headers[name] = value
		}
	}
	var body []byte
	if method := strings.ToUpper(captured.Method); method != http.MethodGet && method != http.MethodHead {
		body = captured.BodyBytes()
	}
	return s.c.send(ctx, captured.Method, targetURL, headers, body)
}
