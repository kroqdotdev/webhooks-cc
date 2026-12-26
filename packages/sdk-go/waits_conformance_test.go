package webhookscc

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"sort"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"webhooks.cc/go/internal/conformance"
)

type waitVector struct {
	Name string `json:"name"`
	Op   string `json:"op"`

	ClientTimeoutMs int64   `json:"clientTimeoutMs"`
	Cursor          *string `json:"cursor"`
	Given           int     `json:"given"`
	Fresh           int     `json:"fresh"`
	TookMs          int64   `json:"tookMs"`
	HoldMs          int64   `json:"holdMs"`
	KnownMs         int64   `json:"knownMs"`

	Via      string `json:"via"`
	Server   string `json:"server"`
	Status   int    `json:"status"`
	CutMs    *int64 `json:"cutMs"`
	Refusals int64  `json:"refusals"`
	Fits     int    `json:"fits"`
	DelayMs  int64  `json:"delayMs"`
	Retry    *struct {
		MaxAttempts int   `json:"maxAttempts"`
		BackoffMs   int64 `json:"backoffMs"`
	} `json:"retry"`
	Count     int   `json:"count"`
	TimeoutMs int64 `json:"timeoutMs"`
	PollMs    int64 `json:"pollMs"`
	Match     *struct {
		Path, JSONType, Has string
	} `json:"match"`
	Captures []struct {
		ID   string  `json:"id"`
		AtMs int64   `json:"atMs"`
		Path string  `json:"path"`
		Body *string `json:"body"`
		Kind string  `json:"kind"`
		Late *struct {
			AtMs int64          `json:"atMs"`
			Set  map[string]any `json:"set"`
		} `json:"late"`
	} `json:"captures"`

	Expected   waitOutcome `json:"expected"`
	ExpectedIn struct {
		Go *waitOutcome `json:"go"`
	} `json:"expectedIn"`
}

type waitOutcome struct {
	HoldMs int64  `json:"holdMs"`
	RestMs int64  `json:"restMs"`
	InMs   *int64 `json:"inMs"`

	IDs      []string `json:"ids"`
	TimesOut bool     `json:"timesOut"`
	Status   int      `json:"status"`
	MaxCalls int64    `json:"maxCalls"`
	MaxLists int64    `json:"maxLists"`
	MaxHeld  int64    `json:"maxHeld"`
	MaxMs    int64    `json:"maxMs"`
}

// How waits ask a server that can hold a call open, one rule at a time and as
// whole waits against a small server. The file's description says how that
// server behaves.
func TestWaitVectors(t *testing.T) {
	t.Parallel()
	var file struct {
		Version int          `json:"version"`
		Vectors []waitVector `json:"vectors"`
	}
	conformance.Load(t, "waits.json", &file)
	if file.Version != 1 {
		t.Fatalf("waits.json version %d; this test reads version 1", file.Version)
	}
	ms := func(n int64) time.Duration { return time.Duration(n) * time.Millisecond }
	for _, vector := range file.Vectors {
		t.Run(vector.Name, func(t *testing.T) {
			switch vector.Op {
			case "hold":
				if got := holdWithin(ms(vector.ClientTimeoutMs)); got != ms(vector.Expected.HoldMs) {
					t.Errorf("hold %s, want %d ms", got, vector.Expected.HoldMs)
				}
			case "pace":
				cursor := ""
				if vector.Cursor != nil {
					cursor = *vector.Cursor
				}
				if got := restBeforeNext(cursor, vector.Given, vector.Fresh, ms(vector.TookMs), ms(vector.HoldMs), ms(vector.PollMs)); got != ms(vector.Expected.RestMs) {
					t.Errorf("rests %s, want %d ms", got, vector.Expected.RestMs)
				}
			case "relook":
				in, more := relookIn(ms(vector.KnownMs), ms(vector.PollMs))
				if more != (vector.Expected.InMs != nil) || (more && in != ms(*vector.Expected.InMs)) {
					t.Errorf("looks again in %s, %t", in, more)
				}
			case "wait":
				t.Parallel()
				runWaitScenario(t, vector)
			default:
				t.Errorf("unknown op %q", vector.Op)
			}
		})
	}
}

