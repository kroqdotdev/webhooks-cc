package templates

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"
)

// buildSample builds a provider's sample payload directly, so these tests do
// not depend on the template lists in templates.go.
func buildSample(t *testing.T, provider, template, event string) (map[string]any, built) {
	t.Helper()
	if event == "" {
		event = template
	}
	out, err := buildPayload(payloadContext{
		provider: provider,
		template: template,
		event:    event,
		nowSec:   1767225600,
		nowISO:   "2026-01-01T00:00:00.000Z",
	})
	if err != nil {
		t.Fatal(err)
	}
	var decoded any
	if err := json.Unmarshal([]byte(out.body), &decoded); err != nil {
		t.Fatalf("%s/%s body is not JSON: %v", provider, template, err)
	}
	object, _ := decoded.(map[string]any)
	if object == nil {
		if items, ok := decoded.([]any); ok && len(items) > 0 {
			object, _ = items[0].(map[string]any)
		}
	}
	return object, out
}

func dig(value any, path ...string) any {
	for _, key := range path {
		object, ok := value.(map[string]any)
		if !ok {
			return nil
		}
		value = object[key]
	}
	return value
}

func TestStripePayloadShapes(t *testing.T) {
	for _, template := range []string{"payment_intent.succeeded", "checkout.session.completed", "invoice.paid"} {
		body, out := buildSample(t, "stripe", template, "")
		if out.contentType != "application/json; charset=utf-8" {
			t.Errorf("%s content-type = %q", template, out.contentType)
		}
		if body["api_version"] != "2026-11-18.endive" {
			t.Errorf("%s api_version = %v", template, body["api_version"])
		}
	}
	body, _ := buildSample(t, "stripe", "invoice.paid", "")
	invoice := dig(body, "data", "object").(map[string]any)
	if _, ok := invoice["paid"]; ok {
		t.Error("invoice still has paid")
	}
	if invoice["status"] != "paid" || invoice["amount_paid"] != float64(2000) {
		t.Errorf("invoice = %v", invoice)
	}
	if dig(invoice, "parent", "type") != "subscription_details" ||
		!strings.HasPrefix(dig(invoice, "parent", "subscription_details", "subscription").(string), "sub_") {
		t.Errorf("invoice parent = %v", invoice["parent"])
	}
	thin, out := buildSample(t, "stripe", "v1.billing.meter.error_report_triggered", "")
	if out.contentType != "application/json; charset=utf-8" {
		t.Errorf("thin content-type = %q", out.contentType)
	}
	if thin["object"] != "v2.core.event" || thin["type"] != "v1.billing.meter.error_report_triggered" ||
		thin["created"] != "2026-01-01T00:00:00.000Z" || dig(thin, "related_object", "type") != "billing.meter" {
		t.Errorf("thin event = %v", thin)
	}
	if id, _ := dig(thin, "related_object", "id").(string); !strings.HasPrefix(id, "mtr_test_") ||
		dig(thin, "related_object", "url") != "/v1/billing/meters/"+id {
		t.Errorf("thin related_object = %v", thin["related_object"])
	}
	if _, ok := thin["context"]; !ok || thin["context"] != nil || thin["reason"] != nil {
		t.Errorf("thin event reason/context = %v / %v", thin["reason"], thin["context"])
	}
}

func TestGitHubHookHeaders(t *testing.T) {
	body, out := buildSample(t, "github", "ping", "")
	hookID := out.headers["x-github-hook-id"]
	if hookID == "" || jsonNumber(body["hook_id"]) != hookID || jsonNumber(dig(body, "hook", "id")) != hookID {
		t.Errorf("hook id header %q, body %v / %v", hookID, body["hook_id"], dig(body, "hook", "id"))
	}
	if out.headers["x-github-hook-installation-target-type"] != "repository" {
		t.Errorf("target type = %q", out.headers["x-github-hook-installation-target-type"])
	}
	if out.headers["x-github-hook-installation-target-id"] != jsonNumber(dig(body, "repository", "id")) {
		t.Errorf("target id = %q", out.headers["x-github-hook-installation-target-id"])
	}
	if out.headers["user-agent"] != "GitHub-Hookshot/8f03f6d" {
		t.Errorf("user-agent = %q", out.headers["user-agent"])
	}
}

func jsonNumber(value any) string {
	number, ok := value.(float64)
	if !ok {
		return ""
	}
	return strconv.FormatFloat(number, 'f', -1, 64)
}

