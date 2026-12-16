package templates

import (
	"errors"
	"fmt"
	"strconv"
	"strings"

	"webhooks.cc/go/internal/jsonx"
	"webhooks.cc/go/internal/webtext"
)

// o builds an ordered object from alternating keys and values.
func o(pairs ...any) jsonx.Object {
	if len(pairs)%2 != 0 {
		panic("templates: o needs key and value pairs")
	}
	object := make(jsonx.Object, 0, len(pairs)/2)
	for i := 0; i < len(pairs); i += 2 {
		object = append(object, jsonx.Member{Key: pairs[i].(string), Value: pairs[i+1]})
	}
	return object
}

// with returns a copy of base with the pairs set, as {...base, key: value}.
func with(base jsonx.Object, pairs ...any) jsonx.Object {
	out := append(jsonx.Object{}, base...)
	for _, member := range o(pairs...) {
		out.Set(member.Key, member.Value)
	}
	return out
}

type list = []any

type payloadContext struct {
	provider string
	template string
	event    string
	nowSec   int64
	nowMS    int64
	nowISO   string
	body     override
}

type built struct {
	body         string
	contentType  string
	headers      map[string]string
	twilioParams [][2]string
}

func (c payloadContext) json(sample any, headers map[string]string) (built, error) {
	body, err := c.body.payload(sample)
	if err != nil {
		return built{}, err
	}
	if headers == nil {
		headers = map[string]string{}
	}
	return built{body: body, contentType: contentJSON, headers: headers}, nil
}

func userAgent(value string) map[string]string { return map[string]string{"user-agent": value} }

func buildPayload(c payloadContext) (built, error) {
	switch c.provider {
	case "stripe":
		out, err := c.json(stripePayload(c), userAgent("Stripe/1.0 (+https://stripe.com/docs/webhooks)"))
		out.contentType = contentJSONUTF8
		return out, err
	case "github":
		return githubPayload(c)
	case "shopify":
		return c.json(shopifyPayload(c), map[string]string{
			"x-shopify-shop-domain":  "demo-shop.myshopify.com",
			"x-shopify-api-version":  "2026-10",
			"x-shopify-webhook-id":   randomUUID(),
			"x-shopify-event-id":     randomUUID(),
			"x-shopify-triggered-at": c.nowISO,
		})
	case "meta":
		return c.json(metaPayload(c), userAgent("facebookplatform/1.0 (+http://www.facebook.com/platform)"))
	case "lemonsqueezy":
		return c.json(lemonSqueezyPayload(c), map[string]string{"user-agent": "Lemon Squeezy Webhooks", "x-event-name": c.event})
	case "coinbase-commerce":
		return c.json(coinbasePayload(c), userAgent("weipay-webhooks"))
	case "razorpay":
		return c.json(razorpayPayload(c), map[string]string{
			"user-agent":          "Razorpay-Webhook/1.0",
			"x-razorpay-event-id": "evt_" + randomHex(14),
		})
	case "cal":
		return c.json(calPayload(c), map[string]string{"user-agent": "Cal.com Webhook", "x-cal-webhook-version": "2021-10-20"})
	case "intercom":
		return c.json(intercomPayload(c), userAgent("Intercom-Webhook/1.1"))
	case "telegram":
		return c.json(telegramPayload(c), nil)
	case "square":
		return c.json(squarePayload(c), map[string]string{
			"user-agent":                        "Square-Webhooks/1.0",
			"square-environment":                "Sandbox",
			"square-initial-delivery-timestamp": c.nowISO,
		})
	case "hubspot":
		return c.json(hubspotPayload(c), userAgent("HubSpot-Webhooks/1.0"))
	case "mailgun":
		return c.json(mailgunPayload(c), userAgent("Mailgun-Webhooks/1.0"))
	case "calendly":
		return c.json(calendlyPayload(c), userAgent("Calendly-Webhooks/1.0"))
	case "mux":
		return c.json(muxPayload(c), userAgent("Mux-Webhooks/1.0"))
	case "resend":
		return c.json(resendPayload(c), userAgent("Svix-Webhooks/1.0"))
	case "workos":
		return c.json(workosPayload(c), nil)
	case "sentry":
		return c.json(sentryPayload(c), map[string]string{
			"user-agent":            "Sentry-Webhooks/1.0",
			"sentry-hook-timestamp": strconv.FormatInt(c.nowSec, 10),
			"request-id":            randomUUID(),
		})
	case "bitbucket":
		return c.json(bitbucketPayload(c), map[string]string{
			"user-agent":       "Bitbucket-Webhooks/2.0",
			"x-hook-uuid":      randomUUID(),
			"x-request-uuid":   randomUUID(),
			"x-attempt-number": "1",
		})
	case "docusign":
		return c.json(docusignPayload(c), userAgent("DocuSign Connect"))
	case "adyen":
		return c.json(adyenPayload(c), userAgent("Adyen-Webhooks/1.0"))
	case "paypal":
		return c.json(paypalPayload(c), userAgent("PayPal/AUHD-214.0-56782998"))
	case "slack":
		return slackPayload(c)
	case "paddle":
		return c.json(paddlePayload(c), userAgent("Paddle/1.0"))
	case "linear":
		return linearRequest(c)
	case "clerk":
		return c.json(clerkPayload(c), userAgent("Svix-Webhooks/1.0"))
	case "vercel":
		return c.json(vercelPayload(c), userAgent("Vercel/1.0"))
	case "gitlab":
		event := "Push Hook"
		if c.template == "merge_request" {
			event = "Merge Request Hook"
		}
		return c.json(gitlabPayload(c), map[string]string{
			"x-gitlab-event":        event,
			"x-gitlab-instance":     "https://gitlab.com",
			"x-gitlab-webhook-uuid": randomUUID(),
			"x-gitlab-event-uuid":   randomUUID(),
			"user-agent":            "GitLab/19.6.0",
		})
	case "typeform":
		return c.json(typeformPayload(c), userAgent("Typeform Webhooks"))
	case "twilio":
		return twilioPayload(c)
	}
	return built{}, fmt.Errorf("unsupported provider %q", c.provider)
}

func stripePayload(c payloadContext) any {
	paymentIntentID := randomToken("pi")
	// Snapshot events carry the endpoint's API version. Since Basil
	// (2025-03-31) an invoice has no paid flag: status says it is paid, and
	// its subscription sits under parent.
	envelope := func(object jsonx.Object) jsonx.Object {
		return o(
			"id", randomToken("evt"),
			"object", "event",
			"api_version", "2026-11-18.endive",
			"created", c.nowSec,
			"data", o("object", object),
			"livemode", false,
			"pending_webhooks", 1,
			"request", o("id", "req_"+randomHex(24), "idempotency_key", nil),
			"type", c.event,
		)
	}
	customerID := "cus_" + randomHex(14)
	subscriptionID := "sub_" + randomHex(14)
	switch c.template {
	case "payment_intent.succeeded":
		return envelope(o(
			"id", paymentIntentID,
			"object", "payment_intent",
			"amount", 2000,
			"amount_received", 2000,
			"currency", "usd",
			"status", "succeeded",
			"created", c.nowSec,
			"metadata", o("order_id", randomToken("order")),
		))
	case "checkout.session.completed":
		return envelope(o(
			"id", "cs_test_"+randomHex(24),
			"object", "checkout.session",
			"mode", "payment",
			"payment_status", "paid",
			"amount_total", 2000,
			"amount_subtotal", 2000,
			"currency", "usd",
			"customer", customerID,
			"payment_intent", paymentIntentID,
			"status", "complete",
			"success_url", "https://example.com/success",
			"cancel_url", "https://example.com/cancel",
			"created", c.nowSec,
		))
	case "invoice.paid":
		return envelope(o(
			"id", "in_"+randomHex(14),
			"object", "invoice",
			"account_country", "US",
			"account_name", "Acme Inc.",
			"amount_due", 2000,
			"amount_paid", 2000,
			"amount_remaining", 0,
			"billing_reason", "subscription_cycle",
			"collection_method", "charge_automatically",
			"currency", "usd",
			"customer", customerID,
			"number", "ACME-"+randomDigits(4),
			"parent", o(
				"type", "subscription_details",
				"quote_details", nil,
				"subscription_details", o("metadata", o(), "subscription", subscriptionID),
			),
			"status", "paid",
			"status_transitions", o(
				"finalized_at", c.nowSec,
				"marked_uncollectible_at", nil,
				"paid_at", c.nowSec,
				"voided_at", nil,
			),
			"subtotal", 2000,
			"total", 2000,
			"hosted_invoice_url", "https://invoice.stripe.com/demo",
			"period_start", c.nowSec-30*86400,
			"period_end", c.nowSec,
			"created", c.nowSec,
		))
	case "v1.billing.meter.error_report_triggered":
		// A thin event (event destinations, payload format "Thin"): only a
		// reference to the object that changed, which a handler fetches.
		meterID := "mtr_test_" + randomHex(24)
		return o(
			"id", "evt_test_"+randomHex(32),
			"object", "v2.core.event",
			"type", c.event,
			"created", c.nowISO,
			"livemode", false,
			"related_object", o(
				"id", meterID,
				"type", "billing.meter",
				"url", "/v1/billing/meters/"+meterID,
			),
			"reason", nil,
			"context", nil,
		)
	}
	return nil
}

