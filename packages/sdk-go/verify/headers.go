package verify

import "strings"

// Headers is a request's headers: http.Header, Map, or anything else with a
// Get method. Names match in any case.
type Headers interface {
	Get(name string) string
}

// Map adapts a map of header names to values, such as the headers of a
// captured request, to Headers. Get matches names in any case.
type Map map[string]string

// Get returns the value of the header name, matched in any case, or "".
func (m Map) Get(name string) string { return header(m, name) }

// header is lookupHeader for a caller that treats an empty header as missing.
func header(headers Headers, name string) string {
	value, _ := lookupHeader(headers, name)
	return value
}

// svixHeaders lets the svix-* headers Clerk and Resend send stand in for the
// webhook-* headers of Standard Webhooks.
type svixHeaders struct{ Headers }

func (h svixHeaders) Get(name string) string {
	if value := header(h.Headers, name); value != "" {
		return value
	}
	if rest, ok := strings.CutPrefix(strings.ToLower(name), "webhook-"); ok {
		return header(h.Headers, "svix-"+rest)
	}
	return ""
}