func TestSquareDataIDIsTheAffectedObjectsID(t *testing.T) {
	for _, template := range []string{"payment.created", "payment.updated", "refund.created"} {
		body, _ := buildSample(t, "square", template, "")
		kind, _ := dig(body, "data", "type").(string)
		id, _ := dig(body, "data", "id").(string)
		if id == "" || id != dig(body, "data", "object", kind, "id") {
			t.Errorf("%s data.id = %q, object id = %v", template, id, dig(body, "data", "object", kind, "id"))
		}
	}
}

func TestHeaderOnlyChanges(t *testing.T) {
	_, out := buildSample(t, "shopify", "orders/create", "")
	if out.headers["x-shopify-api-version"] != "2026-10" {
		t.Errorf("shopify api version = %q", out.headers["x-shopify-api-version"])
	}
	_, out = buildSample(t, "square", "payment.created", "")
	if out.headers["square-environment"] != "Sandbox" || out.headers["square-initial-delivery-timestamp"] != "2026-01-01T00:00:00.000Z" {
		t.Errorf("square headers = %v", out.headers)
	}
	_, out = buildSample(t, "lemonsqueezy", "order_created", "")
	if out.headers["x-event-name"] != "order_created" {
		t.Errorf("lemonsqueezy x-event-name = %q", out.headers["x-event-name"])
	}
	_, out = buildSample(t, "cal", "BOOKING_CREATED", "")
	if out.headers["x-cal-webhook-version"] != "2021-10-20" {
		t.Errorf("cal version = %q", out.headers["x-cal-webhook-version"])
	}
	_, out = buildSample(t, "razorpay", "payment.captured", "")
	if !strings.HasPrefix(out.headers["x-razorpay-event-id"], "evt_") {
		t.Errorf("razorpay event id = %q", out.headers["x-razorpay-event-id"])
	}
}

func TestMetaPayloadShapes(t *testing.T) {
	body, _ := buildSample(t, "meta", "whatsapp.messages", "")
	value := dig(body["entry"].([]any)[0], "changes").([]any)[0].(map[string]any)["value"]
	contact := dig(value, "contacts").([]any)[0].(map[string]any)
	message := dig(value, "messages").([]any)[0].(map[string]any)
	if contact["wa_id"] != "15551234567" || !strings.HasPrefix(contact["user_id"].(string), "US.") || message["from_user_id"] != contact["user_id"] {
		t.Errorf("whatsapp contact %v, message %v", contact, message)
	}
	body, _ = buildSample(t, "meta", "instagram.comments", "")
	value = dig(body["entry"].([]any)[0], "changes").([]any)[0].(map[string]any)["value"]
	if dig(value, "from", "username") != "acme_fan" || dig(value, "media", "media_product_type") != "FEED" {
		t.Errorf("instagram comment = %v", value)
	}
}

func TestLemonSqueezyPayloadShape(t *testing.T) {
	body, _ := buildSample(t, "lemonsqueezy", "subscription_created", "")
	if dig(body, "meta", "test_mode") != true || dig(body, "meta", "webhook_id") == nil {
		t.Errorf("meta = %v", body["meta"])
	}
	data := body["data"].(map[string]any)
	id := data["id"].(string)
	if dig(data, "attributes", "test_mode") != true || dig(data, "attributes", "store_id") == nil {
		t.Errorf("attributes = %v", data["attributes"])
	}
	want := "https://api.lemonsqueezy.com/v1/subscriptions/" + id + "/order"
	if dig(data, "relationships", "order", "links", "related") != want {
		t.Errorf("relationships = %v", data["relationships"])
	}
	if dig(data, "links", "self") != "https://api.lemonsqueezy.com/v1/subscriptions/"+id {
		t.Errorf("links = %v", data["links"])
	}
	order, _ := buildSample(t, "lemonsqueezy", "order_created", "")
	if dig(order, "data", "attributes", "order_number") == nil {
		t.Error("order has no order_number")
	}
}

func TestCoinbaseRazorpayCalShapes(t *testing.T) {
	body, _ := buildSample(t, "coinbase-commerce", "charge:confirmed", "")
	if body["attempt_number"] != float64(1) || dig(body, "event", "resource") != "event" || dig(body, "event", "data", "resource") != "charge" || dig(body, "event", "data", "id") == nil {
		t.Errorf("coinbase = %v", body)
	}
	failed, _ := buildSample(t, "razorpay", "payment.failed", "")
	payment := dig(failed, "payload", "payment", "entity").(map[string]any)
	if payment["status"] != "failed" || payment["error_code"] != "BAD_REQUEST_ERROR" || payment["captured"] != false || payment["error_reason"] != "card_declined" {
		t.Errorf("failed payment = %v", payment)
	}
	paid, _ := buildSample(t, "razorpay", "order.paid", "")
	contains, _ := json.Marshal(paid["contains"])
	if string(contains) != `["payment","order"]` || dig(paid, "payload", "order", "entity", "entity") != "order" {
		t.Errorf("order.paid = %v", paid)
	}
	cancelled, _ := buildSample(t, "cal", "BOOKING_CANCELLED", "")
	payload := cancelled["payload"].(map[string]any)
	if payload["status"] != "CANCELLED" || payload["iCalUID"] != payload["uid"].(string)+"@Cal.com" || payload["bookingId"] == nil {
		t.Errorf("cal payload = %v", payload)
	}
}