func githubRepository() jsonx.Object {
	return o(
		"id", randomNumber(9),
		"name", "demo-repo",
		"full_name", "webhooks-cc/demo-repo",
		"private", false,
		"default_branch", "main",
		"html_url", "https://github.com/webhooks-cc/demo-repo",
	)
}

func githubSender() jsonx.Object {
	return o("login", "webhooks-cc-bot", "id", 987654, "type", "Bot")
}

func githubPayload(c payloadContext) (built, error) {
	repo := githubRepository()
	repoID, _ := repo.Get("id")
	hookID := randomNumber(9)
	return c.json(githubSample(c, repo, hookID), map[string]string{
		"user-agent":                             "GitHub-Hookshot/8f03f6d",
		"x-github-hook-id":                       strconv.FormatInt(hookID, 10),
		"x-github-hook-installation-target-type": "repository",
		"x-github-hook-installation-target-id":   jsonx.String(repoID),
	})
}

func githubSample(c payloadContext, repo jsonx.Object, hookID int64) any {
	before, after := randomHex(40), randomHex(40)
	fullName := "webhooks-cc/demo-repo"
	commit := func() jsonx.Object {
		return o(
			"id", after,
			"message", "Update webhook integration tests",
			"timestamp", c.nowISO,
			"url", "https://github.com/"+fullName+"/commit/"+after,
			"author", o("name", "webhooks-cc-bot", "email", "bot@webhooks.cc"),
			"committer", o("name", "webhooks-cc-bot", "email", "bot@webhooks.cc"),
			"added", list{},
			"removed", list{},
			"modified", list{"src/webhooks.ts"},
		)
	}
	switch c.template {
	case "push":
		return o(
			"ref", "refs/heads/main",
			"before", before,
			"after", after,
			"repository", repo,
			"pusher", o("name", "webhooks-cc-bot", "email", "bot@webhooks.cc"),
			"sender", githubSender(),
			"created", false,
			"deleted", false,
			"forced", false,
			"compare", "https://github.com/"+fullName+"/compare/"+before+"..."+after,
			"commits", list{commit()},
			"head_commit", commit(),
		)
	case "pull_request.opened":
		return o(
			"action", "opened",
			"number", 42,
			"pull_request", o(
				"id", randomNumber(9),
				"number", 42,
				"state", "open",
				"title", "Add webhook retry logic",
				"body", "This PR improves retry handling for inbound webhooks.",
				"created_at", c.nowISO,
				"updated_at", c.nowISO,
				"html_url", "https://github.com/"+fullName+"/pull/42",
				"user", o("login", "webhooks-cc-bot", "id", 987654, "type", "Bot"),
				"draft", false,
				"head", o(
					"label", "webhooks-cc:feature/webhook-retries",
					"ref", "feature/webhook-retries",
					"sha", randomHex(40),
					"repo", repo,
				),
				"base", o(
					"label", "webhooks-cc:main",
					"ref", "main",
					"sha", randomHex(40),
					"repo", repo,
				),
			),
			"repository", repo,
			"sender", githubSender(),
		)
	case "ping":
		return o(
			"zen", "Keep it logically awesome.",
			"hook_id", hookID,
			"hook", o(
				"type", "Repository",
				"id", hookID,
				"name", "web",
				"active", true,
				"events", list{"push", "pull_request"},
				"config", o(
					"content_type", "json",
					"insecure_ssl", "0",
					"url", "https://go.webhooks.cc/w/demo",
				),
			),
			"repository", repo,
			"sender", githubSender(),
		)
	}
	return nil
}

func shopifyPayload(c payloadContext) any {
	order := func(status, price, title, sku string) jsonx.Object {
		return o(
			"id", randomNumber(10),
			"admin_graphql_api_id", "gid://shopify/Order/"+randomDigits(10),
			"email", "customer@example.com",
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
			"currency", "USD",
			"financial_status", status,
			"fulfillment_status", nil,
			"total_price", price,
			"subtotal_price", price,
			"total_tax", "0.00",
			"line_items", list{o(
				"id", randomNumber(10),
				"admin_graphql_api_id", "gid://shopify/LineItem/"+randomDigits(10),
				"title", title,
				"quantity", 1,
				"sku", sku,
				"price", price,
			)},
		)
	}
	switch c.template {
	case "orders/create":
		return order("pending", "19.99", "Demo Item", "DEMO-001")
	case "orders/paid":
		return order("paid", "49.00", "Webhook Pro Plan", "WHK-PRO")
	case "products/update":
		return o(
			"id", randomNumber(10),
			"admin_graphql_api_id", "gid://shopify/Product/"+randomDigits(10),
			"title", "Webhook Tester Hoodie",
			"body_html", "<strong>Updated product details</strong>",
			"vendor", "webhooks.cc",
			"product_type", "Apparel",
			"handle", "webhook-tester-hoodie",
			"status", "active",
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
			"variants", list{o(
				"id", randomNumber(10),
				"product_id", randomNumber(10),
				"title", "Default Title",
				"price", "39.00",
				"sku", "WHK-HOODIE",
				"position", 1,
				"inventory_policy", "deny",
				"fulfillment_service", "manual",
				"inventory_management", "shopify",
			)},
		)
	case "app/uninstalled":
		return o(
			"id", randomNumber(10),
			"name", "Demo Shop",
			"email", "owner@example.com",
			"domain", "demo-shop.myshopify.com",
			"myshopify_domain", "demo-shop.myshopify.com",
			"country_name", "United States",
			"currency", "USD",
			"plan_name", "basic",
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
		)
	}
	return nil
}

func metaPayload(c payloadContext) any {
	// WhatsApp names a user by a business-scoped user id (BSUID) in user_id
	// and from_user_id; the phone number fields may be left out.
	bsuid := "US." + randomDigits(20)
	switch c.template {
	case "whatsapp.messages":
		return o(
			"object", "whatsapp_business_account",
			"entry", list{o(
				"id", randomDigits(15),
				"changes", list{o(
					"field", "messages",
					"value", o(
						"messaging_product", "whatsapp",
						"metadata", o(
							"display_phone_number", "15550100",
							"phone_number_id", randomDigits(15),
						),
						"contacts", list{o("profile", o("name", "Ada"), "wa_id", "15551234567", "user_id", bsuid)},
						"messages", list{o(
							"from", "15551234567",
							"from_user_id", bsuid,
							"id", "wamid."+randomHex(20),
							"timestamp", strconv.FormatInt(c.nowSec, 10),
							"type", "text",
							"text", o("body", "Hello from webhooks.cc"),
						)},
					),
				)},
			)},
		)
	case "page.messages":
		return o(
			"object", "page",
			"entry", list{o(
				"id", randomDigits(15),
				"time", c.nowSec,
				"messaging", list{o(
					"sender", o("id", randomDigits(15)),
					"recipient", o("id", randomDigits(15)),
					"timestamp", c.nowSec*1000,
					"message", o("mid", "m_"+randomHex(20), "text", "hi"),
				)},
			)},
		)
	case "instagram.comments":
		return o(
			"object", "instagram",
			"entry", list{o(
				"id", randomDigits(15),
				"time", c.nowSec,
				"changes", list{o(
					"field", "comments",
					"value", o(
						"from", o("id", randomDigits(17), "username", "acme_fan"),
						"media", o("id", randomDigits(17), "media_product_type", "FEED"),
						"id", randomDigits(17),
						"text", "nice!",
					),
				)},
			)},
		)
	}
	return nil
}

func lemonSqueezyPayload(c payloadContext) any {
	// A JSON:API resource: attributes, then relationships and links that point
	// back at the Lemon Squeezy API.
	const apiBase = "https://api.lemonsqueezy.com/v1"
	storeID := randomNumber(5)
	resource := func(kind string, attributes jsonx.Object, related ...string) jsonx.Object {
		id := randomDigits(6)
		attrs := o("store_id", storeID)
		for _, member := range attributes {
			attrs.Set(member.Key, member.Value)
		}
		attrs.Set("test_mode", true)
		relationships := jsonx.Object{}
		for _, name := range related {
			relationships.Set(name, o("links", o(
				"related", apiBase+"/"+kind+"/"+id+"/"+name,
				"self", apiBase+"/"+kind+"/"+id+"/relationships/"+name,
			)))
		}
		return o(
			"type", kind,
			"id", id,
			"attributes", attrs,
			"relationships", relationships,
			"links", o("self", apiBase+"/"+kind+"/"+id),
		)
	}
	orderNumber := randomNumber(5)
	var data jsonx.Object
	switch c.template {
	case "subscription_created":
		data = resource("subscriptions", o(
			"order_id", randomNumber(6),
			"status", "active",
			"product_name", "Pro Plan",
			"variant_name", "Monthly",
			"user_email", "customer@example.com",
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
		), "store", "customer", "order", "order-item", "product", "variant")
	case "subscription_payment_success":
		data = resource("subscription-invoices", o(
			"subscription_id", randomNumber(6),
			"status", "paid",
			"total", 1999,
			"currency", "USD",
			"billing_reason", "renewal",
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
		), "store", "subscription", "customer")
	default:
		data = resource("orders", o(
			"order_number", orderNumber,
			"status", "paid",
			"total", 1999,
			"currency", "USD",
			"user_email", "customer@example.com",
			"product_name", "Pro Plan",
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
		), "store", "customer", "order-items", "subscriptions", "license-keys")
	}
	return o(
		"meta", o(
			"test_mode", true,
			"event_name", c.event,
			"custom_data", o(),
			"webhook_id", randomUUID(),
		),
		"data", data,
	)
}

