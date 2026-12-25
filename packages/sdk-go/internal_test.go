package webhookscc

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"testing/iotest"
	"time"

	"webhooks.cc/go/internal/agentfile"
)

func TestBackoffDelayDoublesUpToACap(t *testing.T) {
	cases := []struct {
		base    time.Duration
		attempt int
		want    time.Duration
	}{
		{time.Second, 1, time.Second},
		{time.Second, 2, 2 * time.Second},
		{time.Second, 5, 16 * time.Second},
		{time.Second, 6, 30 * time.Second},
		{time.Second, 500, 30 * time.Second}, // no overflow
		{time.Minute, 3, time.Minute},        // a longer base is kept
		{time.Millisecond, 3, 4 * time.Millisecond},
	}
	for _, c := range cases {
		if got := backoffDelay(c.base, c.attempt); got != c.want {
			t.Errorf("backoffDelay(%s, %d) = %s, want %s", c.base, c.attempt, got, c.want)
		}
	}
}

func TestSSEReaderRefusesOversizedLinesAndEvents(t *testing.T) {
	previous := maxSSEBytes
	maxSSEBytes = 100
	defer func() { maxSSEBytes = previous }()

	read := func(stream string) (sseFrame, error) {
		return newSSEReader(strings.NewReader(stream), nil).next()
	}
	if frame, err := read("event: request\ndata: " + strings.Repeat("x", 50) + "\n\n"); err != nil || len(frame.data) != 50 {
		t.Errorf("a small event: %v, %v", frame, err)
	}
	if _, err := read("data: " + strings.Repeat("x", 200)); !errors.Is(err, errSSETooLarge) {
		t.Errorf("an unterminated long line: %v", err)
	}
	many := strings.Repeat("data: "+strings.Repeat("x", 40)+"\n", 5) + "\n"
	if _, err := read(many); !errors.Is(err, errSSETooLarge) {
		t.Errorf("an event of many lines: %v", err)
	}
}

// A network read can end anywhere, inside a character too, and only a newline
// ends a line (U+2028 and U+0085 do not).
func TestSSEReaderKeepsCharactersWhole(t *testing.T) {
	data := "a\u00e9\u20ac\U0001f600\u2028\u0085z" + strings.Repeat("\u20ac", 100_000)
	reader := newSSEReader(iotest.OneByteReader(strings.NewReader("event: request\ndata: "+data+"\n\n")), nil)
	if frame, err := reader.next(); err != nil || frame.event != "request" || frame.data != data {
		t.Errorf("got %d bytes, %v; want %d", len(frame.data), err, len(data))
	}
}

// Header numbers read as parseInt reads them: ASCII digits after JavaScript's
// whitespace, with the header's bytes taken as Latin-1.
func TestHeaderDigitsSkipJavaScriptWhitespace(t *testing.T) {
	cases := map[string]string{
		"7":      "7",
		" \t7s":  "7",
		"\xa07":  "7", // a no-break space
		"\x857":  "",  // U+0085 is not whitespace to JavaScript
		"\x1c7":  "",
		"\u0663": "", // an Arabic-Indic digit
		"seven":  "",
		"12, 3":  "12",
		"":       "",
	}
	for value, want := range cases {
		header := http.Header{"Retry-After": {value}}
		got, ok := headerDigits(header, "Retry-After")
		if got != want || ok != (want != "") {
			t.Errorf("headerDigits(%q) = %q, %v; want %q", value, got, ok, want)
		}
	}
}

func TestConnectionNeverPrintsItsClaimToken(t *testing.T) {
	conn := &Connection{registrationID: "reg_1", claimToken: "clm_secret"}
	sandbox := &Sandbox{registrationID: "reg_2", claimToken: "clm_secret"}
	for _, value := range []any{conn, sandbox} {
		for _, format := range []string{"%v", "%+v", "%#v", "%s"} {
			if got := fmt.Sprintf(format, value); strings.Contains(got, "clm_") {
				t.Fatalf("%s printed the claim token: %s", format, got)
			}
		}
	}
}

func TestOnlyAFinishedRegistrationStartsANewOne(t *testing.T) {
	for code, want := range map[string]bool{
		"claim_expired":        true,
		"invalid_claim_token":  true,
		"too_many_attempts":    true,
		"rate_limited":         false,
		"claimed_or_in_flight": false,
	} {
		if got := registrationOver(&AgentAuthError{Code: code, Status: 400}); got != want {
			t.Errorf("%s: got %v, want %v", code, got, want)
		}
	}
	if registrationOver(errors.New("network")) {
		t.Error("a network error must not start a new registration")
	}
}