func TestIntercomItemFollowsTopic(t *testing.T) {
	contact, _ := buildSample(t, "intercom", "contact.user.created", "")
	if dig(contact, "data", "item", "type") != "contact" || dig(contact, "data", "item", "role") != "user" {
		t.Errorf("contact item = %v", dig(contact, "data", "item"))
	}
	conversation, _ := buildSample(t, "intercom", "conversation.user.created", "")
	if dig(conversation, "data", "item", "type") != "conversation" || conversation["delivery_attempts"] != float64(1) || !strings.HasPrefix(conversation["id"].(string), "notif_") {
		t.Errorf("conversation = %v", conversation)
	}
}

func TestHubSpotNotificationShape(t *testing.T) {
	change, _ := buildSample(t, "hubspot", "contact.propertyChange", "")
	if change["propertyName"] != "lifecyclestage" || change["propertyValue"] != "customer" || change["changeSource"] != "CRM" || change["appId"] == nil {
		t.Errorf("propertyChange = %v", change)
	}
	creation, _ := buildSample(t, "hubspot", "contact.creation", "")
	if _, ok := creation["propertyName"]; ok || creation["changeFlag"] != "NEW" {
		t.Errorf("creation = %v", creation)
	}
}

func TestMailgunPayloadShape(t *testing.T) {
	failed, _ := buildSample(t, "mailgun", "failed", "")
	data := failed["event-data"].(map[string]any)
	if data["severity"] != "permanent" || data["reason"] != "bounce" || data["log-level"] != "error" || dig(data, "delivery-status", "code") != float64(550) {
		t.Errorf("failed = %v", data)
	}
	timestamp := data["timestamp"].(float64)
	if timestamp == float64(int64(timestamp)) || timestamp < 1767225600 || timestamp >= 1767225601 {
		t.Errorf("timestamp = %v, want a float in the second", timestamp)
	}
	for _, key := range []string{"envelope", "flags", "recipient-domain", "tags", "user-variables"} {
		if _, ok := data[key]; !ok {
			t.Errorf("event-data has no %s", key)
		}
	}
}

func TestCalendlyPayloadShape(t *testing.T) {
	canceled, _ := buildSample(t, "calendly", "invitee.canceled", "")
	if canceled["created_by"] == nil {
		t.Error("no created_by")
	}
	invitee := canceled["payload"].(map[string]any)
	if invitee["status"] != "canceled" || dig(invitee, "cancellation", "canceler_type") != "invitee" || invitee["uri"] == nil {
		t.Errorf("canceled invitee = %v", invitee)
	}
	created, _ := buildSample(t, "calendly", "invitee.created", "")
	if _, ok := created["payload"].(map[string]any)["cancellation"]; ok {
		t.Error("a created invitee has a cancellation")
	}
	routing, _ := buildSample(t, "calendly", "routing_form_submission.created", "")
	if dig(routing, "payload", "submitter_type") != "Invitee" || dig(routing, "payload", "result", "type") != "event_type" {
		t.Errorf("routing = %v", routing["payload"])
	}
}

func TestMuxPayloadShape(t *testing.T) {
	for _, template := range []string{"video.asset.created", "video.asset.ready", "video.upload.asset_created"} {
		body, _ := buildSample(t, "mux", template, "")
		if dig(body, "data", "id") != dig(body, "object", "id") || dig(body, "environment", "name") != "Production" {
			t.Errorf("%s = %v", template, body)
		}
	}
	upload, _ := buildSample(t, "mux", "video.upload.asset_created", "")
	if dig(upload, "object", "type") != "upload" || dig(upload, "data", "asset_id") == nil {
		t.Errorf("upload = %v", upload)
	}
	ready, _ := buildSample(t, "mux", "video.asset.ready", "")
	if dig(ready, "data", "duration") != 23.84 {
		t.Errorf("ready = %v", ready["data"])
	}
}