func coinbasePayload(c payloadContext) any {
	// The legacy Commerce (Charge API) envelope: delivery fields around an
	// event whose data is the charge.
	return o(
		"id", randomNumber(6),
		"scheduled_for", c.nowISO,
		"attempt_number", 1,
		"event", o(
			"id", randomUUID(),
			"resource", "event",
			"type", c.event,
			"api_version", "2018-03-22",
			"created_at", c.nowISO,
			"data", o(
				"id", randomUUID(),
				"resource", "charge",
				"code", strings.ToUpper(randomHex(8)),
				"name", "Order",
				"description", "webhooks.cc test charge",
				"hosted_url", "https://commerce.coinbase.com/charges/ACME",
				"created_at", c.nowISO,
				"expires_at", c.nowISO,
				"pricing_type", "fixed_price",
				"pricing", o("local", o("amount", "19.99", "currency", "USD")),
				"metadata", o(),
				"timeline", list{o("time", c.nowISO, "status", "NEW")},
			),
		),
	)
}

func razorpayPayload(c payloadContext) any {
	orderID := "order_" + randomHex(14)
	failed := c.template == "payment.failed"
	// ifFailed picks the failure value or the success one.
	ifFailed := func(onFailure, onSuccess any) any {
		if failed {
			return onFailure
		}
		return onSuccess
	}
	paymentEntity := o(
		"id", "pay_"+randomHex(14),
		"entity", "payment",
		"amount", 5000,
		"currency", "INR",
		"status", ifFailed("failed", "captured"),
		"order_id", orderID,
		"invoice_id", nil,
		"international", false,
		"method", "card",
		"amount_refunded", 0,
		"refund_status", nil,
		"captured", !failed,
		"description", "Acme order",
		"email", "customer@example.com",
		"contact", "+919876543210",
		"notes", list{},
		"fee", ifFailed(nil, 118),
		"tax", ifFailed(nil, 18),
		"error_code", ifFailed("BAD_REQUEST_ERROR", nil),
		"error_description", ifFailed("Your payment could not be completed as the card was declined.", nil),
		"error_source", ifFailed("customer", nil),
		"error_step", ifFailed("payment_authorization", nil),
		"error_reason", ifFailed("card_declined", nil),
		"created_at", c.nowSec,
	)
	contains := list{"payment"}
	payload := o("payment", o("entity", paymentEntity))
	if c.template == "order.paid" {
		contains = list{"payment", "order"}
		payload.Set("order", o("entity", o(
			"id", orderID,
			"entity", "order",
			"amount", 5000,
			"amount_paid", 5000,
			"amount_due", 0,
			"currency", "INR",
			"receipt", "receipt_"+randomDigits(4),
			"offer_id", nil,
			"status", "paid",
			"attempts", 1,
			"notes", list{},
			"created_at", c.nowSec,
		)))
	}
	return o(
		"entity", "event",
		"account_id", "acc_"+randomHex(14),
		"event", c.event,
		"contains", contains,
		"payload", payload,
		"created_at", c.nowSec,
	)
}

func calPayload(c payloadContext) any {
	status := "ACCEPTED"
	if c.template == "BOOKING_CANCELLED" {
		status = "CANCELLED"
	}
	uid := randomHex(16)
	return o(
		"triggerEvent", c.event,
		"createdAt", c.nowISO,
		"payload", o(
			"bookingId", randomNumber(6),
			"eventTypeId", randomNumber(6),
			"type", "30min",
			"title", "30min between Ada and webhooks.cc",
			"startTime", c.nowISO,
			"endTime", c.nowISO,
			"organizer", o("email", "ada@example.com", "name", "Ada", "timeZone", "UTC"),
			"attendees", list{o("email", "guest@example.com", "name", "Guest", "timeZone", "UTC")},
			"responses", o(
				"name", o("label", "your_name", "value", "Guest"),
				"email", o("label", "email_address", "value", "guest@example.com"),
			),
			"location", "integrations:daily",
			"metadata", o(),
			"status", status,
			"uid", uid,
			"iCalUID", uid+"@Cal.com",
		),
	)
}

func intercomPayload(c payloadContext) any {
	// The notified object follows the topic: a conversation for conversation.*
	// topics, a contact with role "user" for contact.user.* topics.
	var item jsonx.Object
	if strings.HasPrefix(c.event, "contact.") {
		item = o(
			"type", "contact",
			"id", randomHex(24),
			"workspace_id", randomHex(8),
			"external_id", nil,
			"role", "user",
			"email", "ada@example.com",
			"name", "Ada",
			"created_at", c.nowSec,
			"updated_at", c.nowSec,
		)
	} else {
		item = o(
			"type", "conversation",
			"id", randomDigits(10),
			"created_at", c.nowSec,
			"updated_at", c.nowSec,
			"state", "open",
			"open", true,
		)
	}
	return o(
		"type", "notification_event",
		"app_id", randomHex(8),
		"data", o("type", "notification_event_data", "item", item),
		"links", o(),
		"id", "notif_"+randomUUID(),
		"topic", c.event,
		"delivery_status", "pending",
		"delivery_attempts", 1,
		"delivered_at", 0,
		"first_sent_at", c.nowSec,
		"created_at", c.nowSec,
		"self", nil,
	)
}

func telegramPayload(c payloadContext) any {
	updateID := randomNumber(9)
	from := o("id", 42, "is_bot", false, "first_name", "Ada", "username", "ada")
	chat := o("id", 42, "type", "private", "first_name", "Ada", "username", "ada")
	switch c.template {
	case "message":
		return o("update_id", updateID, "message", o(
			"message_id", 1,
			"from", from,
			"chat", chat,
			"date", c.nowSec,
			"text", "hi",
		))
	case "callback_query":
		return o("update_id", updateID, "callback_query", o(
			"id", randomDigits(12),
			"from", from,
			"chat_instance", randomDigits(18),
			"data", "button_1",
		))
	case "edited_message":
		return o("update_id", updateID, "edited_message", o(
			"message_id", 1,
			"from", from,
			"chat", chat,
			"date", c.nowSec,
			"edit_date", c.nowSec,
			"text", "edited",
		))
	}
	return nil
}

func squarePayload(c payloadContext) any {
	// data.id is the id of the object the event is about.
	id := randomHex(22)
	switch c.template {
	case "payment.created":
		return o(
			"merchant_id", strings.ToUpper(randomHex(13)),
			"type", "payment.created",
			"event_id", randomUUID(),
			"created_at", c.nowISO,
			"data", o(
				"type", "payment",
				"id", id,
				"object", o("payment", o(
					"id", id,
					"amount_money", o("amount", 2000, "currency", "USD"),
					"status", "APPROVED",
				)),
			),
		)
	case "payment.updated":
		return o(
			"merchant_id", strings.ToUpper(randomHex(13)),
			"type", "payment.updated",
			"event_id", randomUUID(),
			"created_at", c.nowISO,
			"data", o(
				"type", "payment",
				"id", id,
				"object", o("payment", o("id", id, "status", "COMPLETED")),
			),
		)
	case "refund.created":
		return o(
			"merchant_id", strings.ToUpper(randomHex(13)),
			"type", "refund.created",
			"event_id", randomUUID(),
			"created_at", c.nowISO,
			"data", o(
				"type", "refund",
				"id", id,
				"object", o("refund", o(
					"id", id,
					"amount_money", o("amount", 500, "currency", "USD"),
					"status", "PENDING",
				)),
			),
		)
	}
	return nil
}

func hubspotPayload(c payloadContext) any {
	// HubSpot delivers an array of subscription notifications. Creation events
	// carry changeFlag "NEW"; property changes name the property and its value.
	notification := o(
		"eventId", randomNumber(9),
		"subscriptionId", randomNumber(6),
		"portalId", randomNumber(8),
		"appId", randomNumber(7),
		"occurredAt", c.nowSec*1000,
		"subscriptionType", c.event,
		"attemptNumber", 0,
		"objectId", randomNumber(9),
		"changeSource", "CRM",
	)
	if strings.HasSuffix(c.event, ".propertyChange") {
		notification.Set("propertyName", "lifecyclestage")
		notification.Set("propertyValue", "customer")
	} else if strings.HasSuffix(c.event, ".creation") {
		notification.Set("changeFlag", "NEW")
	}
	return list{notification}
}

