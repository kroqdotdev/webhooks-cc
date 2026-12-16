import { describe, expect, it } from "vitest";
import {
  buildTemplateSendOptions,
  TEMPLATE_METADATA,
  TEMPLATE_PROVIDERS,
  VERIFY_PROVIDERS,
} from "../templates";
import {
  verifyStripeSignature,
  verifyGitHubSignature,
  verifyShopifySignature,
  verifyTwilioSignature,
  verifySlackSignature,
  verifyPaddleSignature,
  verifyLinearSignature,
  verifyClerkSignature,
  verifyVercelSignature,
  verifyGitLabSignature,
  verifyTypeformSignature,
  verifyMetaSignature,
  verifyLemonSqueezySignature,
  verifyCoinbaseCommerceSignature,
  verifyRazorpaySignature,
  verifyCalSignature,
  verifyIntercomSignature,
  verifyTelegramSignature,
  verifySquareSignature,
  verifyHubSpotSignature,
  verifyMailgunSignature,
  verifyCalendlySignature,
  verifyMuxSignature,
  verifySentrySignature,
  verifyBitbucketSignature,
  verifyDocuSignSignature,
  verifyAdyenSignature,
  verifyResendSignature,
  verifyWorkOSSignature,
  verifyStandardWebhookSignature,
  verifySignature,
} from "../verify";

const TEST_SECRET = "test_secret_123";
const ENDPOINT_URL = "https://go.webhooks.cc/w/test-slug";

// ─── Helpers ────────────────────────────────────────────────────────────

/** Wrapper that asserts headers and body are always present (they always are from buildTemplateSendOptions). */
async function buildTemplate(
  provider: string,
  options?: { template?: string; secret?: string; body?: unknown }
) {
  const result = await buildTemplateSendOptions(ENDPOINT_URL, {
    provider: provider as Parameters<typeof buildTemplateSendOptions>[1]["provider"],
    secret: options?.secret ?? TEST_SECRET,
    template: options?.template,
    body: options?.body,
  });
  return {
    ...result,
    headers: result.headers!,
    body: result.body as string,
  };
}

function parseBody(body: string): unknown {
  return JSON.parse(body);
}

function parseFormBody(body: string): Record<string, string> {
  const params = new URLSearchParams(body);
  const result: Record<string, string> = {};
  for (const [key, value] of params.entries()) {
    result[key] = value;
  }
  return result;
}

function getHeader(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return value;
    }
  }
  return undefined;
}

// ─── Stripe ─────────────────────────────────────────────────────────────

describe("Stripe templates", () => {
  const STRIPE_TEMPLATES = [
    "payment_intent.succeeded",
    "checkout.session.completed",
    "invoice.paid",
  ] as const;

  for (const template of STRIPE_TEMPLATES) {
    describe(`template: ${template}`, () => {
      it("produces valid JSON with correct Content-Type", async () => {
        const result = await buildTemplate("stripe", { template });
        expect(result.headers["content-type"]).toBe("application/json; charset=utf-8");
        expect(() => JSON.parse(result.body)).not.toThrow();
      });

      it("has correct Stripe event structure", async () => {
        const result = await buildTemplate("stripe", { template });
        const body = parseBody(result.body) as Record<string, unknown>;

        // Required Stripe event fields per https://docs.stripe.com/api/events/object
        expect(body).toHaveProperty("id");
        expect(typeof body.id).toBe("string");
        expect((body.id as string).startsWith("evt_")).toBe(true);

        expect(body.object).toBe("event");

        expect(body).toHaveProperty("api_version");
        expect(typeof body.api_version).toBe("string");

        expect(body).toHaveProperty("created");
        expect(typeof body.created).toBe("number");

        expect(body).toHaveProperty("data");
        const data = body.data as Record<string, unknown>;
        expect(data).toHaveProperty("object");
        expect(typeof data.object).toBe("object");

        expect(body).toHaveProperty("type");
        expect(body.type).toBe(template);

        expect(typeof body.livemode).toBe("boolean");
        expect(body.livemode).toBe(false);

        expect(body).toHaveProperty("pending_webhooks");
        expect(body).toHaveProperty("request");
      });

      it("has stripe-signature header", async () => {
        const result = await buildTemplate("stripe", { template });
        const sig = getHeader(result.headers, "stripe-signature");
        expect(sig).toBeDefined();
        expect(sig).toMatch(/^t=\d+,v1=[a-f0-9]+$/);
      });

      it("signature verifies correctly", async () => {
        const result = await buildTemplate("stripe", { template });
        const sig = getHeader(result.headers, "stripe-signature")!;
        expect(await verifyStripeSignature(result.body, sig, TEST_SECRET)).toBe(true);
        expect(await verifyStripeSignature(result.body, sig, "wrong_secret")).toBe(false);
      });
    });
  }

  it("payment_intent.succeeded data.object has payment_intent fields", async () => {
    const result = await buildTemplate("stripe", { template: "payment_intent.succeeded" });
    const body = parseBody(result.body) as Record<string, unknown>;
    const dataObj = (body.data as Record<string, unknown>).object as Record<string, unknown>;
    expect(dataObj.object).toBe("payment_intent");
    expect(dataObj).toHaveProperty("amount");
    expect(dataObj).toHaveProperty("amount_received");
    expect(dataObj).toHaveProperty("currency");
    expect(dataObj).toHaveProperty("status");
    expect(dataObj.status).toBe("succeeded");
  });

  it("snapshot events carry the current API version", async () => {
    for (const template of STRIPE_TEMPLATES) {
      const body = parseBody((await buildTemplate("stripe", { template })).body) as Record<
        string,
        unknown
      >;
      expect(body.api_version).toBe("2026-11-18.endive");
    }
  });

  it("invoice.paid has the Basil invoice shape: status, no paid flag", async () => {
    const result = await buildTemplate("stripe", { template: "invoice.paid" });
    const body = parseBody(result.body) as Record<string, unknown>;
    const invoice = (body.data as Record<string, unknown>).object as Record<string, unknown>;
    expect(invoice.object).toBe("invoice");
    expect(invoice.status).toBe("paid");
    expect(invoice.amount_paid).toBe(2000);
    expect(invoice).not.toHaveProperty("paid");
    expect(invoice.parent).toMatchObject({ type: "subscription_details" });
  });

  it("v1.billing.meter.error_report_triggered is a signed thin event", async () => {
    const template = "v1.billing.meter.error_report_triggered";
    const result = await buildTemplate("stripe", { template });
    expect(result.headers["content-type"]).toBe("application/json; charset=utf-8");
    const body = parseBody(result.body) as Record<string, unknown>;
    expect(body.object).toBe("v2.core.event");
    expect(body.type).toBe(template);
    expect(body.id).toMatch(/^evt_/);
    expect(typeof body.created).toBe("string");
    expect(body.livemode).toBe(false);
    expect(body.related_object).toMatchObject({ type: "billing.meter" });
    const related = body.related_object as { id: string; url: string };
    expect(related.id).toMatch(/^mtr_test_/);
    expect(related.url).toBe(`/v1/billing/meters/${related.id}`);
    expect(body).toHaveProperty("reason");
    expect(body.context).toBeNull();
    expect(body).not.toHaveProperty("data");
    expect(body).not.toHaveProperty("api_version");
    const sig = getHeader(result.headers, "stripe-signature")!;
    expect(await verifyStripeSignature(result.body, sig, TEST_SECRET)).toBe(true);
  });

  it("has user-agent header", async () => {
    const result = await buildTemplate("stripe");
    expect(getHeader(result.headers, "user-agent")).toMatch(/Stripe/);
  });
});

// ─── GitHub ─────────────────────────────────────────────────────────────

describe("GitHub templates", () => {
  describe("push template", () => {
    it("produces valid JSON with correct Content-Type", async () => {
      const result = await buildTemplate("github", { template: "push" });
      expect(result.headers["content-type"]).toBe("application/json");
      expect(() => JSON.parse(result.body)).not.toThrow();
    });

    it("has correct push payload shape", async () => {
      const result = await buildTemplate("github", { template: "push" });
      const body = parseBody(result.body) as Record<string, unknown>;

      expect(body).toHaveProperty("ref");
      expect(typeof body.ref).toBe("string");
      expect((body.ref as string).startsWith("refs/heads/")).toBe(true);

      expect(body).toHaveProperty("commits");
      expect(Array.isArray(body.commits)).toBe(true);
      expect((body.commits as unknown[]).length).toBeGreaterThan(0);

      expect(body).toHaveProperty("repository");
      const repo = body.repository as Record<string, unknown>;
      expect(repo).toHaveProperty("id");
      expect(repo).toHaveProperty("full_name");

      expect(body).toHaveProperty("pusher");
      const pusher = body.pusher as Record<string, unknown>;
      expect(pusher).toHaveProperty("name");
      expect(pusher).toHaveProperty("email");

      expect(body).toHaveProperty("head_commit");
      expect(body).toHaveProperty("before");
      expect(body).toHaveProperty("after");
      expect(body).toHaveProperty("sender");
    });

    it("has x-github-event and x-hub-signature-256 headers", async () => {
      const result = await buildTemplate("github", { template: "push" });
      expect(getHeader(result.headers, "x-github-event")).toBe("push");
      expect(getHeader(result.headers, "x-github-delivery")).toBeDefined();

      const sig = getHeader(result.headers, "x-hub-signature-256");
      expect(sig).toBeDefined();
      expect(sig).toMatch(/^sha256=[a-f0-9]+$/);
    });

    it("signature verifies correctly", async () => {
      const result = await buildTemplate("github", { template: "push" });
      const sig = getHeader(result.headers, "x-hub-signature-256")!;
      expect(await verifyGitHubSignature(result.body, sig, TEST_SECRET)).toBe(true);
      expect(await verifyGitHubSignature(result.body, sig, "wrong_secret")).toBe(false);
    });
  });

  describe("pull_request.opened template", () => {
    it("has correct PR payload shape", async () => {
      const result = await buildTemplate("github", { template: "pull_request.opened" });
      const body = parseBody(result.body) as Record<string, unknown>;

      expect(body).toHaveProperty("action");
      expect(body.action).toBe("opened");

      expect(body).toHaveProperty("pull_request");
      const pr = body.pull_request as Record<string, unknown>;
      expect(pr).toHaveProperty("id");
      expect(pr).toHaveProperty("number");
      expect(pr).toHaveProperty("state");
      expect(pr).toHaveProperty("title");
      expect(pr).toHaveProperty("head");
      expect(pr).toHaveProperty("base");

      expect(body).toHaveProperty("repository");
      expect(body).toHaveProperty("sender");
    });

    it("x-github-event is pull_request (not pull_request.opened)", async () => {
      const result = await buildTemplate("github", { template: "pull_request.opened" });
      expect(getHeader(result.headers, "x-github-event")).toBe("pull_request");
    });

    it("signature verifies correctly", async () => {
      const result = await buildTemplate("github", { template: "pull_request.opened" });
      const sig = getHeader(result.headers, "x-hub-signature-256")!;
      expect(await verifyGitHubSignature(result.body, sig, TEST_SECRET)).toBe(true);
    });
  });

  describe("ping template", () => {
    it("has correct ping payload shape", async () => {
      const result = await buildTemplate("github", { template: "ping" });
      const body = parseBody(result.body) as Record<string, unknown>;

      expect(body).toHaveProperty("zen");
      expect(typeof body.zen).toBe("string");
      expect(body).toHaveProperty("hook_id");
      expect(body).toHaveProperty("hook");
      expect(body).toHaveProperty("repository");
      expect(body).toHaveProperty("sender");
    });

    it("signature verifies correctly", async () => {
      const result = await buildTemplate("github", { template: "ping" });
      const sig = getHeader(result.headers, "x-hub-signature-256")!;
      expect(await verifyGitHubSignature(result.body, sig, TEST_SECRET)).toBe(true);
    });
  });
});

// ─── Shopify ────────────────────────────────────────────────────────────

