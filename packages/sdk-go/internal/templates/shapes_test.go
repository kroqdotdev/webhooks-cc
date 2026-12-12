package templates

import (
	"regexp"
	"strings"
	"testing"
	"time"

	"webhooks.cc/go/internal/jsonx"
)

// buildTemplate builds a template and parses its JSON body.
func buildTemplate(t *testing.T, provider, template string) (*Request, any) {
	t.Helper()
	secret := "test_secret"
	if provider == "adyen" {
		secret = adyenKey
	}
	built, err := Build("https://example.com/hooks", Params{Provider: provider, Secret: secret, Template: template, Timestamp: time.Unix(1767225600, 0)})
	if err != nil {
		t.Fatal(err)
	}
	body, err := jsonx.Parse(built.Body)
	if err != nil {
		t.Fatalf("body is not JSON: %v", err)
	}
	return built, body
}

// at reads a value by a dotted path of object keys and array indexes.
func at(t *testing.T, value any, path string) any {
	t.Helper()
	for _, key := range strings.Split(path, ".") {
		switch v := value.(type) {
		case jsonx.Object:
			next, ok := v.Get(key)
			if !ok {
				t.Fatalf("no %q in %s", key, path)
			}
			value = next
		case []any:
			index := 0
			for _, c := range key {
				index = index*10 + int(c-'0')
			}
			if index >= len(v) {
				t.Fatalf("no index %s in %s", key, path)
			}
			value = v[index]
		default:
			t.Fatalf("cannot read %q in %s", key, path)
		}
	}
	return value
}

func has(value any, key string) bool {
	object, _ := value.(jsonx.Object)
	_, ok := object.Get(key)
	return ok
}

func keys(value any) []string {
	object, _ := value.(jsonx.Object)
	out := make([]string, len(object))
	for i, member := range object {
		out[i] = member.Key
	}
	return out
}

func eq(t *testing.T, got, want any, what string) {
	t.Helper()
	if jsonx.String(got) != jsonx.String(want) {
		t.Errorf("%s = %v, want %v", what, got, want)
	}
}

func TestLinearTemplateEnvelope(t *testing.T) {
	built, body := buildTemplate(t, "linear", "issue.update")
	if got := built.Headers["content-type"]; got != "application/json; charset=utf-8" {
		t.Errorf("content-type = %q", got)
	}
	if built.Headers["user-agent"] != "Linear-Webhook" || built.Headers["linear-event"] != "Issue" || built.Headers["linear-delivery"] == "" {
		t.Errorf("headers = %v", built.Headers)
	}
	want := []string{"action", "actor", "createdAt", "type", "url", "organizationId", "webhookTimestamp", "webhookId", "data", "updatedFrom"}
	if got := keys(body); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("keys = %v", got)
	}
	ts, ok := at(t, body, "webhookTimestamp").(float64)
	if !ok || built.Headers["linear-timestamp"] != jsonx.String(ts) {
		t.Errorf("webhookTimestamp %v, header %q", at(t, body, "webhookTimestamp"), built.Headers["linear-timestamp"])
	}
	eq(t, at(t, body, "actor.type"), "user", "actor.type")
	comment, _ := buildTemplate(t, "linear", "comment.create")
	if comment.Headers["linear-event"] != "Comment" {
		t.Errorf("comment linear-event = %q", comment.Headers["linear-event"])
	}
}

func TestClerkTemplates(t *testing.T) {
	_, body := buildTemplate(t, "clerk", "user.created")
	if got := strings.Join(keys(body), ","); got != "data,event_attributes,instance_id,object,timestamp,type" {
		t.Errorf("envelope keys = %s", got)
	}
	eq(t, at(t, body, "event_attributes.http_request.client_ip"), "192.0.2.1", "client_ip")
	eq(t, at(t, body, "data.primary_email_address_id"), at(t, body, "data.email_addresses.0.id"), "primary email")
	_, org := buildTemplate(t, "clerk", "organization.created")
	eq(t, at(t, org, "type"), "organization.created", "type")
	eq(t, at(t, org, "data.slug"), "acme-inc", "slug")
}

