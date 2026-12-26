import { describe, it, expect } from "vitest";
import {
  parseJsonBody,
  parseFormBody,
  parseBody,
  extractJsonField,
  detectWebhookInfo,
  detectWebhookProvider,
  isStripeWebhook,
  isGitHubWebhook,
  isShopifyWebhook,
  isSlackWebhook,
  isTwilioWebhook,
  isPaddleWebhook,
  isLinearWebhook,
  isDiscordWebhook,
  isSendGridWebhook,
  isClerkWebhook,
  isVercelWebhook,
  isGitLabWebhook,
  isTypeformWebhook,
  isStandardWebhook,
  isMetaWebhook,
  isLemonSqueezyWebhook,
  isCoinbaseCommerceWebhook,
  isRazorpayWebhook,
  isCalWebhook,
  isIntercomWebhook,
  isTelegramWebhook,
  isSquareWebhook,
  isHubSpotWebhook,
  isMailgunWebhook,
  isCalendlyWebhook,
  isMuxWebhook,
  isSentryWebhook,
  isBitbucketWebhook,
  isDocuSignWebhook,
  isAdyenWebhook,
  isPayPalWebhook,
  isPlaidWebhook,
  isResendWebhook,
  isWorkOSWebhook,
} from "../helpers";
import type { Request } from "../types";
import { makeRequest } from "./fixtures";

describe("parseJsonBody", () => {
  it("parses valid JSON body", () => {
    expect(parseJsonBody(makeRequest({ body: '{"key":"value"}' }))).toEqual({ key: "value" });
  });

  it("returns undefined for empty body", () => {
    expect(parseJsonBody(makeRequest({ body: undefined }))).toBeUndefined();
  });

  it("returns undefined for invalid JSON", () => {
    expect(parseJsonBody(makeRequest({ body: "not json" }))).toBeUndefined();
  });
});

describe("parseFormBody", () => {
  it("parses urlencoded bodies", () => {
    expect(
      parseFormBody(
        makeRequest({
          body: "foo=bar&foo=baz&hello=world&constructor=a",
          contentType: "application/x-www-form-urlencoded",
        })
      )
    ).toEqual({
      foo: ["bar", "baz"],
      hello: "world",
      constructor: "a",
    });
  });

  it("returns undefined for non-form content types", () => {
    expect(
      parseFormBody(
        makeRequest({
          body: '{"foo":"bar"}',
          contentType: "application/json",
        })
      )
    ).toBeUndefined();
  });
});

describe("parseBody", () => {
  it("parses JSON when content-type is application/json", () => {
    expect(
      parseBody(
        makeRequest({
          body: '{"foo":{"bar":42}}',
          contentType: "application/json; charset=utf-8",
        })
      )
    ).toEqual({ foo: { bar: 42 } });
  });

  it("parses form data when content-type is urlencoded", () => {
    expect(
      parseBody(
        makeRequest({
          body: "foo=bar&baz=qux",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
        })
      )
    ).toEqual({ foo: "bar", baz: "qux" });
  });

  it("returns raw text for unsupported content types", () => {
    expect(
      parseBody(
        makeRequest({
          body: "<xml />",
          contentType: "application/xml",
        })
      )
    ).toBe("<xml />");
  });
});

describe("extractJsonField", () => {
  it("extracts nested JSON values using dot notation", () => {
    expect(
      extractJsonField<number>(
        makeRequest({
          body: '{"data":{"object":{"amount":4999}}}',
          contentType: "application/json",
        }),
        "data.object.amount"
      )
    ).toBe(4999);
  });

  it("supports array indexing and returns undefined for missing paths", () => {
    expect(
      extractJsonField<string>(
        makeRequest({
          body: '{"items":[{"id":"a"},{"id":"b"}]}',
          contentType: "application/json",
        }),
        "items.1.id"
      )
    ).toBe("b");
    expect(extractJsonField(makeRequest({ body: '{"items":[]}' }), "items.0.id")).toBeUndefined();
  });
});