describe("Shopify templates", () => {
  describe("orders/create template", () => {
    it("produces valid JSON with correct Content-Type", async () => {
      const result = await buildTemplate("shopify", { template: "orders/create" });
      expect(result.headers["content-type"]).toBe("application/json");
      expect(() => JSON.parse(result.body)).not.toThrow();
    });

    it("has correct order payload shape", async () => {
      const result = await buildTemplate("shopify", { template: "orders/create" });
      const body = parseBody(result.body) as Record<string, unknown>;

      expect(body).toHaveProperty("id");
      expect(typeof body.id).toBe("number");

      expect(body).toHaveProperty("email");
      expect(typeof body.email).toBe("string");

      expect(body).toHaveProperty("financial_status");

      expect(body).toHaveProperty("line_items");
      expect(Array.isArray(body.line_items)).toBe(true);
      const lineItems = body.line_items as Record<string, unknown>[];
      expect(lineItems.length).toBeGreaterThan(0);
      expect(lineItems[0]).toHaveProperty("title");
      expect(lineItems[0]).toHaveProperty("quantity");
      expect(lineItems[0]).toHaveProperty("price");
    });

    it("has x-shopify-topic and x-shopify-hmac-sha256 headers", async () => {
      const result = await buildTemplate("shopify", { template: "orders/create" });
      expect(getHeader(result.headers, "x-shopify-topic")).toBe("orders/create");
      expect(getHeader(result.headers, "x-shopify-hmac-sha256")).toBeDefined();
      expect(getHeader(result.headers, "x-shopify-shop-domain")).toBeDefined();
      expect(getHeader(result.headers, "x-shopify-api-version")).toBeDefined();
      expect(getHeader(result.headers, "x-shopify-webhook-id")).toBeDefined();
    });

    it("signature verifies correctly", async () => {
      const result = await buildTemplate("shopify", { template: "orders/create" });
      const sig = getHeader(result.headers, "x-shopify-hmac-sha256")!;
      expect(await verifyShopifySignature(result.body, sig, TEST_SECRET)).toBe(true);
      expect(await verifyShopifySignature(result.body, sig, "wrong_secret")).toBe(false);
    });
  });

  for (const template of ["orders/paid", "products/update", "app/uninstalled"] as const) {
    it(`${template} template produces valid signed JSON`, async () => {
      const result = await buildTemplate("shopify", { template });
      expect(result.headers["content-type"]).toBe("application/json");
      expect(() => JSON.parse(result.body)).not.toThrow();
      const sig = getHeader(result.headers, "x-shopify-hmac-sha256")!;
      expect(await verifyShopifySignature(result.body, sig, TEST_SECRET)).toBe(true);
    });
  }
});

// ─── Twilio ─────────────────────────────────────────────────────────────

describe("Twilio templates", () => {
  const TWILIO_TEMPLATES = [
    "messaging.inbound",
    "messaging.status_callback",
    "voice.incoming_call",
  ] as const;

  for (const template of TWILIO_TEMPLATES) {
    describe(`template: ${template}`, () => {
      it("produces form-encoded body with correct Content-Type", async () => {
        const result = await buildTemplate("twilio", { template });
        expect(result.headers["content-type"]).toBe("application/x-www-form-urlencoded");

        // Should be parseable as URL params
        const params = parseFormBody(result.body);
        expect(Object.keys(params).length).toBeGreaterThan(0);
      });

      it("has required Twilio fields", async () => {
        const result = await buildTemplate("twilio", { template });
        const params = parseFormBody(result.body);

        // All Twilio webhooks include AccountSid
        expect(params).toHaveProperty("AccountSid");
        expect(params.AccountSid).toMatch(/^AC[a-f0-9]+$/);

        // All include From and To
        expect(params).toHaveProperty("From");
        expect(params).toHaveProperty("To");
      });

      it("has x-twilio-signature header", async () => {
        const result = await buildTemplate("twilio", { template });
        const sig = getHeader(result.headers, "x-twilio-signature");
        expect(sig).toBeDefined();
      });

      it("signature verifies correctly", async () => {
        const result = await buildTemplate("twilio", { template });
        const sig = getHeader(result.headers, "x-twilio-signature")!;
        expect(await verifyTwilioSignature(ENDPOINT_URL, result.body, sig, TEST_SECRET)).toBe(true);
        expect(await verifyTwilioSignature(ENDPOINT_URL, result.body, sig, "wrong_secret")).toBe(
          false
        );
      });
    });
  }

  it("messaging.inbound has MessageSid, Body fields", async () => {
    const result = await buildTemplate("twilio", { template: "messaging.inbound" });
    const params = parseFormBody(result.body);
    expect(params).toHaveProperty("MessageSid");
    expect(params.MessageSid).toMatch(/^SM[a-f0-9]+$/);
    expect(params).toHaveProperty("Body");
  });

  it("voice.incoming_call has CallSid, CallStatus fields", async () => {
    const result = await buildTemplate("twilio", { template: "voice.incoming_call" });
    const params = parseFormBody(result.body);
    expect(params).toHaveProperty("CallSid");
    expect(params.CallSid).toMatch(/^CA[a-f0-9]+$/);
    expect(params).toHaveProperty("CallStatus");
  });
});

// ─── Slack ──────────────────────────────────────────────────────────────

describe("Slack templates", () => {
  describe("event_callback template", () => {
    it("produces valid JSON with correct Content-Type", async () => {
      const result = await buildTemplate("slack", { template: "event_callback" });
      expect(result.headers["content-type"]).toBe("application/json");
      expect(() => JSON.parse(result.body)).not.toThrow();
    });

    it("has correct event_callback payload shape", async () => {
      const result = await buildTemplate("slack", { template: "event_callback" });
      const body = parseBody(result.body) as Record<string, unknown>;

      expect(body.type).toBe("event_callback");
      expect(body).toHaveProperty("team_id");
      expect(typeof body.team_id).toBe("string");

      expect(body).toHaveProperty("event");
      const event = body.event as Record<string, unknown>;
      expect(event).toHaveProperty("type");

      expect(body).toHaveProperty("event_id");
      expect(body).toHaveProperty("event_time");
      expect(body).toHaveProperty("api_app_id");
    });

    it("has x-slack-signature and x-slack-request-timestamp headers", async () => {
      const result = await buildTemplate("slack", { template: "event_callback" });
      const sig = getHeader(result.headers, "x-slack-signature");
      expect(sig).toBeDefined();
      expect(sig).toMatch(/^v0=[a-f0-9]+$/);
      expect(getHeader(result.headers, "x-slack-request-timestamp")).toBeDefined();
    });

    it("signature verifies correctly", async () => {
      const result = await buildTemplate("slack", { template: "event_callback" });
      expect(await verifySlackSignature(result.body, result.headers, TEST_SECRET)).toBe(true);
      expect(await verifySlackSignature(result.body, result.headers, "wrong_secret")).toBe(false);
    });
  });

  describe("slash_command template", () => {
    it("produces form-encoded body with correct Content-Type", async () => {
      const result = await buildTemplate("slack", { template: "slash_command" });
      expect(result.headers["content-type"]).toBe("application/x-www-form-urlencoded");

      const params = parseFormBody(result.body);
      expect(params).toHaveProperty("command");
      expect(params).toHaveProperty("text");
      expect(params).toHaveProperty("team_id");
      expect(params).toHaveProperty("user_id");
      expect(params).toHaveProperty("channel_id");
      expect(params).toHaveProperty("response_url");
    });

    it("signature verifies correctly for form-encoded body", async () => {
      const result = await buildTemplate("slack", { template: "slash_command" });
      expect(await verifySlackSignature(result.body, result.headers, TEST_SECRET)).toBe(true);
    });
  });

  describe("url_verification template", () => {
    it("has correct url_verification payload", async () => {
      const result = await buildTemplate("slack", { template: "url_verification" });
      const body = parseBody(result.body) as Record<string, unknown>;
      expect(body.type).toBe("url_verification");
      expect(body).toHaveProperty("challenge");
      expect(body).toHaveProperty("token");
    });
  });
});

// ─── Paddle ─────────────────────────────────────────────────────────────

describe("Paddle templates", () => {
  const PADDLE_TEMPLATES = [
    "transaction.completed",
    "subscription.created",
    "subscription.updated",
  ] as const;

  for (const template of PADDLE_TEMPLATES) {
    describe(`template: ${template}`, () => {
      it("produces valid JSON with correct Content-Type", async () => {
        const result = await buildTemplate("paddle", { template });
        expect(result.headers["content-type"]).toBe("application/json");
        expect(() => JSON.parse(result.body)).not.toThrow();
      });

      it("has correct Paddle event structure", async () => {
        const result = await buildTemplate("paddle", { template });
        const body = parseBody(result.body) as Record<string, unknown>;

        expect(body).toHaveProperty("event_id");
        expect(typeof body.event_id).toBe("string");

        expect(body).toHaveProperty("event_type");
        expect(body.event_type).toBe(template);

        expect(body).toHaveProperty("occurred_at");
        expect(typeof body.occurred_at).toBe("string");

        expect(body).toHaveProperty("data");
        expect(typeof body.data).toBe("object");

        expect(body).toHaveProperty("notification_id");
      });

      it("has paddle-signature header", async () => {
        const result = await buildTemplate("paddle", { template });
        const sig = getHeader(result.headers, "paddle-signature");
        expect(sig).toBeDefined();
        expect(sig).toMatch(/^ts=\d+;h1=[a-f0-9]+$/);
      });

      it("signature verifies correctly", async () => {
        const result = await buildTemplate("paddle", { template });
        const sig = getHeader(result.headers, "paddle-signature")!;
        expect(await verifyPaddleSignature(result.body, sig, TEST_SECRET)).toBe(true);
        expect(await verifyPaddleSignature(result.body, sig, "wrong_secret")).toBe(false);
      });
    });
  }
});

// ─── Linear ─────────────────────────────────────────────────────────────

describe("Linear templates", () => {
  const LINEAR_TEMPLATES = ["issue.create", "issue.update", "comment.create"] as const;

  for (const template of LINEAR_TEMPLATES) {
    describe(`template: ${template}`, () => {
      it("produces valid JSON with correct Content-Type", async () => {
        const result = await buildTemplate("linear", { template });
        expect(result.headers["content-type"]).toBe("application/json; charset=utf-8");
        expect(() => JSON.parse(result.body)).not.toThrow();
      });

      it("has correct Linear event structure", async () => {
        const result = await buildTemplate("linear", { template });
        const body = parseBody(result.body) as Record<string, unknown>;

        expect(body).toHaveProperty("action");
        expect(typeof body.action).toBe("string");

        expect(body).toHaveProperty("type");
        expect(typeof body.type).toBe("string");

        expect(body).toHaveProperty("data");
        expect(typeof body.data).toBe("object");

        // Unix milliseconds, a number, equal to the linear-timestamp header.
        expect(body).toHaveProperty("webhookTimestamp");
        expect(typeof body.webhookTimestamp).toBe("number");
        expect(getHeader(result.headers, "linear-timestamp")).toBe(String(body.webhookTimestamp));

        expect(typeof body.url).toBe("string");
        expect(typeof body.createdAt).toBe("string");
        expect(body.actor).toMatchObject({ type: "user" });
        expect(typeof body.organizationId).toBe("string");
        expect(typeof body.webhookId).toBe("string");
      });

      it("has Linear's delivery headers", async () => {
        const result = await buildTemplate("linear", { template });
        expect(getHeader(result.headers, "linear-delivery")).toMatch(/^[0-9a-f-]{36}$/);
        expect(getHeader(result.headers, "linear-event")).toBe(
          template.startsWith("comment.") ? "Comment" : "Issue"
        );
        expect(getHeader(result.headers, "user-agent")).toBe("Linear-Webhook");
      });

      it("has a bare hex linear-signature header, as Linear sends it", async () => {
        const result = await buildTemplate("linear", { template });
        const sig = getHeader(result.headers, "linear-signature");
        expect(sig).toBeDefined();
        expect(sig).toMatch(/^[a-f0-9]{64}$/);
      });

      it("signature verifies correctly", async () => {
        const result = await buildTemplate("linear", { template });
        const sig = getHeader(result.headers, "linear-signature")!;
        expect(await verifyLinearSignature(result.body, sig, TEST_SECRET)).toBe(true);
        expect(await verifyLinearSignature(result.body, sig, "wrong_secret")).toBe(false);
      });
    });
  }

  it("issue.create has Issue type", async () => {
    const result = await buildTemplate("linear", { template: "issue.create" });
    const body = parseBody(result.body) as Record<string, unknown>;
    expect(body.type).toBe("Issue");
    expect(body.action).toBe("create");
    const data = body.data as Record<string, unknown>;
    expect(data).toHaveProperty("id");
    expect(data).toHaveProperty("identifier");
    expect(data).toHaveProperty("title");
  });

  it("issue.update names the previous values in updatedFrom", async () => {
    const result = await buildTemplate("linear", { template: "issue.update" });
    const body = parseBody(result.body) as Record<string, unknown>;
    expect(body.updatedFrom).toMatchObject({ updatedAt: expect.any(String) });
  });

  it("comment.create has Comment type", async () => {
    const result = await buildTemplate("linear", { template: "comment.create" });
    const body = parseBody(result.body) as Record<string, unknown>;
    expect(body.type).toBe("Comment");
    expect(body.action).toBe("create");
    const data = body.data as Record<string, unknown>;
    expect(data).toHaveProperty("body");
    expect(data).toHaveProperty("issue");
    expect(data).toHaveProperty("user");
  });
});

