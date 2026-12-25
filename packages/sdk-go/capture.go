package webhookscc

import (
	"context"
	"errors"
	"slices"
	"time"
)

const (
	cleanupTimeout      = 30 * time.Second
	captureListLimit    = 100
	defaultCaptureWait  = 30 * time.Second
	defaultCapturePoll  = 200 * time.Millisecond
	minCapturePollDelay = 10 * time.Millisecond
)

// deleteTemporary deletes a temporary endpoint, also when ctx is over. One
// that is already gone is no error.
func deleteTemporary(ctx context.Context, slug string, remove func(context.Context, string) error) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cleanupTimeout)
	defer cancel()
	if err := remove(ctx, slug); err != nil && !errors.Is(err, ErrNotFound) {
		return err
	}
	return nil
}

// WithTemporaryEndpoint creates an endpoint, calls fn with it, and deletes it
// when fn returns, however fn ends. In tests, whktest.Endpoint does the same
// with t.Cleanup. When creating endpoints is rate limited it waits as the
// API asks, up to DefaultRateLimitWait (see Endpoints.CreateWaiting).
func (c *Client) WithTemporaryEndpoint(ctx context.Context, opts CreateEndpointOptions, fn func(*Endpoint) error) (err error) {
	endpoint, err := c.Endpoints.CreateWaiting(ctx, opts, DefaultRateLimitWait)
	if err != nil {
		return err
	}
	defer func() {
		if deleteErr := deleteTemporary(ctx, endpoint.Slug, c.Endpoints.Delete); err == nil {
			err = deleteErr
		}
	}()
	return fn(endpoint)
}

// CaptureOptions control CaptureDuring. All are optional.
type CaptureOptions struct {
	// Name names the temporary endpoint.
	Name string
	// Count is how many requests to wait for (default 1).
	Count int
	// Timeout defaults to 30 seconds, PollInterval to 200 milliseconds.
	Timeout      time.Duration
	PollInterval time.Duration
	// Match keeps only matching requests. Can be called more than once for the
	// same request until it matches: again when a field that arrives late
	// changes (the signature check's result, the response sent, a live
	// tunnel's answer, an email's parsed fields). So only look at the request,
	// and never count or collect.
	Match Matcher
}

// CaptureDuring runs action with a temporary endpoint and returns the requests
// it sent there, oldest first, once opts.Count of them (matching opts.Match)
// have arrived. The endpoint is deleted afterwards.
//
//	requests, err := client.CaptureDuring(ctx, func(endpoint *webhookscc.Endpoint) error {
//		return notify(endpoint.URL)
//	}, webhookscc.CaptureOptions{})
func (c *Client) CaptureDuring(ctx context.Context, action func(*Endpoint) error, opts CaptureOptions) ([]Request, error) {
	timeout := durationOr(opts.Timeout, defaultCaptureWait)
	poll := max(minCapturePollDelay, durationOr(opts.PollInterval, defaultCapturePoll))
	wanted := max(1, opts.Count)
	limit := max(captureListLimit, wanted*5)
	var captured []Request
	err := c.WithTemporaryEndpoint(ctx, CreateEndpointOptions{Name: opts.Name}, func(endpoint *Endpoint) error {
		started := time.Now()
		seen, matchedCount := 0, 0
		if err := action(endpoint); err != nil {
			return err
		}
		holds, rest := true, poll
		// listHeld lists what the server may hold until something arrives (past
		// cursor, when given). It answers false when that failed because it was
		// held: the rest of the wait polls, after rest.
		listHeld := func(cursor string) (heldList, bool, error) {
			asked := time.Now()
			hold := &waitHold{length: max(0, timeout-asked.Sub(started)), cursor: cursor}
			var err error
			held := heldList{hold: hold}
			if !holds {
				held.requests, err = c.Requests.List(ctx, endpoint.Slug, ListOptions{Limit: limit})
			} else {
				held.requests, err = c.Requests.list(ctx, endpoint.Slug, ListOptions{Limit: limit}, hold)
			}
			held.took = time.Since(asked)
			if err == nil {
				return held, true, nil
			}
			retry, atOnce := afterHeldFailure(err)
			if !hold.sent || ctx.Err() != nil || !retry {
				return held, false, err
			}
			holds, rest = false, poll
			if atOnce {
				rest = 0
			}
			return held, false, nil
		}
		for time.Since(started) < timeout {
			// Held only while the endpoint has nothing: otherwise the newest
			// requests, at once.
			rest = poll
			listed, ok, err := listHeld("")
			if err != nil {
				return err
			}
			if ok {
				var matched []Request
				for i := range listed.requests {
					if opts.Match == nil || opts.Match(&listed.requests[i]) {
						matched = append(matched, listed.requests[i])
					}
				}
				slices.SortStableFunc(matched, byReceived)
				seen, matchedCount = len(listed.requests), len(matched)
				if len(matched) >= wanted {
					captured = matched[:wanted]
					return nil
				}
				// One that does not match may still (a signature verdict, a
				// parse), so all of them are listed again every poll interval.
				// Otherwise only a new one helps.
				if len(matched) == len(listed.requests) && listed.hold.next != "" {
					last, ok := listed, true
					if len(listed.requests) > 0 {
						last, ok, err = listHeld(listed.hold.next)
						if err != nil {
							return err
						}
					}
					if ok {
						rest = restBeforeNext(last.hold.next, len(last.requests), last.beyond(listed.requests), last.took, last.hold.length, poll)
					}
				}
			}
			if rest <= 0 {
				continue
			}
			if err := sleep(ctx, rest); err != nil {
				return err
			}
		}
		what := waiting{noun: "request", slug: endpoint.Slug, filtered: opts.Match != nil}
		return &TimeoutError{After: timeout, message: what.timeoutMessage(timeout, wanted, matchedCount, seen)}
	})
	return captured, err
}