it.each([
  [isStripeWebhook, "stripe-signature", "t=1234"],
  [isStripeWebhook, "Stripe-Signature", "t=1234"],
  [isGitHubWebhook, "x-github-event", "push"],
  [isShopifyWebhook, "x-shopify-hmac-sha256", "abc"],
  [isSlackWebhook, "x-slack-signature", "v0=abc"],
  [isTwilioWebhook, "x-twilio-signature", "abc"],
  [isPaddleWebhook, "paddle-signature", "ts=123"],
  [isLinearWebhook, "linear-signature", "sha256=abc"],
  [isClerkWebhook, "svix-id", "msg_abc123"],
  [isVercelWebhook, "x-vercel-signature", "abc123"],
  [isTypeformWebhook, "typeform-signature", "sha256=abc123"],
] as const)("%o detects the %s header", (isWebhook, header, value) => {
  expect(isWebhook(makeRequest({ headers: { [header]: value } }))).toBe(true);
});

it.each<{
  provider: string;
  isWebhook: (request: Request) => boolean;
  headers: Record<string, string>;
  body: unknown;
  matchedOn: string;
  event: string;
}>([
  {
    provider: "square",
    isWebhook: isSquareWebhook,
    headers: { "x-square-hmacsha256-signature": "abc123" },
    body: { type: "payment.updated" },
    matchedOn: "x-square-hmacsha256-signature",
    event: "payment.updated",
  },
  {
    provider: "hubspot",
    isWebhook: isHubSpotWebhook,
    headers: { "x-hubspot-signature-v3": "abc123" },
    body: [{ subscriptionType: "deal.creation", objectId: 1 }],
    matchedOn: "x-hubspot-signature-v3",
    event: "deal.creation",
  },
  {
    provider: "calendly",
    isWebhook: isCalendlyWebhook,
    headers: { "calendly-webhook-signature": "t=1700000000,v1=deadbeef" },
    body: { event: "invitee.canceled" },
    matchedOn: "calendly-webhook-signature",
    event: "invitee.canceled",
  },
  {
    provider: "mux",
    isWebhook: isMuxWebhook,
    headers: { "mux-signature": "t=1700000000,v1=deadbeef" },
    body: { type: "video.asset.ready" },
    matchedOn: "mux-signature",
    event: "video.asset.ready",
  },
  {
    provider: "sentry",
    isWebhook: isSentryWebhook,
    headers: { "sentry-hook-signature": "deadbeef", "sentry-hook-resource": "issue" },
    body: { action: "created" },
    matchedOn: "sentry-hook-signature",
    event: "issue.created",
  },
  {
    provider: "bitbucket",
    isWebhook: isBitbucketWebhook,
    headers: { "x-event-key": "repo:push", "x-hub-signature": "sha256=deadbeef" },
    body: { push: { changes: [] } },
    matchedOn: "x-event-key",
    event: "repo:push",
  },
])(
  "detects $provider by its header and reads the event",
  ({ provider, isWebhook, headers, body, matchedOn, event }) => {
    const request = makeRequest({ headers, body: JSON.stringify(body) });
    expect(isWebhook(request)).toBe(true);
    expect(detectWebhookInfo(request)).toEqual({ provider, event, via: "header", matchedOn });
  }
);

it("names a Sentry webhook without an action by its bare resource", () => {
  const info = detectWebhookInfo(
    makeRequest({
      headers: { "sentry-hook-signature": "deadbeef", "sentry-hook-resource": "issue" },
      body: JSON.stringify({ data: {} }),
    })
  );
  expect(info?.event).toBe("issue");
});

describe("isDiscordWebhook", () => {
  it("detects both Discord signature headers", () => {
    expect(
      isDiscordWebhook(
        makeRequest({
          headers: {
            "x-signature-ed25519": "deadbeef",
            "x-signature-timestamp": "1700000000",
          },
        })
      )
    ).toBe(true);
  });

  it("names a Webhook Event by its event type, and its PING", () => {
    const headers = { "x-signature-ed25519": "deadbeef", "x-signature-timestamp": "1700000000" };
    expect(
      detectWebhookInfo(
        makeRequest({
          headers,
          body: '{"version":1,"application_id":"1","type":1,"event":{"type":"APPLICATION_AUTHORIZED","timestamp":"2026-01-01T00:00:00.000Z","data":{}}}',
        })
      )?.event
    ).toBe("application_authorized");
    expect(
      detectWebhookInfo(
        makeRequest({ headers, body: '{"version":1,"application_id":"1","type":0}' })
      )?.event
    ).toBe("ping");
  });

  it("returns false when either Discord header is missing", () => {
    expect(
      isDiscordWebhook(
        makeRequest({
          headers: {
            "x-signature-ed25519": "deadbeef",
          },
        })
      )
    ).toBe(false);
  });
});