// ─── SendGrid ───────────────────────────────────────────────────────────

describe("SendGrid templates", () => {
  const SENDGRID_TEMPLATES = ["delivered", "open", "bounce", "spam_report"] as const;

  for (const template of SENDGRID_TEMPLATES) {
    describe(`template: ${template}`, () => {
      it("produces valid JSON with correct Content-Type", async () => {
        const result = await buildTemplate("sendgrid", { template });
        expect(result.headers["content-type"]).toBe("application/json");
        expect(() => JSON.parse(result.body)).not.toThrow();
      });

      it("body is a JSON array (not object)", async () => {
        const result = await buildTemplate("sendgrid", { template });
        const body = parseBody(result.body);
        expect(Array.isArray(body)).toBe(true);
        expect((body as unknown[]).length).toBeGreaterThan(0);
      });

      it("each event has required SendGrid fields", async () => {
        const result = await buildTemplate("sendgrid", { template });
        const events = parseBody(result.body) as Record<string, unknown>[];
        for (const event of events) {
          expect(event).toHaveProperty("email");
          expect(typeof event.email).toBe("string");

          expect(event).toHaveProperty("timestamp");
          expect(typeof event.timestamp).toBe("number");

          expect(event).toHaveProperty("event");
          expect(typeof event.event).toBe("string");

          expect(event).toHaveProperty("sg_event_id");
          expect(typeof event.sg_event_id).toBe("string");
        }
      });

      it("has NO signature headers (SendGrid is unsigned)", async () => {
        const result = await buildTemplate("sendgrid", { template });
        // SendGrid should not have any signature-related headers
        expect(getHeader(result.headers, "x-twilio-email-event-webhook-signature")).toBeUndefined();
        expect(getHeader(result.headers, "stripe-signature")).toBeUndefined();
        expect(getHeader(result.headers, "x-hub-signature-256")).toBeUndefined();
        expect(getHeader(result.headers, "webhook-signature")).toBeUndefined();
      });
    });
  }
});

// ─── Clerk ──────────────────────────────────────────────────────────────

describe("Clerk templates", () => {
  const CLERK_TEMPLATES = [
    "user.created",
    "user.updated",
    "user.deleted",
    "session.created",
    "organization.created",
  ] as const;
  const CLERK_SECRET = `whsec_${Buffer.from("clerk-test-secret-key").toString("base64")}`;

  for (const template of CLERK_TEMPLATES) {
    describe(`template: ${template}`, () => {
      it("produces valid JSON with correct Content-Type", async () => {
        const result = await buildTemplate("clerk", { secret: CLERK_SECRET, template });
        expect(result.headers["content-type"]).toBe("application/json");
        expect(() => JSON.parse(result.body)).not.toThrow();
      });

      it("has correct Clerk event structure", async () => {
        const result = await buildTemplate("clerk", { secret: CLERK_SECRET, template });
        const body = parseBody(result.body) as Record<string, unknown>;

        expect(body).toHaveProperty("data");
        expect(typeof body.data).toBe("object");

        expect(body.object).toBe("event");

        expect(body).toHaveProperty("type");
        expect(body.type).toBe(template);

        expect(body).toHaveProperty("timestamp");
        expect(typeof body.timestamp).toBe("number");

        expect(body.instance_id).toMatch(/^ins_/);
        expect(body.event_attributes).toMatchObject({
          http_request: { client_ip: expect.any(String), user_agent: expect.any(String) },
        });
      });

      it("has only the svix-* headers, as Clerk sends them", async () => {
        const result = await buildTemplate("clerk", { secret: CLERK_SECRET, template });

        expect(getHeader(result.headers, "svix-id")).toMatch(/^msg_/);
        expect(getHeader(result.headers, "svix-timestamp")).toMatch(/^\d+$/);
        expect(getHeader(result.headers, "svix-signature")).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);

        expect(getHeader(result.headers, "webhook-id")).toBeUndefined();
        expect(getHeader(result.headers, "webhook-timestamp")).toBeUndefined();
        expect(getHeader(result.headers, "webhook-signature")).toBeUndefined();
      });

      it("signature verifies correctly via verifyClerkSignature", async () => {
        const result = await buildTemplate("clerk", { secret: CLERK_SECRET, template });
        expect(await verifyClerkSignature(result.body, result.headers, CLERK_SECRET)).toBe(true);
        expect(await verifyClerkSignature(result.body, result.headers, "whsec_wrongsecret")).toBe(
          false
        );
      });

      it("signature verifies correctly via verifySignature dispatcher", async () => {
        const result = await buildTemplate("clerk", { secret: CLERK_SECRET, template });
        const verification = await verifySignature(
          { body: result.body, headers: result.headers },
          { provider: "clerk", secret: CLERK_SECRET }
        );
        expect(verification.valid).toBe(true);
      });
    });
  }

  it("user.created data has user object shape", async () => {
    const result = await buildTemplate("clerk", { secret: CLERK_SECRET, template: "user.created" });
    const body = parseBody(result.body) as Record<string, unknown>;
    const data = body.data as Record<string, unknown>;
    expect(data.object).toBe("user");
    expect(data).toHaveProperty("id");
    expect(data).toHaveProperty("email_addresses");
    expect(Array.isArray(data.email_addresses)).toBe(true);
    expect(data).toHaveProperty("first_name");
    expect(data).toHaveProperty("last_name");
  });
});

// ─── Discord ────────────────────────────────────────────────────────────

describe("Discord templates", () => {
  describe("interaction_create template", () => {
    it("produces valid JSON with correct Content-Type", async () => {
      const result = await buildTemplate("discord", { template: "interaction_create" });
      expect(result.headers["content-type"]).toBe("application/json");
      expect(() => JSON.parse(result.body)).not.toThrow();
    });

    it("has correct interaction payload shape", async () => {
      const result = await buildTemplate("discord", { template: "interaction_create" });
      const body = parseBody(result.body) as Record<string, unknown>;

      // APPLICATION_COMMAND type is 2
      expect(body.type).toBe(2);

      expect(body).toHaveProperty("application_id");
      expect(body).toHaveProperty("id");

      expect(body).toHaveProperty("data");
      const data = body.data as Record<string, unknown>;
      expect(data).toHaveProperty("name");

      // Snowflakes are decimal strings, and a guild interaction names the
      // member, the app's permissions and who installed it.
      expect(body.id).toMatch(/^\d{17,20}$/);
      expect(body.application_id).toMatch(/^\d{17,20}$/);
      expect(body.guild_id).toMatch(/^\d{17,20}$/);
      expect(typeof body.app_permissions).toBe("string");
      expect(body.entitlements).toEqual([]);
      expect(body.authorizing_integration_owners).toEqual({ "0": body.guild_id });
      expect(typeof body.attachment_size_limit).toBe("number");
      expect(body.locale).toBe("en-US");
      expect(body.context).toBe(0);
      expect((body.member as Record<string, unknown>).user).toMatchObject({
        id: expect.stringMatching(/^\d+$/),
      });
    });

    it("has NO signature headers (Discord uses Ed25519, not HMAC)", async () => {
      const result = await buildTemplate("discord", { template: "interaction_create" });
      // Discord templates should NOT have HMAC signature headers
      // Discord uses Ed25519 which requires a key pair, not a shared secret
      expect(getHeader(result.headers, "x-signature-ed25519")).toBeUndefined();
      expect(getHeader(result.headers, "stripe-signature")).toBeUndefined();
      expect(getHeader(result.headers, "webhook-signature")).toBeUndefined();

      // But should have x-signature-timestamp for informational purposes
      expect(getHeader(result.headers, "x-signature-timestamp")).toBeDefined();
    });
  });

  describe("ping template", () => {
    it("has type 1 (ping)", async () => {
      const result = await buildTemplate("discord", { template: "ping" });
      const body = parseBody(result.body) as Record<string, unknown>;
      expect(body.type).toBe(1);
      expect(body).toHaveProperty("application_id");
    });
  });

  describe("message_component template", () => {
    it("has type 3 (MESSAGE_COMPONENT)", async () => {
      const result = await buildTemplate("discord", { template: "message_component" });
      const body = parseBody(result.body) as Record<string, unknown>;
      expect(body.type).toBe(3);
      const data = body.data as Record<string, unknown>;
      expect(data).toHaveProperty("custom_id");
      expect(data).toHaveProperty("component_type");
      expect(body.message).toMatchObject({ id: expect.stringMatching(/^\d+$/) });
    });
  });

  describe("application_authorized template", () => {
    it("is a Webhook Event wrapping APPLICATION_AUTHORIZED, unsigned", async () => {
      const result = await buildTemplate("discord", { template: "application_authorized" });
      const body = parseBody(result.body) as Record<string, unknown>;
      expect(body.version).toBe(1);
      expect(body.type).toBe(1);
      expect(body.application_id).toMatch(/^\d+$/);
      const event = body.event as Record<string, unknown>;
      expect(event.type).toBe("APPLICATION_AUTHORIZED");
      expect(new Date(event.timestamp as string).toISOString()).toBe(event.timestamp);
      expect(event.data).toMatchObject({
        integration_type: 0,
        scopes: expect.arrayContaining(["applications.commands"]),
        user: { id: expect.stringMatching(/^\d+$/) },
      });
      expect(getHeader(result.headers, "x-signature-ed25519")).toBeUndefined();
      expect(getHeader(result.headers, "x-webhooks-cc-template-template")).toBe(
        "application_authorized"
      );
    });
  });
});

// ─── Vercel ─────────────────────────────────────────────────────────────

describe("Vercel templates", () => {
  const VERCEL_TEMPLATES = [
    "deployment.created",
    "deployment.succeeded",
    "deployment.error",
  ] as const;

  for (const template of VERCEL_TEMPLATES) {
    describe(`template: ${template}`, () => {
      it("produces valid JSON with correct Content-Type", async () => {
        const result = await buildTemplate("vercel", { template });
        expect(result.headers["content-type"]).toBe("application/json");
        expect(() => JSON.parse(result.body)).not.toThrow();
      });

      it("has correct Vercel event structure", async () => {
        const result = await buildTemplate("vercel", { template });
        const body = parseBody(result.body) as Record<string, unknown>;

        expect(body).toHaveProperty("id");
        expect(typeof body.id).toBe("string");

        expect(body).toHaveProperty("type");
        expect(body.type).toBe(template);

        expect(body).toHaveProperty("createdAt");
        expect(typeof body.createdAt).toBe("number");

        expect(body).toHaveProperty("payload");
        const payload = body.payload as Record<string, unknown>;
        expect(payload).toHaveProperty("deployment");
        expect(payload).toHaveProperty("project");
        expect(payload).toHaveProperty("team");
        const deployment = payload.deployment as Record<string, unknown>;
        expect(deployment).toHaveProperty("id");
        expect(deployment).toHaveProperty("name");

        expect(typeof body.region).toBe("string");
        expect(payload.user).toMatchObject({ id: expect.any(String) });
        expect(payload.team).toEqual({ id: expect.stringMatching(/^team_/) });
        expect(payload.project).toEqual({ id: expect.stringMatching(/^prj_/) });
        expect(payload.links).toMatchObject({
          deployment: expect.any(String),
          project: expect.any(String),
        });
        expect(payload.target).toBe("production");
        expect(payload.plan).toBe("pro");
        expect(Array.isArray(payload.regions)).toBe(true);
        expect(payload.alias !== undefined).toBe(template === "deployment.created");
      });

      it("has x-vercel-signature header", async () => {
        const result = await buildTemplate("vercel", { template });
        const sig = getHeader(result.headers, "x-vercel-signature");
        expect(sig).toBeDefined();
        expect(sig).toMatch(/^[a-f0-9]+$/);
      });

      it("signature verifies correctly", async () => {
        const result = await buildTemplate("vercel", { template });
        const sig = getHeader(result.headers, "x-vercel-signature")!;
        expect(await verifyVercelSignature(result.body, sig, TEST_SECRET)).toBe(true);
        expect(await verifyVercelSignature(result.body, sig, "wrong_secret")).toBe(false);
      });
    });
  }

  it("payloads carry only documented deployment fields", async () => {
    for (const template of VERCEL_TEMPLATES) {
      const body = parseBody((await buildTemplate("vercel", { template })).body) as Record<
        string,
        unknown
      >;
      const deployment = (body.payload as Record<string, unknown>).deployment as Record<
        string,
        unknown
      >;
      expect(Object.keys(deployment).sort()).toEqual(["id", "meta", "name", "url"]);
    }
  });
});

// ─── GitLab ─────────────────────────────────────────────────────────────