func mailgunPayload(c payloadContext) any {
	// The signature is a placeholder; Build signs timestamp + token and patches
	// the body's signature object.
	const domain = "mg.example.com"
	timestamp := strconv.FormatInt(c.nowSec, 10)
	token := randomHex(50)
	// event-data.timestamp is a float: seconds with a fraction.
	fraction, _ := strconv.ParseFloat("0."+randomDigits(5)+"1", 64)
	eventTimestamp := float64(c.nowSec) + fraction
	messageID := randomHex(20) + "@" + domain
	common := o(
		"id", randomHex(22),
		"timestamp", eventTimestamp,
		"log-level", "info",
		"event", c.event,
		"recipient", "user@example.com",
		"recipient-domain", "example.com",
		"envelope", o(
			"transport", "smtp",
			"sender", "postmaster@"+domain,
			"sending-ip", "192.0.2.10",
			"targets", "user@example.com",
		),
		"flags", o(
			"is-routed", false,
			"is-authenticated", true,
			"is-system-test", false,
			"is-test-mode", false,
		),
		"message", o(
			"headers", o(
				"to", "user@example.com",
				"message-id", messageID,
				"from", "Acme <hello@"+domain+">",
				"subject", "Your Acme order",
			),
			"attachments", list{},
			"size", 2048,
		),
		"tags", list{"webhooks-cc-test"},
		"user-variables", o(),
		"campaigns", list{},
	)
	var eventData jsonx.Object
	switch c.template {
	case "failed":
		eventData = with(common,
			"log-level", "error",
			"severity", "permanent",
			"reason", "bounce",
			"delivery-status", o(
				"code", 550,
				"message", "5.1.1 The email account that you tried to reach does not exist.",
				"description", "",
				"attempt-no", 1,
			),
		)
	case "opened":
		eventData = with(common,
			"ip", "192.0.2.44",
			"geolocation", o("country", "US", "region", "CA", "city", "San Francisco"),
			"client-info", o(
				"client-type", "browser",
				"client-os", "OS X",
				"device-type", "desktop",
				"client-name", "Chrome",
				"user-agent", "Mozilla/5.0",
			),
		)
	default:
		eventData = with(common, "delivery-status", o(
			"tls", true,
			"mx-host", "mx.example.com",
			"code", 250,
			"description", "",
			"attempt-no", 1,
			"message", "OK",
			"certificate-verified", true,
		))
	}
	return o(
		"signature", o("timestamp", timestamp, "token", token, "signature", ""),
		"event-data", eventData,
	)
}

func calendlyPayload(c payloadContext) any {
	const api = "https://api.calendly.com"
	eventURI := api + "/scheduled_events/" + randomUUID()
	tracking := o(
		"utm_campaign", nil,
		"utm_source", nil,
		"utm_medium", nil,
		"utm_content", nil,
		"utm_term", nil,
		"salesforce_uuid", nil,
	)
	questionsAndAnswers := list{o(
		"question", "What would you like to discuss?",
		"answer", "Webhook testing",
		"position", 0,
	)}
	invitee := func(canceled bool) jsonx.Object {
		inviteeID := randomUUID()
		status := "active"
		if canceled {
			status = "canceled"
		}
		out := o(
			"uri", eventURI+"/invitees/"+inviteeID,
			"email", "ada@example.com",
			"name", "Ada",
			"first_name", nil,
			"last_name", nil,
			"status", status,
			"timezone", "Europe/Copenhagen",
			"event", eventURI,
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
			"cancel_url", "https://calendly.com/cancellations/"+inviteeID,
			"reschedule_url", "https://calendly.com/reschedulings/"+inviteeID,
			"rescheduled", false,
			"old_invitee", nil,
			"new_invitee", nil,
			"questions_and_answers", questionsAndAnswers,
			"tracking", tracking,
			"text_reminder_number", nil,
			"scheduled_event", o(
				"uri", eventURI,
				"name", "30 Minute Meeting",
				"status", status,
				"start_time", c.nowISO,
				"end_time", c.nowISO,
			),
		)
		if canceled {
			out.Set("cancellation", o(
				"canceled_by", "Ada",
				"reason", "Something came up",
				"canceler_type", "invitee",
				"created_at", c.nowISO,
			))
		}
		return out
	}
	var payload jsonx.Object
	switch c.template {
	case "invitee.canceled":
		payload = invitee(true)
	case "routing_form_submission.created":
		payload = o(
			"uri", api+"/routing_form_submissions/"+randomUUID(),
			"routing_form", api+"/routing_forms/"+randomUUID(),
			"submitter", eventURI+"/invitees/"+randomUUID(),
			"submitter_type", "Invitee",
			"questions_and_answers", list{o(
				"question_uuid", randomUUID(),
				"question", "What is your team size?",
				"answer", "11-50",
			)},
			"tracking", tracking,
			"result", o("type", "event_type", "value", api+"/event_types/"+randomUUID()),
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
		)
	default:
		payload = invitee(false)
	}
	return o(
		"created_at", c.nowISO,
		"created_by", api+"/users/"+strings.ToUpper(randomHex(16)),
		"event", c.event,
		"payload", payload,
	)
}

func muxPayload(c payloadContext) any {
	// object names what the event is about and data is that object, so
	// data.id equals object.id. Upload events carry the direct upload.
	isUpload := c.template == "video.upload.asset_created"
	objectID := randomHex(20)
	assetID := randomHex(20)
	objectType := "asset"
	var data jsonx.Object
	if isUpload {
		objectType = "upload"
		data = o(
			"id", objectID,
			"status", "asset_created",
			"asset_id", assetID,
			"timeout", 3600,
			"cors_origin", "*",
			"new_asset_settings", o("playback_policies", list{"public"}),
		)
	} else {
		status := "preparing"
		if c.template == "video.asset.ready" {
			status = "ready"
		}
		data = o(
			"id", objectID,
			"status", status,
			"playback_ids", list{o("id", randomHex(20), "policy", "public")},
			"mp4_support", "none",
			"master_access", "none",
			"encoding_tier", "smart",
			"created_at", strconv.FormatInt(c.nowSec, 10),
		)
		if status == "ready" {
			data.Set("duration", 23.84)
			data.Set("aspect_ratio", "16:9")
			data.Set("max_stored_frame_rate", 29.97)
		}
	}
	return o(
		"type", c.event,
		"object", o("type", objectType, "id", objectID),
		"id", randomUUID(),
		"environment", o("name", "Production", "id", randomHex(6)),
		"data", data,
		"created_at", c.nowISO,
		"attempts", list{},
		"accessor_source", nil,
		"accessor", nil,
		"request_id", nil,
	)
}

func resendPayload(c payloadContext) any {
	// Resend events are { type, created_at, data } with no top-level id: the
	// delivery id travels in the svix-id header.
	email := o(
		"created_at", c.nowISO,
		"email_id", randomUUID(),
		"message_id", "<"+randomUUID()+"@email.example.com>",
		"from", "Acme <onboarding@resend.dev>",
		"to", list{"delivered@resend.dev"},
		"subject", "Sending this example",
		"tags", o("category", "confirm_email"),
	)
	var data any
	switch c.template {
	case "email.sent", "email.delivered":
		data = email
	case "email.bounced":
		data = with(email, "bounce", o(
			"message", "The recipient's email address is on the suppression list because it has a recent history of producing hard bounces.",
			"subType", "Suppressed",
			"type", "Permanent",
		))
	case "email.clicked":
		data = with(email, "click", o(
			"ipAddress", "122.115.53.11",
			"link", "https://resend.com",
			"timestamp", c.nowISO,
			"userAgent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.1 Safari/605.1.15",
		))
	case "contact.created":
		data = o(
			"id", randomUUID(),
			"audience_id", randomUUID(),
			"segment_ids", list{},
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
			"email", "ada@example.com",
			"first_name", nil,
			"last_name", nil,
			"unsubscribed", false,
		)
	}
	return o("type", c.event, "created_at", c.nowISO, "data", data)
}

func workosPayload(c payloadContext) any {
	// WorkOS events are { event, id, data, created_at, context }. IDs are
	// prefixed ULIDs; uppercase hex is a subset of the ULID alphabet.
	ulid := func() string { return "01" + strings.ToUpper(randomHex(24)) }
	organizationID := "org_" + ulid()
	userID := "user_" + ulid()
	var data any
	switch c.template {
	case "user.created":
		data = o(
			"object", "user",
			"id", userID,
			"email", "todd@example.com",
			"first_name", "Todd",
			"last_name", "Rundgren",
			"name", "Todd Rundgren",
			"email_verified", false,
			"profile_picture_url", nil,
			"last_sign_in_at", nil,
			"locale", "en-US",
			"external_id", nil,
			"metadata", o(),
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
		)
	case "dsync.user.created":
		data = o(
			"id", "directory_user_"+ulid(),
			"directory_id", "directory_"+ulid(),
			"organization_id", organizationID,
			"idp_id", randomDigits(4),
			"email", "lela.block@example.com",
			"first_name", "Lela",
			"last_name", "Block",
			"name", "Lela Block",
			"state", "active",
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
			"custom_attributes", o(
				"department", "Engineering",
				"job_title", "Software Engineer",
				"username", "lela.block@example.com",
			),
			"role", o("slug", "member"),
			"roles", list{o("slug", "member")},
		)
	case "connection.activated":
		data = o(
			"object", "connection",
			"id", "conn_"+ulid(),
			"organization_id", organizationID,
			"state", "active",
			"connection_type", "OktaSAML",
			"name", "Foo Corp's Connection",
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
			"domains", list{o(
				"id", "org_domain_"+ulid(),
				"object", "connection_domain",
				"domain", "foo-corp.com",
			)},
		)
	case "session.created":
		data = o(
			"object", "session",
			"id", "session_"+ulid(),
			"user_id", userID,
			"organization_id", organizationID,
			"ip_address", "192.0.2.1",
			"user_agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.4606.81 Safari/537.36",
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
		)
	case "organization.created":
		data = o(
			"object", "organization",
			"id", organizationID,
			"name", "Foo Corp",
			"external_id", nil,
			"domains", list{o(
				"object", "organization_domain",
				"id", "org_domain_"+ulid(),
				"organization_id", organizationID,
				"domain", "foo-corp.com",
				"state", "verified",
				"verification_strategy", "manual",
				"created_at", c.nowISO,
				"updated_at", c.nowISO,
			)},
			"metadata", o(),
			"stripe_customer_id", nil,
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
		)
	}
	// Events from AuthKit (users and sessions) name the client in context.
	context := o()
	if strings.HasPrefix(c.event, "user.") || strings.HasPrefix(c.event, "session.") {
		context = o("client_id", "client_"+ulid())
	}
	return o(
		"event", c.event,
		"id", "event_"+ulid(),
		"data", data,
		"created_at", c.nowISO,
		"context", context,
	)
}