describe("isSendGridWebhook", () => {
  it("returns true when body is a JSON array with sg_event_id field", () => {
    expect(
      isSendGridWebhook(
        makeRequest({
          body: '[{"sg_event_id":"abc123","event":"delivered","email":"test@example.com"}]',
        })
      )
    ).toBe(true);
  });

  it("returns false when body is a regular JSON object", () => {
    expect(
      isSendGridWebhook(
        makeRequest({
          body: '{"sg_event_id":"abc123","event":"delivered"}',
        })
      )
    ).toBe(false);
  });
});

describe("isGitLabWebhook", () => {
  it("returns true when x-gitlab-event header is present", () => {
    expect(isGitLabWebhook(makeRequest({ headers: { "x-gitlab-event": "Push Hook" } }))).toBe(true);
  });

  it("returns true when x-gitlab-token header is present", () => {
    expect(isGitLabWebhook(makeRequest({ headers: { "x-gitlab-token": "my-secret-token" } }))).toBe(
      true
    );
  });
});

describe("isStandardWebhook", () => {
  it("detects all three Standard Webhooks headers", () => {
    expect(
      isStandardWebhook(
        makeRequest({
          headers: {
            "webhook-id": "msg_123",
            "webhook-timestamp": "1700000000",
            "webhook-signature": "v1,abc123",
          },
        })
      )
    ).toBe(true);
  });

  it("returns false when only some headers present", () => {
    expect(
      isStandardWebhook(
        makeRequest({
          headers: {
            "webhook-id": "msg_123",
            "webhook-timestamp": "1700000000",
          },
        })
      )
    ).toBe(false);
  });
});

describe("HubSpot v1 and v2, Mailgun forms and Adyen header signatures", () => {
  it("detects HubSpot by the x-hubspot-signature header without a v3 one", () => {
    const info = detectWebhookInfo(
      makeRequest({
        headers: { "X-HubSpot-Signature": "abc123", "x-hubspot-signature-version": "v1" },
        body: JSON.stringify([{ subscriptionType: "contact.creation" }]),
      })
    );
    expect(info).toEqual({
      provider: "hubspot",
      event: "contact.creation",
      via: "header",
      matchedOn: "x-hubspot-signature",
    });
  });

  it("detects a Mailgun Routes form post by its signature fields", () => {
    const req = makeRequest({
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "recipient=orders%40acme.test&timestamp=1700000000&token=abc&signature=deadbeef",
    });
    expect(isMailgunWebhook(req)).toBe(true);
    expect(detectWebhookInfo(req)).toEqual({
      provider: "mailgun",
      event: null,
      via: "body",
      matchedOn: "form.signature",
    });
    expect(
      isMailgunWebhook(
        makeRequest({
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "timestamp=1700000000&token=abc",
        })
      )
    ).toBe(false);
  });

  it("detects an Adyen webhook signed in the hmacsignature header", () => {
    const req = makeRequest({
      headers: { HmacSignature: "c2ln", protocol: "HmacSHA256" },
      body: JSON.stringify({ type: "balancePlatform.accountHolder.created", data: {} }),
    });
    expect(isAdyenWebhook(req)).toBe(true);
    expect(detectWebhookInfo(req)).toEqual({
      provider: "adyen",
      event: "balancePlatform.accountHolder.created",
      via: "header",
      matchedOn: "hmacsignature",
    });
  });
});

describe("isMailgunWebhook", () => {
  it("detects Mailgun by the body signature fields (no signature header)", () => {
    expect(
      isMailgunWebhook(
        makeRequest({
          body: JSON.stringify({
            signature: { timestamp: "1700000000", token: "abc", signature: "deadbeef" },
            "event-data": { event: "delivered" },
          }),
        })
      )
    ).toBe(true);
  });

  it("returns false when the body lacks both signature.token and signature.timestamp", () => {
    expect(isMailgunWebhook(makeRequest({ body: JSON.stringify({ "event-data": {} }) }))).toBe(
      false
    );
    // Only one of the two required fields present → not detected.
    expect(
      isMailgunWebhook(makeRequest({ body: JSON.stringify({ signature: { token: "abc" } }) }))
    ).toBe(false);
  });

  it("does not throw on non-JSON bodies", () => {
    expect(isMailgunWebhook(makeRequest({ body: "not json" }))).toBe(false);
    expect(isMailgunWebhook(makeRequest())).toBe(false);
  });

  it("extracts the event type from event-data.event via detectWebhookInfo", () => {
    const info = detectWebhookInfo(
      makeRequest({
        body: JSON.stringify({
          signature: { timestamp: "1700000000", token: "abc", signature: "deadbeef" },
          "event-data": { event: "failed" },
        }),
      })
    );
    expect(info?.provider).toBe("mailgun");
    expect(info?.via).toBe("body");
    expect(info?.event).toBe("failed");
  });
});