func TestDispositionFilenamePrefersAnEncodedNameThatDecodes(t *testing.T) {
	cases := []struct{ header, want string }{
		{`attachment; filename="r_sum_.csv"; filename*=UTF-8''r%C3%A9sum%C3%A9.csv`, "r\u00e9sum\u00e9.csv"},
		{`attachment; filename="plain.txt"`, "plain.txt"},
		{`attachment; filename*=utf-8''Invoice%20(1).pdf`, "Invoice (1).pdf"},
		// Cut inside an escape, or not UTF-8: the plain name.
		{`attachment; filename="r_sum_.csv"; filename*=UTF-8''r%C3%A`, "r_sum_.csv"},
		{`attachment; filename="x.bin"; filename*=UTF-8''%FF.bin`, "x.bin"},
		{"", ""},
	}
	for _, c := range cases {
		if got := dispositionFilename(c.header); got != c.want {
			t.Errorf("dispositionFilename(%q) = %q, want %q", c.header, got, c.want)
		}
	}
}

// Search and Count stop following the cursor at their deadline and return
// what they have.
func TestSearchAndCountStopAtTheirDeadline(t *testing.T) {
	previous := searchDeadline
	searchDeadline = 0
	defer func() { searchDeadline = previous }()

	var cursors []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cursors = append(cursors, r.URL.Path+"?cursor="+r.URL.Query().Get("cursor"))
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/count") {
			fmt.Fprint(w, `{"count":2,"exact":false,"searchedUntil":1767225000000,"cursor":"more"}`)
			return
		}
		w.Header().Set("X-Search-Complete", "false")
		w.Header().Set("X-Search-Cursor", "more")
		fmt.Fprint(w, `[{"id":"r1","slug":"acme-test","method":"POST","receivedAt":1767225000000}]`)
	}))
	defer server.Close()
	client, err := New(WithAPIKey("whcc_test"), WithBaseURL(server.URL))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	found, err := client.Requests.Search(ctx, SearchOptions{Query: "rare"})
	if err != nil || len(found) != 1 || found[0].ID != "r1" {
		t.Errorf("search = %+v, %v", found, err)
	}
	count, err := client.Requests.Count(ctx, SearchOptions{Query: "rare"})
	if err != nil || count != 2 {
		t.Errorf("count = %d, %v", count, err)
	}
	if got := strings.Join(cursors, " "); got != "/api/search/requests?cursor= /api/search/requests/count?cursor=" {
		t.Errorf("calls = %s", got)
	}
}

// busySearchServer answers each call with the next scripted answer: "busy" is
// a 429 search_busy, "limited" an ordinary 429, anything else the JSON body
// of a 200 (search pages carry a cursor and are not complete).
func busySearchServer(t *testing.T, retryAfter string, answers ...string) (*Client, *[]string) {
	t.Helper()
	var cursors []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		answer := answers[min(len(cursors), len(answers)-1)]
		cursors = append(cursors, r.URL.Query().Get("cursor"))
		w.Header().Set("Content-Type", "application/json")
		switch answer {
		case "broken":
			w.WriteHeader(http.StatusInternalServerError)
			fmt.Fprint(w, `{"error":"Internal server error"}`)
		case "invalid":
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprint(w, `{"error":"invalid_cursor"}`)
		case "busy", "limited":
			if retryAfter != "" {
				w.Header().Set("Retry-After", retryAfter)
			}
			w.WriteHeader(http.StatusTooManyRequests)
			if answer == "busy" {
				fmt.Fprint(w, `{"error":"search_busy","message":"busy"}`)
			} else {
				fmt.Fprint(w, `{"error":"Too many requests"}`)
			}
		default:
			if !strings.HasSuffix(r.URL.Path, "/count") {
				w.Header().Set("X-Search-Complete", fmt.Sprint(strings.Contains(answer, "last")))
				if !strings.Contains(answer, "last") {
					w.Header().Set("X-Search-Cursor", "c1")
				}
			}
			fmt.Fprint(w, answer)
		}
	}))
	t.Cleanup(server.Close)
	client, err := New(WithAPIKey("whcc_test"), WithBaseURL(server.URL))
	if err != nil {
		t.Fatal(err)
	}
	return client, &cursors
}