// CaptureDuring is Client.CaptureDuring in the sandbox. Sandbox endpoints have
// no name, so opts.Name has no effect, and capture at most 25 requests.
// PollInterval is at least 500 milliseconds, since the sandbox limits reads.
func (s *Sandbox) CaptureDuring(ctx context.Context, action func(*Endpoint) error, opts CaptureOptions) (captured []Request, err error) {
	endpoint, err := s.Endpoints.Create(ctx)
	if err != nil {
		return nil, err
	}
	defer func() {
		if deleteErr := deleteTemporary(ctx, endpoint.Slug, s.Endpoints.Delete); err == nil {
			err = deleteErr
		}
	}()
	if err := action(&endpoint.Endpoint); err != nil {
		return nil, err
	}
	return s.Requests.WaitForAll(ctx, endpoint.Slug, opts.Count, WaitOptions{
		Timeout: opts.Timeout, PollInterval: max(opts.PollInterval, defaultWaitPoll), Match: opts.Match, Since: endpoint.CreatedAt,
	})
}

// CaptureEmailOptions control CaptureEmailDuring. All are optional.
type CaptureEmailOptions struct {
	// Query filters the emails and sets the timeout. With Query.Tag, the
	// address passed to the action carries the tag.
	Query EmailQuery
	// Count is how many emails to wait for (default 1).
	Count int
	// Name names the temporary endpoint.
	Name string
}

// CaptureEmailDuring runs action with a temporary endpoint's email address
// and returns the emails it sent there, oldest first. The endpoint is
// deleted afterwards.
//
//	emails, err := client.CaptureEmailDuring(ctx, func(address string, _ *webhookscc.Endpoint) error {
//		return signUp(address)
//	}, webhookscc.CaptureEmailOptions{Query: webhookscc.EmailQuery{Subject: "Confirm your email"}})
func (c *Client) CaptureEmailDuring(ctx context.Context, action func(address string, endpoint *Endpoint) error, opts CaptureEmailOptions) ([]Request, error) {
	var captured []Request
	err := c.WithTemporaryEndpoint(ctx, CreateEndpointOptions{Name: opts.Name}, func(endpoint *Endpoint) error {
		address, err := c.Emails.AddressOf(endpoint, opts.Query.Tag)
		if err != nil {
			return err
		}
		if err := action(address, endpoint); err != nil {
			return err
		}
		query := opts.Query
		// A new endpoint: everything it received counts, measured on the server's clock.
		query.Since = endpoint.CreatedAt
		captured, err = c.Emails.WaitForAll(ctx, endpoint.Slug, max(1, opts.Count), query)
		return err
	})
	return captured, err
}

// heldList is a list with the hold it was asked with and the time it took.
type heldList struct {
	requests []Request
	hold     *waitHold
	took     time.Duration
}

// beyond counts the requests that are not among known.
func (l heldList) beyond(known []Request) int {
	n := 0
	for _, request := range l.requests {
		if !slices.ContainsFunc(known, func(k Request) bool { return k.ID == request.ID }) {
			n++
		}
	}
	return n
}