func runWaitScenario(t *testing.T, scenario waitVector) {
	started := time.Now()
	var calls, lists, held atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPost:
			writeWaitJSON(w, 200, map[string]any{"id": "e1", "slug": "acme"})
		case http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
		default:
			if !r.URL.Query().Has("cursor") {
				lists.Add(1)
			}
			if r.URL.Query().Has("wait") {
				held.Add(1)
			}
			scenario.serve(w, r, started, calls.Add(1))
		}
	}))
	defer server.Close()
	// A client of its own: closing a test server ends idle connections of the
	// default one, which other scenarios may be about to use.
	options := []Option{WithAPIKey("whcc_test"), WithBaseURL(server.URL), WithWebhookURL(server.URL), WithHTTPClient(server.Client())}
	if scenario.ClientTimeoutMs > 0 {
		options = append(options, WithTimeout(time.Duration(scenario.ClientTimeoutMs)*time.Millisecond))
	}
	if retry := scenario.Retry; retry != nil {
		options = append(options, WithRetry(RetryOptions{MaxAttempts: retry.MaxAttempts, Backoff: time.Duration(retry.BackoffMs) * time.Millisecond}))
	}
	client, err := New(options...)
	if err != nil {
		t.Fatal(err)
	}

	timeout, poll := time.Duration(scenario.TimeoutMs)*time.Millisecond, time.Duration(scenario.PollMs)*time.Millisecond
	var match Matcher
	if spec := scenario.Match; spec != nil {
		match = func(r *Request) bool {
			var fields map[string]any
			switch {
			case spec.Path != "":
				return r.Path == spec.Path
			case spec.JSONType != "":
				return json.Unmarshal([]byte(r.Body), &fields) == nil && fields["type"] == spec.JSONType
			default:
				return json.Unmarshal(r.Raw, &fields) == nil && fields[spec.Has] != nil
			}
		}
	}
	ctx := context.Background()
	var requests []Request
	switch scenario.Via {
	case "capture":
		requests, err = client.CaptureDuring(ctx, func(*Endpoint) error { return nil },
			CaptureOptions{Count: scenario.Count, Timeout: timeout, PollInterval: poll, Match: match})
	case "emails":
		requests, err = client.Emails.WaitForAll(ctx, "acme", scenario.Count, EmailQuery{Timeout: timeout, PollInterval: poll, Match: match})
	default:
		requests, err = client.Requests.WaitForAll(ctx, "acme", scenario.Count, WaitOptions{Timeout: timeout, PollInterval: poll, Match: match})
	}
	took := time.Since(started)

	expected := scenario.Expected
	if scenario.ExpectedIn.Go != nil {
		expected = *scenario.ExpectedIn.Go
	}
	if expected.Status != 0 {
		var apiErr *Error
		if !errors.As(err, &apiErr) || apiErr.StatusCode != expected.Status {
			t.Errorf("err = %v, want status %d", err, expected.Status)
		}
	} else if expected.TimesOut {
		if !errors.Is(err, ErrTimeout) {
			t.Errorf("err = %v, want a timeout", err)
		}
		if took < timeout {
			t.Errorf("gave up after %s of %s", took, timeout)
		}
	} else if err != nil {
		t.Error(err)
	}
	var ids []string
	for _, request := range requests {
		ids = append(ids, request.ID)
	}
	if !slices.Equal(ids, expected.IDs) {
		t.Errorf("ids = %q, want %q", ids, expected.IDs)
	}
	if n := calls.Load(); expected.MaxCalls > 0 && n > expected.MaxCalls {
		t.Errorf("%d calls, want at most %d", n, expected.MaxCalls)
	}
	if n := lists.Load(); expected.MaxLists > 0 && n > expected.MaxLists {
		t.Errorf("%d calls without a cursor, want at most %d", n, expected.MaxLists)
	}
	if n := held.Load(); expected.MaxHeld > 0 && n > expected.MaxHeld {
		t.Errorf("%d calls with wait, want at most %d", n, expected.MaxHeld)
	}
	if expected.MaxMs > 0 && took.Milliseconds() > expected.MaxMs {
		t.Errorf("took %s, want at most %d ms", took, expected.MaxMs)
	}
}