// Search and Count wait out a busy server whatever the retry options say, and
// ask for the same page again.
func TestSearchAndCountWaitOutABusyServer(t *testing.T) {
	ctx := context.Background()
	client, cursors := busySearchServer(t, "", "busy", `[{"id":"r1"}]`, "busy", `[{"id":"last"}]`)
	started := time.Now()
	found, err := client.Requests.Search(ctx, SearchOptions{Query: "x"})
	if err != nil || len(found) != 2 || found[1].ID != "last" {
		t.Fatalf("search = %+v, %v", found, err)
	}
	if got := strings.Join(*cursors, ","); got != ",,c1,c1" {
		t.Errorf("search cursors = %q", got)
	}
	// A second at least for each, when the server names no wait.
	if waited := time.Since(started); waited < 2*time.Second {
		t.Errorf("waited %s for two busy answers", waited)
	}

	client, cursors = busySearchServer(t, "0",
		`{"count":2,"exact":false,"cursor":"c1"}`, "busy", `{"count":5,"exact":true,"cursor":null}`)
	count, err := client.Requests.Count(ctx, SearchOptions{Query: "x"})
	if err != nil || count != 7 {
		t.Errorf("count = %d, %v", count, err)
	}
	if got := strings.Join(*cursors, ","); got != ",c1,c1" {
		t.Errorf("count cursors = %q", got)
	}
}

// A wait that does not fit before the deadline ends the search: with what it
// has after the first page, with the error on it.
func TestABusyWaitPastTheDeadlineEndsTheSearch(t *testing.T) {
	ctx := context.Background()
	started := time.Now()
	client, _ := busySearchServer(t, "60", `[{"id":"r1"}]`, "busy")
	if found, err := client.Requests.Search(ctx, SearchOptions{Query: "x"}); err != nil || len(found) != 1 {
		t.Errorf("search after a page = %+v, %v", found, err)
	}
	client, _ = busySearchServer(t, "60", `{"count":2,"exact":false,"cursor":"c1"}`, "busy")
	if count, err := client.Requests.Count(ctx, SearchOptions{Query: "x"}); err != nil || count != 2 {
		t.Errorf("count after a page = %d, %v", count, err)
	}
	client, _ = busySearchServer(t, "60", "busy")
	var apiErr *Error
	if _, err := client.Requests.Search(ctx, SearchOptions{Query: "x"}); !errors.Is(err, ErrRateLimited) || !errors.As(err, &apiErr) || apiErr.RetryAfter != time.Minute {
		t.Errorf("search on the first page: %v", err)
	}
	if _, err := client.Requests.Count(ctx, SearchOptions{Query: "x"}); !errors.Is(err, ErrRateLimited) {
		t.Errorf("count on the first page: %v", err)
	}
	if time.Since(started) > 5*time.Second {
		t.Error("a wait past the deadline was slept")
	}
}

// An ordinary rate limit, and a busy answer to a page call, go to the caller.
func TestOnlyABusySearchIsWaitedOut(t *testing.T) {
	ctx := context.Background()
	started := time.Now()
	client, cursors := busySearchServer(t, "1", "limited")
	if _, err := client.Requests.Search(ctx, SearchOptions{Query: "x"}); !errors.Is(err, ErrRateLimited) {
		t.Errorf("search: %v", err)
	}
	if _, err := client.Requests.Count(ctx, SearchOptions{Query: "x"}); !errors.Is(err, ErrRateLimited) {
		t.Errorf("count: %v", err)
	}
	if len(*cursors) != 2 {
		t.Errorf("an ordinary rate limit was tried %d times", len(*cursors))
	}
	client, cursors = busySearchServer(t, "1", "busy")
	if _, err := client.Requests.SearchPage(ctx, SearchOptions{Query: "x"}, ""); !errors.Is(err, ErrRateLimited) {
		t.Errorf("search page: %v", err)
	}
	if _, err := client.Requests.CountPage(ctx, SearchOptions{Query: "x"}, ""); !errors.Is(err, ErrRateLimited) {
		t.Errorf("count page: %v", err)
	}
	if len(*cursors) != 2 || time.Since(started) > 900*time.Millisecond {
		t.Errorf("page calls: %d tries in %s", len(*cursors), time.Since(started))
	}
}

func TestSearchCollectsMoreThanAPageHolds(t *testing.T) {
	var limits []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		limits = append(limits, r.URL.Query().Get("limit"))
		items := make([]string, 200)
		for i := range items {
			items[i] = fmt.Sprintf(`{"id":"r%d-%d"}`, len(limits), i)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Search-Complete", "false")
		w.Header().Set("X-Search-Cursor", "more")
		fmt.Fprint(w, "["+strings.Join(items, ",")+"]")
	}))
	defer server.Close()
	client, err := New(WithAPIKey("whcc_test"), WithBaseURL(server.URL))
	if err != nil {
		t.Fatal(err)
	}
	found, err := client.Requests.Search(context.Background(), SearchOptions{Query: "x", Limit: 450})
	if err != nil || len(found) != 450 {
		t.Fatalf("found %d, %v", len(found), err)
	}
	if got := strings.Join(limits, ","); got != "450,250,50" {
		t.Errorf("limits = %s", got)
	}
}

