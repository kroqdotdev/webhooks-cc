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
	// Match keeps only matching requests. It can be called any number of times
	// for the same request, also for one that matched: while some do not, all
	// of them are looked at again every PollInterval. So only look at the
	// request, and never count or collect.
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
		until := time.Now().Add(timeout)
		if err := action(endpoint); err != nil {
			return err
		}
		var requests, matched []Request
		// Set while everything listed matched: then only a new request helps,
		// and the server holds the call until one comes. One that did not match
		// may still (a signature verdict, a parse), so then all of them are
		// listed, and shown to Match, again every poll interval: with a plain
		// list, since a held call's answer may not have room for all.
		cursor := ""
		relist := false
		holds := true // once a held call failed, the rest of the wait polls
		plainOnce := false
		var lastErr error
		for time.Now().Before(until) {
			asked := time.Now()
			hold := &waitHold{until: until, held: holds && !plainOnce && !relist, length: until.Sub(asked), cursor: cursor}
			plainOnce = false
			rest := poll
			listed, err := c.Requests.list(ctx, endpoint.Slug, ListOptions{Limit: limit}, hold)
			lastErr = hold.whyChecksFail(err, lastErr)
			if err != nil {
				failure := holdingHadNoPart
				if hold.sent && ctx.Err() == nil {
					failure = afterHeldFailure(err)
				}
				cursor = ""
				switch failure {
				case holdingHadNoPart:
					// A call that ran past the end of the wait is the wait's
					// own timeout.
					if !hold.cut && (!errors.Is(err, ErrTimeout) || time.Now().Before(until)) {
						return err
					}
				case pollAtOnce:
					holds, rest = false, 0
				case pollAfterRest:
					holds = false
				case pollOnce:
					plainOnce = true
				}
			} else {
				fresh := slices.DeleteFunc(slices.Clone(listed), func(r Request) bool {
					return slices.ContainsFunc(requests, func(known Request) bool { return known.ID == r.ID })
				})
				looked := fresh
				if cursor == "" {
					requests, matched, looked = nil, nil, listed
				}
				requests = append(requests, looked...)
				for i := range looked {
					if opts.Match == nil || opts.Match(&looked[i]) {
						matched = append(matched, looked[i])
					}
				}
				slices.SortStableFunc(matched, byReceived)
				if len(matched) >= wanted {
					captured = matched[:wanted]
					return nil
				}
				relist = len(matched) < len(requests)
				cursor = ""
				if !relist {
					cursor = hold.next
				}
				rest = restBeforeNext(cursor, len(listed), len(fresh), time.Since(asked), hold.length, poll)
			}
			if rest = min(rest, time.Until(until)); rest <= 0 {
				continue
			}
			if err := sleep(ctx, rest); err != nil {
				return err
			}
		}
		what := waiting{noun: "request", slug: endpoint.Slug, filtered: opts.Match != nil}
		return &TimeoutError{After: timeout, message: what.timeoutMessage(timeout, wanted, len(matched), len(requests)) + failedCheckNote(lastErr)}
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