describe("detectWebhookProvider", () => {
  it("prefers clerk over generic standard-webhooks detection", () => {
    expect(
      detectWebhookProvider(
        makeRequest({
          headers: {
            "svix-id": "msg_123",
            "svix-timestamp": "1700000000",
            "svix-signature": "v1,abc",
            "webhook-id": "msg_123",
            "webhook-timestamp": "1700000000",
            "webhook-signature": "v1,abc",
          },
        })
      )
    ).toBe("clerk");
  });

  it("detects github from the signature header even if the event header is missing", () => {
    expect(
      detectWebhookProvider(
        makeRequest({
          headers: {
            "x-hub-signature-256": "sha256=abc123",
          },
        })
      )
    ).toBe("github");
  });
});

describe("detectWebhookInfo", () => {
  it("extracts header-based event names", () => {
    expect(
      detectWebhookInfo(
        makeRequest({
          headers: {
            "x-github-event": "pull_request",
          },
          body: '{"action":"opened"}',
        })
      )
    ).toEqual({
      provider: "github",
      event: "pull_request",
      via: "header",
      matchedOn: "x-github-event",
    });
  });

  it("extracts body-based event names", () => {
    expect(
      detectWebhookInfo(
        makeRequest({
          headers: {
            "stripe-signature": "t=123,v1=abc",
          },
          body: '{"type":"checkout.session.completed"}',
        })
      )
    ).toEqual({
      provider: "stripe",
      event: "checkout.session.completed",
      via: "header",
      matchedOn: "stripe-signature",
    });
  });

  it("normalizes gitlab hook names into event identifiers", () => {
    expect(
      detectWebhookInfo(
        makeRequest({
          headers: {
            "x-gitlab-event": "Merge Request Hook",
            "x-gitlab-token": "secret",
          },
        })
      )
    ).toEqual({
      provider: "gitlab",
      event: "merge_request",
      via: "header",
      matchedOn: "x-gitlab-event",
    });
  });

  it("extracts sendgrid event names from the first body item", () => {
    expect(
      detectWebhookInfo(
        makeRequest({
          body: '[{"sg_event_id":"abc123","event":"bounce","email":"test@example.com"}]',
        })
      )
    ).toEqual({
      provider: "sendgrid",
      event: "bounce",
      via: "body",
      matchedOn: "body[].sg_event_id",
    });
  });

  it("extracts Typeform event names from the request body", () => {
    expect(
      detectWebhookInfo(
        makeRequest({
          headers: {
            "typeform-signature": "sha256=abc123",
          },
          body: '{"event_type":"form_response","form_response":{"token":"abc"}}',
        })
      )
    ).toEqual({
      provider: "typeform",
      event: "form_response",
      via: "header",
      matchedOn: "typeform-signature",
    });
  });

  it("returns null when no provider matches", () => {
    expect(
      detectWebhookInfo(
        makeRequest({
          headers: { "content-type": "application/json" },
          body: '{"ok":true}',
        })
      )
    ).toBeNull();
  });
});