func (scenario waitVector) serve(w http.ResponseWriter, r *http.Request, started time.Time, call int64) {
	query := r.URL.Query()
	holds := slices.Contains([]string{"holds", "strips", "refuses", "cuts", "drops", "stalls", "trickles", "limits"}, scenario.Server)
	var wait time.Duration
	cursor := ""
	if holds {
		seconds, _ := strconv.ParseFloat(query.Get("wait"), 64)
		wait = time.Duration(seconds * float64(time.Second))
		cursor = query.Get("cursor")
	}
	if scenario.Server == "denies" || (scenario.Server == "refuses" && wait > 0) {
		writeWaitJSON(w, cmp.Or(scenario.Status, http.StatusGatewayTimeout), map[string]any{"error": "refused"})
		return
	}
	if call <= scenario.Refusals {
		writeWaitJSON(w, http.StatusTooManyRequests, map[string]any{"error": "slow down"})
		return
	}
	time.Sleep(time.Duration(scenario.DelayMs) * time.Millisecond)
	limit, _ := strconv.Atoi(query.Get("limit"))
	if scenario.Fits > 0 && holds && query.Has("wait") {
		limit = min(limit, scenario.Fits)
	}
	since, _ := strconv.ParseInt(query.Get("since"), 10, 64)
	asked, until := time.Now(), time.Now().Add(wait)
	var listed []map[string]any
	covered := 0
	for {
		existing := scenario.existing(started)
		recent := slices.IndexFunc(existing, func(r map[string]any) bool { return r["receivedAt"].(int64) >= since })
		if recent < 0 {
			recent = len(existing)
		}
		if cursor != "" || (holds && query.Has("wait") && query.Has("since")) {
			if cursor != "" {
				recent, _ = strconv.Atoi(cursor[1:])
			}
			listed = existing[recent:min(len(existing), recent+min(100, limit))]
			covered = recent + len(listed)
		} else {
			listed = slices.Clone(existing[max(recent, len(existing)-limit):])
			slices.Reverse(listed)
			covered = len(existing)
		}
		if len(listed) > 0 || !time.Now().Before(until) || r.Context().Err() != nil {
			break
		}
		if scenario.CutMs != nil && time.Since(asked).Milliseconds() >= *scenario.CutMs {
			if scenario.Server == "drops" {
				panic(http.ErrAbortHandler) // closes the connection without an answer
			}
			writeWaitJSON(w, http.StatusGatewayTimeout, map[string]any{"error": "cut"})
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	switch scenario.Server {
	case "holds", "refuses", "cuts", "drops", "stalls", "trickles", "limits":
		w.Header().Set("X-Wait-Cursor", "n"+strconv.Itoa(covered))
	case "blank":
		w.Header().Set("X-Wait-Cursor", "")
	case "repeats":
		w.Header().Set("X-Wait-Cursor", "c")
	}
	if scenario.Server == "stalls" && query.Has("wait") && len(listed) > 0 {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("["))
		_ = http.NewResponseController(w).Flush()
		<-r.Context().Done()
		return
	}
	if scenario.Server == "trickles" && query.Has("wait") && len(listed) > 0 {
		body, _ := json.Marshal(listed)
		w.Header().Set("Content-Type", "application/json")
		for piece := range slices.Chunk(body, (len(body)+7)/8) {
			time.Sleep(250 * time.Millisecond)
			_, _ = w.Write(piece)
			_ = http.NewResponseController(w).Flush()
		}
		return
	}
	writeWaitJSON(w, 200, listed)
}

func (scenario waitVector) existing(started time.Time) []map[string]any {
	now := time.Since(started).Milliseconds()
	found := []map[string]any{}
	at := map[string]int64{}
	for place, capture := range scenario.Captures {
		if capture.AtMs > now {
			continue
		}
		at[capture.ID] = capture.AtMs
		request := map[string]any{
			"id": capture.ID, "endpointId": "e1", "method": "POST", "path": "/", "headers": map[string]string{}, "body": "{}",
			"queryParams": map[string]string{}, "ip": "203.0.113.7", "size": 2, "receivedAt": started.UnixMilli() + int64(place), "kind": "http",
		}
		if capture.Path != "" {
			request["path"] = capture.Path
		}
		if capture.Body != nil {
			request["body"] = *capture.Body
		}
		if capture.Kind == "email" {
			request["kind"], request["method"] = "email", "EMAIL"
			request["email"] = map[string]any{"to": []string{"a@example.com"}}
		}
		if capture.Late != nil && capture.Late.AtMs <= now {
			for name, value := range capture.Late.Set {
				request[name] = value
			}
		}
		found = append(found, request)
	}
	sort.SliceStable(found, func(a, b int) bool { return at[found[a]["id"].(string)] < at[found[b]["id"].(string)] })
	return found
}

func writeWaitJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