func sentryPayload(c payloadContext) any {
	// The body's resource (issue or error) and action must agree with the
	// sentry-hook-resource header and the selected template.
	const org = "acme"
	projectID := randomDigits(7)
	project := o("id", projectID, "name", "acme-web", "slug", "acme-web")
	issueID := randomDigits(10)
	const apiBase = "https://sentry.io/api/0"
	issueURL := apiBase + "/organizations/" + org + "/issues/" + issueID + "/"
	issueWebURL := "https://" + org + ".sentry.io/issues/" + issueID + "/"
	issueData := func(status string) jsonx.Object {
		return o("issue", o(
			"id", issueID,
			"shortId", "ACME-WEB-1A",
			"title", "TypeError: undefined is not a function",
			"culprit", "app/main",
			"level", "error",
			"status", status,
			"url", issueURL,
			"web_url", issueWebURL,
			"project_url", "https://"+org+".sentry.io/issues/?project="+projectID,
			"project", project,
			"firstSeen", c.nowISO,
			"lastSeen", c.nowISO,
		))
	}
	eventID := randomHex(32)
	sentryApp := o("type", "application", "id", "sentry", "name", "Sentry")
	switch c.template {
	case "issue.resolved":
		return o(
			"action", "resolved",
			"installation", o("uuid", randomUUID()),
			"data", issueData("resolved"),
			"actor", o("type", "user", "id", randomDigits(7), "name", "webhooks-cc-bot"),
		)
	case "error.created":
		projectNumber, _ := strconv.ParseInt(projectID, 10, 64)
		return o(
			"action", "created",
			"installation", o("uuid", randomUUID()),
			"data", o("error", o(
				"event_id", eventID,
				"issue_id", issueID,
				"project", projectNumber,
				"title", "TypeError: undefined is not a function",
				"level", "error",
				"culprit", "app/main",
				"url", apiBase+"/projects/"+org+"/acme-web/events/"+eventID+"/",
				"web_url", issueWebURL+"events/"+eventID+"/",
				"issue_url", apiBase+"/issues/"+issueID+"/",
				"datetime", c.nowISO,
			)),
			"actor", sentryApp,
		)
	}
	return o(
		"action", "created",
		"installation", o("uuid", randomUUID()),
		"data", issueData("unresolved"),
		"actor", sentryApp,
	)
}

func bitbucketPayload(c payloadContext) any {
	// repo:push and pullrequest:* events have different shapes; emit the one
	// the template names so PR consumers get a pullrequest object.
	const fullName = "webhooks-cc/demo-repo"
	const web = "https://bitbucket.org/" + fullName
	const api = "https://api.bitbucket.org/2.0/repositories/" + fullName
	braced := func() string { return "{" + randomUUID() + "}" }
	href := func(url string) jsonx.Object { return o("href", url) }
	repository := o(
		"type", "repository",
		"name", "demo-repo",
		"full_name", fullName,
		"uuid", braced(),
		"is_private", true,
		"links", o("html", href(web), "self", href(api)),
	)
	actor := o(
		"type", "user",
		"display_name", "webhooks-cc-bot",
		"uuid", braced(),
		"account_id", randomHex(24),
		"nickname", "webhooks-cc-bot",
		"links", o("html", href("https://bitbucket.org/%7Bwebhooks-cc-bot%7D/")),
	)
	commit := func(hash, message string) jsonx.Object {
		return o(
			"type", "commit",
			"hash", hash,
			"message", message,
			"date", c.nowISO,
			"author", o("type", "author", "raw", "webhooks-cc-bot <bot@webhooks.cc>", "user", actor),
			"links", o("html", href(web+"/commits/"+hash), "self", href(api+"/commit/"+hash)),
		)
	}
	oldHash := randomHex(40)
	newHash := randomHex(40)
	newCommit := commit(newHash, "Update webhook integration tests\n")
	pullRequest := func(state string) jsonx.Object {
		return o(
			"pullrequest", o(
				"type", "pullrequest",
				"id", randomNumber(4),
				"title", "Add tier-2 webhook providers",
				"state", state,
				"source", o("branch", o("name", "feature/tier-2")),
				"destination", o("branch", o("name", "main")),
				"author", actor,
				"created_on", c.nowISO,
				"updated_on", c.nowISO,
			),
			"repository", repository,
			"actor", actor,
		)
	}
	switch c.template {
	case "pullrequest:created":
		return pullRequest("OPEN")
	case "pullrequest:fulfilled":
		return pullRequest("MERGED")
	}
	return o(
		"push", o("changes", list{o(
			"new", o(
				"type", "branch",
				"name", "main",
				"target", newCommit,
				"links", o("html", href(web+"/branch/main")),
			),
			"old", o(
				"type", "branch",
				"name", "main",
				"target", commit(oldHash, "Add webhook retries\n"),
				"links", o("html", href(web+"/branch/main")),
			),
			"links", o(
				"html", href(web+"/branches/compare/"+newHash+".."+oldHash),
				"diff", href(api+"/diff/"+newHash+".."+oldHash),
				"commits", href(api+"/commits?include="+newHash+"&exclude="+oldHash),
			),
			"created", false,
			"closed", false,
			"forced", false,
			"truncated", false,
			"commits", list{newCommit},
		)}),
		"repository", repository,
		"actor", actor,
	)
}

func docusignPayload(c payloadContext) any {
	// Connect JSON (SIM): the envelope's state is in data.envelopeSummary.
	status := map[string]string{
		"envelope-completed":  "completed",
		"envelope-declined":   "declined",
		"recipient-completed": "sent",
	}[c.template]
	if status == "" {
		status = "completed"
	}
	accountID := randomUUID()
	userID := randomUUID()
	envelopeID := randomUUID()
	data := o("accountId", accountID, "userId", userID, "envelopeId", envelopeID)
	if c.template == "recipient-completed" {
		data.Set("recipientId", "1")
	}
	summary := o(
		"status", status,
		"emailSubject", "Please sign: Acme service agreement",
		"envelopeId", envelopeID,
		"sender", o(
			"userName", "Acme Sales",
			"userId", userID,
			"accountId", accountID,
			"email", "sales@example.com",
		),
		"sentDateTime", c.nowISO,
		"statusChangedDateTime", c.nowISO,
	)
	switch status {
	case "completed":
		summary.Set("completedDateTime", c.nowISO)
	case "declined":
		summary.Set("declinedDateTime", c.nowISO)
	}
	data.Set("envelopeSummary", summary)
	return o(
		"event", c.event,
		"apiVersion", "v2.1",
		"uri", "/restapi/v2.1/accounts/"+accountID+"/envelopes/"+envelopeID,
		"retryCount", 0,
		"configurationId", randomNumber(8),
		"generatedDateTime", c.nowISO,
		"data", data,
	)
}

func adyenPayload(c payloadContext) any {
	value, originalReference := 1130, randomDigits(16)
	if c.event == "REFUND" {
		value = 500
	}
	if c.event == "AUTHORISATION" {
		originalReference = ""
	}
	item := o(
		"additionalData", o("hmacSignature", ""),
		"amount", o("value", value, "currency", "EUR"),
		"pspReference", randomDigits(16),
		"originalReference", originalReference,
		"eventCode", c.event,
		"eventDate", c.nowISO,
		"merchantAccountCode", "TestMerchant",
		"merchantReference", "TestPayment-"+randomDigits(13),
		"paymentMethod", "visa",
		"success", "true",
	)
	return o("live", "false", "notificationItems", list{o("NotificationRequestItem", item)})
}