// An error on a later page is the call's error, never a short result.
func TestAnErrorOnALaterPageIsReturned(t *testing.T) {
	ctx := context.Background()
	started := time.Now()
	cases := []struct {
		answer string
		is     func(error) bool
	}{
		{"broken", func(err error) bool {
			var apiErr *Error
			return errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusInternalServerError
		}},
		{"limited", func(err error) bool { return errors.Is(err, ErrRateLimited) }},
		{"invalid", func(err error) bool { return errors.Is(err, ErrInvalidCursor) }},
	}
	for _, c := range cases {
		client, cursors := busySearchServer(t, "1", `[{"id":"r1"}]`, c.answer)
		if found, err := client.Requests.Search(ctx, SearchOptions{Query: "x"}); found != nil || !c.is(err) {
			t.Errorf("%s: search = %+v, %v", c.answer, found, err)
		}
		if got := strings.Join(*cursors, ","); got != ",c1" {
			t.Errorf("%s: search cursors = %q", c.answer, got)
		}
		client, _ = busySearchServer(t, "1", `{"count":2,"exact":false,"cursor":"c1"}`, c.answer)
		if count, err := client.Requests.Count(ctx, SearchOptions{Query: "x"}); count != 0 || !c.is(err) {
			t.Errorf("%s: count = %d, %v", c.answer, count, err)
		}
	}
	if time.Since(started) > 900*time.Millisecond {
		t.Error("an ordinary rate limit was waited out")
	}
}

// A context that ends in the middle of a search ends it with the context's
// error: on a later page, and during a busy wait.
func TestAContextCancelledMidSearchEndsIt(t *testing.T) {
	for _, later := range []string{`[{"id":"r2"}]`, "busy"} {
		ctx, cancel := context.WithCancel(context.Background())
		calls := 0
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls++
			w.Header().Set("Content-Type", "application/json")
			if calls > 1 {
				cancel()
				if later == "busy" {
					w.WriteHeader(http.StatusTooManyRequests)
					fmt.Fprint(w, `{"error":"search_busy"}`)
					return
				}
				// The answer never comes: the caller gave up.
				<-r.Context().Done()
				return
			}
			w.Header().Set("X-Search-Complete", "false")
			w.Header().Set("X-Search-Cursor", "c1")
			if strings.HasSuffix(r.URL.Path, "/count") {
				fmt.Fprint(w, `{"count":2,"exact":false,"cursor":"c1"}`)
				return
			}
			fmt.Fprint(w, `[{"id":"r1"}]`)
		}))
		client, err := New(WithAPIKey("whcc_test"), WithBaseURL(server.URL))
		if err != nil {
			t.Fatal(err)
		}
		if found, err := client.Requests.Search(ctx, SearchOptions{Query: "x"}); found != nil || !errors.Is(err, context.Canceled) {
			t.Errorf("%s: search = %+v, %v", later, found, err)
		}
		ctx, cancel = context.WithCancel(context.Background())
		calls = 0
		if count, err := client.Requests.Count(ctx, SearchOptions{Query: "x"}); count != 0 || !errors.Is(err, context.Canceled) {
			t.Errorf("%s: count = %d, %v", later, count, err)
		}
		cancel()
		server.Close()
	}
}

// A page of Search or Count started near the deadline times out soon after
// it; the page calls keep the client's timeout.
func TestAPageNearTheDeadlineGetsAShorterTimeout(t *testing.T) {
	deadline := time.Now().Add(time.Hour)
	if got, _ := pageContext(context.Background(), deadline).Value(callDeadlineKey{}).(time.Time); !got.Equal(deadline.Add(searchDeadlineGrace)) {
		t.Errorf("a page must end by %s", got)
	}

	previous, previousGrace := searchDeadline, searchDeadlineGrace
	searchDeadline, searchDeadlineGrace = 0, 100*time.Millisecond
	defer func() { searchDeadline, searchDeadlineGrace = previous, previousGrace }()
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer server.Close()
	defer close(release)
	client, err := New(WithAPIKey("whcc_test"), WithBaseURL(server.URL), WithTimeout(700*time.Millisecond))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	var timeout *TimeoutError
	started := time.Now()
	if _, err := client.Requests.Search(ctx, SearchOptions{Query: "x"}); !errors.As(err, &timeout) || timeout.After > 150*time.Millisecond {
		t.Errorf("search: %v", err)
	}
	if _, err := client.Requests.Count(ctx, SearchOptions{Query: "x"}); !errors.As(err, &timeout) || timeout.After > 150*time.Millisecond {
		t.Errorf("count: %v", err)
	}
	if took := time.Since(started); took > 600*time.Millisecond {
		t.Errorf("two pages past the deadline took %s", took)
	}
	started = time.Now()
	if _, err := client.Requests.SearchPage(ctx, SearchOptions{Query: "x"}, ""); !errors.As(err, &timeout) || timeout.After != 700*time.Millisecond {
		t.Errorf("search page: %v", err)
	}
	if took := time.Since(started); took < 650*time.Millisecond {
		t.Errorf("the page call timed out after %s", took)
	}
}