describe("tier-3 provider detection", () => {
  it("detects DocuSign from x-docusign-signature-1", () => {
    const req = makeRequest({
      headers: { "X-DocuSign-Signature-1": "abc" },
      body: JSON.stringify({ event: "envelope-completed" }),
    });
    expect(detectWebhookProvider(req)).toBe("docusign");
    expect(isDocuSignWebhook(req)).toBe(true);
    expect(detectWebhookInfo(req)).toEqual({
      provider: "docusign",
      event: "envelope-completed",
      via: "header",
      matchedOn: "x-docusign-signature-1",
    });
  });

  it("detects Adyen standard notifications from the notificationItems body", () => {
    const req = makeRequest({
      body: JSON.stringify({
        notificationItems: [
          {
            NotificationRequestItem: {
              eventCode: "AUTHORISATION",
              additionalData: { hmacSignature: "abc" },
            },
          },
        ],
      }),
      contentType: "application/json",
    });
    expect(detectWebhookProvider(req)).toBe("adyen");
    expect(isAdyenWebhook(req)).toBe(true);
    expect(detectWebhookInfo(req)).toEqual({
      provider: "adyen",
      event: "AUTHORISATION",
      via: "body",
      matchedOn: "notificationItems.0.NotificationRequestItem.additionalData.hmacSignature",
    });
  });

  it("detects PayPal from paypal-transmission headers", () => {
    const req = makeRequest({
      headers: {
        "paypal-transmission-id": "id",
        "paypal-transmission-time": "2024-05-16T05:19:23Z",
        "paypal-transmission-sig": "sig",
        "paypal-cert-url": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-test",
      },
      body: JSON.stringify({ event_type: "PAYMENT.CAPTURE.COMPLETED" }),
    });
    expect(detectWebhookProvider(req)).toBe("paypal");
    expect(isPayPalWebhook(req)).toBe(true);
    expect(detectWebhookInfo(req)).toEqual({
      provider: "paypal",
      event: "PAYMENT.CAPTURE.COMPLETED",
      via: "header",
      matchedOn: "paypal-transmission-sig",
    });
  });

  it("detects Plaid from Plaid-Verification and extracts webhook_type", () => {
    const req = makeRequest({
      headers: { "Plaid-Verification": "eyJhbGciOiJFUzI1NiJ9.eyJpYXQiOjF9.sig" },
      body: JSON.stringify({ webhook_type: "TRANSACTIONS", webhook_code: "DEFAULT_UPDATE" }),
    });
    expect(detectWebhookProvider(req)).toBe("plaid");
    expect(isPlaidWebhook(req)).toBe(true);
    expect(detectWebhookInfo(req)).toEqual({
      provider: "plaid",
      event: "TRANSACTIONS",
      via: "header",
      matchedOn: "plaid-verification",
    });
  });
});

describe("tier-1 provider detection", () => {
  it("detects Meta webhooks from body object + entry, not as GitHub", () => {
    const req = makeRequest({
      headers: { "x-hub-signature-256": "sha256=deadbeef" },
      body: JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1" }] }),
      contentType: "application/json",
    });
    expect(detectWebhookProvider(req)).toBe("meta");
    expect(isMetaWebhook(req)).toBe(true);
  });

  it("detects Meta page and instagram objects", () => {
    expect(
      detectWebhookProvider(makeRequest({ body: JSON.stringify({ object: "page", entry: [{}] }) }))
    ).toBe("meta");
    expect(
      detectWebhookProvider(
        makeRequest({ body: JSON.stringify({ object: "instagram", entry: [{}] }) })
      )
    ).toBe("meta");
  });

  it("does not treat a GitHub-shaped body as Meta (falls back to github)", () => {
    const req = makeRequest({
      headers: { "x-hub-signature-256": "sha256=abc" },
      body: JSON.stringify({ ref: "refs/heads/main", repository: {} }),
    });
    expect(detectWebhookProvider(req)).toBe("github");
  });

  it("detects Lemon Squeezy from body.meta.event_name", () => {
    const req = makeRequest({
      headers: { "x-signature": "abc" },
      body: JSON.stringify({ meta: { event_name: "order_created" }, data: {} }),
    });
    expect(detectWebhookProvider(req)).toBe("lemonsqueezy");
    expect(isLemonSqueezyWebhook(req)).toBe(true);
    expect(detectWebhookInfo(req)?.event).toBe("order_created");
  });

  it("detects Coinbase Commerce from x-cc-webhook-signature + event.type", () => {
    const req = makeRequest({
      headers: { "x-cc-webhook-signature": "abc" },
      body: '{"event":{"type":"charge:confirmed"}}',
    });
    expect(detectWebhookProvider(req)).toBe("coinbase-commerce");
    expect(isCoinbaseCommerceWebhook(req)).toBe(true);
    expect(detectWebhookInfo(req)?.event).toBe("charge:confirmed");
  });

  it("detects Razorpay from x-razorpay-signature + event", () => {
    const req = makeRequest({
      headers: { "x-razorpay-signature": "abc" },
      body: '{"event":"payment.captured"}',
    });
    expect(detectWebhookProvider(req)).toBe("razorpay");
    expect(isRazorpayWebhook(req)).toBe(true);
    expect(detectWebhookInfo(req)?.event).toBe("payment.captured");
  });

  it("detects Cal.com from x-cal-signature-256 + triggerEvent", () => {
    const req = makeRequest({
      headers: { "x-cal-signature-256": "abc" },
      body: '{"triggerEvent":"BOOKING_CREATED"}',
    });
    expect(detectWebhookProvider(req)).toBe("cal");
    expect(isCalWebhook(req)).toBe(true);
    expect(detectWebhookInfo(req)?.event).toBe("BOOKING_CREATED");
  });

  it("detects Intercom from sha1= x-hub-signature + topic", () => {
    const req = makeRequest({
      headers: { "x-hub-signature": "sha1=deadbeef" },
      body: '{"type":"notification_event","topic":"conversation.user.created"}',
    });
    expect(detectWebhookProvider(req)).toBe("intercom");
    expect(isIntercomWebhook(req)).toBe(true);
    expect(isBitbucketWebhook(req)).toBe(false);
    expect(detectWebhookInfo(req)?.event).toBe("conversation.user.created");
  });

  it("detects Intercom from a sha1= x-hub-signature alone", () => {
    const req = makeRequest({ headers: { "x-hub-signature": "sha1=abc" }, body: "{}" });
    expect(detectWebhookProvider(req)).toBe("intercom");
  });

  it("detects Telegram from x-telegram-bot-api-secret-token", () => {
    const req = makeRequest({
      headers: { "x-telegram-bot-api-secret-token": "secret" },
      body: '{"update_id":1,"message":{"text":"hi"}}',
    });
    expect(detectWebhookProvider(req)).toBe("telegram");
    expect(isTelegramWebhook(req)).toBe(true);
  });

  it("a real GitHub push (with legacy sha1 x-hub-signature) still detects as github, not intercom", () => {
    const req = makeRequest({
      headers: {
        "x-github-event": "push",
        "x-hub-signature": "sha1=deadbeef",
        "x-hub-signature-256": "sha256=cafef00d",
      },
      body: JSON.stringify({ ref: "refs/heads/main" }),
    });
    expect(detectWebhookProvider(req)).toBe("github");
  });

  it("does not classify a header-less notification_event body as Intercom", () => {
    expect(
      detectWebhookProvider(makeRequest({ body: '{"type":"notification_event"}' }))
    ).toBeNull();
  });
});