func paypalPayload(c payloadContext) any {
	resourceType := map[string]string{
		"PAYMENT.CAPTURE.COMPLETED":    "capture",
		"CHECKOUT.ORDER.APPROVED":      "checkout-order",
		"BILLING.SUBSCRIPTION.CREATED": "subscription",
	}[c.event]
	if resourceType == "" {
		resourceType = "resource"
	}
	const api = "https://api.sandbox.paypal.com"
	upperHex := func(n int) string { return strings.ToUpper(randomHex(n)) }
	link := func(href, rel, method string) jsonx.Object { return o("href", href, "rel", rel, "method", method) }
	eventID := "WH-" + upperHex(8) + "-" + upperHex(16)
	orderID := upperHex(17)
	payerName := o("given_name", "Ada", "surname", "Lovelace")
	payer := o(
		"name", payerName,
		"email_address", "ada@example.com",
		"payer_id", upperHex(13),
	)
	captureID := upperHex(17)
	capture := o(
		"id", captureID,
		"amount", o("currency_code", "USD", "value", "10.00"),
		"final_capture", true,
		"status", "COMPLETED",
		"supplementary_data", o("related_ids", o("order_id", orderID)),
		"create_time", c.nowISO,
		"update_time", c.nowISO,
		"links", list{
			link(api+"/v2/payments/captures/"+captureID, "self", "GET"),
			link(api+"/v2/payments/captures/"+captureID+"/refund", "refund", "POST"),
			link(api+"/v2/checkout/orders/"+orderID, "up", "GET"),
		},
	)
	var resource jsonx.Object
	switch c.template {
	case "CHECKOUT.ORDER.APPROVED":
		resource = o(
			"id", orderID,
			"intent", "CAPTURE",
			"status", "APPROVED",
			"purchase_units", list{o(
				"reference_id", "default",
				"amount", o("currency_code", "USD", "value", "10.00"),
			)},
			"payer", payer,
			"create_time", c.nowISO,
			"links", list{
				link(api+"/v2/checkout/orders/"+orderID, "self", "GET"),
				link(api+"/v2/checkout/orders/"+orderID+"/capture", "capture", "POST"),
			},
		)
	case "BILLING.SUBSCRIPTION.CREATED":
		id := "I-" + upperHex(12)
		resource = o(
			"id", id,
			"plan_id", "P-"+upperHex(24),
			"status", "APPROVAL_PENDING",
			"start_time", c.nowISO,
			"quantity", "1",
			"subscriber", o("name", payerName, "email_address", "ada@example.com"),
			"create_time", c.nowISO,
			"links", list{
				link("https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-"+upperHex(17), "approve", "GET"),
				link(api+"/v1/billing/subscriptions/"+id, "self", "GET"),
			},
		)
	default:
		resource = capture
	}
	return o(
		"id", eventID,
		"event_version", "1.0",
		"create_time", c.nowISO,
		"resource_type", resourceType,
		"resource_version", "2.0",
		"event_type", c.event,
		"summary", "Mock PayPal "+c.event+" event",
		"resource", resource,
		"links", list{
			link(api+"/v1/notifications/webhooks-events/"+eventID, "self", "GET"),
			link(api+"/v1/notifications/webhooks-events/"+eventID+"/resend", "resend", "POST"),
		},
	)
}

func slackPayload(c payloadContext) (built, error) {
	headers := userAgent("Slackbot 1.0 (+https://api.slack.com/robots)")
	switch c.template {
	case "slash_command":
		var body string
		switch {
		case !c.body.present:
			body = formEncode([][2]string{
				{"token", randomHex(24)},
				{"team_id", "T" + strings.ToUpper(randomHex(8))},
				{"team_domain", "webhooks-cc"},
				{"channel_id", "C" + strings.ToUpper(randomHex(8))},
				{"channel_name", "general"},
				{"user_id", "U" + strings.ToUpper(randomHex(8))},
				{"user_name", "webhooks-bot"},
				{"command", "/webhook-test"},
				{"text", "hello world"},
				{"response_url", "https://hooks.slack.com/commands/demo"},
				{"trigger_id", randomHex(12)},
			})
		case c.body.isText:
			body = c.body.text
		default:
			params, ok := stringRecord(c.body.value)
			if !ok {
				return built{}, errors.New("slack slash_command body override must be a string or an object")
			}
			body = formEncode(params)
		}
		return built{body: body, contentType: contentForm, headers: headers}, nil
	case "url_verification":
		return c.json(o(
			"token", randomHex(24),
			"challenge", randomHex(16),
			"type", "url_verification",
		), headers)
	}
	ts := strconv.FormatInt(c.nowSec, 10) + ".000100"
	teamID := "T" + strings.ToUpper(randomHex(8))
	return c.json(o(
		"token", randomHex(24),
		"team_id", teamID,
		"context_team_id", teamID,
		"context_enterprise_id", nil,
		"api_app_id", "A"+strings.ToUpper(randomHex(8)),
		"event", o(
			"type", "app_mention",
			"user", "U"+strings.ToUpper(randomHex(8)),
			"text", "hello from webhooks.cc",
			"ts", ts,
			"channel", "C"+strings.ToUpper(randomHex(8)),
			"event_ts", ts,
		),
		"type", "event_callback",
		"event_id", "Ev"+strings.ToUpper(randomHex(12)),
		"event_time", c.nowSec,
		// Slack replaced authed_users with authorizations: the installation
		// the event is delivered for.
		"authorizations", list{o(
			"enterprise_id", nil,
			"team_id", teamID,
			"user_id", "U"+strings.ToUpper(randomHex(8)),
			"is_bot", true,
			"is_enterprise_install", false,
		)},
		"is_ext_shared_channel", false,
		"event_context", "4-"+randomHex(48),
	), headers)
}

func paddlePayload(c payloadContext) any {
	event := func(kind string, data jsonx.Object) jsonx.Object {
		return o(
			"event_id", "evt_"+randomHex(26),
			"event_type", kind,
			"occurred_at", c.nowISO,
			"notification_id", "ntf_"+randomHex(26),
			"data", data,
		)
	}
	switch c.template {
	case "transaction.completed":
		productID := "pro_" + randomHex(26)
		priceID := "pri_" + randomHex(26)
		// Paddle has no top-level total: amounts are strings in the lowest unit
		// of the currency, under details.totals.
		return event("transaction.completed", o(
			"id", "txn_"+randomHex(26),
			"status", "completed",
			"customer_id", "ctm_"+randomHex(26),
			"subscription_id", nil,
			"origin", "web",
			"collection_mode", "automatic",
			"currency_code", "USD",
			"items", list{o(
				"price", o(
					"id", priceID,
					"product_id", productID,
					"description", "Acme Pro, monthly",
					"unit_price", o("amount", "4900", "currency_code", "USD"),
					"billing_cycle", o("interval", "month", "frequency", 1),
					"status", "active",
				),
				"quantity", 1,
			)},
			"details", o("totals", o(
				"subtotal", "4900",
				"discount", "0",
				"tax", "0",
				"total", "4900",
				"credit", "0",
				"credit_to_balance", "0",
				"balance", "0",
				"grand_total", "4900",
				"grand_total_tax", "0",
				"fee", "295",
				"earnings", "4605",
				"currency_code", "USD",
			)),
			"created_at", c.nowISO,
			"updated_at", c.nowISO,
			"billed_at", c.nowISO,
		))
	case "subscription.created":
		return event("subscription.created", o(
			"id", "sub_"+randomHex(26),
			"status", "active",
			"customer_id", "ctm_"+randomHex(26),
			"currency_code", "USD",
			"next_billed_at", c.nowISO,
		))
	case "subscription.updated":
		return event("subscription.updated", o(
			"id", "sub_"+randomHex(26),
			"status", "past_due",
			"customer_id", "ctm_"+randomHex(26),
			"currency_code", "USD",
			"next_billed_at", c.nowISO,
		))
	}
	return nil
}

func linearRequest(c payloadContext) (built, error) {
	nowMS := c.nowMS
	event := "Issue"
	if strings.HasPrefix(c.template, "comment.") {
		event = "Comment"
	}
	b, err := c.json(linearPayload(c, nowMS), map[string]string{
		"user-agent":       "Linear-Webhook",
		"linear-delivery":  randomUUID(),
		"linear-event":     event,
		"linear-timestamp": strconv.FormatInt(nowMS, 10),
	})
	b.contentType = contentJSONUTF8
	return b, err
}

func linearPayload(c payloadContext, nowMS int64) any {
	// Linear's envelope: who acted, when, the entity's URL and the webhook
	// that delivered it. webhookTimestamp is Unix milliseconds, a number.
	issueID := randomUUID()
	const issueURL = "https://linear.app/acme/issue/ENG-42/investigate-webhook-retry-regression"
	envelope := func(kind, action, url string, pairs ...any) jsonx.Object {
		return append(o(
			"action", action,
			"actor", o("id", randomUUID(), "name", "Ada Lovelace", "type", "user"),
			"createdAt", c.nowISO,
			"type", kind,
			"url", url,
			"organizationId", randomUUID(),
			"webhookTimestamp", nowMS,
			"webhookId", randomUUID(),
		), o(pairs...)...)
	}
	switch c.template {
	case "issue.create":
		return envelope("Issue", "create", issueURL, "data", o(
			"id", issueID,
			"identifier", "ENG-42",
			"title", "Investigate webhook retry regression",
			"description", "Created from the webhooks.cc Linear template",
			"url", issueURL,
		))
	case "issue.update":
		return envelope("Issue", "update", issueURL,
			"data", o(
				"id", issueID,
				"identifier", "ENG-42",
				"title", "Investigate webhook retry regression",
				"state", o("name", "In Progress"),
				"url", issueURL,
			),
			// The previous values of the fields that changed.
			"updatedFrom", o("updatedAt", c.nowISO, "stateId", randomUUID()),
		)
	case "comment.create":
		return envelope("Comment", "create", issueURL+"#comment-"+randomHex(8), "data", o(
			"id", randomUUID(),
			"body", "Looks good from the webhook sandbox.",
			"issue", o(
				"id", issueID,
				"identifier", "ENG-42",
				"title", "Investigate webhook retry regression",
			),
			"user", o("id", randomUUID(), "name", "webhooks.cc bot"),
		))
	}
	return nil
}