describe("GitLab templates", () => {
  describe("push template", () => {
    it("produces valid JSON with correct Content-Type", async () => {
      const result = await buildTemplate("gitlab", { template: "push" });
      expect(result.headers["content-type"]).toBe("application/json");
      expect(() => JSON.parse(result.body)).not.toThrow();
    });

    it("has correct GitLab push payload shape", async () => {
      const result = await buildTemplate("gitlab", { template: "push" });
      const body = parseBody(result.body) as Record<string, unknown>;

      expect(body.object_kind).toBe("push");

      expect(body).toHaveProperty("project");
      const project = body.project as Record<string, unknown>;
      expect(project).toHaveProperty("id");
      expect(project).toHaveProperty("name");
      expect(project).toHaveProperty("web_url");

      expect(body).toHaveProperty("commits");
      expect(Array.isArray(body.commits)).toBe(true);
      expect((body.commits as unknown[]).length).toBeGreaterThan(0);

      expect(body).toHaveProperty("ref");
      expect(body).toHaveProperty("before");
      expect(body).toHaveProperty("after");
      expect(body).toHaveProperty("user_name");
      expect(body).toHaveProperty("total_commits_count");
    });

    it("has x-gitlab-token and x-gitlab-event headers", async () => {
      const result = await buildTemplate("gitlab", { template: "push" });
      expect(getHeader(result.headers, "x-gitlab-token")).toBe(TEST_SECRET);
      expect(getHeader(result.headers, "x-gitlab-event")).toBe("Push Hook");
      // A secret token signs nothing.
      expect(getHeader(result.headers, "webhook-signature")).toBeUndefined();
    });

    it("has GitLab's delivery headers", async () => {
      const result = await buildTemplate("gitlab", { template: "push" });
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      expect(getHeader(result.headers, "x-gitlab-instance")).toBe("https://gitlab.com");
      expect(getHeader(result.headers, "x-gitlab-webhook-uuid")).toMatch(uuid);
      expect(getHeader(result.headers, "x-gitlab-event-uuid")).toMatch(uuid);
      expect(getHeader(result.headers, "webhook-id")).toMatch(uuid);
      expect(getHeader(result.headers, "idempotency-key")).toBe(
        getHeader(result.headers, "webhook-id")
      );
      expect(getHeader(result.headers, "webhook-timestamp")).toMatch(/^\d+$/);
      expect(getHeader(result.headers, "user-agent")).toBe("GitLab/19.6.0");
    });

    it("push payload carries GitLab's documented fields", async () => {
      const body = parseBody((await buildTemplate("gitlab", { template: "push" })).body) as Record<
        string,
        unknown
      >;
      expect(body).toMatchObject({
        user_username: expect.any(String),
        user_avatar: expect.any(String),
        ref_protected: true,
        message: null,
        push_options: {},
        repository: { git_http_url: expect.any(String), git_ssh_url: expect.any(String) },
        project: {
          path_with_namespace: "webhooks-cc/demo-repo",
          git_http_url: expect.any(String),
          git_ssh_url: expect.any(String),
        },
      });
    });

    it("signs Standard Webhooks headers with a whsec_ signing token instead of sending it", async () => {
      const signingToken = `whsec_${Buffer.from("gitlab-signing-token-key").toString("base64")}`;
      const result = await buildTemplateSendOptions(ENDPOINT_URL, {
        provider: "gitlab",
        secret: signingToken,
        template: "push",
        messageId: "f5e5f430-f57b-4e6e-9fac-d9128cd7232f",
        timestamp: 1767225600,
      });
      const headers = result.headers!;
      expect(getHeader(headers, "x-gitlab-token")).toBeUndefined();
      expect(getHeader(headers, "webhook-id")).toBe("f5e5f430-f57b-4e6e-9fac-d9128cd7232f");
      expect(getHeader(headers, "idempotency-key")).toBe("f5e5f430-f57b-4e6e-9fac-d9128cd7232f");
      expect(getHeader(headers, "webhook-timestamp")).toBe("1767225600");
      expect(getHeader(headers, "webhook-signature")).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
      // The same signature a Standard Webhooks receiver checks.
      expect(
        await verifyStandardWebhookSignature(result.body as string, headers, signingToken)
      ).toBe(true);
    });

    it("signature verifies correctly (token match)", async () => {
      const result = await buildTemplate("gitlab", { template: "push" });
      const token = getHeader(result.headers, "x-gitlab-token")!;
      expect(await verifyGitLabSignature(result.body, token, TEST_SECRET)).toBe(true);
      expect(await verifyGitLabSignature(result.body, token, "wrong_secret")).toBe(false);
    });
  });

  describe("merge_request template", () => {
    it("has correct merge_request payload shape", async () => {
      const result = await buildTemplate("gitlab", { template: "merge_request" });
      const body = parseBody(result.body) as Record<string, unknown>;

      expect(body.object_kind).toBe("merge_request");
      expect(body).toHaveProperty("object_attributes");
      const attrs = body.object_attributes as Record<string, unknown>;
      expect(attrs).toHaveProperty("title");
      expect(attrs).toHaveProperty("state");
      expect(attrs).toHaveProperty("action");
      expect(attrs).toHaveProperty("source_branch");
      expect(attrs).toHaveProperty("target_branch");
    });

    it("has x-gitlab-event set to Merge Request Hook", async () => {
      const result = await buildTemplate("gitlab", { template: "merge_request" });
      expect(getHeader(result.headers, "x-gitlab-event")).toBe("Merge Request Hook");
    });

    it("carries labels, changes, assignees and reviewers", async () => {
      const result = await buildTemplate("gitlab", { template: "merge_request" });
      const body = parseBody(result.body) as Record<string, unknown>;
      expect(body.labels).toEqual([]);
      expect(body.changes).toEqual({});
      expect(Array.isArray(body.assignees)).toBe(true);
      expect(body.reviewers).toEqual([]);
    });

    it("signature verifies correctly", async () => {
      const result = await buildTemplate("gitlab", { template: "merge_request" });
      const token = getHeader(result.headers, "x-gitlab-token")!;
      expect(await verifyGitLabSignature(result.body, token, TEST_SECRET)).toBe(true);
    });
  });
});

// ─── Typeform ───────────────────────────────────────────────────────────

