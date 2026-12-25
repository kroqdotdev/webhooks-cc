// Package whktest has test helpers for the webhooks.cc SDK.
//
//	func TestSendsAReceiptWebhook(t *testing.T) {
//		client := whktest.Client(t) // skips the test when WHK_API_KEY is not set
//		endpoint := whktest.Endpoint(t, client)
//
//		placeOrder(endpoint.URL)
//
//		request, err := client.Requests.WaitFor(t.Context(), endpoint.Slug, webhookscc.WaitOptions{})
//		if err != nil {
//			t.Fatal(err)
//		}
//		if request.Method != "POST" {
//			t.Errorf("method = %s", request.Method)
//		}
//	}
package whktest

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	webhookscc "webhooks.cc/go"
)

const (
	cleanupTimeout   = 30 * time.Second
	maxNameLength    = 100
	requireAPIKeyEnv = "WHK_REQUIRE_API_KEY" // the Python SDK's fixtures read it too
)

// Client returns a client configured from the environment (WHK_API_KEY,
// WHK_BASE_URL, WHK_WEBHOOK_URL) and opts. It skips the test when
// WHK_API_KEY is not set and no WithAPIKey option is given, or fails it when
// WHK_REQUIRE_API_KEY is set (to anything), so that a CI run without the
// secret cannot pass.
func Client(t testing.TB, opts ...webhookscc.Option) *webhookscc.Client {
	t.Helper()
	// An API key only: a test suite never acts through an agent connection
	// saved on the machine running it.
	client, err := webhookscc.New(append([]webhookscc.Option{webhookscc.WithAgentFile("")}, opts...)...)
	if errors.Is(err, webhookscc.ErrMissingAPIKey) {
		const create = "create a key at https://webhooks.cc/account/api-keys and set it (in CI, from a secret)."
		if os.Getenv(requireAPIKeyEnv) != "" {
			t.Fatalf("%s is not set, and %s requires it: %s", webhookscc.APIKeyEnv, requireAPIKeyEnv, create)
		}
		t.Skipf("%s is not set: %s Set %s=1 to fail instead of skipping.", webhookscc.APIKeyEnv, create, requireAPIKeyEnv)
	}
	if err != nil {
		t.Fatal(err)
	}
	return client
}

// Endpoint creates an endpoint named after the test and deletes it when the
// test ends. Pass options to configure it; an empty Name is replaced by the
// test's name.
//
// The API allows 30 new endpoints per account in 10 minutes by default.
// When that is used up, Endpoint waits as the API's Retry-After asks, for up
// to a minute in all (webhookscc.DefaultRateLimitWait), and otherwise fails
// the test with one line saying so. A suite with more tests than that can
// share one endpoint: create it in TestMain with Client.WithTemporaryEndpoint
// and tell tests apart by what they send (a Match) or by Since.
func Endpoint(t testing.TB, client *webhookscc.Client, opts ...webhookscc.CreateEndpointOptions) *webhookscc.Endpoint {
	t.Helper()
	var options webhookscc.CreateEndpointOptions
	if len(opts) > 0 {
		options = opts[0]
	}
	if options.Name == "" {
		options.Name = t.Name()
		// Endpoint names are at most 100 characters; subtest names can be longer.
		if runes := []rune(options.Name); len(runes) > maxNameLength {
			options.Name = string(runes[:maxNameLength])
		}
	}
	endpoint, err := client.Endpoints.CreateWaiting(context.Background(), options, webhookscc.DefaultRateLimitWait)
	if err != nil {
		t.Fatalf("creating a webhooks.cc endpoint: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), cleanupTimeout)
		defer cancel()
		if err := client.Endpoints.Delete(ctx, endpoint.Slug); err != nil && !errors.Is(err, webhookscc.ErrNotFound) {
			t.Errorf("deleting webhooks.cc endpoint %s: %v", endpoint.Slug, err)
		}
	})
	return endpoint
}