func TestDiscordTemplates(t *testing.T) {
	snow := regexp.MustCompile(`^1[0-9]{18}$`)
	_, body := buildTemplate(t, "discord", "interaction_create")
	for _, path := range []string{"id", "application_id", "guild_id", "channel_id", "member.user.id"} {
		if s, _ := at(t, body, path).(string); !snow.MatchString(s) {
			t.Errorf("%s = %v, want a snowflake", path, at(t, body, path))
		}
	}
	eq(t, at(t, body, "authorizing_integration_owners.0"), at(t, body, "guild_id"), "integration owner")
	eq(t, at(t, body, "member.joined_at"), "2026-01-01T00:00:00.000Z", "joined_at")
	_, component := buildTemplate(t, "discord", "message_component")
	eq(t, at(t, component, "message.author.bot"), true, "message author bot")
	built, event := buildTemplate(t, "discord", "application_authorized")
	if built.Headers["x-signature-ed25519"] != "" {
		t.Error("discord templates must stay unsigned")
	}
	eq(t, at(t, event, "type"), 1, "type")
	eq(t, at(t, event, "event.type"), "APPLICATION_AUTHORIZED", "event.type")
	eq(t, at(t, event, "event.data.guild.owner_id"), at(t, event, "event.data.user.id"), "owner_id")
	_, ping := buildTemplate(t, "discord", "ping")
	if !has(ping, "token") {
		t.Error("ping has no token")
	}
}

func TestVercelTemplates(t *testing.T) {
	_, body := buildTemplate(t, "vercel", "deployment.created")
	eq(t, at(t, body, "region"), "iad1", "region")
	payload := at(t, body, "payload")
	for _, key := range []string{"readyState", "errorMessage"} {
		if has(payload, key) || has(at(t, payload, "deployment"), key) {
			t.Errorf("payload has %s", key)
		}
	}
	if has(at(t, payload, "team"), "name") || has(at(t, payload, "project"), "name") {
		t.Error("team or project carries a name")
	}
	eq(t, at(t, payload, "alias.0"), "acme-web.vercel.app", "alias")
	id, _ := at(t, payload, "deployment.id").(string)
	eq(t, at(t, payload, "links.deployment"), "https://vercel.com/acme/acme-web/"+strings.TrimPrefix(id, "dpl_"), "links.deployment")
	_, failed := buildTemplate(t, "vercel", "deployment.error")
	if has(at(t, failed, "payload"), "alias") {
		t.Error("deployment.error has an alias")
	}
}

func TestGitLabTemplates(t *testing.T) {
	built, push := buildTemplate(t, "gitlab", "push")
	for name, want := range map[string]string{
		"x-gitlab-event":    "Push Hook",
		"x-gitlab-instance": "https://gitlab.com",
		"user-agent":        "GitLab/19.6.0",
	} {
		if built.Headers[name] != want {
			t.Errorf("%s = %q, want %q", name, built.Headers[name], want)
		}
	}
	if built.Headers["x-gitlab-webhook-uuid"] == "" || built.Headers["x-gitlab-event-uuid"] == "" {
		t.Error("missing GitLab uuid headers")
	}
	eq(t, at(t, push, "checkout_sha"), at(t, push, "after"), "checkout_sha")
	eq(t, at(t, push, "commits.0.id"), at(t, push, "after"), "commit id")
	eq(t, at(t, push, "project.path_with_namespace"), "webhooks-cc/demo-repo", "path_with_namespace")
	eq(t, at(t, push, "ref_protected"), true, "ref_protected")
	mrBuilt, mr := buildTemplate(t, "gitlab", "merge_request")
	if mrBuilt.Headers["x-gitlab-event"] != "Merge Request Hook" {
		t.Errorf("x-gitlab-event = %q", mrBuilt.Headers["x-gitlab-event"])
	}
	eq(t, at(t, mr, "labels"), list{}, "labels")
	eq(t, at(t, mr, "assignees.0"), at(t, mr, "user"), "assignees")
	eq(t, at(t, mr, "object_attributes.author_id"), at(t, mr, "user.id"), "author_id")
}

func TestTypeformTemplates(t *testing.T) {
	_, partial := buildTemplate(t, "typeform", "form_response_partial")
	eq(t, at(t, partial, "event_type"), "form_response_partial", "event_type")
	if has(at(t, partial, "form_response"), "ending") {
		t.Error("a partial response has an ending")
	}
	_, full := buildTemplate(t, "typeform", "form_response")
	response := at(t, full, "form_response")
	want := "form_id,token,response_url,calculated,variables,landed_at,submitted_at,hidden,definition,answers,ending"
	if got := strings.Join(keys(response), ","); got != want {
		t.Errorf("form_response keys = %s", got)
	}
	if token, _ := at(t, response, "token").(string); !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(token) {
		t.Errorf("token = %q", token)
	}
	_, payment := buildTemplate(t, "typeform", "payment")
	eq(t, at(t, payment, "event_type"), "form_response", "payment event_type")
}