// A later page that timed out because the deadline cut it short ends the
// search with what it has; the client's own timeout is an error.
func TestALaterPageCutShortByTheDeadlineEndsTheSearch(t *testing.T) {
	previous, previousGrace := searchDeadline, searchDeadlineGrace
	searchDeadline, searchDeadlineGrace = 0, 100*time.Millisecond
	defer func() { searchDeadline, searchDeadlineGrace = previous, previousGrace }()
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("cursor") != "" {
			select {
			case <-release:
			case <-r.Context().Done():
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/count") {
			fmt.Fprint(w, `{"count":2,"exact":false,"cursor":"c1"}`)
			return
		}
		w.Header().Set("X-Search-Complete", "false")
		w.Header().Set("X-Search-Cursor", "c1")
		fmt.Fprint(w, `[{"id":"r1"}]`)
	}))
	defer server.Close()
	defer close(release)
	ctx := context.Background()

	// 300 ms to the deadline and 100 ms of grace: less than the client's 5 s.
	searchDeadline = 300 * time.Millisecond
	client, err := New(WithAPIKey("whcc_test"), WithBaseURL(server.URL), WithTimeout(5*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if found, err := client.Requests.Search(ctx, SearchOptions{Query: "x"}); err != nil || len(found) != 1 || found[0].ID != "r1" {
		t.Errorf("search = %+v, %v", found, err)
	}
	if count, err := client.Requests.Count(ctx, SearchOptions{Query: "x"}); err != nil || count != 2 {
		t.Errorf("count = %d, %v", count, err)
	}

	// The client's own 100 ms ran out first: the error.
	searchDeadline = time.Hour
	own, err := New(WithAPIKey("whcc_test"), WithBaseURL(server.URL), WithTimeout(100*time.Millisecond))
	if err != nil {
		t.Fatal(err)
	}
	if found, err := own.Requests.Search(ctx, SearchOptions{Query: "x"}); found != nil || !errors.Is(err, ErrTimeout) {
		t.Errorf("own timeout: search = %+v, %v", found, err)
	}
	if count, err := own.Requests.Count(ctx, SearchOptions{Query: "x"}); count != 0 || !errors.Is(err, ErrTimeout) {
		t.Errorf("own timeout: count = %d, %v", count, err)
	}
}

// With retries on, a wait that does not fit what a search has left is never
// slept: the error goes to Search and Count, which apply their own rules.
func TestRetriesInsideASearchStayWithinItsDeadline(t *testing.T) {
	ctx := context.Background()
	retry := WithRetry(RetryOptions{MaxAttempts: 5, Backoff: time.Millisecond})
	serve := func(first bool, code string) (*Client, *int) {
		calls := new(int)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			*calls++
			w.Header().Set("Content-Type", "application/json")
			if first || r.URL.Query().Get("cursor") != "" {
				w.Header().Set("Retry-After", "60")
				w.WriteHeader(http.StatusTooManyRequests)
				fmt.Fprintf(w, `{"error":%q}`, code)
				return
			}
			if strings.HasSuffix(r.URL.Path, "/count") {
				fmt.Fprint(w, `{"count":2,"exact":false,"cursor":"c1"}`)
				return
			}
			w.Header().Set("X-Search-Complete", "false")
			w.Header().Set("X-Search-Cursor", "c1")
			fmt.Fprint(w, `[{"id":"r1"}]`)
		}))
		t.Cleanup(server.Close)
		client, err := New(WithAPIKey("whcc_test"), WithBaseURL(server.URL), retry)
		if err != nil {
			t.Fatal(err)
		}
		return client, calls
	}
	started := time.Now()

	// Busy after a page: what was found, after one try of the busy page.
	client, calls := serve(false, "search_busy")
	if found, err := client.Requests.Search(ctx, SearchOptions{Query: "x"}); err != nil || len(found) != 1 {
		t.Errorf("busy later: search = %+v, %v", found, err)
	}
	if count, err := client.Requests.Count(ctx, SearchOptions{Query: "x"}); err != nil || count != 2 {
		t.Errorf("busy later: count = %d, %v", count, err)
	}
	if *calls != 4 {
		t.Errorf("busy later: %d calls", *calls)
	}
	// An ordinary limit after a page, and a busy first page: the error.
	for _, c := range []struct {
		first bool
		code  string
	}{{false, "Too many requests"}, {true, "search_busy"}} {
		client, _ := serve(c.first, c.code)
		var apiErr *Error
		if found, err := client.Requests.Search(ctx, SearchOptions{Query: "x"}); found != nil || !errors.As(err, &apiErr) || apiErr.RetryAfter != time.Minute {
			t.Errorf("%v %s: search = %+v, %v", c.first, c.code, found, err)
		}
		if count, err := client.Requests.Count(ctx, SearchOptions{Query: "x"}); count != 0 || !errors.Is(err, ErrRateLimited) {
			t.Errorf("%v %s: count = %d, %v", c.first, c.code, count, err)
		}
	}
	if took := time.Since(started); took > 5*time.Second {
		t.Errorf("a 60 s wait was slept: %s", took)
	}
}