describe("Resend and Clerk share Svix headers", () => {
  const svixHeaders = {
    "svix-id": "msg_2abc",
    "svix-timestamp": "1700000000",
    "svix-signature": "v1,abc=",
  };

  it("detects Resend from the svix headers plus the Resend body shape", () => {
    const request = makeRequest({
      headers: svixHeaders,
      body: JSON.stringify({
        type: "email.delivered",
        created_at: "2026-02-22T23:41:12.126Z",
        data: { email_id: "56761188-7520-42d8-8898-ff6fc54ce618" },
      }),
    });
    expect(isResendWebhook(request)).toBe(true);
    expect(isClerkWebhook(request)).toBe(false);
    const info = detectWebhookInfo(request);
    expect(info?.provider).toBe("resend");
    expect(info?.via).toBe("body");
    expect(info?.event).toBe("email.delivered");
  });

  it("keeps Clerk events as Clerk, including Clerk's own email.created", () => {
    for (const type of ["user.created", "email.created"]) {
      const request = makeRequest({
        headers: svixHeaders,
        body: JSON.stringify({ object: "event", type, timestamp: 1654012591835, data: {} }),
      });
      expect(isResendWebhook(request)).toBe(false);
      expect(detectWebhookProvider(request)).toBe("clerk");
    }
  });

  it("does not treat a Resend-shaped body without svix headers as Resend", () => {
    const request = makeRequest({
      body: JSON.stringify({
        type: "email.sent",
        created_at: "2026-02-22T23:41:12.126Z",
        data: {},
      }),
    });
    expect(isResendWebhook(request)).toBe(false);
  });
});

describe("isWorkOSWebhook", () => {
  it("detects WorkOS by the workos-signature header, case-insensitively", () => {
    expect(
      isWorkOSWebhook(makeRequest({ headers: { "WorkOS-Signature": "t=1700000000000, v1=ab" } }))
    ).toBe(true);
    expect(isWorkOSWebhook(makeRequest())).toBe(false);
  });

  it("reads the event name from the body's event field", () => {
    const info = detectWebhookInfo(
      makeRequest({
        headers: { "workos-signature": "t=1700000000000, v1=ab" },
        body: JSON.stringify({ event: "dsync.user.created", id: "event_01", data: {} }),
      })
    );
    expect(info?.provider).toBe("workos");
    expect(info?.matchedOn).toBe("workos-signature");
    expect(info?.event).toBe("dsync.user.created");
  });
});