func TestDocumentedShapes(t *testing.T) {
	_, slack := buildTemplate(t, "slack", "event_callback")
	if has(slack, "authed_users") {
		t.Error("slack has authed_users")
	}
	eq(t, at(t, slack, "authorizations.0.team_id"), at(t, slack, "team_id"), "authorizations team")
	eq(t, at(t, slack, "context_team_id"), at(t, slack, "team_id"), "context_team_id")

	_, paddle := buildTemplate(t, "paddle", "transaction.completed")
	if has(at(t, paddle, "data"), "total") {
		t.Error("paddle data has a top-level total")
	}
	eq(t, at(t, paddle, "data.details.totals.grand_total"), "4900", "grand_total")
	for _, key := range []string{"discount", "credit", "credit_to_balance", "balance", "grand_total_tax"} {
		eq(t, at(t, paddle, "data.details.totals."+key), "0", key)
	}
	eq(t, at(t, paddle, "data.items.0.quantity"), 1, "quantity")

	_, bounce := buildTemplate(t, "sendgrid", "bounce")
	if !has(at(t, bounce, "0"), "smtp-id") {
		t.Error("bounce has no smtp-id")
	}
	eq(t, at(t, bounce, "0.bounce_classification"), "Invalid Address", "bounce_classification")
	_, open := buildTemplate(t, "sendgrid", "open")
	eq(t, at(t, open, "0.sg_machine_open"), false, "sg_machine_open")

	sentryBuilt, sentry := buildTemplate(t, "sentry", "error.created")
	if sentryBuilt.Headers["sentry-hook-timestamp"] == "" || sentryBuilt.Headers["request-id"] == "" {
		t.Errorf("sentry headers = %v", sentryBuilt.Headers)
	}
	if _, ok := at(t, sentry, "data.error.project").(float64); !ok {
		t.Error("error.project is not a number")
	}
	eq(t, at(t, sentry, "actor.name"), "Sentry", "actor.name")

	bitbucketBuilt, bitbucket := buildTemplate(t, "bitbucket", "repo:push")
	if bitbucketBuilt.Headers["x-attempt-number"] != "1" || bitbucketBuilt.Headers["x-hook-uuid"] == "" {
		t.Errorf("bitbucket headers = %v", bitbucketBuilt.Headers)
	}
	eq(t, at(t, bitbucket, "push.changes.0.new.target.type"), "commit", "target type")
	eq(t, at(t, bitbucket, "push.changes.0.commits.0"), at(t, bitbucket, "push.changes.0.new.target"), "commits")

	_, docusign := buildTemplate(t, "docusign", "envelope-declined")
	eq(t, at(t, docusign, "data.envelopeSummary.status"), "declined", "envelope status")
	if has(at(t, docusign, "data"), "status") {
		t.Error("docusign data has a status")
	}

	_, order := buildTemplate(t, "paypal", "CHECKOUT.ORDER.APPROVED")
	eq(t, at(t, order, "resource_version"), "2.0", "resource_version")
	eq(t, at(t, order, "resource.status"), "APPROVED", "order status")
	if has(at(t, order, "resource"), "amount") {
		t.Error("an order has a top-level amount")
	}
	_, subscription := buildTemplate(t, "paypal", "BILLING.SUBSCRIPTION.CREATED")
	eq(t, at(t, subscription, "resource.status"), "APPROVAL_PENDING", "subscription status")

	_, item := buildTemplate(t, "plaid", "ITEM")
	eq(t, at(t, item, "error.error_code"), "ITEM_LOGIN_REQUIRED", "error_code")
	eq(t, at(t, item, "environment"), "sandbox", "environment")
	if id, _ := at(t, item, "item_id").(string); !regexp.MustCompile(`^[A-Za-z0-9]{37}$`).MatchString(id) {
		t.Errorf("item_id = %q", id)
	}
	_, transactions := buildTemplate(t, "plaid", "TRANSACTIONS")
	eq(t, at(t, transactions, "webhook_code"), "SYNC_UPDATES_AVAILABLE", "webhook_code")

	_, user := buildTemplate(t, "workos", "user.created")
	if id, _ := at(t, user, "context.client_id").(string); !strings.HasPrefix(id, "client_01") {
		t.Errorf("context.client_id = %q", id)
	}
	_, org := buildTemplate(t, "workos", "organization.created")
	if len(keys(at(t, org, "context"))) != 0 {
		t.Error("organization context is not empty")
	}
	eq(t, at(t, org, "data.stripe_customer_id"), nil, "stripe_customer_id")
}