// A try that timed out inside Search is tried again with only the time that
// is left, and not at all once that is gone.
func TestTimeoutRetriesInsideASearchGetTheTimeThatIsLeft(t *testing.T) {
	previous, previousGrace := searchDeadline, searchDeadlineGrace
	searchDeadline, searchDeadlineGrace = 0, 400*time.Millisecond
	defer func() { searchDeadline, searchDeadlineGrace = previous, previousGrace }()
	release := make(chan struct{})
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer server.Close()
	defer close(release)
	client, err := New(WithAPIKey("whcc_test"), WithBaseURL(server.URL), WithTimeout(250*time.Millisecond),
		WithRetry(RetryOptions{MaxAttempts: 10, Backoff: 50 * time.Millisecond}))
	if err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	var timeout *TimeoutError
	if _, err := client.Requests.Search(context.Background(), SearchOptions{Query: "x"}); !errors.As(err, &timeout) || timeout.After >= 250*time.Millisecond {
		t.Errorf("search: %v", err)
	}
	// 250 ms, a 50 ms wait, then the 100 ms that were left: ten tries would take seconds.
	if took := time.Since(started); took > 800*time.Millisecond || calls.Load() != 2 {
		t.Errorf("%d tries in %s", calls.Load(), took)
	}
}

// An agent's token refresh inside Search or Count is bounded by their
// deadline: one that hangs ends them with what they have after a page.
func TestASlowTokenRefreshInsideASearchEndsAtItsDeadline(t *testing.T) {
	previous, previousGrace := searchDeadline, searchDeadlineGrace
	searchDeadline, searchDeadlineGrace = 300*time.Millisecond, 100*time.Millisecond
	defer func() { searchDeadline, searchDeadlineGrace = previous, previousGrace }()
	release := make(chan struct{})
	var exchanges atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/api/oauth2/token":
			if exchanges.Add(1)%2 == 1 {
				fmt.Fprintf(w, `{"access_token":"whcc_%d","expires_in":3600}`, exchanges.Load())
				return
			}
			// The refresh a later page asked for never answers.
			select {
			case <-release:
			case <-r.Context().Done():
			}
		case r.URL.Query().Get("cursor") != "":
			w.WriteHeader(http.StatusUnauthorized)
			fmt.Fprint(w, `{"error":"Invalid token"}`)
		case strings.HasSuffix(r.URL.Path, "/count"):
			fmt.Fprint(w, `{"count":2,"exact":false,"cursor":"c1"}`)
		default:
			w.Header().Set("X-Search-Complete", "false")
			w.Header().Set("X-Search-Cursor", "c1")
			fmt.Fprint(w, `[{"id":"r1"}]`)
		}
	}))
	defer server.Close()
	defer close(release)
	agentClient := func(timeout time.Duration) *Client {
		client, err := New(WithAPIKey("unused"), WithBaseURL(server.URL), WithTimeout(timeout),
			WithAgentFile(filepath.Join(t.TempDir(), "agent.json")))
		if err != nil {
			t.Fatal(err)
		}
		client.tokens = client.newTokenSource(agentfile.Claimed, agentfile.Slot{RegistrationID: "reg_1", IdentityAssertion: "assertion"})
		return client
	}
	ctx := context.Background()

	started := time.Now()
	if found, err := agentClient(5*time.Second).Requests.Search(ctx, SearchOptions{Query: "x"}); err != nil || len(found) != 1 || found[0].ID != "r1" {
		t.Errorf("search = %+v, %v", found, err)
	}
	if count, err := agentClient(5*time.Second).Requests.Count(ctx, SearchOptions{Query: "x"}); err != nil || count != 2 {
		t.Errorf("count = %d, %v", count, err)
	}
	// Each ended at its 400 ms, not after the client's 5 s.
	if took := time.Since(started); took > 2*time.Second {
		t.Errorf("a hanging refresh held two searches for %s", took)
	}
	// The client's own timeout running out first is an error.
	searchDeadline = time.Hour
	if found, err := agentClient(100*time.Millisecond).Requests.Search(ctx, SearchOptions{Query: "x"}); found != nil || err == nil {
		t.Errorf("own timeout: search = %+v, %v", found, err)
	}
	if count, err := agentClient(100*time.Millisecond).Requests.Count(ctx, SearchOptions{Query: "x"}); count != 0 || err == nil {
		t.Errorf("own timeout: count = %d, %v", count, err)
	}
}