func clerkPayload(c payloadContext) any {
	userID := "user_" + randomHex(24)
	nowMS := c.nowSec * 1000
	// Every Clerk event names the instance and, when a request caused it, the
	// client's address and user agent.
	event := func(kind string, data jsonx.Object) jsonx.Object {
		return o(
			"data", data,
			"event_attributes", o("http_request", o(
				"client_ip", "192.0.2.1",
				"user_agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
			)),
			"instance_id", "ins_"+randomHex(24),
			"object", "event",
			"timestamp", nowMS,
			"type", kind,
		)
	}
	emailID := "idn_" + randomHex(24)
	user := func(lastName string) jsonx.Object {
		return o(
			"id", userID,
			"object", "user",
			"email_addresses", list{o(
				"id", emailID,
				"object", "email_address",
				"email_address", "user@example.com",
				"verification", o("status", "verified", "strategy", "email_code"),
			)},
			"primary_email_address_id", emailID,
			"first_name", "Jane",
			"last_name", lastName,
			"created_at", nowMS,
			"updated_at", nowMS,
		)
	}
	switch c.template {
	case "user.created":
		return event("user.created", user("Doe"))
	case "user.updated":
		return event("user.updated", user("Smith"))
	case "user.deleted":
		return event("user.deleted", o("id", userID, "object", "user", "deleted", true))
	case "session.created":
		return event("session.created", o(
			"id", "sess_"+randomHex(24),
			"object", "session",
			"user_id", userID,
			"client_id", "client_"+randomHex(24),
			"status", "active",
			"created_at", nowMS,
			"updated_at", nowMS,
			"last_active_at", nowMS,
			"expire_at", (c.nowSec+7*86400)*1000,
			"abandon_at", (c.nowSec+30*86400)*1000,
		))
	case "organization.created":
		return event("organization.created", o(
			"id", "org_"+randomHex(24),
			"object", "organization",
			"name", "Acme Inc",
			"slug", "acme-inc",
			"image_url", "https://img.clerk.com/acme",
			"has_image", false,
			"created_by", userID,
			"max_allowed_memberships", 5,
			"admin_delete_enabled", true,
			"public_metadata", o(),
			"private_metadata", o(),
			"created_at", nowMS,
			"updated_at", nowMS,
		))
	}
	return nil
}

func vercelPayload(c payloadContext) any {
	// Vercel's payloads carry ids for the team, user and project, links to the
	// dashboard, and the deployment's target, plan and regions.
	deploymentID := "dpl_" + randomHex(20)
	projectID := "prj_" + randomHex(20)
	teamID := "team_" + randomHex(20)
	userID := randomHex(24)
	event := func(kind string, extra ...any) jsonx.Object {
		payload := o(
			"team", o("id", teamID),
			"user", o("id", userID),
			"deployment", o(
				"id", deploymentID,
				"meta", o(
					"githubCommitRef", "main",
					"githubCommitSha", randomHex(40),
					"githubCommitMessage", "Update webhook templates",
				),
				"url", "acme-web-"+randomHex(8)+"-acme.vercel.app",
				"name", "acme-web",
			),
			"links", o(
				"deployment", "https://vercel.com/acme/acme-web/"+strings.TrimPrefix(deploymentID, "dpl_"),
				"project", "https://vercel.com/acme/acme-web",
			),
			"target", "production",
			"project", o("id", projectID),
			"plan", "pro",
			"regions", list{"iad1"},
		)
		payload = with(payload, extra...)
		return o(
			"id", randomUUID(),
			"type", kind,
			"createdAt", c.nowSec*1000,
			"region", "iad1",
			"payload", payload,
		)
	}
	switch c.template {
	case "deployment.created":
		return event("deployment.created", "alias", list{"acme-web.vercel.app"})
	case "deployment.succeeded":
		return event("deployment.succeeded")
	case "deployment.error":
		return event("deployment.error")
	}
	return nil
}

func gitlabPayload(c payloadContext) any {
	projectID := randomNumber(7)
	userID := randomNumber(5)
	const web = "https://gitlab.com/webhooks-cc/demo-repo"
	const sshURL = "git@gitlab.com:webhooks-cc/demo-repo.git"
	project := o(
		"id", projectID,
		"name", "demo-repo",
		"description", "",
		"web_url", web,
		"avatar_url", nil,
		"git_ssh_url", sshURL,
		"git_http_url", web+".git",
		"namespace", "webhooks-cc",
		"visibility_level", 0,
		"path_with_namespace", "webhooks-cc/demo-repo",
		"default_branch", "main",
		"homepage", web,
		"url", sshURL,
		"ssh_url", sshURL,
		"http_url", web+".git",
	)
	before := randomHex(40)
	after := randomHex(40)
	const avatarURL = "https://gitlab.com/uploads/-/system/user/avatar/1/avatar.png"
	user := o(
		"id", userID,
		"name", "webhooks-cc-bot",
		"username", "webhooks-cc-bot",
		"avatar_url", avatarURL,
		"email", "[REDACTED]",
	)
	switch c.template {
	case "push":
		return o(
			"object_kind", "push",
			"event_name", "push",
			"before", before,
			"after", after,
			"ref", "refs/heads/main",
			"ref_protected", true,
			"checkout_sha", after,
			"message", nil,
			"user_id", userID,
			"user_name", "webhooks-cc-bot",
			"user_username", "webhooks-cc-bot",
			"user_email", "bot@webhooks.cc",
			"user_avatar", avatarURL,
			"project_id", projectID,
			"project", project,
			"commits", list{o(
				"id", after,
				"message", "Update webhook integration tests\n",
				"title", "Update webhook integration tests",
				"timestamp", c.nowISO,
				"url", web+"/-/commit/"+after,
				"author", o("name", "webhooks-cc-bot", "email", "bot@webhooks.cc"),
				"added", list{},
				"modified", list{"src/webhooks.ts"},
				"removed", list{},
			)},
			"total_commits_count", 1,
			"push_options", o(),
			"repository", o(
				"name", "demo-repo",
				"url", sshURL,
				"description", "",
				"homepage", web,
				"git_http_url", web+".git",
				"git_ssh_url", sshURL,
				"visibility_level", 0,
			),
		)
	case "merge_request":
		return o(
			"object_kind", "merge_request",
			"event_type", "merge_request",
			"user", user,
			"project", project,
			"object_attributes", o(
				"id", randomNumber(7),
				"iid", 42,
				"title", "Add webhook retry logic",
				"description", "This MR improves retry handling for inbound webhooks.",
				"state", "opened",
				"action", "open",
				"source_branch", "feature/webhook-retries",
				"target_branch", "main",
				"author_id", userID,
				"created_at", c.nowISO,
				"updated_at", c.nowISO,
				"url", web+"/-/merge_requests/42",
			),
			"labels", list{},
			"changes", o(),
			"repository", o(
				"name", "demo-repo",
				"url", sshURL,
				"description", "",
				"homepage", web,
			),
			"assignees", list{user},
			"reviewers", list{},
		)
	}
	return nil
}

func typeformPayload(c payloadContext) any {
	formID := strings.ToUpper(randomHex(6))
	token := randomHex(32)
	eventType := c.event
	if c.template == "payment" {
		eventType = "form_response"
	}
	field := func(id, ref, kind string) jsonx.Object { return o("id", id, "ref", ref, "type", kind) }
	// Fields a completed response carries beside its answers.
	completed := func() []any {
		return []any{
			"response_url", "https://admin.typeform.com/form/" + formID + "/results?responseId=" + token + "#responses",
			"calculated", o("score", 0),
			"variables", list{o("key", "score", "type", "number", "number", 0)},
		}
	}
	ending := o("id", randomHex(12), "ref", randomUUID())
	response := func(head []any, rest ...any) jsonx.Object {
		return o(append(append([]any{"form_id", formID, "token", token}, head...), rest...)...)
	}
	switch c.template {
	case "form_response":
		return o(
			"event_id", randomUUID(),
			"event_type", eventType,
			"form_response", response(completed(),
				"landed_at", c.nowISO,
				"submitted_at", c.nowISO,
				"hidden", o("source", "webhooks-cc"),
				"definition", o(
					"id", formID,
					"title", "Webhook test form",
					"fields", list{
						with(field("field_name", "name", "short_text"), "title", "What is your name?"),
						with(field("field_email", "email", "email"), "title", "What is your email?"),
					},
				),
				"answers", list{
					o("type", "text", "text", "Ada Lovelace", "field", field("field_name", "name", "short_text")),
					o("type", "email", "email", "ada@example.com", "field", field("field_email", "email", "email")),
				},
				"ending", ending,
			),
		)
	case "form_response_partial":
		return o(
			"event_id", randomUUID(),
			"event_type", eventType,
			"form_response", response(nil,
				"landed_at", c.nowISO,
				"submitted_at", nil,
				"definition", o(
					"id", formID,
					"title", "Webhook test form",
					"fields", list{with(field("field_email", "email", "email"), "title", "What is your email?")},
				),
				"answers", list{
					o("type", "email", "email", "partial@example.com", "field", field("field_email", "email", "email")),
				},
			),
		)
	case "payment":
		return o(
			"event_id", randomUUID(),
			"event_type", eventType,
			"form_response", response(completed(),
				"landed_at", c.nowISO,
				"submitted_at", c.nowISO,
				"definition", o(
					"id", formID,
					"title", "Order form",
					"fields", list{with(field("field_payment", "payment", "payment"), "title", "Payment")},
				),
				"answers", list{o(
					"type", "payment",
					"payment", o("amount", "1999", "last4", "4242", "name", "Ada Lovelace", "success", true),
					"field", field("field_payment", "payment", "payment"),
				)},
				"ending", ending,
			),
		)
	}
	return nil
}

