package webhookscc

import (
	"errors"
	"fmt"
	"net/http"
	"time"
)

// Sentinel errors to test with errors.Is.
var (
	// ErrUnauthorized: the API key is missing or invalid (401).
	ErrUnauthorized = errors.New("webhooks.cc: unauthorized")
	// ErrNotFound: the endpoint, request or email does not exist (404).
	ErrNotFound = errors.New("webhooks.cc: not found")
	// ErrRateLimited: too many requests (429).
	ErrRateLimited = errors.New("webhooks.cc: rate limited")
	// ErrInvalidCursor: a search cursor the server did not issue for this
	// search (400). Start the search again without a cursor.
	ErrInvalidCursor = errors.New("webhooks.cc: invalid search cursor")
	// ErrTimeout: an API call, a wait or a stream ran out of time.
	ErrTimeout = errors.New("webhooks.cc: timed out")
	// ErrMissingAPIKey: New got no API key, WHK_API_KEY is not set, and no
	// agent is connected to an account.
	ErrMissingAPIKey = errors.New("webhooks.cc: missing API key: pass WithAPIKey or set WHK_API_KEY (get one at https://webhooks.cc/account/api-keys). Without an account, NewSandbox captures webhooks for 24 hours and Connect asks a human to connect this agent to theirs")
	// ErrNotConnected: Connected found no live connection to an account in
	// the agent credential file, or the human disconnected the agent.
	ErrNotConnected = errors.New("webhooks.cc: no agent is connected to an account: call Connect, or claim a sandbox with Sandbox.Claim")
)

// Error is an error response from the webhooks.cc API.
//
// errors.Is matches it against ErrUnauthorized, ErrNotFound and
// ErrRateLimited by status code, and against ErrInvalidCursor by the server's
// error code.
type Error struct {
	StatusCode int
	Message    string
	// RetryAfter is how long a 429 asked to wait, when the server said.
	RetryAfter time.Duration
	// RateLimit is set on a 429 that carried all the X-RateLimit headers.
	RateLimit *RateLimit
	// code is the "error" of a JSON error body when it is a code (lower case,
	// digits, underscores: "search_busy", "invalid_cursor"), never a sentence.
	code string
	// serverMessage is the server's own sentence on a 429, when it sent one.
	serverMessage string
}

// RateLimit is what a 429's X-RateLimit headers said.
type RateLimit struct {
	Limit     int
	Remaining int
	Reset     int64
}

func (e *Error) Error() string {
	if e.Message == "" {
		return fmt.Sprintf("webhooks.cc: HTTP %d", e.StatusCode)
	}
	return fmt.Sprintf("webhooks.cc: %s (HTTP %d)", e.Message, e.StatusCode)
}

// Is reports whether the error has the status code of target (for
// ErrInvalidCursor, the server's "invalid_cursor").
func (e *Error) Is(target error) bool {
	switch target {
	case ErrUnauthorized:
		return e.StatusCode == http.StatusUnauthorized
	case ErrNotFound:
		return e.StatusCode == http.StatusNotFound
	case ErrRateLimited:
		return e.StatusCode == http.StatusTooManyRequests
	case ErrInvalidCursor:
		return e.StatusCode == http.StatusBadRequest && e.code == "invalid_cursor"
	}
	return false
}

// TimeoutError is returned when an API call, a wait or a stream ran out of
// time. errors.Is(err, ErrTimeout) matches it.
//
// When the context you passed ends first, the SDK returns the context's error
// instead.
type TimeoutError struct {
	// After is the timeout that ran out.
	After   time.Duration
	message string
	// atDeadline: the time a call had to end by came before the client's own
	// timeout did. earlier is then why its try before failed, if there was one.
	atDeadline bool
	earlier    error
}

func (e *TimeoutError) Error() string {
	if e.message != "" {
		return "webhooks.cc: " + e.message
	}
	return fmt.Sprintf("webhooks.cc: timed out after %s", e.After)
}

// Is matches ErrTimeout.
func (e *TimeoutError) Is(target error) bool { return target == ErrTimeout }

// Timeout reports true, as net.Error does for timeouts.
func (e *TimeoutError) Timeout() bool { return true }

// SandboxError is a sandbox call the server refused. Code is the server's:
// sandbox_endpoint_limit (409) at 3 live endpoints, sandbox_full (503) when
// the shared sandbox is full, sandbox_closed (403) once the registration was
// claimed, revoked or expired, not_found (404). A 429 is an *Error instead,
// matching ErrRateLimited.
//
// It unwraps to an *Error with the same status, so errors.Is matches
// ErrNotFound and ErrUnauthorized as for any other call.
type SandboxError struct {
	StatusCode int
	Code       string
	Message    string
}

func (e *SandboxError) Error() string {
	return fmt.Sprintf("webhooks.cc: sandbox: %s: %s (HTTP %d)", e.Code, e.Message, e.StatusCode)
}

// Unwrap returns the refusal as an *Error.
func (e *SandboxError) Unwrap() error { return &Error{StatusCode: e.StatusCode, Message: e.Message} }

// agentTokenError: the token endpoint refused an agent's assertion. It
// matches ErrUnauthorized for a 4xx (ErrRateLimited for a 429), and unwraps
// to the *AgentAuthError, whose Code says why (invalid_grant: the
// registration expired, was revoked or was claimed).
type agentTokenError struct{ err *AgentAuthError }

func (e *agentTokenError) Error() string {
	return "webhooks.cc: could not get an access token for the agent: " + e.err.Error()
}

func (e *agentTokenError) Unwrap() error { return e.err }

func (e *agentTokenError) Is(target error) bool {
	switch target {
	case ErrUnauthorized:
		return e.err.Status >= 400 && e.err.Status < 500 && e.err.Status != http.StatusTooManyRequests
	case ErrRateLimited:
		return e.err.Status == http.StatusTooManyRequests
	}
	return false
}