// A held call that is never answered gets the room its answer would have had,
// not the client's whole timeout, and one repeated with a renewed token ends
// with the wait it is for.
func TestAHeldCallThatStallsDoesNotHoldUpTheWait(t *testing.T) {
	var lists atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/api/oauth2/token":
			fmt.Fprint(w, `{"access_token":"whcc_a","expires_in":3600}`)
		case lists.Add(1) == 1 && r.Header.Get("Authorization") == "Bearer whcc_a":
			w.WriteHeader(http.StatusUnauthorized)
			fmt.Fprint(w, `{"error":"Invalid token"}`)
		default:
			<-r.Context().Done()
		}
	}))
	defer server.Close()
	for _, tc := range []struct {
		name          string
		agent         bool
		clientTimeout time.Duration
		calls         int32
		most          time.Duration
	}{
		// Held for 100 ms, and then 500 ms of room.
		{"stalls", false, time.Second, 1, 850 * time.Millisecond},
		{"repeated with a renewed token", true, 4 * time.Second, 2, 850 * time.Millisecond},
	} {
		lists.Store(0)
		client, err := New(WithAPIKey("whcc_test"), WithBaseURL(server.URL), WithTimeout(tc.clientTimeout),
			WithAgentFile(filepath.Join(t.TempDir(), "agent.json")))
		if err != nil {
			t.Fatal(err)
		}
		if tc.agent {
			client.tokens = client.newTokenSource(agentfile.Claimed, agentfile.Slot{RegistrationID: "reg_1", IdentityAssertion: "assertion"})
		}
		started := time.Now()
		_, err = client.Requests.WaitFor(context.Background(), "acme", WaitOptions{Timeout: 100 * time.Millisecond})
		if took := time.Since(started); !errors.Is(err, ErrTimeout) || took > tc.most || lists.Load() != tc.calls {
			t.Errorf("%s: %v after %s and %d calls", tc.name, err, took, lists.Load())
		}
		// One the end of the wait cut short is no failed check.
		if failed := strings.Contains(err.Error(), "The last check failed"); failed == tc.agent {
			t.Errorf("%s: %v", tc.name, err)
		}
	}
}