func twilioPayload(c payloadContext) (built, error) {
	headers := userAgent("TwilioProxy/1.1")
	var params [][2]string
	switch {
	case c.body.present && c.body.isText:
		return built{body: c.body.text, contentType: contentForm, headers: headers, twilioParams: webtext.FormParams(c.body.text)}, nil
	case c.body.present:
		var ok bool
		params, ok = stringRecord(c.body.value)
		if !ok {
			return built{}, errors.New("twilio template body override must be a string or an object")
		}
	default:
		params = defaultTwilioParams(c.template)
	}
	return built{body: formEncode(params), contentType: contentForm, headers: headers, twilioParams: params}, nil
}

func defaultTwilioParams(template string) [][2]string {
	switch template {
	case "messaging.status_callback":
		return [][2]string{
			{"AccountSid", randomSID("AC")},
			{"ApiVersion", "2010-04-01"},
			{"MessageSid", randomSID("SM")},
			{"SmsSid", randomSID("SM")},
			{"MessageStatus", "delivered"},
			{"SmsStatus", "delivered"},
			{"To", "+14155559876"},
			{"From", "+14155550123"},
			{"ErrorCode", ""},
		}
	case "voice.incoming_call":
		return [][2]string{
			{"AccountSid", randomSID("AC")},
			{"ApiVersion", "2010-04-01"},
			{"CallSid", randomSID("CA")},
			{"CallStatus", "ringing"},
			{"Direction", "inbound"},
			{"From", "+14155550123"},
			{"To", "+14155559876"},
			{"CallerCity", "SAN FRANCISCO"},
			{"CallerState", "CA"},
			{"CallerCountry", "US"},
			{"CallerZip", "94105"},
			{"CalledCity", ""},
			{"CalledState", ""},
			{"CalledCountry", "US"},
			{"CalledZip", ""},
		}
	}
	return [][2]string{
		{"AccountSid", randomSID("AC")},
		{"ApiVersion", "2010-04-01"},
		{"MessageSid", randomSID("SM")},
		{"SmsSid", randomSID("SM")},
		{"SmsMessageSid", randomSID("SM")},
		{"From", "+14155550123"},
		{"To", "+14155559876"},
		{"Body", "Hello from webhooks.cc"},
		{"NumMedia", "0"},
		{"NumSegments", "1"},
		{"MessageStatus", "received"},
		{"SmsStatus", "received"},
		{"FromCity", "SAN FRANCISCO"},
		{"FromState", "CA"},
		{"FromCountry", "US"},
		{"FromZip", "94105"},
		{"ToCity", ""},
		{"ToState", ""},
		{"ToCountry", "US"},
		{"ToZip", ""},
	}
}

func sendgridPayload(template string, nowSec int64) any {
	event := func(email, kind string, fields ...any) list {
		return list{with(o(
			"sg_event_id", randomHex(22),
			"sg_message_id", randomHex(20)+"."+randomDigits(4),
			"email", email,
			"timestamp", nowSec,
			"event", kind,
		), fields...)}
	}
	smtpID := func() string { return "<" + randomHex(20) + "@example.com>" }
	switch template {
	case "delivered":
		return event("recipient@example.com", "delivered",
			"smtp-id", smtpID(),
			"ip", "168.1.1.1",
			"response", "250 OK",
			"category", list{"webhooks-cc-test"},
		)
	case "open":
		return event("recipient@example.com", "open",
			"sg_machine_open", false,
			"ip", "72.14.199.28",
			"useragent", "Mozilla/5.0",
			"category", list{"webhooks-cc-test"},
		)
	case "bounce":
		return event("bounced@example.com", "bounce",
			"smtp-id", smtpID(),
			"type", "bounce",
			"bounce_classification", "Invalid Address",
			"status", "5.1.1",
			"reason", "550 5.1.1 The email account does not exist.",
			"ip", "168.1.1.1",
			"category", list{"webhooks-cc-test"},
		)
	case "spam_report":
		return event("complainant@example.com", "spamreport",
			"smtp-id", smtpID(),
			"category", list{"webhooks-cc-test"},
		)
	}
	return nil
}

// snowflake is a Discord id: a decimal string.
func snowflake() string { return "1" + randomDigits(18) }

// discordPayload builds Discord template bodies. Interactions follow the
// Interaction object (ids are decimal strings); application_authorized is a
// Webhook Event, which wraps the event in { version, application_id, type: 1,
// event }.
func discordPayload(template string, timestampSec int64) any {
	applicationID := snowflake()
	guildID := snowflake()
	channelID := snowflake()
	iso := isoTime(timestampSec * 1000)
	user := o(
		"id", snowflake(),
		"username", "ada",
		"global_name", "Ada",
		"avatar", nil,
		"discriminator", "0",
		"public_flags", 0,
	)
	member := o(
		"user", user,
		"roles", list{},
		"nick", nil,
		"avatar", nil,
		"joined_at", iso,
		"premium_since", nil,
		"deaf", false,
		"mute", false,
		"flags", 0,
		"pending", false,
		"permissions", "2248473465835073",
	)
	// What every interaction from a server carries beside its own data.
	guildInteraction := func(kind int, pairs ...any) jsonx.Object {
		return append(o(
			"id", snowflake(),
			"application_id", applicationID,
			"type", kind,
			"guild", o("id", guildID, "locale", "en-US", "features", list{}),
			"guild_id", guildID,
			"guild_locale", "en-US",
			"channel_id", channelID,
			"member", member,
			"token", randomHex(40),
			"version", 1,
			"app_permissions", "2248473465835073",
			"locale", "en-US",
			"entitlements", list{},
			"authorizing_integration_owners", o("0", guildID),
			"context", 0,
			"attachment_size_limit", 10485760,
		), o(pairs...)...)
	}
	switch template {
	case "interaction_create":
		return guildInteraction(2, "data", o(
			"id", snowflake(),
			"name", "webhook-test",
			"type", 1,
			"guild_id", guildID,
		))
	case "message_component":
		return guildInteraction(3,
			"data", o("custom_id", "click_me", "component_type", 2),
			"message", o(
				"id", snowflake(),
				"channel_id", channelID,
				"type", 0,
				"content", "Click the button to test the webhook.",
				"author", o(
					"id", applicationID,
					"username", "Acme Bot",
					"global_name", nil,
					"avatar", nil,
					"discriminator", "0",
					"public_flags", 0,
					"bot", true,
				),
				"components", list{o(
					"type", 1,
					"components", list{o("type", 2, "style", 1, "label", "Click me", "custom_id", "click_me")},
				)},
				"timestamp", iso,
				"edited_timestamp", nil,
				"flags", 0,
			),
		)
	case "ping":
		return o(
			"id", snowflake(),
			"application_id", applicationID,
			"type", 1,
			"token", randomHex(40),
			"version", 1,
		)
	case "application_authorized":
		userID, _ := user.Get("id")
		return o(
			"version", 1,
			"application_id", applicationID,
			"type", 1,
			"event", o(
				"type", "APPLICATION_AUTHORIZED",
				"timestamp", iso,
				"data", o(
					"integration_type", 0,
					"scopes", list{"applications.commands", "bot"},
					"user", user,
					"guild", o("id", guildID, "name", "Acme", "icon", nil, "owner_id", userID, "features", list{}),
				),
			),
		)
	}
	return nil
}

// randomPlaidID is a Plaid-style id: 37 base62 characters.
func randomPlaidID() string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
	out := make([]byte, 37)
	for i, b := range randomBytes(37) {
		out[i] = alphabet[int(b)%len(alphabet)]
	}
	return string(out)
}

// plaidPayload follows the examples in Plaid's webhook reference.
func plaidPayload(template string) any {
	switch template {
	case "TRANSACTIONS":
		return o(
			"webhook_type", "TRANSACTIONS",
			"webhook_code", "SYNC_UPDATES_AVAILABLE",
			"item_id", randomPlaidID(),
			"user_id", "usr_"+randomPlaidID()[:14],
			"initial_update_complete", true,
			"historical_update_complete", false,
			"environment", "sandbox",
		)
	case "ITEM":
		return o(
			"webhook_type", "ITEM",
			"webhook_code", "ERROR",
			"item_id", randomPlaidID(),
			"user_id", "usr_"+randomPlaidID()[:14],
			"error", o(
				"error_type", "ITEM_ERROR",
				"error_code", "ITEM_LOGIN_REQUIRED",
				"error_code_reason", nil,
				"error_message", "the login details of this item have changed (credentials, MFA, or required user action) and a user login is required to update this information. use Link's update mode to restore the item to a good state",
				"display_message", "The given credentials are no longer valid. Please update the credentials to continue.",
				"request_id", randomPlaidID()[:15],
				"causes", list{},
				"status", 400,
				"documentation_url", "https://plaid.com/docs/errors/item/#item_login_required",
				"suggested_action", nil,
			),
			"environment", "sandbox",
		)
	case "AUTH":
		return o(
			"webhook_type", "AUTH",
			"webhook_code", "AUTOMATICALLY_VERIFIED",
			"item_id", randomPlaidID(),
			"account_id", randomPlaidID(),
			"environment", "sandbox",
			"error", nil,
		)
	}
	return nil
}