describe("Typeform templates", () => {
  const TYPEFORM_TEMPLATES = ["form_response", "form_response_partial", "payment"] as const;

  for (const template of TYPEFORM_TEMPLATES) {
    describe(`template: ${template}`, () => {
      it("produces a Typeform response payload", async () => {
        const result = await buildTemplate("typeform", { template });
        const body = parseBody(result.body) as Record<string, unknown>;

        expect(result.headers["content-type"]).toBe("application/json");
        expect(body).toHaveProperty("event_id");
        expect(body).toHaveProperty("event_type");
        expect(body).toHaveProperty("form_response");
      });

      it("has a valid typeform-signature header", async () => {
        const result = await buildTemplate("typeform", { template });
        const signature = getHeader(result.headers, "typeform-signature");

        expect(signature).toMatch(/^sha256=[A-Za-z0-9+/=]+$/);
        expect(await verifyTypeformSignature(result.body, signature, TEST_SECRET)).toBe(true);
        expect(await verifyTypeformSignature(result.body, signature, "wrong_secret")).toBe(false);
      });
    });
  }

  it("form_response_partial carries Typeform's event_type", async () => {
    const result = await buildTemplate("typeform", { template: "form_response_partial" });
    const body = parseBody(result.body) as Record<string, unknown>;
    expect(body.event_type).toBe("form_response_partial");
    expect((body.form_response as Record<string, unknown>).submitted_at).toBeNull();
  });

  it("the old partial_response name still works and sends the new name", async () => {
    const result = await buildTemplate("typeform", { template: "partial_response" });
    const body = parseBody(result.body) as Record<string, unknown>;
    expect(body.event_type).toBe("form_response_partial");
    expect(getHeader(result.headers, "x-webhooks-cc-template-template")).toBe(
      "form_response_partial"
    );
    expect(TEMPLATE_METADATA.typeform.templates).not.toContain("partial_response");
  });

  it("a completed response carries the fields of Typeform's example payload", async () => {
    const result = await buildTemplate("typeform", { template: "form_response" });
    const formResponse = (parseBody(result.body) as Record<string, unknown>)
      .form_response as Record<string, unknown>;
    expect(formResponse.response_url).toMatch(/^https:\/\/admin\.typeform\.com\/form\//);
    expect(formResponse.calculated).toEqual({ score: 0 });
    expect(Array.isArray(formResponse.variables)).toBe(true);
    expect(formResponse.ending).toMatchObject({ id: expect.any(String), ref: expect.any(String) });
  });
});

// ─── Cross-cutting: verifySignature dispatcher ─────────────────────────

describe("verifySignature dispatcher for all signed providers", () => {
  const CLERK_SECRET = `whsec_${Buffer.from("clerk-test-secret-key").toString("base64")}`;

  const signedProviders = [
    { provider: "stripe" as const, secret: TEST_SECRET },
    { provider: "github" as const, secret: TEST_SECRET },
    { provider: "shopify" as const, secret: TEST_SECRET },
    { provider: "twilio" as const, secret: TEST_SECRET, url: ENDPOINT_URL },
    { provider: "slack" as const, secret: TEST_SECRET },
    { provider: "paddle" as const, secret: TEST_SECRET },
    { provider: "linear" as const, secret: TEST_SECRET },
    { provider: "clerk" as const, secret: CLERK_SECRET },
    { provider: "vercel" as const, secret: TEST_SECRET },
    { provider: "gitlab" as const, secret: TEST_SECRET },
    { provider: "typeform" as const, secret: TEST_SECRET },
    { provider: "meta" as const, secret: TEST_SECRET },
    { provider: "lemonsqueezy" as const, secret: TEST_SECRET },
    { provider: "coinbase-commerce" as const, secret: TEST_SECRET },
    { provider: "razorpay" as const, secret: TEST_SECRET },
    { provider: "cal" as const, secret: TEST_SECRET },
    { provider: "intercom" as const, secret: TEST_SECRET },
    { provider: "telegram" as const, secret: TEST_SECRET },
  ] as const;

  for (const providerConfig of signedProviders) {
    it(`verifies ${providerConfig.provider} template via generic dispatcher`, async () => {
      const result = await buildTemplate(providerConfig.provider, {
        secret: providerConfig.secret,
      });

      const options: Record<string, unknown> = {
        provider: providerConfig.provider,
        secret: providerConfig.secret,
      };
      if ("url" in providerConfig) {
        options.url = providerConfig.url;
      }

      const verification = await verifySignature(
        { body: result.body, headers: result.headers },
        options as Parameters<typeof verifySignature>[1]
      );
      expect(verification.valid).toBe(true);
    });
  }
});

// ─── Cross-cutting: method defaults and template metadata ───────────────

describe("cross-cutting template properties", () => {
  const ALL_PROVIDERS = [
    "stripe",
    "github",
    "shopify",
    "twilio",
    "slack",
    "paddle",
    "linear",
    "sendgrid",
    "clerk",
    "discord",
    "vercel",
    "gitlab",
    "typeform",
    "meta",
    "lemonsqueezy",
    "coinbase-commerce",
    "razorpay",
    "cal",
    "intercom",
    "telegram",
  ] as const;

  for (const provider of ALL_PROVIDERS) {
    it(`${provider} defaults to POST method`, async () => {
      const secret =
        provider === "clerk"
          ? `whsec_${Buffer.from("clerk-test").toString("base64")}`
          : TEST_SECRET;
      const result = await buildTemplate(provider, { secret });
      expect(result.method).toBe("POST");
    });

    it(`${provider} includes x-webhooks-cc-template-provider header`, async () => {
      const secret =
        provider === "clerk"
          ? `whsec_${Buffer.from("clerk-test").toString("base64")}`
          : TEST_SECRET;
      const result = await buildTemplate(provider, { secret });
      expect(getHeader(result.headers, "x-webhooks-cc-template-provider")).toBe(provider);
    });
  }

  it("unsigned providers (sendgrid, discord) have no HMAC signature headers", async () => {
    for (const provider of ["sendgrid", "discord"] as const) {
      const result = await buildTemplate(provider);
      // These should NOT have any standard signing headers
      expect(getHeader(result.headers, "stripe-signature")).toBeUndefined();
      expect(getHeader(result.headers, "x-hub-signature-256")).toBeUndefined();
      expect(getHeader(result.headers, "x-shopify-hmac-sha256")).toBeUndefined();
      expect(getHeader(result.headers, "x-twilio-signature")).toBeUndefined();
      expect(getHeader(result.headers, "x-slack-signature")).toBeUndefined();
      expect(getHeader(result.headers, "paddle-signature")).toBeUndefined();
      expect(getHeader(result.headers, "linear-signature")).toBeUndefined();
      expect(getHeader(result.headers, "x-vercel-signature")).toBeUndefined();
      expect(getHeader(result.headers, "x-gitlab-token")).toBeUndefined();
      expect(getHeader(result.headers, "typeform-signature")).toBeUndefined();
    }
  });
});

// ─── Error handling ─────────────────────────────────────────────────────

describe("template error handling", () => {
  it("rejects unsupported template names", async () => {
    await expect(buildTemplate("stripe", { template: "nonexistent.template" })).rejects.toThrow(
      /Unsupported template/
    );
  });

  it("rejects unsupported sendgrid template", async () => {
    await expect(buildTemplate("sendgrid", { template: "nonexistent" })).rejects.toThrow(
      /Unsupported template/
    );
  });

  it("rejects unsupported discord template", async () => {
    await expect(buildTemplate("discord", { template: "nonexistent" })).rejects.toThrow(
      /Unsupported template/
    );
  });
});

// ─── Tier-1 providers (Meta, Lemon Squeezy, Coinbase Commerce, Razorpay, Cal.com, Intercom, Telegram) ─

describe("tier-1 provider metadata", () => {
  const CASES = [
    {
      provider: "meta",
      header: "x-hub-signature-256",
      algorithm: "hmac-sha256",
      defaultTemplate: "whatsapp.messages",
    },
    {
      provider: "lemonsqueezy",
      header: "x-signature",
      algorithm: "hmac-sha256",
      defaultTemplate: "order_created",
    },
    {
      provider: "coinbase-commerce",
      header: "x-cc-webhook-signature",
      algorithm: "hmac-sha256",
      defaultTemplate: "charge:confirmed",
    },
    {
      provider: "razorpay",
      header: "x-razorpay-signature",
      algorithm: "hmac-sha256",
      defaultTemplate: "payment.captured",
    },
    {
      provider: "cal",
      header: "x-cal-signature-256",
      algorithm: "hmac-sha256",
      defaultTemplate: "BOOKING_CREATED",
    },
    {
      provider: "intercom",
      header: "x-hub-signature",
      algorithm: "hmac-sha1",
      defaultTemplate: "conversation.user.created",
    },
    {
      provider: "telegram",
      header: "x-telegram-bot-api-secret-token",
      algorithm: "token",
      defaultTemplate: "message",
    },
  ] as const;

  for (const { provider, header, algorithm, defaultTemplate } of CASES) {
    it(`${provider} is listed and has correct metadata`, () => {
      expect(TEMPLATE_PROVIDERS).toContain(provider);
      expect(VERIFY_PROVIDERS).toContain(provider);

      const meta = TEMPLATE_METADATA[provider];
      expect(meta.provider).toBe(provider);
      expect(meta.secretRequired).toBe(true);
      expect(meta.signatureHeader).toBe(header);
      expect(meta.signatureAlgorithm).toBe(algorithm);
      expect(meta.defaultTemplate).toBe(defaultTemplate);
      expect(meta.templates).toContain(defaultTemplate);
    });
  }
});

describe("tier-1 provider templates produce verifiable signed requests", () => {
  const PROVIDERS = [
    { provider: "meta", header: "x-hub-signature-256", verify: verifyMetaSignature },
    { provider: "lemonsqueezy", header: "x-signature", verify: verifyLemonSqueezySignature },
    {
      provider: "coinbase-commerce",
      header: "x-cc-webhook-signature",
      verify: verifyCoinbaseCommerceSignature,
    },
    { provider: "razorpay", header: "x-razorpay-signature", verify: verifyRazorpaySignature },
    { provider: "cal", header: "x-cal-signature-256", verify: verifyCalSignature },
    { provider: "intercom", header: "x-hub-signature", verify: verifyIntercomSignature },
    {
      provider: "telegram",
      header: "x-telegram-bot-api-secret-token",
      verify: verifyTelegramSignature,
    },
  ] as const;

  for (const { provider, header, verify } of PROVIDERS) {
    for (const template of TEMPLATE_METADATA[provider].templates) {
      it(`${provider}/${template} is valid JSON and the signature verifies`, async () => {
        const result = await buildTemplate(provider, { template });
        expect(result.headers["content-type"]).toBe("application/json");
        expect(() => JSON.parse(result.body)).not.toThrow();

        const sig = getHeader(result.headers, header);
        expect(sig).toBeDefined();
        expect(await verify(result.body, sig!, TEST_SECRET)).toBe(true);
        expect(await verify(result.body, sig!, "wrong_secret")).toBe(false);

        const verification = await verifySignature(
          { body: result.body, headers: result.headers },
          { provider, secret: TEST_SECRET }
        );
        expect(verification.valid).toBe(true);
      });
    }
  }

  it("intercom signature uses sha1= prefix (not sha256=)", async () => {
    const result = await buildTemplate("intercom");
    const sig = getHeader(result.headers, "x-hub-signature")!;
    expect(sig).toMatch(/^sha1=[a-f0-9]+$/);
  });

  it("telegram sends the raw secret token (no HMAC)", async () => {
    const result = await buildTemplate("telegram");
    expect(getHeader(result.headers, "x-telegram-bot-api-secret-token")).toBe(TEST_SECRET);
  });
});

// ─── Tier-2: Square (URL + body HMAC scheme) ────────────────────────────

describe("tier-2 Square provider metadata", () => {
  it("square is listed and has correct metadata", () => {
    expect(TEMPLATE_PROVIDERS).toContain("square");
    expect(VERIFY_PROVIDERS).toContain("square");

    const meta = TEMPLATE_METADATA.square;
    expect(meta.provider).toBe("square");
    expect(meta.secretRequired).toBe(true);
    expect(meta.signatureHeader).toBe("x-square-hmacsha256-signature");
    expect(meta.signatureAlgorithm).toBe("hmac-sha256");
    expect(meta.defaultTemplate).toBe("payment.created");
    expect(meta.templates).toContain("payment.created");
  });
});

describe("tier-2 Square templates produce verifiable signed requests", () => {
  for (const template of TEMPLATE_METADATA.square.templates) {
    it(`square/${template} is valid JSON and the signature verifies over URL + body`, async () => {
      const result = await buildTemplate("square", { template });
      expect(result.headers["content-type"]).toBe("application/json");
      expect(() => JSON.parse(result.body)).not.toThrow();

      const sig = getHeader(result.headers, "x-square-hmacsha256-signature");
      expect(sig).toBeDefined();
      expect(await verifySquareSignature(ENDPOINT_URL, result.body, sig!, TEST_SECRET)).toBe(true);
      expect(await verifySquareSignature(ENDPOINT_URL, result.body, sig!, "wrong_secret")).toBe(
        false
      );

      const verification = await verifySignature(
        { body: result.body, headers: result.headers },
        { provider: "square", secret: TEST_SECRET, url: ENDPOINT_URL }
      );
      expect(verification.valid).toBe(true);
    });

    it(`square/${template} names the affected object's id as data.id`, async () => {
      const result = await buildTemplate("square", { template });
      const data = JSON.parse(result.body).data;
      const object = data.object[data.type];
      expect(typeof data.id).toBe("string");
      expect(data.id).toBe(object.id);
    });
  }
});

// ─── Tier-2: HubSpot (method + URI + body + timestamp HMAC scheme) ───────

describe("tier-2 HubSpot provider metadata", () => {
  it("hubspot is listed and has correct metadata", () => {
    expect(TEMPLATE_PROVIDERS).toContain("hubspot");
    expect(VERIFY_PROVIDERS).toContain("hubspot");

    const meta = TEMPLATE_METADATA.hubspot;
    expect(meta.provider).toBe("hubspot");
    expect(meta.secretRequired).toBe(true);
    expect(meta.signatureHeader).toBe("x-hubspot-signature-v3");
    expect(meta.signatureAlgorithm).toBe("hmac-sha256");
    expect(meta.defaultTemplate).toBe("contact.creation");
    expect(meta.templates).toContain("contact.creation");
  });
});

describe("tier-2 HubSpot templates produce verifiable signed requests", () => {
  for (const template of TEMPLATE_METADATA.hubspot.templates) {
    it(`hubspot/${template} is valid JSON and the signature verifies over method+url+body+timestamp`, async () => {
      // Pass a fresh timestamp (seconds) for determinism without time-flakiness.
      const nowSec = Math.floor(Date.now() / 1000);
      const result = await buildTemplateSendOptions(ENDPOINT_URL, {
        provider: "hubspot",
        secret: TEST_SECRET,
        template,
        timestamp: nowSec,
      });
      const headers = result.headers!;
      const body = result.body as string;

      expect(headers["content-type"]).toBe("application/json");
      // HubSpot sends an array payload.
      expect(Array.isArray(JSON.parse(body))).toBe(true);

      const sig = getHeader(headers, "x-hubspot-signature-v3");
      const ts = getHeader(headers, "x-hubspot-request-timestamp");
      expect(sig).toBeDefined();
      expect(ts).toBe(String(nowSec * 1000));

      // Round-trip with a generously wide window so it is never time-flaky.
      expect(
        await verifyHubSpotSignature(
          "POST",
          ENDPOINT_URL,
          body,
          sig!,
          ts!,
          TEST_SECRET,
          60 * 60 * 1000
        )
      ).toBe(true);
      expect(
        await verifyHubSpotSignature(
          "POST",
          ENDPOINT_URL,
          body,
          sig!,
          ts!,
          "wrong_secret",
          60 * 60 * 1000
        )
      ).toBe(false);

      const verification = await verifySignature(
        { body, headers },
        { provider: "hubspot", secret: TEST_SECRET, url: ENDPOINT_URL, method: "POST" }
      );
      expect(verification.valid).toBe(true);
    });
  }
});

// ─── Tier-2: Mailgun (body-embedded HMAC scheme) ─────────────────────────

describe("tier-2 Mailgun provider metadata", () => {
  it("mailgun is listed and has correct metadata (no signature header — body-embedded)", () => {
    expect(TEMPLATE_PROVIDERS).toContain("mailgun");
    expect(VERIFY_PROVIDERS).toContain("mailgun");

    const meta = TEMPLATE_METADATA.mailgun;
    expect(meta.provider).toBe("mailgun");
    expect(meta.secretRequired).toBe(true);
    // Mailgun signs body fields, not a header — signatureHeader is omitted.
    expect("signatureHeader" in meta).toBe(false);
    expect(meta.signatureAlgorithm).toBe("hmac-sha256");
    expect(meta.defaultTemplate).toBe("delivered");
    expect(meta.templates).toContain("delivered");
  });
});

describe("tier-2 Mailgun templates produce verifiable body-embedded signatures", () => {
  for (const template of TEMPLATE_METADATA.mailgun.templates) {
    it(`mailgun/${template} is valid JSON and the embedded signature verifies over timestamp+token`, async () => {
      const result = await buildTemplate("mailgun", { template });
      expect(result.headers["content-type"]).toBe("application/json");
      expect(() => JSON.parse(result.body)).not.toThrow();

      // There is no signature header for Mailgun.
      expect(getHeader(result.headers, "x-mailgun-signature")).toBeUndefined();

      // The body must carry signature.{timestamp,token,signature}.
      const parsed = parseBody(result.body) as {
        signature: { timestamp: string; token: string; signature: string };
      };
      expect(typeof parsed.signature.timestamp).toBe("string");
      expect(typeof parsed.signature.token).toBe("string");
      expect(parsed.signature.signature).toMatch(/^[a-f0-9]{64}$/);

      expect(await verifyMailgunSignature(result.body, TEST_SECRET)).toBe(true);
      expect(await verifyMailgunSignature(result.body, "wrong_secret")).toBe(false);

      const verification = await verifySignature(
        { body: result.body, headers: result.headers },
        { provider: "mailgun", secret: TEST_SECRET }
      );
      expect(verification.valid).toBe(true);
    });
  }
});

describe("tier-2 Sentry templates reflect the selected event", () => {
  it("derives the action and resource from the chosen template", async () => {
    const issueCreated = await buildTemplate("sentry", { template: "issue.created" });
    expect((parseBody(issueCreated.body) as { action: string }).action).toBe("created");
    expect(getHeader(issueCreated.headers, "sentry-hook-resource")).toBe("issue");

    const issueResolved = await buildTemplate("sentry", { template: "issue.resolved" });
    const resolved = parseBody(issueResolved.body) as { action: string; data: unknown };
    expect(resolved.action).toBe("resolved");
    expect(getHeader(issueResolved.headers, "sentry-hook-resource")).toBe("issue");

    const errorCreated = await buildTemplate("sentry", { template: "error.created" });
    const error = parseBody(errorCreated.body) as { action: string; data: { error?: unknown } };
    expect(error.action).toBe("created");
    expect(error.data.error).toBeDefined();
    expect(getHeader(errorCreated.headers, "sentry-hook-resource")).toBe("error");
  });
});

describe("tier-2 Bitbucket templates emit the right payload shape", () => {
  it("repo:push produces a push body; pullrequest:* produce a pullrequest body", async () => {
    const push = await buildTemplate("bitbucket", { template: "repo:push" });
    const pushBody = parseBody(push.body) as { push?: unknown; pullrequest?: unknown };
    expect(pushBody.push).toBeDefined();
    expect(pushBody.pullrequest).toBeUndefined();
    expect(getHeader(push.headers, "x-event-key")).toBe("repo:push");

    const created = await buildTemplate("bitbucket", { template: "pullrequest:created" });
    const createdBody = created.body;
    const prCreated = parseBody(createdBody) as {
      push?: unknown;
      pullrequest?: { state: string };
    };
    expect(prCreated.push).toBeUndefined();
    expect(prCreated.pullrequest?.state).toBe("OPEN");
    expect(getHeader(created.headers, "x-event-key")).toBe("pullrequest:created");

    const fulfilled = await buildTemplate("bitbucket", { template: "pullrequest:fulfilled" });
    const prFulfilled = parseBody(fulfilled.body) as { pullrequest?: { state: string } };
    expect(prFulfilled.pullrequest?.state).toBe("MERGED");
    expect(getHeader(fulfilled.headers, "x-event-key")).toBe("pullrequest:fulfilled");
  });
});

// ─── Tier-2: Calendly (Stripe-style t=,v1= scheme) ──────────────────────

describe("tier-2 Calendly provider metadata", () => {
  it("calendly is listed and has correct metadata", () => {
    expect(TEMPLATE_PROVIDERS).toContain("calendly");
    expect(VERIFY_PROVIDERS).toContain("calendly");

    const meta = TEMPLATE_METADATA.calendly;
    expect(meta.provider).toBe("calendly");
    expect(meta.secretRequired).toBe(true);
    expect(meta.signatureHeader).toBe("calendly-webhook-signature");
    expect(meta.signatureAlgorithm).toBe("hmac-sha256");
    expect(meta.defaultTemplate).toBe("invitee.created");
    expect(meta.templates).toContain("invitee.created");
  });
});

describe("tier-2 Calendly templates produce verifiable signed requests", () => {
  for (const template of TEMPLATE_METADATA.calendly.templates) {
    it(`calendly/${template} is valid JSON and the t=,v1= signature verifies over timestamp.body`, async () => {
      const result = await buildTemplate("calendly", { template });
      expect(result.headers["content-type"]).toBe("application/json");
      expect(() => JSON.parse(result.body)).not.toThrow();

      const sig = getHeader(result.headers, "calendly-webhook-signature");
      expect(sig).toBeDefined();
      expect(sig).toMatch(/^t=\d+,v1=[0-9a-f]+$/);

      expect(await verifyCalendlySignature(result.body, sig!, TEST_SECRET)).toBe(true);
      expect(await verifyCalendlySignature(result.body, sig!, "wrong_secret")).toBe(false);

      const verification = await verifySignature(
        { body: result.body, headers: result.headers },
        { provider: "calendly", secret: TEST_SECRET }
      );
      expect(verification.valid).toBe(true);
    });
  }
});

// ─── Tier-2: Mux (Stripe-style t=,v1= scheme) ──────────────────────────

describe("tier-2 Mux provider metadata", () => {
  it("mux is listed and has correct metadata", () => {
    expect(TEMPLATE_PROVIDERS).toContain("mux");
    expect(VERIFY_PROVIDERS).toContain("mux");

    const meta = TEMPLATE_METADATA.mux;
    expect(meta.provider).toBe("mux");
    expect(meta.secretRequired).toBe(true);
    expect(meta.signatureHeader).toBe("mux-signature");
    expect(meta.signatureAlgorithm).toBe("hmac-sha256");
    expect(meta.defaultTemplate).toBe("video.asset.created");
    expect(meta.templates).toContain("video.asset.created");
  });
});

describe("tier-2 Mux templates produce verifiable signed requests", () => {
  for (const template of TEMPLATE_METADATA.mux.templates) {
    it(`mux/${template} is valid JSON and the t=,v1= signature verifies over timestamp.body`, async () => {
      const result = await buildTemplate("mux", { template });
      expect(result.headers["content-type"]).toBe("application/json");
      expect(() => JSON.parse(result.body)).not.toThrow();

      const sig = getHeader(result.headers, "mux-signature");
      expect(sig).toBeDefined();
      expect(sig).toMatch(/^t=\d+,v1=[0-9a-f]+$/);

      expect(await verifyMuxSignature(result.body, sig!, TEST_SECRET)).toBe(true);
      expect(await verifyMuxSignature(result.body, sig!, "wrong_secret")).toBe(false);

      const verification = await verifySignature(
        { body: result.body, headers: result.headers },
        { provider: "mux", secret: TEST_SECRET }
      );
      expect(verification.valid).toBe(true);
    });
  }
});

// ─── Tier-2: Sentry (hex HMAC-SHA256 over body) ────────────────────────

describe("tier-2 Sentry provider metadata", () => {
  it("sentry is listed and has correct metadata", () => {
    expect(TEMPLATE_PROVIDERS).toContain("sentry");
    expect(VERIFY_PROVIDERS).toContain("sentry");

    const meta = TEMPLATE_METADATA.sentry;
    expect(meta.provider).toBe("sentry");
    expect(meta.secretRequired).toBe(true);
    expect(meta.signatureHeader).toBe("sentry-hook-signature");
    expect(meta.signatureAlgorithm).toBe("hmac-sha256");
    expect(meta.defaultTemplate).toBe("issue.created");
    expect(meta.templates).toContain("issue.created");
  });
});

describe("tier-2 Sentry templates produce verifiable signed requests", () => {
  for (const template of TEMPLATE_METADATA.sentry.templates) {
    it(`sentry/${template} is valid JSON and the hex signature verifies over the body`, async () => {
      const result = await buildTemplate("sentry", { template });
      expect(result.headers["content-type"]).toBe("application/json");
      expect(() => JSON.parse(result.body)).not.toThrow();

      const sig = getHeader(result.headers, "sentry-hook-signature");
      expect(sig).toBeDefined();
      expect(sig).toMatch(/^[0-9a-f]+$/);
      // Sentry carries the resource (the first segment of the event) in its own header.
      expect(getHeader(result.headers, "sentry-hook-resource")).toBe(template.split(".")[0]);

      expect(await verifySentrySignature(result.body, sig!, TEST_SECRET)).toBe(true);
      expect(await verifySentrySignature(result.body, sig!, "wrong_secret")).toBe(false);

      const verification = await verifySignature(
        { body: result.body, headers: result.headers },
        { provider: "sentry", secret: TEST_SECRET }
      );
      expect(verification.valid).toBe(true);
    });
  }
});

// ─── Tier-2: Bitbucket (GitHub-style sha256= hex over body) ─────────────

describe("tier-2 Bitbucket provider metadata", () => {
  it("bitbucket is listed and has correct metadata", () => {
    expect(TEMPLATE_PROVIDERS).toContain("bitbucket");
    expect(VERIFY_PROVIDERS).toContain("bitbucket");

    const meta = TEMPLATE_METADATA.bitbucket;
    expect(meta.provider).toBe("bitbucket");
    expect(meta.secretRequired).toBe(true);
    expect(meta.signatureHeader).toBe("x-hub-signature");
    expect(meta.signatureAlgorithm).toBe("hmac-sha256");
    expect(meta.defaultTemplate).toBe("repo:push");
    expect(meta.templates).toContain("repo:push");
  });
});

describe("tier-2 Bitbucket templates produce verifiable signed requests", () => {
  for (const template of TEMPLATE_METADATA.bitbucket.templates) {
    it(`bitbucket/${template} is valid JSON and the sha256= signature verifies over the body`, async () => {
      const result = await buildTemplate("bitbucket", { template });
      expect(result.headers["content-type"]).toBe("application/json");
      expect(() => JSON.parse(result.body)).not.toThrow();

      const sig = getHeader(result.headers, "x-hub-signature");
      expect(sig).toBeDefined();
      // GitHub-style sha256= hex prefix (not sha1=, which is Intercom).
      expect(sig).toMatch(/^sha256=[0-9a-f]+$/);
      // Bitbucket carries the event in the x-event-key header for detection.
      expect(getHeader(result.headers, "x-event-key")).toBe(template);

      expect(await verifyBitbucketSignature(result.body, sig!, TEST_SECRET)).toBe(true);
      expect(await verifyBitbucketSignature(result.body, sig!, "wrong_secret")).toBe(false);

      const verification = await verifySignature(
        { body: result.body, headers: result.headers },
        { provider: "bitbucket", secret: TEST_SECRET }
      );
      expect(verification.valid).toBe(true);
    });
  }
});

// ─── Tier-3: DocuSign, Adyen, PayPal, Plaid ─────────────────────────────

describe("tier-3 provider metadata", () => {
  it("docusign is listed and has HMAC metadata", () => {
    expect(TEMPLATE_PROVIDERS).toContain("docusign");
    expect(VERIFY_PROVIDERS).toContain("docusign");

    const meta = TEMPLATE_METADATA.docusign;
    expect(meta.provider).toBe("docusign");
    expect(meta.secretRequired).toBe(true);
    expect(meta.signatureHeader).toBe("x-docusign-signature-1");
    expect(meta.signatureAlgorithm).toBe("hmac-sha256");
    expect(meta.defaultTemplate).toBe("envelope-completed");
  });

  it("adyen is listed and uses body-embedded HMAC metadata", () => {
    expect(TEMPLATE_PROVIDERS).toContain("adyen");
    expect(VERIFY_PROVIDERS).toContain("adyen");

    const meta = TEMPLATE_METADATA.adyen;
    expect(meta.provider).toBe("adyen");
    expect(meta.secretRequired).toBe(true);
    expect("signatureHeader" in meta).toBe(false);
    expect(meta.signatureAlgorithm).toBe("hmac-sha256");
    expect(meta.defaultTemplate).toBe("AUTHORISATION");
  });

  it("paypal is listed, verifies with the webhook ID, and needs no secret for templates", () => {
    expect(TEMPLATE_PROVIDERS).toContain("paypal");
    expect(VERIFY_PROVIDERS).toContain("paypal");

    const meta = TEMPLATE_METADATA.paypal;
    expect(meta.provider).toBe("paypal");
    // PayPal signs with its own RSA key; templates carry a placeholder.
    expect(meta.secretRequired).toBe(false);
    expect(meta.signatureHeader).toBe("paypal-transmission-sig");
    expect(meta.signatureAlgorithm).toBe("rsa-sha256");
    expect(meta.defaultTemplate).toBe("PAYMENT.CAPTURE.COMPLETED");
  });

  it("plaid is template-only because verification needs Plaid JWT/JWK lookup", () => {
    expect(TEMPLATE_PROVIDERS).toContain("plaid");
    expect(VERIFY_PROVIDERS).not.toContain("plaid");

    const meta = TEMPLATE_METADATA.plaid;
    expect(meta.provider).toBe("plaid");
    expect(meta.secretRequired).toBe(false);
    expect(meta.signatureHeader).toBe("plaid-verification");
    expect(meta.signatureAlgorithm).toBe("jwt-es256");
    expect(meta.defaultTemplate).toBe("TRANSACTIONS");
  });
});

describe("tier-3 templates produce provider-shaped requests", () => {
  for (const template of TEMPLATE_METADATA.docusign.templates) {
    it(`docusign/${template} is valid JSON and the Base64 HMAC verifies`, async () => {
      const result = await buildTemplate("docusign", { template });
      expect(result.headers["content-type"]).toBe("application/json");
      expect(() => JSON.parse(result.body)).not.toThrow();

      const sig = getHeader(result.headers, "x-docusign-signature-1");
      expect(sig).toBeDefined();
      expect(await verifyDocuSignSignature(result.body, sig!, TEST_SECRET)).toBe(true);
      expect(await verifyDocuSignSignature(result.body, sig!, "wrong_secret")).toBe(false);
    });
  }

  for (const template of TEMPLATE_METADATA.adyen.templates) {
    it(`adyen/${template} is valid JSON and the embedded HMAC verifies`, async () => {
      const result = await buildTemplate("adyen", {
        template,
        secret: "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056",
      });
      expect(result.headers["content-type"]).toBe("application/json");
      const parsed = parseBody(result.body) as {
        notificationItems: Array<{
          NotificationRequestItem: { additionalData: { hmacSignature: string } };
        }>;
      };
      expect(parsed.notificationItems).toHaveLength(1);
      expect(
        parsed.notificationItems[0].NotificationRequestItem.additionalData.hmacSignature
      ).toMatch(/^[A-Za-z0-9+/=]+$/);

      expect(
        await verifyAdyenSignature(
          result.body,
          "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056"
        )
      ).toBe(true);
    });
  }

  it("adyen signs every notification item in a multi-item body override", async () => {
    const hmacKey = "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056";
    const makeItem = (merchantReference: string) => ({
      NotificationRequestItem: {
        amount: { value: 1130, currency: "EUR" },
        pspReference: "7914073381342284",
        eventCode: "AUTHORISATION",
        merchantAccountCode: "TestMerchant",
        merchantReference,
        success: "true",
      },
    });
    const result = await buildTemplate("adyen", {
      secret: hmacKey,
      body: {
        live: "false",
        notificationItems: [makeItem("Item-1"), makeItem("Item-2")],
      },
    });

    const parsed = parseBody(result.body) as {
      notificationItems: Array<{
        NotificationRequestItem: { additionalData?: { hmacSignature?: string } };
      }>;
    };
    expect(parsed.notificationItems).toHaveLength(2);
    for (const wrapper of parsed.notificationItems) {
      expect(wrapper.NotificationRequestItem.additionalData?.hmacSignature).toMatch(
        /^[A-Za-z0-9+/=]+$/
      );
    }
    expect(await verifyAdyenSignature(result.body, hmacKey)).toBe(true);
  });

  it("paypal emits the transmission headers and event payload", async () => {
    const result = await buildTemplate("paypal", {
      template: "PAYMENT.CAPTURE.COMPLETED",
      secret: "WEBHOOK_ID",
    });
    expect(result.headers["content-type"]).toBe("application/json");
    const parsed = parseBody(result.body) as { event_type: string };
    expect(parsed.event_type).toBe("PAYMENT.CAPTURE.COMPLETED");
    expect(getHeader(result.headers, "paypal-transmission-id")).toBeDefined();
    expect(getHeader(result.headers, "paypal-transmission-time")).toBeDefined();
    expect(getHeader(result.headers, "paypal-cert-url")).toMatch(
      /^https:\/\/api\.sandbox\.paypal\.com\/v1\/notifications\/certs\//
    );
    expect(getHeader(result.headers, "paypal-auth-algo")).toBe("SHA256withRSA");
    expect(getHeader(result.headers, "paypal-transmission-sig")).toBeDefined();
    // The placeholder never carries the secret.
    expect(
      Buffer.from(getHeader(result.headers, "paypal-transmission-sig")!, "base64url").toString()
    ).not.toContain("WEBHOOK_ID");
  });

  it("paypal templates build without a secret", async () => {
    const result = await buildTemplateSendOptions(ENDPOINT_URL, { provider: "paypal" });
    expect(getHeader(result.headers!, "paypal-transmission-sig")).toBeDefined();
  });

  it("refuses an unknown provider with a clear error", async () => {
    await expect(
      buildTemplateSendOptions(ENDPOINT_URL, {
        provider: "acme" as never,
        secret: "s",
      })
    ).rejects.toThrow(/^Unsupported provider "acme"\. Template providers: stripe, github/);
  });

  it("plaid emits Plaid-Verification as a placeholder JWT-shaped header", async () => {
    const result = await buildTemplate("plaid", { template: "TRANSACTIONS" });
    expect(result.headers["content-type"]).toBe("application/json");
    const parsed = parseBody(result.body) as { webhook_type: string };
    expect(parsed.webhook_type).toBe("TRANSACTIONS");
    expect(getHeader(result.headers, "plaid-verification")).toMatch(/^[^.]+\.[^.]+\.[^.]+$/);
  });
});

// ─── Catalog size guard (tier-3 took the catalog from 28 → 32) ────────────

describe("provider catalog size after tier-3", () => {
  const TIER2 = ["square", "hubspot", "mailgun", "calendly", "mux", "sentry", "bitbucket"] as const;
  const TIER3 = ["docusign", "adyen", "paypal", "plaid"] as const;

  it("lists 34 template providers (21 tier-1 + 7 tier-2 + 4 tier-3 + Resend and WorkOS)", () => {
    expect(TEMPLATE_PROVIDERS).toHaveLength(34);
    for (const provider of [...TIER2, ...TIER3]) {
      expect(TEMPLATE_PROVIDERS).toContain(provider);
    }
  });

  it("lists 32 verifiable providers (SendGrid and Plaid are template-only)", () => {
    expect(VERIFY_PROVIDERS).toHaveLength(32);
    expect(VERIFY_PROVIDERS).not.toContain("sendgrid");
    expect(VERIFY_PROVIDERS).not.toContain("plaid");
    for (const provider of [...TIER2, "docusign", "adyen", "paypal"] as const) {
      expect(VERIFY_PROVIDERS).toContain(provider);
    }
  });

  it("has frozen metadata for every tier-2 and tier-3 provider", () => {
    for (const provider of [...TIER2, ...TIER3]) {
      const meta = TEMPLATE_METADATA[provider];
      expect(meta.provider).toBe(provider);
      expect(meta.templates.length).toBeGreaterThan(0);
      expect(meta.templates).toContain(meta.defaultTemplate);
    }
  });
});

// ─── Resend (Svix) and WorkOS (t=<ms>, v1=<hex>) ─────────────────────────

describe("Resend and WorkOS provider metadata", () => {
  it("resend is listed and signs with the svix-* headers", () => {
    expect(TEMPLATE_PROVIDERS).toContain("resend");
    expect(VERIFY_PROVIDERS).toContain("resend");
    const meta = TEMPLATE_METADATA.resend;
    expect(meta.secretRequired).toBe(true);
    expect(meta.signatureHeader).toBe("svix-signature");
    expect(meta.signatureAlgorithm).toBe("hmac-sha256");
    expect(meta.defaultTemplate).toBe("email.sent");
  });

  it("workos is listed and signs with workos-signature", () => {
    expect(TEMPLATE_PROVIDERS).toContain("workos");
    expect(VERIFY_PROVIDERS).toContain("workos");
    const meta = TEMPLATE_METADATA.workos;
    expect(meta.secretRequired).toBe(true);
    expect(meta.signatureHeader).toBe("workos-signature");
    expect(meta.signatureAlgorithm).toBe("hmac-sha256");
    expect(meta.defaultTemplate).toBe("user.created");
  });
});

describe("Resend templates produce verifiable Svix-signed requests", () => {
  const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";

  for (const template of TEMPLATE_METADATA.resend.templates) {
    it(`resend/${template} has the Resend body shape and verifies`, async () => {
      const result = await buildTemplate("resend", { template, secret });
      const body = parseBody(result.body) as Record<string, unknown>;
      expect(body.type).toBe(template);
      expect(typeof body.created_at).toBe("string");
      expect(body.data).toBeTypeOf("object");
      expect(body).not.toHaveProperty("object");

      // Resend sends only the svix-* headers, not webhook-*.
      expect(getHeader(result.headers, "svix-id")).toMatch(/^msg_/);
      expect(getHeader(result.headers, "svix-timestamp")).toMatch(/^\d+$/);
      expect(getHeader(result.headers, "svix-signature")).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
      expect(getHeader(result.headers, "webhook-signature")).toBeUndefined();

      expect(await verifyResendSignature(result.body, result.headers, secret)).toBe(true);
      expect(
        await verifyResendSignature(result.body, result.headers, "whsec_plJ3nmyCDGBKInavdOK15jsl")
      ).toBe(false);
      const verification = await verifySignature(
        { body: result.body, headers: result.headers },
        { provider: "resend", secret }
      );
      expect(verification.valid).toBe(true);
    });
  }
});

describe("WorkOS templates produce verifiable t=<ms>, v1=<hex> requests", () => {
  for (const template of TEMPLATE_METADATA.workos.templates) {
    it(`workos/${template} has the WorkOS body shape and verifies`, async () => {
      const result = await buildTemplate("workos", { template });
      const body = parseBody(result.body) as Record<string, unknown>;
      expect(body.event).toBe(template);
      expect(body.id).toMatch(/^event_01[0-9A-F]{24}$/);
      expect(body.data).toBeTypeOf("object");

      const sig = getHeader(result.headers, "workos-signature");
      expect(sig).toMatch(/^t=\d{13}, v1=[0-9a-f]{64}$/);

      expect(await verifyWorkOSSignature(result.body, sig, TEST_SECRET)).toBe(true);
      expect(await verifyWorkOSSignature(result.body, sig, "wrong_secret")).toBe(false);
      const verification = await verifySignature(
        { body: result.body, headers: result.headers },
        { provider: "workos", secret: TEST_SECRET }
      );
      expect(verification.valid).toBe(true);
    });
  }

  it("turns a seconds timestamp override into milliseconds", async () => {
    const result = await buildTemplateSendOptions(ENDPOINT_URL, {
      provider: "workos",
      secret: TEST_SECRET,
      timestamp: 1_700_000_000,
    });
    expect(result.headers?.["workos-signature"]).toMatch(/^t=1700000000000, v1=[0-9a-f]{64}$/);
  });
});

// ─── Payloads and headers matched to each provider's current docs ──────

// Payload assertions walk deep into provider JSON; a loose type keeps them readable.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

describe("templates follow each provider's current documentation", () => {
  async function json(provider: string, template?: string, secret?: string) {
    const result = await buildTemplate(provider, { template, secret });
    return { result, body: parseBody(result.body) as Json };
  }

  it("github sends the hook headers and the legacy sha1 signature", async () => {
    const { result } = await json("github", "ping");
    const body = parseBody(result.body) as Json;
    expect(getHeader(result.headers, "x-github-hook-id")).toBe(String(body.hook_id));
    expect(getHeader(result.headers, "x-github-hook-installation-target-type")).toBe("repository");
    expect(getHeader(result.headers, "x-github-hook-installation-target-id")).toBe(
      String(body.repository.id)
    );
    const sha1 = getHeader(result.headers, "x-hub-signature")!;
    expect(sha1).toMatch(/^sha1=[a-f0-9]{40}$/);
    expect(await verifyIntercomSignature(result.body, sha1, TEST_SECRET)).toBe(true);
  });

  it("shopify names API version 2026-10", async () => {
    const { result } = await json("shopify");
    expect(getHeader(result.headers, "x-shopify-api-version")).toBe("2026-10");
  });

  it("slack event_callback carries authorizations instead of authed_users", async () => {
    const { body } = await json("slack", "event_callback");
    expect(body).not.toHaveProperty("authed_users");
    expect(body.authorizations).toEqual([
      {
        enterprise_id: null,
        team_id: body.team_id,
        user_id: expect.stringMatching(/^U/),
        is_bot: true,
        is_enterprise_install: false,
      },
    ]);
    expect(body.is_ext_shared_channel).toBe(false);
    expect(typeof body.event_context).toBe("string");
    expect(body.context_team_id).toBe(body.team_id);
    expect(body.context_enterprise_id).toBeNull();
    expect(typeof body.token).toBe("string");
  });

  it("paddle transaction.completed puts its amounts under details.totals", async () => {
    const { body } = await json("paddle", "transaction.completed");
    expect(body.data).not.toHaveProperty("total");
    expect(body.data.currency_code).toBe("USD");
    expect(body.data.origin).toBe("web");
    expect(body.data.items[0]).toMatchObject({ price: { id: expect.any(String) }, quantity: 1 });
    expect(Object.keys(body.data.details.totals).sort()).toEqual(
      [
        "balance",
        "credit",
        "credit_to_balance",
        "currency_code",
        "discount",
        "earnings",
        "fee",
        "grand_total",
        "grand_total_tax",
        "subtotal",
        "tax",
        "total",
      ].sort()
    );
    for (const [key, value] of Object.entries(body.data.details.totals)) {
      if (key !== "currency_code") expect(value).toMatch(/^\d+$/);
    }
  });

  it("sendgrid uses smtp-id, bounce_classification and sg_machine_open", async () => {
    for (const template of ["delivered", "bounce", "spam_report"]) {
      const { body } = await json("sendgrid", template);
      expect(body[0]["smtp-id"]).toMatch(/^<.+@example\.com>$/);
      expect(body[0]).not.toHaveProperty("smtp_id");
    }
    expect((await json("sendgrid", "bounce")).body[0].bounce_classification).toBe(
      "Invalid Address"
    );
    expect((await json("sendgrid", "open")).body[0].sg_machine_open).toBe(false);
  });

  it("clerk organization.created is signed like the other Clerk events", async () => {
    const secret = `whsec_${Buffer.from("clerk-test-secret-key").toString("base64")}`;
    const { result, body } = await json("clerk", "organization.created", secret);
    expect(body.type).toBe("organization.created");
    expect(body.data).toMatchObject({ object: "organization", id: expect.stringMatching(/^org_/) });
    expect(await verifyClerkSignature(result.body, result.headers, secret)).toBe(true);
    expect(TEMPLATE_METADATA.clerk.signatureHeader).toBe("svix-signature");
  });

  it("meta carries business-scoped user ids and Instagram comment authors", async () => {
    const whatsapp = (await json("meta", "whatsapp.messages")).body.entry[0].changes[0].value;
    expect(whatsapp.contacts[0]).toMatchObject({
      wa_id: expect.any(String),
      user_id: expect.stringMatching(/^US\.\d+$/),
    });
    expect(whatsapp.messages[0].from_user_id).toBe(whatsapp.contacts[0].user_id);
    const comment = (await json("meta", "instagram.comments")).body.entry[0].changes[0].value;
    expect(comment.from).toMatchObject({ id: expect.any(String), username: expect.any(String) });
    expect(comment.media).toMatchObject({ id: expect.any(String), media_product_type: "FEED" });
  });

  it("lemonsqueezy names the event in X-Event-Name and fills the JSON:API resource", async () => {
    const { result, body } = await json("lemonsqueezy", "order_created");
    expect(getHeader(result.headers, "x-event-name")).toBe("order_created");
    expect(body.meta).toMatchObject({ test_mode: true, webhook_id: expect.any(String) });
    expect(body.data.attributes).toMatchObject({
      test_mode: true,
      store_id: expect.any(Number),
      order_number: expect.any(Number),
    });
    expect(body.data.relationships.customer.links.related).toMatch(/^https:\/\/api\./);
    expect(body.data.links.self).toMatch(/\/orders\//);
  });

  it("coinbase-commerce carries the legacy delivery envelope", async () => {
    const { body } = await json("coinbase-commerce");
    expect(body).toMatchObject({
      id: expect.any(Number),
      scheduled_for: expect.any(String),
      attempt_number: 1,
      event: { resource: "event", data: { id: expect.any(String) } },
    });
  });

  it("razorpay bodies follow each event", async () => {
    const failed = (await json("razorpay", "payment.failed")).body;
    expect(failed.payload.payment.entity).toMatchObject({
      status: "failed",
      captured: false,
      error_code: "BAD_REQUEST_ERROR",
      error_description: expect.any(String),
      error_reason: expect.any(String),
    });
    const paid = await json("razorpay", "order.paid");
    expect(paid.body.contains).toEqual(["payment", "order"]);
    expect(paid.body.payload.order.entity).toMatchObject({ entity: "order", status: "paid" });
    expect(paid.body.payload.payment.entity).toMatchObject({
      captured: true,
      created_at: expect.any(Number),
      notes: [],
      fee: expect.any(Number),
      tax: expect.any(Number),
    });
    expect(getHeader(paid.result.headers, "x-razorpay-event-id")).toMatch(/^evt_/);
  });

  it("cal sends its webhook version and the booking fields", async () => {
    const { result, body } = await json("cal", "BOOKING_CANCELLED");
    expect(getHeader(result.headers, "x-cal-webhook-version")).toBe("2021-10-20");
    expect(body.payload).toMatchObject({
      bookingId: expect.any(Number),
      eventTypeId: expect.any(Number),
      status: "CANCELLED",
      responses: expect.any(Object),
      metadata: {},
      location: expect.any(String),
      iCalUID: expect.any(String),
    });
  });

  it("intercom notifies a contact or a conversation, by topic", async () => {
    const contact = await json("intercom", "contact.user.created");
    expect(contact.body.topic).toBe("contact.user.created");
    expect(contact.body.data.item).toMatchObject({ type: "contact", role: "user" });
    expect(contact.body).toMatchObject({
      delivery_attempts: 1,
      first_sent_at: expect.any(Number),
      delivery_status: expect.any(String),
      links: {},
    });
    expect(contact.body).toHaveProperty("self");
    const conversation = await json("intercom", "conversation.user.created");
    expect(conversation.body.data.item.type).toBe("conversation");
  });

  it("intercom's old contact.created name still works and sends the new topic", async () => {
    const { result, body } = await json("intercom", "contact.created");
    expect(body.topic).toBe("contact.user.created");
    expect(getHeader(result.headers, "x-webhooks-cc-template-template")).toBe(
      "contact.user.created"
    );
    expect(
      await verifyIntercomSignature(result.body, result.headers["x-hub-signature"], TEST_SECRET)
    ).toBe(true);
  });

  it("square sends its environment and first delivery time", async () => {
    const { result } = await json("square");
    expect(getHeader(result.headers, "square-environment")).toBe("Sandbox");
    expect(getHeader(result.headers, "square-initial-delivery-timestamp")).toMatch(/^\d{4}-/);
  });

  it("hubspot sends the v1 signature beside v3, and real property changes", async () => {
    const { result, body } = await json("hubspot", "contact.propertyChange");
    expect(body[0]).toMatchObject({
      propertyName: "lifecyclestage",
      propertyValue: "customer",
      appId: expect.any(Number),
      changeSource: "CRM",
    });
    expect(getHeader(result.headers, "x-hubspot-signature-version")).toBe("v1");
    const { createHash } = await import("node:crypto");
    expect(getHeader(result.headers, "x-hubspot-signature")).toBe(
      createHash("sha256").update(`${TEST_SECRET}${result.body}`).digest("hex")
    );
    const creation = (await json("hubspot", "contact.creation")).body[0];
    expect(creation).not.toHaveProperty("propertyName");
    expect(creation).not.toHaveProperty("propertyValue");
    expect(creation.changeFlag).toBe("NEW");
  });

  it("mailgun events carry Mailgun's fields and a float timestamp", async () => {
    const failed = (await json("mailgun", "failed")).body["event-data"];
    expect(failed).toMatchObject({
      severity: "permanent",
      reason: "bounce",
      "delivery-status": { code: 550, message: expect.any(String), description: "" },
    });
    for (const template of ["delivered", "failed", "opened"]) {
      const data = (await json("mailgun", template)).body["event-data"];
      expect(data.event).toBe(template);
      expect(Number.isInteger(data.timestamp)).toBe(false);
      for (const key of [
        "log-level",
        "envelope",
        "flags",
        "recipient-domain",
        "tags",
        "user-variables",
      ]) {
        expect(data).toHaveProperty(key);
      }
    }
  });

  it("calendly invitee and routing form payloads follow Calendly's shapes", async () => {
    const created = (await json("calendly", "invitee.created")).body;
    expect(created.created_by).toMatch(/^https:\/\/api\.calendly\.com\/users\//);
    expect(created.payload).toMatchObject({
      uri: expect.any(String),
      status: "active",
      event: expect.any(String),
      cancel_url: expect.any(String),
      reschedule_url: expect.any(String),
      questions_and_answers: expect.any(Array),
      tracking: expect.any(Object),
      timezone: expect.any(String),
      rescheduled: false,
    });
    const canceled = (await json("calendly", "invitee.canceled")).body.payload;
    expect(canceled.status).toBe("canceled");
    expect(canceled.cancellation).toMatchObject({ canceler_type: "invitee" });
    const routing = (await json("calendly", "routing_form_submission.created")).body.payload;
    expect(Object.keys(routing)).toEqual(
      expect.arrayContaining([
        "uri",
        "routing_form",
        "submitter",
        "submitter_type",
        "questions_and_answers",
        "result",
        "tracking",
        "created_at",
      ])
    );
    expect(routing.result).toMatchObject({ type: "event_type", value: expect.any(String) });
  });

  it("mux data is the object the event names", async () => {
    const asset = (await json("mux", "video.asset.created")).body;
    expect(asset.data.id).toBe(asset.object.id);
    expect(asset).toMatchObject({
      environment: { name: expect.any(String), id: expect.any(String) },
      accessor_source: null,
      accessor: null,
      request_id: null,
    });
    const upload = (await json("mux", "video.upload.asset_created")).body;
    expect(upload.object.type).toBe("upload");
    expect(upload.data).toMatchObject({ id: upload.object.id, asset_id: expect.any(String) });
  });

  it("sentry sends its timestamp and request id, with issue and error links", async () => {
    const { result, body } = await json("sentry", "issue.created");
    expect(getHeader(result.headers, "sentry-hook-timestamp")).toMatch(/^\d+$/);
    expect(getHeader(result.headers, "request-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.data.issue).toMatchObject({
      url: expect.any(String),
      web_url: expect.any(String),
      project: { id: expect.any(String), name: expect.any(String), slug: expect.any(String) },
      status: "unresolved",
      shortId: expect.any(String),
    });
    expect(body.actor.name).toBe("Sentry");
    const error = (await json("sentry", "error.created")).body.data.error;
    for (const key of ["issue_id", "url", "web_url", "issue_url", "project"]) {
      expect(error).toHaveProperty(key);
    }
  });

  it("bitbucket push changes carry the commit target and delivery headers", async () => {
    const { result, body } = await json("bitbucket", "repo:push");
    const change = body.push.changes[0];
    expect(change.new.target).toMatchObject({
      hash: expect.stringMatching(/^[a-f0-9]{40}$/),
      type: "commit",
      message: expect.any(String),
      date: expect.any(String),
    });
    expect(change).toMatchObject({
      created: false,
      closed: false,
      forced: false,
      truncated: false,
    });
    expect(change.old).toBeTruthy();
    expect(change.links).toBeTruthy();
    expect(change.commits.length).toBeGreaterThan(0);
    expect(body.repository).toMatchObject({
      type: "repository",
      uuid: expect.stringMatching(/^\{/),
    });
    expect(body.actor).toMatchObject({ type: "user", uuid: expect.stringMatching(/^\{/) });
    expect(getHeader(result.headers, "x-hook-uuid")).toBeDefined();
    expect(getHeader(result.headers, "x-request-uuid")).toBeDefined();
    expect(getHeader(result.headers, "x-attempt-number")).toBe("1");
  });

  it("docusign carries the envelope's state in envelopeSummary", async () => {
    const { body } = await json("docusign", "envelope-declined");
    expect(body.data).not.toHaveProperty("status");
    expect(body.data).not.toHaveProperty("statusChangedDateTime");
    expect(body.data.userId).toEqual(expect.any(String));
    expect(body.data.envelopeSummary).toMatchObject({ status: "declined" });
  });

  it("paypal resources follow each event, with resource_version and links", async () => {
    const order = (await json("paypal", "CHECKOUT.ORDER.APPROVED")).body;
    expect(order.resource_version).toBe("2.0");
    expect(order.links.length).toBeGreaterThan(0);
    expect(order.resource).toMatchObject({
      intent: "CAPTURE",
      status: "APPROVED",
      purchase_units: [{ reference_id: "default", amount: { currency_code: "USD" } }],
      payer: expect.any(Object),
    });
    expect(order.resource).not.toHaveProperty("amount");
    const subscription = (await json("paypal", "BILLING.SUBSCRIPTION.CREATED")).body.resource;
    expect(subscription).toMatchObject({
      plan_id: expect.stringMatching(/^P-/),
      status: "APPROVAL_PENDING",
      start_time: expect.any(String),
      quantity: "1",
      subscriber: expect.any(Object),
    });
  });

  it("plaid bodies name the environment and follow Plaid's examples", async () => {
    for (const template of ["TRANSACTIONS", "ITEM", "AUTH"]) {
      expect((await json("plaid", template)).body.environment).toBe("sandbox");
    }
    const item = (await json("plaid", "ITEM")).body;
    expect(item.error).toMatchObject({
      error_type: "ITEM_ERROR",
      error_code: "ITEM_LOGIN_REQUIRED",
      error_code_reason: null,
      status: 400,
      causes: [],
    });
    const transactions = (await json("plaid", "TRANSACTIONS")).body;
    expect(transactions).toMatchObject({
      webhook_code: "SYNC_UPDATES_AVAILABLE",
      initial_update_complete: true,
      historical_update_complete: false,
    });
    expect((await json("plaid", "AUTH")).body.error).toBeNull();
  });

  it("workos names the client in context for user and session events", async () => {
    const user = (await json("workos", "user.created")).body;
    expect(user.context).toEqual({ client_id: expect.stringMatching(/^client_/) });
    expect(user.data).toMatchObject({ name: "Todd Rundgren", locale: "en-US" });
    expect((await json("workos", "session.created")).body.context.client_id).toMatch(/^client_/);
    expect((await json("workos", "dsync.user.created")).body.data.name).toBe("Lela Block");
    const organization = (await json("workos", "organization.created")).body;
    expect(organization.context).toEqual({});
    expect(organization.data).toMatchObject({ metadata: {}, stripe_customer_id: null });
  });

  it("a gitlab signing token verifies through the generic dispatcher", async () => {
    const signingToken = `whsec_${Buffer.from("gitlab-signing-token-key").toString("base64")}`;
    const result = await buildTemplate("gitlab", { secret: signingToken });
    const verification = await verifySignature(
      { body: result.body, headers: result.headers },
      { provider: "gitlab", secret: signingToken }
    );
    expect(verification.valid).toBe(true);
  });
});