// A plain list that only the end of the wait cut short is no failed check
// either: the failure of its try before still counts.
func TestAWaitNamesTheFailureBeforeACallItsEndCutShort(t *testing.T) {
	const stall = 0
	for _, tc := range []struct {
		answers   []int32 // in turn, the last one again and again
		retries   bool
		slowToken bool
		failed    bool
	}{
		{answers: []int32{503, stall}, retries: true, failed: true},
		{answers: []int32{401, stall}},
		{answers: []int32{401, 200}, slowToken: true},
		{answers: []int32{503, 401, 200}, retries: true, slowToken: true, failed: true},
		{answers: []int32{200, 401, stall}},
	} {
		for _, helper := range []bool{false, true} {
			t.Run(fmt.Sprintf("%v helper %t", tc.answers, helper), func(t *testing.T) {
				t.Parallel()
				var lists, tokens atomic.Int32
				over := make(chan struct{})
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					switch {
					case r.URL.Path == "/api/oauth2/token":
						if tokens.Add(1) > 1 && tc.slowToken {
							<-over
							return
						}
						fmt.Fprint(w, `{"access_token":"whcc_a","expires_in":3600}`)
					case r.Method == http.MethodPost:
						fmt.Fprint(w, `{"id":"e1","slug":"acme"}`)
					case r.Method == http.MethodDelete:
						w.WriteHeader(http.StatusNoContent)
					default:
						switch status := tc.answers[min(int(lists.Add(1)), len(tc.answers))-1]; status {
						case stall:
							<-over
						case 200:
							fmt.Fprint(w, `[]`)
						default:
							w.WriteHeader(int(status))
							fmt.Fprint(w, `{"error":"busy"}`)
						}
					}
				}))
				defer server.Close()
				defer close(over)
				options := []Option{WithAPIKey("unused"), WithBaseURL(server.URL), WithHTTPClient(server.Client()), WithTimeout(time.Second), WithLongPoll(false), WithAgentFile(filepath.Join(t.TempDir(), "agent.json"))}
				if tc.retries {
					options = append(options, WithRetry(RetryOptions{MaxAttempts: 2, Backoff: 5 * time.Millisecond}))
				}
				client, err := New(options...)
				if err != nil {
					t.Fatal(err)
				}
				client.tokens = client.newTokenSource(agentfile.Claimed, agentfile.Slot{RegistrationID: "reg_1", IdentityAssertion: "assertion"})
				const timeout, poll = 300 * time.Millisecond, 10 * time.Millisecond
				if helper {
					_, err = client.CaptureDuring(t.Context(), func(*Endpoint) error { return nil }, CaptureOptions{Timeout: timeout, PollInterval: poll})
				} else {
					_, err = client.Requests.WaitFor(t.Context(), "acme", WaitOptions{Timeout: timeout, PollInterval: poll})
				}
				if !errors.Is(err, ErrTimeout) || strings.Contains(err.Error(), "The last check failed") != tc.failed || strings.Contains(err.Error(), "busy") != tc.failed {
					t.Errorf("%v", err)
				}
			})
		}
	}
}

// net/http's errors name the whole address, whose query has the cursor.
func TestAFailedCheckLeavesTheQueryOut(t *testing.T) {
	var lists atomic.Int32
	cursor := strings.Repeat("c", 4000)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if lists.Add(1) > 1 {
			time.Sleep(120 * time.Millisecond) // past the end of the wait
			panic(http.ErrAbortHandler)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Wait-Cursor", cursor)
		fmt.Fprint(w, `[{"id":"r1","receivedAt":1}]`)
	}))
	defer server.Close()
	client, err := New(WithAPIKey("whcc_test"), WithBaseURL(server.URL))
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.Requests.WaitFor(t.Context(), "acme", WaitOptions{Timeout: 100 * time.Millisecond, PollInterval: time.Second,
		Match: func(*Request) bool { return false }})
	// net/http sends the second one again by itself.
	if lists.Load() < 2 || !strings.Contains(err.Error(), `Get "`+server.URL+`/api/endpoints/acme/requests": EOF`) || len(err.Error()) > 400 {
		t.Errorf("after %d lists: %v", lists.Load(), err)
	}
}

func TestNotFoundHintNamesTheResourceList(t *testing.T) {
	for path, want := range map[string]string{
		"/endpoints/acme":                 "Endpoints.List",
		"/endpoints/acme/destinations/d1": "Destinations.List",
		"/requests/r1/raw":                "Requests.List",
		"/billing/checkouts/c1":           "Billing.CreateCheckout",
		"/shares/s1":                      "Shares.List",
		"/tunnel-names/n1":                "Names.List",
	} {
		if got := notFoundHint(path); !strings.Contains(got, want) {
			t.Errorf("notFoundHint(%q) = %q, want it to name %s", path, got, want)
		}
	}
}

// Calls that start together on HTTP/2 wait for one connection, and net/http
// asks again for all but the first: they were never sent, however long that
// took.
func TestHeldCallsThatWaitForAConnectionAreNoRepeats(t *testing.T) {
	t.Parallel()
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Wait-Cursor", "n0")
		_, _ = w.Write([]byte("[]"))
	}))
	server.EnableHTTP2 = true
	server.StartTLS()
	defer server.Close()
	doer := server.Client()
	doer.Transport.(*http.Transport).DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		time.Sleep(repeatWithin + 300*time.Millisecond)
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}
	client, err := New(WithAPIKey("whcc_test"), WithBaseURL(server.URL), WithHTTPClient(doer))
	if err != nil {
		t.Fatal(err)
	}
	failed := make(chan error, 8)
	for range cap(failed) {
		go func() {
			hold := &waitHold{until: time.Now().Add(time.Minute), held: true, length: time.Second}
			_, err := client.Requests.list(t.Context(), "acme", ListOptions{}, hold)
			failed <- err
		}()
	}
	for range cap(failed) {
		if err := <-failed; err != nil {
			t.Error(err)
		}
	}
}
