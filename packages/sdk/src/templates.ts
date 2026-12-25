import type {
  SendOptions,
  SendTemplateOptions,
  TemplateProvider,
  TemplateProviderInfo,
} from "./types";

type TwilioParamEntry = [string, string];
type SignedTemplateProvider = Exclude<
  TemplateProvider,
  "standard-webhooks" | "sendgrid" | "discord" | "plaid"
>;

type AdyenNotificationRequestItem = {
  [key: string]: unknown;
  pspReference?: unknown;
  originalReference?: unknown;
  merchantAccountCode?: unknown;
  merchantReference?: unknown;
  amount?: { value?: unknown; currency?: unknown };
  eventCode?: unknown;
  success?: unknown;
  additionalData?: Record<string, unknown>;
};

const DEFAULT_TEMPLATE_BY_PROVIDER = {
  stripe: "payment_intent.succeeded",
  github: "push",
  shopify: "orders/create",
  twilio: "messaging.inbound",
  slack: "event_callback",
  paddle: "transaction.completed",
  linear: "issue.create",
  sendgrid: "delivered",
  clerk: "user.created",
  discord: "interaction_create",
  vercel: "deployment.created",
  gitlab: "push",
  typeform: "form_response",
  meta: "whatsapp.messages",
  lemonsqueezy: "order_created",
  "coinbase-commerce": "charge:confirmed",
  razorpay: "payment.captured",
  cal: "BOOKING_CREATED",
  intercom: "conversation.user.created",
  telegram: "message",
  square: "payment.created",
  hubspot: "contact.creation",
  mailgun: "delivered",
  calendly: "invitee.created",
  mux: "video.asset.created",
  sentry: "issue.created",
  bitbucket: "repo:push",
  docusign: "envelope-completed",
  adyen: "AUTHORISATION",
  paypal: "PAYMENT.CAPTURE.COMPLETED",
  plaid: "TRANSACTIONS",
  resend: "email.sent",
  workos: "user.created",
} as const;

const PROVIDER_TEMPLATES = {
  stripe: [
    "payment_intent.succeeded",
    "checkout.session.completed",
    "invoice.paid",
    "v1.billing.meter.error_report_triggered",
  ] as const,
  github: ["push", "pull_request.opened", "ping"] as const,
  shopify: ["orders/create", "orders/paid", "products/update", "app/uninstalled"] as const,
  twilio: ["messaging.inbound", "messaging.status_callback", "voice.incoming_call"] as const,
  slack: ["event_callback", "slash_command", "url_verification"] as const,
  paddle: ["transaction.completed", "subscription.created", "subscription.updated"] as const,
  linear: ["issue.create", "issue.update", "comment.create"] as const,
  sendgrid: ["delivered", "open", "bounce", "spam_report"] as const,
  clerk: [
    "user.created",
    "user.updated",
    "user.deleted",
    "session.created",
    "organization.created",
  ] as const,
  discord: ["interaction_create", "message_component", "ping", "application_authorized"] as const,
  vercel: ["deployment.created", "deployment.succeeded", "deployment.error"] as const,
  gitlab: ["push", "merge_request"] as const,
  typeform: ["form_response", "form_response_partial", "payment"] as const,
  meta: ["whatsapp.messages", "page.messages", "instagram.comments"] as const,
  lemonsqueezy: ["order_created", "subscription_created", "subscription_payment_success"] as const,
  "coinbase-commerce": ["charge:confirmed", "charge:failed", "charge:pending"] as const,
  razorpay: ["payment.captured", "payment.failed", "order.paid"] as const,
  cal: ["BOOKING_CREATED", "BOOKING_CANCELLED", "BOOKING_RESCHEDULED"] as const,
  intercom: [
    "conversation.user.created",
    "conversation.admin.replied",
    "contact.user.created",
  ] as const,
  telegram: ["message", "callback_query", "edited_message"] as const,
  square: ["payment.created", "payment.updated", "refund.created"] as const,
  hubspot: ["contact.creation", "contact.propertyChange", "deal.creation"] as const,
  mailgun: ["delivered", "failed", "opened"] as const,
  calendly: ["invitee.created", "invitee.canceled", "routing_form_submission.created"] as const,
  mux: ["video.asset.created", "video.asset.ready", "video.upload.asset_created"] as const,
  sentry: ["issue.created", "issue.resolved", "error.created"] as const,
  bitbucket: ["repo:push", "pullrequest:created", "pullrequest:fulfilled"] as const,
  docusign: ["envelope-completed", "envelope-declined", "recipient-completed"] as const,
  adyen: ["AUTHORISATION", "CAPTURE", "REFUND"] as const,
  paypal: [
    "PAYMENT.CAPTURE.COMPLETED",
    "CHECKOUT.ORDER.APPROVED",
    "BILLING.SUBSCRIPTION.CREATED",
  ] as const,
  plaid: ["TRANSACTIONS", "ITEM", "AUTH"] as const,
  resend: [
    "email.sent",
    "email.delivered",
    "email.bounced",
    "email.clicked",
    "contact.created",
  ] as const,
  workos: [
    "user.created",
    "dsync.user.created",
    "connection.activated",
    "session.created",
    "organization.created",
  ] as const,
} as const;

export const TEMPLATE_PROVIDERS = [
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
  "standard-webhooks",
  "meta",
  "lemonsqueezy",
  "coinbase-commerce",
  "razorpay",
  "cal",
  "intercom",
  "telegram",
  "square",
  "hubspot",
  "mailgun",
  "calendly",
  "mux",
  "sentry",
  "bitbucket",
  "docusign",
  "adyen",
  "paypal",
  "plaid",
  "resend",
  "workos",
] as const satisfies readonly TemplateProvider[];

export const VERIFY_PROVIDERS = [
  "stripe",
  "github",
  "shopify",
  "twilio",
  "slack",
  "paddle",
  "linear",
  "clerk",
  "discord",
  "vercel",
  "gitlab",
  "typeform",
  "standard-webhooks",
  "meta",
  "lemonsqueezy",
  "coinbase-commerce",
  "razorpay",
  "cal",
  "intercom",
  "telegram",
  "square",
  "hubspot",
  "mailgun",
  "calendly",
  "mux",
  "sentry",
  "bitbucket",
  "docusign",
  "adyen",
  "paypal",
  "resend",
  "workos",
] as const satisfies readonly Exclude<TemplateProvider, "sendgrid" | "plaid">[];

/**
 * Throws a clear error for a provider the SDK has no templates for, rather
 * than failing later on a missing table entry.
 */
export function assertTemplateProvider(provider: unknown): asserts provider is TemplateProvider {
  if (!(TEMPLATE_PROVIDERS as readonly unknown[]).includes(provider)) {
    throw new Error(
      `Unsupported provider "${String(provider)}". Template providers: ${TEMPLATE_PROVIDERS.join(", ")}`
    );
  }
}

export const TEMPLATE_METADATA = Object.freeze({
  stripe: Object.freeze({
    provider: "stripe",
    templates: Object.freeze([...PROVIDER_TEMPLATES.stripe]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.stripe,
    secretRequired: true,
    signatureHeader: "stripe-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  github: Object.freeze({
    provider: "github",
    templates: Object.freeze([...PROVIDER_TEMPLATES.github]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.github,
    secretRequired: true,
    signatureHeader: "x-hub-signature-256",
    signatureAlgorithm: "hmac-sha256",
  }),
  shopify: Object.freeze({
    provider: "shopify",
    templates: Object.freeze([...PROVIDER_TEMPLATES.shopify]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.shopify,
    secretRequired: true,
    signatureHeader: "x-shopify-hmac-sha256",
    signatureAlgorithm: "hmac-sha256",
  }),
  twilio: Object.freeze({
    provider: "twilio",
    templates: Object.freeze([...PROVIDER_TEMPLATES.twilio]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.twilio,
    secretRequired: true,
    signatureHeader: "x-twilio-signature",
    signatureAlgorithm: "hmac-sha1",
  }),
  slack: Object.freeze({
    provider: "slack",
    templates: Object.freeze([...PROVIDER_TEMPLATES.slack]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.slack,
    secretRequired: true,
    signatureHeader: "x-slack-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  paddle: Object.freeze({
    provider: "paddle",
    templates: Object.freeze([...PROVIDER_TEMPLATES.paddle]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.paddle,
    secretRequired: true,
    signatureHeader: "paddle-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  linear: Object.freeze({
    provider: "linear",
    templates: Object.freeze([...PROVIDER_TEMPLATES.linear]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.linear,
    secretRequired: true,
    signatureHeader: "linear-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  sendgrid: Object.freeze({
    provider: "sendgrid",
    templates: Object.freeze([...PROVIDER_TEMPLATES.sendgrid]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.sendgrid,
    secretRequired: false,
  }),
  clerk: Object.freeze({
    provider: "clerk",
    templates: Object.freeze([...PROVIDER_TEMPLATES.clerk]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.clerk,
    secretRequired: true,
    // Clerk delivers through Svix and sends only the svix-* headers.
    signatureHeader: "svix-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  discord: Object.freeze({
    provider: "discord",
    templates: Object.freeze([...PROVIDER_TEMPLATES.discord]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.discord,
    secretRequired: false,
  }),
  vercel: Object.freeze({
    provider: "vercel",
    templates: Object.freeze([...PROVIDER_TEMPLATES.vercel]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.vercel,
    secretRequired: true,
    signatureHeader: "x-vercel-signature",
    signatureAlgorithm: "hmac-sha1",
  }),
  gitlab: Object.freeze({
    provider: "gitlab",
    templates: Object.freeze([...PROVIDER_TEMPLATES.gitlab]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.gitlab,
    secretRequired: true,
    // A secret token is sent as is in x-gitlab-token; a signing token (whsec_,
    // GitLab 19.0 and later, generally available in 19.1) signs Standard
    // Webhooks headers (webhook-signature) instead.
    signatureHeader: "x-gitlab-token",
    signatureAlgorithm: "token-or-hmac-sha256",
  }),
  typeform: Object.freeze({
    provider: "typeform",
    templates: Object.freeze([...PROVIDER_TEMPLATES.typeform]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.typeform,
    secretRequired: true,
    signatureHeader: "typeform-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  "standard-webhooks": Object.freeze({
    provider: "standard-webhooks",
    templates: Object.freeze([]),
    secretRequired: true,
    signatureHeader: "webhook-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  meta: Object.freeze({
    provider: "meta",
    templates: Object.freeze([...PROVIDER_TEMPLATES.meta]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.meta,
    secretRequired: true,
    signatureHeader: "x-hub-signature-256",
    signatureAlgorithm: "hmac-sha256",
  }),
  lemonsqueezy: Object.freeze({
    provider: "lemonsqueezy",
    templates: Object.freeze([...PROVIDER_TEMPLATES.lemonsqueezy]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.lemonsqueezy,
    secretRequired: true,
    signatureHeader: "x-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  "coinbase-commerce": Object.freeze({
    provider: "coinbase-commerce",
    templates: Object.freeze([...PROVIDER_TEMPLATES["coinbase-commerce"]]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER["coinbase-commerce"],
    secretRequired: true,
    signatureHeader: "x-cc-webhook-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  razorpay: Object.freeze({
    provider: "razorpay",
    templates: Object.freeze([...PROVIDER_TEMPLATES.razorpay]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.razorpay,
    secretRequired: true,
    signatureHeader: "x-razorpay-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  cal: Object.freeze({
    provider: "cal",
    templates: Object.freeze([...PROVIDER_TEMPLATES.cal]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.cal,
    secretRequired: true,
    signatureHeader: "x-cal-signature-256",
    signatureAlgorithm: "hmac-sha256",
  }),
  intercom: Object.freeze({
    provider: "intercom",
    templates: Object.freeze([...PROVIDER_TEMPLATES.intercom]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.intercom,
    secretRequired: true,
    signatureHeader: "x-hub-signature",
    signatureAlgorithm: "hmac-sha1",
  }),
  telegram: Object.freeze({
    provider: "telegram",
    templates: Object.freeze([...PROVIDER_TEMPLATES.telegram]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.telegram,
    secretRequired: true,
    signatureHeader: "x-telegram-bot-api-secret-token",
    signatureAlgorithm: "token",
  }),
  square: Object.freeze({
    provider: "square",
    templates: Object.freeze([...PROVIDER_TEMPLATES.square]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.square,
    secretRequired: true,
    signatureHeader: "x-square-hmacsha256-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  hubspot: Object.freeze({
    provider: "hubspot",
    templates: Object.freeze([...PROVIDER_TEMPLATES.hubspot]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.hubspot,
    secretRequired: true,
    signatureHeader: "x-hubspot-signature-v3",
    signatureAlgorithm: "hmac-sha256",
  }),
  mailgun: Object.freeze({
    provider: "mailgun",
    templates: Object.freeze([...PROVIDER_TEMPLATES.mailgun]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.mailgun,
    secretRequired: true,
    // Mailgun signs body fields (signature.{timestamp,token,signature}); there
    // is no signature header, so signatureHeader is intentionally omitted.
    signatureAlgorithm: "hmac-sha256",
  }),
  calendly: Object.freeze({
    provider: "calendly",
    templates: Object.freeze([...PROVIDER_TEMPLATES.calendly]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.calendly,
    secretRequired: true,
    signatureHeader: "calendly-webhook-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  mux: Object.freeze({
    provider: "mux",
    templates: Object.freeze([...PROVIDER_TEMPLATES.mux]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.mux,
    secretRequired: true,
    signatureHeader: "mux-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  sentry: Object.freeze({
    provider: "sentry",
    templates: Object.freeze([...PROVIDER_TEMPLATES.sentry]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.sentry,
    secretRequired: true,
    signatureHeader: "sentry-hook-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  bitbucket: Object.freeze({
    provider: "bitbucket",
    templates: Object.freeze([...PROVIDER_TEMPLATES.bitbucket]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.bitbucket,
    secretRequired: true,
    signatureHeader: "x-hub-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  docusign: Object.freeze({
    provider: "docusign",
    templates: Object.freeze([...PROVIDER_TEMPLATES.docusign]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.docusign,
    secretRequired: true,
    signatureHeader: "x-docusign-signature-1",
    signatureAlgorithm: "hmac-sha256",
  }),
  adyen: Object.freeze({
    provider: "adyen",
    templates: Object.freeze([...PROVIDER_TEMPLATES.adyen]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.adyen,
    secretRequired: true,
    // Adyen standard notifications carry additionalData.hmacSignature in the body.
    signatureAlgorithm: "hmac-sha256",
  }),
  paypal: Object.freeze({
    provider: "paypal",
    templates: Object.freeze([...PROVIDER_TEMPLATES.paypal]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.paypal,
    // PayPal signs with its own RSA key: templates carry a placeholder
    // signature and need no secret.
    secretRequired: false,
    signatureHeader: "paypal-transmission-sig",
    signatureAlgorithm: "rsa-sha256",
  }),
  plaid: Object.freeze({
    provider: "plaid",
    templates: Object.freeze([...PROVIDER_TEMPLATES.plaid]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.plaid,
    secretRequired: false,
    signatureHeader: "plaid-verification",
    signatureAlgorithm: "jwt-es256",
  }),
  resend: Object.freeze({
    provider: "resend",
    templates: Object.freeze([...PROVIDER_TEMPLATES.resend]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.resend,
    secretRequired: true,
    // Resend delivers through Svix and sends only the svix-* headers.
    signatureHeader: "svix-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
  workos: Object.freeze({
    provider: "workos",
    templates: Object.freeze([...PROVIDER_TEMPLATES.workos]),
    defaultTemplate: DEFAULT_TEMPLATE_BY_PROVIDER.workos,
    secretRequired: true,
    signatureHeader: "workos-signature",
    signatureAlgorithm: "hmac-sha256",
  }),
}) satisfies Readonly<Record<TemplateProvider, TemplateProviderInfo>>;

function randomHex(length: number): string {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, length);
}

function randomToken(prefix: string): string {
  return `${prefix}_${randomHex(8)}`;
}

function randomDigits(length: number): string {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => (b % 10).toString()).join("");
}

/** A Plaid-style id: 37 base62 characters. */
function randomPlaidId(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(37);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

function randomSid(prefix: "SM" | "AC" | "CA"): string {
  return `${prefix}${randomHex(32)}`;
}

function randomUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${randomHex(8)}-${randomHex(4)}-${randomHex(4)}-${randomHex(4)}-${randomHex(12)}`;
}

function repositoryPayload() {
  return {
    id: Number(randomDigits(9)),
    name: "demo-repo",
    full_name: "webhooks-cc/demo-repo",
    private: false,
    default_branch: "main",
    html_url: "https://github.com/webhooks-cc/demo-repo",
  };
}

function githubSender() {
  return {
    login: "webhooks-cc-bot",
    id: 987654,
    type: "Bot",
  };
}

/**
 * Old template names that still work, mapped to the name that replaced them,
 * so callers written against an earlier release keep working. They are not
 * listed in TEMPLATE_METADATA; the request carries the new name.
 */
const TEMPLATE_ALIASES: Partial<Record<TemplateProvider, Readonly<Record<string, string>>>> = {
  // Typeform names partial-response deliveries `form_response_partial`.
  typeform: { partial_response: "form_response_partial" },
  // Intercom has no `contact.created` topic; a new user is `contact.user.created`.
  intercom: { "contact.created": "contact.user.created" },
};

function resolveTemplateAlias(provider: TemplateProvider, template: string): string {
  const aliases = TEMPLATE_ALIASES[provider];
  return aliases && Object.prototype.hasOwnProperty.call(aliases, template)
    ? aliases[template]
    : template;
}

function ensureTemplate(provider: SignedTemplateProvider, template?: string): string {
  const resolved =
    template === undefined
      ? DEFAULT_TEMPLATE_BY_PROVIDER[provider]
      : resolveTemplateAlias(provider, template);
  const supported = PROVIDER_TEMPLATES[provider];
  if (!supported.some((item) => item === resolved)) {
    throw new Error(
      `Unsupported template "${resolved}" for provider "${provider}". Supported templates: ${supported.join(", ")}`
    );
  }
  return resolved;
}

function defaultEvent(provider: SignedTemplateProvider, template: string): string {
  if (provider === "github" && template === "pull_request.opened") {
    return "pull_request";
  }
  if (provider === "typeform" && template === "payment") {
    return "form_response";
  }
  return template;
}

function formEncode(params: Record<string, string>): string {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    form.append(key, value);
  }
  return form.toString();
}

function asStringRecord(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v == null) {
      out[k] = "";
      continue;
    }
    out[k] = typeof v === "string" ? v : String(v);
  }
  return out;
}

function buildTemplatePayload(
  provider: SignedTemplateProvider,
  template: string,
  event: string,
  now: Date,
  bodyOverride: SendTemplateOptions["body"]
): {
  body: string;
  contentType: string;
  headers: Record<string, string>;
  twilioParams?: TwilioParamEntry[];
} {
  const nowSec = Math.floor(now.getTime() / 1000);
  const nowIso = now.toISOString();

  if (provider === "stripe") {
    const paymentIntentId = randomToken("pi");
    const checkoutSessionId = `cs_test_${randomHex(24)}`;
    // Snapshot events carry the endpoint's API version. Since Basil
    // (2025-03-31) an invoice has no `paid` flag: `status` says it is paid, and
    // its subscription sits under `parent`.
    const apiVersion = "2026-11-18.endive";
    const snapshotEvent = (object: Record<string, unknown>) => ({
      id: randomToken("evt"),
      object: "event",
      api_version: apiVersion,
      created: nowSec,
      data: { object },
      livemode: false,
      pending_webhooks: 1,
      request: {
        id: `req_${randomHex(24)}`,
        idempotency_key: null,
      },
      type: event,
    });
    const customerId = `cus_${randomHex(14)}`;
    const subscriptionId = `sub_${randomHex(14)}`;
    const meterId = `mtr_test_${randomHex(24)}`;

    const payloadByTemplate: Record<string, unknown> = {
      "payment_intent.succeeded": snapshotEvent({
        id: paymentIntentId,
        object: "payment_intent",
        amount: 2000,
        amount_received: 2000,
        currency: "usd",
        status: "succeeded",
        created: nowSec,
        metadata: {
          order_id: randomToken("order"),
        },
      }),
      "checkout.session.completed": snapshotEvent({
        id: checkoutSessionId,
        object: "checkout.session",
        mode: "payment",
        payment_status: "paid",
        amount_total: 2000,
        amount_subtotal: 2000,
        currency: "usd",
        customer: customerId,
        payment_intent: paymentIntentId,
        status: "complete",
        success_url: "https://example.com/success",
        cancel_url: "https://example.com/cancel",
        created: nowSec,
      }),
      "invoice.paid": snapshotEvent({
        id: `in_${randomHex(14)}`,
        object: "invoice",
        account_country: "US",
        account_name: "Acme Inc.",
        amount_due: 2000,
        amount_paid: 2000,
        amount_remaining: 0,
        billing_reason: "subscription_cycle",
        collection_method: "charge_automatically",
        currency: "usd",
        customer: customerId,
        number: `ACME-${randomDigits(4)}`,
        parent: {
          type: "subscription_details",
          quote_details: null,
          subscription_details: { metadata: {}, subscription: subscriptionId },
        },
        status: "paid",
        status_transitions: {
          finalized_at: nowSec,
          marked_uncollectible_at: null,
          paid_at: nowSec,
          voided_at: null,
        },
        subtotal: 2000,
        total: 2000,
        hosted_invoice_url: "https://invoice.stripe.com/demo",
        period_start: nowSec - 30 * 86400,
        period_end: nowSec,
        created: nowSec,
      }),
      // A thin event (event destinations, payload format "Thin"): only a
      // reference to the object that changed, which a handler fetches.
      "v1.billing.meter.error_report_triggered": {
        id: `evt_test_${randomHex(32)}`,
        object: "v2.core.event",
        type: event,
        created: nowIso,
        livemode: false,
        related_object: {
          id: meterId,
          type: "billing.meter",
          url: `/v1/billing/meters/${meterId}`,
        },
        reason: null,
        context: null,
      },
    };

    const payload = bodyOverride ?? payloadByTemplate[template];
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json; charset=utf-8",
      headers: {
        "user-agent": "Stripe/1.0 (+https://stripe.com/docs/webhooks)",
      },
    };
  }

  if (provider === "github") {
    const before = randomHex(40);
    const after = randomHex(40);
    const baseRepo = repositoryPayload();
    const hookId = Number(randomDigits(9));

    const payloadByTemplate: Record<string, unknown> = {
      push: {
        ref: "refs/heads/main",
        before,
        after,
        repository: baseRepo,
        pusher: {
          name: "webhooks-cc-bot",
          email: "bot@webhooks.cc",
        },
        sender: githubSender(),
        created: false,
        deleted: false,
        forced: false,
        compare: `https://github.com/${baseRepo.full_name}/compare/${before}...${after}`,
        commits: [
          {
            id: after,
            message: "Update webhook integration tests",
            timestamp: nowIso,
            url: `https://github.com/${baseRepo.full_name}/commit/${after}`,
            author: {
              name: "webhooks-cc-bot",
              email: "bot@webhooks.cc",
            },
            committer: {
              name: "webhooks-cc-bot",
              email: "bot@webhooks.cc",
            },
            added: [],
            removed: [],
            modified: ["src/webhooks.ts"],
          },
        ],
        head_commit: {
          id: after,
          message: "Update webhook integration tests",
          timestamp: nowIso,
          url: `https://github.com/${baseRepo.full_name}/commit/${after}`,
          author: {
            name: "webhooks-cc-bot",
            email: "bot@webhooks.cc",
          },
          committer: {
            name: "webhooks-cc-bot",
            email: "bot@webhooks.cc",
          },
          added: [],
          removed: [],
          modified: ["src/webhooks.ts"],
        },
      },
      "pull_request.opened": {
        action: "opened",
        number: 42,
        pull_request: {
          id: Number(randomDigits(9)),
          number: 42,
          state: "open",
          title: "Add webhook retry logic",
          body: "This PR improves retry handling for inbound webhooks.",
          created_at: nowIso,
          updated_at: nowIso,
          html_url: `https://github.com/${baseRepo.full_name}/pull/42`,
          user: {
            login: "webhooks-cc-bot",
            id: 987654,
            type: "Bot",
          },
          draft: false,
          head: {
            label: "webhooks-cc:feature/webhook-retries",
            ref: "feature/webhook-retries",
            sha: randomHex(40),
            repo: baseRepo,
          },
          base: {
            label: "webhooks-cc:main",
            ref: "main",
            sha: randomHex(40),
            repo: baseRepo,
          },
        },
        repository: baseRepo,
        sender: githubSender(),
      },
      ping: {
        zen: "Keep it logically awesome.",
        hook_id: hookId,
        hook: {
          type: "Repository",
          id: hookId,
          name: "web",
          active: true,
          events: ["push", "pull_request"],
          config: {
            content_type: "json",
            insecure_ssl: "0",
            url: "https://go.webhooks.cc/w/demo",
          },
        },
        repository: baseRepo,
        sender: githubSender(),
      },
    };

    const payload = bodyOverride ?? payloadByTemplate[template];
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: {
        "user-agent": "GitHub-Hookshot/8f03f6d",
        "x-github-hook-id": String(hookId),
        "x-github-hook-installation-target-type": "repository",
        "x-github-hook-installation-target-id": String(baseRepo.id),
      },
    };
  }

  if (provider === "shopify") {
    const payloadByTemplate: Record<string, unknown> = {
      "orders/create": {
        id: Number(randomDigits(10)),
        admin_graphql_api_id: `gid://shopify/Order/${randomDigits(10)}`,
        email: "customer@example.com",
        created_at: nowIso,
        updated_at: nowIso,
        currency: "USD",
        financial_status: "pending",
        fulfillment_status: null,
        total_price: "19.99",
        subtotal_price: "19.99",
        total_tax: "0.00",
        line_items: [
          {
            id: Number(randomDigits(10)),
            admin_graphql_api_id: `gid://shopify/LineItem/${randomDigits(10)}`,
            title: "Demo Item",
            quantity: 1,
            sku: "DEMO-001",
            price: "19.99",
          },
        ],
      },
      "orders/paid": {
        id: Number(randomDigits(10)),
        admin_graphql_api_id: `gid://shopify/Order/${randomDigits(10)}`,
        email: "customer@example.com",
        created_at: nowIso,
        updated_at: nowIso,
        currency: "USD",
        financial_status: "paid",
        fulfillment_status: null,
        total_price: "49.00",
        subtotal_price: "49.00",
        total_tax: "0.00",
        line_items: [
          {
            id: Number(randomDigits(10)),
            admin_graphql_api_id: `gid://shopify/LineItem/${randomDigits(10)}`,
            title: "Webhook Pro Plan",
            quantity: 1,
            sku: "WHK-PRO",
            price: "49.00",
          },
        ],
      },
      "products/update": {
        id: Number(randomDigits(10)),
        admin_graphql_api_id: `gid://shopify/Product/${randomDigits(10)}`,
        title: "Webhook Tester Hoodie",
        body_html: "<strong>Updated product details</strong>",
        vendor: "webhooks.cc",
        product_type: "Apparel",
        handle: "webhook-tester-hoodie",
        status: "active",
        created_at: nowIso,
        updated_at: nowIso,
        variants: [
          {
            id: Number(randomDigits(10)),
            product_id: Number(randomDigits(10)),
            title: "Default Title",
            price: "39.00",
            sku: "WHK-HOODIE",
            position: 1,
            inventory_policy: "deny",
            fulfillment_service: "manual",
            inventory_management: "shopify",
          },
        ],
      },
      "app/uninstalled": {
        id: Number(randomDigits(10)),
        name: "Demo Shop",
        email: "owner@example.com",
        domain: "demo-shop.myshopify.com",
        myshopify_domain: "demo-shop.myshopify.com",
        country_name: "United States",
        currency: "USD",
        plan_name: "basic",
        created_at: nowIso,
        updated_at: nowIso,
      },
    };

    const payload = bodyOverride ?? payloadByTemplate[template];
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: {
        "x-shopify-shop-domain": "demo-shop.myshopify.com",
        "x-shopify-api-version": "2026-10",
        "x-shopify-webhook-id": randomUuid(),
        "x-shopify-event-id": randomUuid(),
        "x-shopify-triggered-at": nowIso,
      },
    };
  }

  if (provider === "meta") {
    // WhatsApp names a user by a business-scoped user id (BSUID) in `user_id`
    // and `from_user_id`; the phone number fields may be left out.
    const bsuid = `US.${randomDigits(20)}`;
    const payloadByTemplate: Record<string, unknown> = {
      "whatsapp.messages": {
        object: "whatsapp_business_account",
        entry: [
          {
            id: randomDigits(15),
            changes: [
              {
                field: "messages",
                value: {
                  messaging_product: "whatsapp",
                  metadata: {
                    display_phone_number: "15550100",
                    phone_number_id: randomDigits(15),
                  },
                  contacts: [{ profile: { name: "Ada" }, wa_id: "15551234567", user_id: bsuid }],
                  messages: [
                    {
                      from: "15551234567",
                      from_user_id: bsuid,
                      id: `wamid.${randomHex(20)}`,
                      timestamp: String(nowSec),
                      type: "text",
                      text: { body: "Hello from webhooks.cc" },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      "page.messages": {
        object: "page",
        entry: [
          {
            id: randomDigits(15),
            time: nowSec,
            messaging: [
              {
                sender: { id: randomDigits(15) },
                recipient: { id: randomDigits(15) },
                timestamp: nowSec * 1000,
                message: { mid: `m_${randomHex(20)}`, text: "hi" },
              },
            ],
          },
        ],
      },
      "instagram.comments": {
        object: "instagram",
        entry: [
          {
            id: randomDigits(15),
            time: nowSec,
            changes: [
              {
                field: "comments",
                value: {
                  from: { id: randomDigits(17), username: "acme_fan" },
                  media: { id: randomDigits(17), media_product_type: "FEED" },
                  id: randomDigits(17),
                  text: "nice!",
                },
              },
            ],
          },
        ],
      },
    };
    const payload = bodyOverride ?? payloadByTemplate[template];
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: { "user-agent": "facebookplatform/1.0 (+http://www.facebook.com/platform)" },
    };
  }

  if (provider === "lemonsqueezy") {
    // A JSON:API resource: attributes, then relationships and links that point
    // back at the Lemon Squeezy API.
    const apiBase = "https://api.lemonsqueezy.com/v1";
    const storeId = Number(randomDigits(5));
    const resource = (
      type: string,
      attributes: Record<string, unknown>,
      related: readonly string[]
    ): Record<string, unknown> => {
      const id = randomDigits(6);
      return {
        type,
        id,
        attributes: { store_id: storeId, ...attributes, test_mode: true },
        relationships: Object.fromEntries(
          related.map((name) => [
            name,
            {
              links: {
                related: `${apiBase}/${type}/${id}/${name}`,
                self: `${apiBase}/${type}/${id}/relationships/${name}`,
              },
            },
          ])
        ),
        links: { self: `${apiBase}/${type}/${id}` },
      };
    };
    const orderNumber = Number(randomDigits(5));
    const dataByTemplate: Record<string, Record<string, unknown>> = {
      order_created: resource(
        "orders",
        {
          order_number: orderNumber,
          status: "paid",
          total: 1999,
          currency: "USD",
          user_email: "customer@example.com",
          product_name: "Pro Plan",
          created_at: nowIso,
          updated_at: nowIso,
        },
        ["store", "customer", "order-items", "subscriptions", "license-keys"]
      ),
      subscription_created: resource(
        "subscriptions",
        {
          order_id: Number(randomDigits(6)),
          status: "active",
          product_name: "Pro Plan",
          variant_name: "Monthly",
          user_email: "customer@example.com",
          created_at: nowIso,
          updated_at: nowIso,
        },
        ["store", "customer", "order", "order-item", "product", "variant"]
      ),
      subscription_payment_success: resource(
        "subscription-invoices",
        {
          subscription_id: Number(randomDigits(6)),
          status: "paid",
          total: 1999,
          currency: "USD",
          billing_reason: "renewal",
          created_at: nowIso,
          updated_at: nowIso,
        },
        ["store", "subscription", "customer"]
      ),
    };
    const payload = bodyOverride ?? {
      meta: {
        test_mode: true,
        event_name: event,
        custom_data: {},
        webhook_id: randomUuid(),
      },
      data: dataByTemplate[template] ?? dataByTemplate.order_created,
    };
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: { "user-agent": "Lemon Squeezy Webhooks", "x-event-name": event },
    };
  }

  if (provider === "coinbase-commerce") {
    // The legacy Commerce (Charge API) envelope: delivery fields around an
    // `event` whose `data` is the charge.
    const payload = bodyOverride ?? {
      id: Number(randomDigits(6)),
      scheduled_for: nowIso,
      attempt_number: 1,
      event: {
        id: randomUuid(),
        resource: "event",
        type: event,
        api_version: "2018-03-22",
        created_at: nowIso,
        data: {
          id: randomUuid(),
          resource: "charge",
          code: randomHex(8).toUpperCase(),
          name: "Order",
          description: "webhooks.cc test charge",
          hosted_url: "https://commerce.coinbase.com/charges/ACME",
          created_at: nowIso,
          expires_at: nowIso,
          pricing_type: "fixed_price",
          pricing: { local: { amount: "19.99", currency: "USD" } },
          metadata: {},
          timeline: [{ time: nowIso, status: "NEW" }],
        },
      },
    };
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: { "user-agent": "weipay-webhooks" },
    };
  }

  if (provider === "razorpay") {
    const orderId = `order_${randomHex(14)}`;
    const failed = template === "payment.failed";
    const paymentEntity = {
      id: `pay_${randomHex(14)}`,
      entity: "payment",
      amount: 5000,
      currency: "INR",
      status: failed ? "failed" : "captured",
      order_id: orderId,
      invoice_id: null,
      international: false,
      method: "card",
      amount_refunded: 0,
      refund_status: null,
      captured: !failed,
      description: "Acme order",
      email: "customer@example.com",
      contact: "+919876543210",
      notes: [],
      fee: failed ? null : 118,
      tax: failed ? null : 18,
      error_code: failed ? "BAD_REQUEST_ERROR" : null,
      error_description: failed
        ? "Your payment could not be completed as the card was declined."
        : null,
      error_source: failed ? "customer" : null,
      error_step: failed ? "payment_authorization" : null,
      error_reason: failed ? "card_declined" : null,
      created_at: nowSec,
    };
    const payloadByTemplate: Record<string, unknown> = {
      "payment.captured": {
        contains: ["payment"],
        payload: { payment: { entity: paymentEntity } },
      },
      "payment.failed": { contains: ["payment"], payload: { payment: { entity: paymentEntity } } },
      "order.paid": {
        contains: ["payment", "order"],
        payload: {
          payment: { entity: paymentEntity },
          order: {
            entity: {
              id: orderId,
              entity: "order",
              amount: 5000,
              amount_paid: 5000,
              amount_due: 0,
              currency: "INR",
              receipt: `receipt_${randomDigits(4)}`,
              offer_id: null,
              status: "paid",
              attempts: 1,
              notes: [],
              created_at: nowSec,
            },
          },
        },
      },
    };
    const payload = bodyOverride ?? {
      entity: "event",
      account_id: `acc_${randomHex(14)}`,
      event,
      ...(payloadByTemplate[template] as Record<string, unknown>),
      created_at: nowSec,
    };
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: {
        "user-agent": "Razorpay-Webhook/1.0",
        "x-razorpay-event-id": `evt_${randomHex(14)}`,
      },
    };
  }

  if (provider === "cal") {
    const statusByTemplate: Record<string, string> = {
      BOOKING_CREATED: "ACCEPTED",
      BOOKING_CANCELLED: "CANCELLED",
      BOOKING_RESCHEDULED: "ACCEPTED",
    };
    const uid = randomHex(16);
    const payload = bodyOverride ?? {
      triggerEvent: event,
      createdAt: nowIso,
      payload: {
        bookingId: Number(randomDigits(6)),
        eventTypeId: Number(randomDigits(6)),
        type: "30min",
        title: "30min between Ada and webhooks.cc",
        startTime: nowIso,
        endTime: nowIso,
        organizer: { email: "ada@example.com", name: "Ada", timeZone: "UTC" },
        attendees: [{ email: "guest@example.com", name: "Guest", timeZone: "UTC" }],
        responses: {
          name: { label: "your_name", value: "Guest" },
          email: { label: "email_address", value: "guest@example.com" },
        },
        location: "integrations:daily",
        metadata: {},
        status: statusByTemplate[template] ?? "ACCEPTED",
        uid,
        iCalUID: `${uid}@Cal.com`,
      },
    };
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: { "user-agent": "Cal.com Webhook", "x-cal-webhook-version": "2021-10-20" },
    };
  }

  if (provider === "intercom") {
    // The notified object follows the topic: a conversation for conversation.*
    // topics, a contact with role "user" for contact.user.* topics.
    const item = event.startsWith("contact.")
      ? {
          type: "contact",
          id: randomHex(24),
          workspace_id: randomHex(8),
          external_id: null,
          role: "user",
          email: "ada@example.com",
          name: "Ada",
          created_at: nowSec,
          updated_at: nowSec,
        }
      : {
          type: "conversation",
          id: randomDigits(10),
          created_at: nowSec,
          updated_at: nowSec,
          state: "open",
          open: true,
        };
    const payload = bodyOverride ?? {
      type: "notification_event",
      app_id: randomHex(8),
      data: {
        type: "notification_event_data",
        item,
      },
      links: {},
      id: `notif_${randomUuid()}`,
      topic: event,
      delivery_status: "pending",
      delivery_attempts: 1,
      delivered_at: 0,
      first_sent_at: nowSec,
      created_at: nowSec,
      self: null,
    };
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: { "user-agent": "Intercom-Webhook/1.1" },
    };
  }

  if (provider === "telegram") {
    const updateId = Number(randomDigits(9));
    const fromUser = { id: 42, is_bot: false, first_name: "Ada", username: "ada" };
    const chat = { id: 42, type: "private", first_name: "Ada", username: "ada" };
    const payloadByTemplate: Record<string, unknown> = {
      message: {
        update_id: updateId,
        message: { message_id: 1, from: fromUser, chat, date: nowSec, text: "hi" },
      },
      callback_query: {
        update_id: updateId,
        callback_query: {
          id: randomDigits(12),
          from: fromUser,
          chat_instance: randomDigits(18),
          data: "button_1",
        },
      },
      edited_message: {
        update_id: updateId,
        edited_message: {
          message_id: 1,
          from: fromUser,
          chat,
          date: nowSec,
          edit_date: nowSec,
          text: "edited",
        },
      },
    };
    const payload = bodyOverride ?? payloadByTemplate[template];
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return { body, contentType: "application/json", headers: {} };
  }

  if (provider === "square") {
    // data.id is the id of the object the event is about.
    const paymentId = randomHex(22);
    const refundId = randomHex(22);
    const payloadByTemplate: Record<string, unknown> = {
      "payment.created": {
        merchant_id: randomHex(13).toUpperCase(),
        type: "payment.created",
        event_id: randomUuid(),
        created_at: nowIso,
        data: {
          type: "payment",
          id: paymentId,
          object: {
            payment: {
              id: paymentId,
              amount_money: { amount: 2000, currency: "USD" },
              status: "APPROVED",
            },
          },
        },
      },
      "payment.updated": {
        merchant_id: randomHex(13).toUpperCase(),
        type: "payment.updated",
        event_id: randomUuid(),
        created_at: nowIso,
        data: {
          type: "payment",
          id: paymentId,
          object: { payment: { id: paymentId, status: "COMPLETED" } },
        },
      },
      "refund.created": {
        merchant_id: randomHex(13).toUpperCase(),
        type: "refund.created",
        event_id: randomUuid(),
        created_at: nowIso,
        data: {
          type: "refund",
          id: refundId,
          object: {
            refund: {
              id: refundId,
              amount_money: { amount: 500, currency: "USD" },
              status: "PENDING",
            },
          },
        },
      },
    };
    const payload = bodyOverride ?? payloadByTemplate[template];
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: {
        "user-agent": "Square-Webhooks/1.0",
        "square-environment": "Sandbox",
        "square-initial-delivery-timestamp": nowIso,
      },
    };
  }

  if (provider === "hubspot") {
    // HubSpot delivers an array of subscription notifications. Creation events
    // carry changeFlag "NEW"; property changes name the property and its value.
    const notification: Record<string, unknown> = {
      eventId: Number(randomDigits(9)),
      subscriptionId: Number(randomDigits(6)),
      portalId: Number(randomDigits(8)),
      appId: Number(randomDigits(7)),
      occurredAt: nowSec * 1000,
      subscriptionType: event,
      attemptNumber: 0,
      objectId: Number(randomDigits(9)),
      changeSource: "CRM",
    };
    if (event.endsWith(".propertyChange")) {
      notification.propertyName = "lifecyclestage";
      notification.propertyValue = "customer";
    } else if (event.endsWith(".creation")) {
      notification.changeFlag = "NEW";
    }
    const payload = bodyOverride ?? [notification];
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: { "user-agent": "HubSpot-Webhooks/1.0" },
    };
  }

  if (provider === "mailgun") {
    // Mailgun signs body fields rather than a header. The signature value here
    // is a placeholder; buildTemplateSendOptions recomputes it over
    // `timestamp + token` and patches the body before sending.
    const timestamp = String(nowSec);
    const token = randomHex(50);
    const domain = "mg.example.com";
    // event-data.timestamp is a float: seconds with a fraction.
    const eventTimestamp = nowSec + Number(`0.${randomDigits(5)}1`);
    const messageId = `${randomHex(20)}@${domain}`;
    const common = {
      id: randomHex(22),
      timestamp: eventTimestamp,
      "log-level": "info",
      event,
      recipient: "user@example.com",
      "recipient-domain": "example.com",
      envelope: {
        transport: "smtp",
        sender: `postmaster@${domain}`,
        "sending-ip": "192.0.2.10",
        targets: "user@example.com",
      },
      flags: {
        "is-routed": false,
        "is-authenticated": true,
        "is-system-test": false,
        "is-test-mode": false,
      },
      message: {
        headers: {
          to: "user@example.com",
          "message-id": messageId,
          from: `Acme <hello@${domain}>`,
          subject: "Your Acme order",
        },
        attachments: [],
        size: 2048,
      },
      tags: ["webhooks-cc-test"],
      "user-variables": {},
      campaigns: [],
    };
    const eventDataByTemplate: Record<string, Record<string, unknown>> = {
      delivered: {
        ...common,
        "delivery-status": {
          tls: true,
          "mx-host": "mx.example.com",
          code: 250,
          description: "",
          "attempt-no": 1,
          message: "OK",
          "certificate-verified": true,
        },
      },
      failed: {
        ...common,
        "log-level": "error",
        severity: "permanent",
        reason: "bounce",
        "delivery-status": {
          code: 550,
          message: "5.1.1 The email account that you tried to reach does not exist.",
          description: "",
          "attempt-no": 1,
        },
      },
      opened: {
        ...common,
        ip: "192.0.2.44",
        geolocation: { country: "US", region: "CA", city: "San Francisco" },
        "client-info": {
          "client-type": "browser",
          "client-os": "OS X",
          "device-type": "desktop",
          "client-name": "Chrome",
          "user-agent": "Mozilla/5.0",
        },
      },
    };
    const payload = bodyOverride ?? {
      signature: { timestamp, token, signature: "" },
      "event-data": eventDataByTemplate[template] ?? eventDataByTemplate.delivered,
    };
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: { "user-agent": "Mailgun-Webhooks/1.0" },
    };
  }

  if (provider === "calendly") {
    const api = "https://api.calendly.com";
    const eventUri = `${api}/scheduled_events/${randomUuid()}`;
    const tracking = {
      utm_campaign: null,
      utm_source: null,
      utm_medium: null,
      utm_content: null,
      utm_term: null,
      salesforce_uuid: null,
    };
    const questionsAndAnswers = [
      { question: "What would you like to discuss?", answer: "Webhook testing", position: 0 },
    ];
    const invitee = (canceled: boolean) => {
      const inviteeId = randomUuid();
      return {
        uri: `${eventUri}/invitees/${inviteeId}`,
        email: "ada@example.com",
        name: "Ada",
        first_name: null,
        last_name: null,
        status: canceled ? "canceled" : "active",
        timezone: "Europe/Copenhagen",
        event: eventUri,
        created_at: nowIso,
        updated_at: nowIso,
        cancel_url: `https://calendly.com/cancellations/${inviteeId}`,
        reschedule_url: `https://calendly.com/reschedulings/${inviteeId}`,
        rescheduled: false,
        old_invitee: null,
        new_invitee: null,
        questions_and_answers: questionsAndAnswers,
        tracking,
        text_reminder_number: null,
        scheduled_event: {
          uri: eventUri,
          name: "30 Minute Meeting",
          status: canceled ? "canceled" : "active",
          start_time: nowIso,
          end_time: nowIso,
        },
        ...(canceled
          ? {
              cancellation: {
                canceled_by: "Ada",
                reason: "Something came up",
                canceler_type: "invitee",
                created_at: nowIso,
              },
            }
          : {}),
      };
    };
    const payloadByTemplate: Record<string, unknown> = {
      "invitee.created": invitee(false),
      "invitee.canceled": invitee(true),
      "routing_form_submission.created": {
        uri: `${api}/routing_form_submissions/${randomUuid()}`,
        routing_form: `${api}/routing_forms/${randomUuid()}`,
        submitter: `${eventUri}/invitees/${randomUuid()}`,
        submitter_type: "Invitee",
        questions_and_answers: [
          {
            question_uuid: randomUuid(),
            question: "What is your team size?",
            answer: "11-50",
          },
        ],
        tracking,
        result: { type: "event_type", value: `${api}/event_types/${randomUuid()}` },
        created_at: nowIso,
        updated_at: nowIso,
      },
    };
    const payload = bodyOverride ?? {
      created_at: nowIso,
      created_by: `${api}/users/${randomHex(16).toUpperCase()}`,
      event,
      payload: payloadByTemplate[template] ?? payloadByTemplate["invitee.created"],
    };
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: { "user-agent": "Calendly-Webhooks/1.0" },
    };
  }

  if (provider === "mux") {
    // `object` names what the event is about and `data` is that object, so
    // data.id equals object.id. Upload events carry the direct upload.
    const isUpload = template === "video.upload.asset_created";
    const objectId = randomHex(20);
    const assetId = randomHex(20);
    const assetData = (status: string) => ({
      id: objectId,
      status,
      playback_ids: [{ id: randomHex(20), policy: "public" }],
      mp4_support: "none",
      master_access: "none",
      encoding_tier: "smart",
      created_at: String(nowSec),
      ...(status === "ready"
        ? { duration: 23.84, aspect_ratio: "16:9", max_stored_frame_rate: 29.97 }
        : {}),
    });
    const payload = bodyOverride ?? {
      type: event,
      object: { type: isUpload ? "upload" : "asset", id: objectId },
      id: randomUuid(),
      environment: { name: "Production", id: randomHex(6) },
      data: isUpload
        ? {
            id: objectId,
            status: "asset_created",
            asset_id: assetId,
            timeout: 3600,
            cors_origin: "*",
            new_asset_settings: { playback_policies: ["public"] },
          }
        : assetData(template === "video.asset.ready" ? "ready" : "preparing"),
      created_at: nowIso,
      attempts: [],
      accessor_source: null,
      accessor: null,
      request_id: null,
    };
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: { "user-agent": "Mux-Webhooks/1.0" },
    };
  }

  if (provider === "resend") {
    // Resend events are { type, created_at, data } with no top-level id: the
    // delivery id travels in the svix-id header instead. Shapes follow the
    // examples in Resend's webhook event docs.
    const email = {
      created_at: nowIso,
      email_id: randomUuid(),
      message_id: `<${randomUuid()}@email.example.com>`,
      from: "Acme <onboarding@resend.dev>",
      to: ["delivered@resend.dev"],
      subject: "Sending this example",
      tags: { category: "confirm_email" },
    };
    const dataByTemplate: Record<string, unknown> = {
      "email.sent": email,
      "email.delivered": email,
      "email.bounced": {
        ...email,
        bounce: {
          message:
            "The recipient's email address is on the suppression list because it has a recent history of producing hard bounces.",
          subType: "Suppressed",
          type: "Permanent",
        },
      },
      "email.clicked": {
        ...email,
        click: {
          ipAddress: "122.115.53.11",
          link: "https://resend.com",
          timestamp: nowIso,
          userAgent:
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.1 Safari/605.1.15",
        },
      },
      "contact.created": {
        id: randomUuid(),
        audience_id: randomUuid(),
        segment_ids: [],
        created_at: nowIso,
        updated_at: nowIso,
        email: "ada@example.com",
        first_name: null,
        last_name: null,
        unsubscribed: false,
      },
    };
    const payload = bodyOverride ?? {
      type: event,
      created_at: nowIso,
      data: dataByTemplate[template],
    };
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: { "user-agent": "Svix-Webhooks/1.0" },
    };
  }

  if (provider === "workos") {
    // WorkOS events are { event, id, data, created_at, context }: the event name
    // is in `event`, not `type`. IDs are prefixed ULIDs; uppercase hex is a
    // subset of the ULID alphabet. Shapes follow WorkOS's events reference.
    const ulid = () => `01${randomHex(24).toUpperCase()}`;
    const organizationId = `org_${ulid()}`;
    const userId = `user_${ulid()}`;
    const userAgent =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.4606.81 Safari/537.36";
    const dataByTemplate: Record<string, unknown> = {
      "user.created": {
        object: "user",
        id: userId,
        email: "todd@example.com",
        first_name: "Todd",
        last_name: "Rundgren",
        name: "Todd Rundgren",
        email_verified: false,
        profile_picture_url: null,
        last_sign_in_at: null,
        locale: "en-US",
        external_id: null,
        metadata: {},
        created_at: nowIso,
        updated_at: nowIso,
      },
      "dsync.user.created": {
        id: `directory_user_${ulid()}`,
        directory_id: `directory_${ulid()}`,
        organization_id: organizationId,
        idp_id: randomDigits(4),
        email: "lela.block@example.com",
        first_name: "Lela",
        last_name: "Block",
        name: "Lela Block",
        state: "active",
        created_at: nowIso,
        updated_at: nowIso,
        custom_attributes: {
          department: "Engineering",
          job_title: "Software Engineer",
          username: "lela.block@example.com",
        },
        role: { slug: "member" },
        roles: [{ slug: "member" }],
      },
      "connection.activated": {
        object: "connection",
        id: `conn_${ulid()}`,
        organization_id: organizationId,
        state: "active",
        connection_type: "OktaSAML",
        name: "Foo Corp's Connection",
        created_at: nowIso,
        updated_at: nowIso,
        domains: [
          {
            id: `org_domain_${ulid()}`,
            object: "connection_domain",
            domain: "foo-corp.com",
          },
        ],
      },
      "session.created": {
        object: "session",
        id: `session_${ulid()}`,
        user_id: userId,
        organization_id: organizationId,
        ip_address: "192.0.2.1",
        user_agent: userAgent,
        created_at: nowIso,
        updated_at: nowIso,
      },
      "organization.created": {
        object: "organization",
        id: organizationId,
        name: "Foo Corp",
        external_id: null,
        domains: [
          {
            object: "organization_domain",
            id: `org_domain_${ulid()}`,
            organization_id: organizationId,
            domain: "foo-corp.com",
            state: "verified",
            verification_strategy: "manual",
            created_at: nowIso,
            updated_at: nowIso,
          },
        ],
        metadata: {},
        stripe_customer_id: null,
        created_at: nowIso,
        updated_at: nowIso,
      },
    };
    // Events from AuthKit (users and sessions) name the client in `context`.
    const context =
      event.startsWith("user.") || event.startsWith("session.")
        ? { client_id: `client_${ulid()}` }
        : {};
    const payload = bodyOverride ?? {
      event,
      id: `event_${ulid()}`,
      data: dataByTemplate[template],
      created_at: nowIso,
      context,
    };
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return { body, contentType: "application/json", headers: {} };
  }

  if (provider === "sentry") {
    // Sentry's resource (issue vs error) and action vary by event, and the body
    // must agree with the `sentry-hook-resource` header + selected template.
    const org = "acme";
    const project = { id: randomDigits(7), name: "acme-web", slug: "acme-web" };
    const issueId = randomDigits(10);
    const apiBase = `https://sentry.io/api/0`;
    const issueUrl = `${apiBase}/organizations/${org}/issues/${issueId}/`;
    const issueWebUrl = `https://${org}.sentry.io/issues/${issueId}/`;
    const issueData = (status: string) => ({
      issue: {
        id: issueId,
        shortId: "ACME-WEB-1A",
        title: "TypeError: undefined is not a function",
        culprit: "app/main",
        level: "error",
        status,
        url: issueUrl,
        web_url: issueWebUrl,
        project_url: `https://${org}.sentry.io/issues/?project=${project.id}`,
        project,
        firstSeen: nowIso,
        lastSeen: nowIso,
      },
    });
    const eventId = randomHex(32);
    const sentryApp = { type: "application", id: "sentry", name: "Sentry" };
    const payloadByTemplate: Record<string, unknown> = {
      "issue.created": {
        action: "created",
        installation: { uuid: randomUuid() },
        data: issueData("unresolved"),
        actor: sentryApp,
      },
      "issue.resolved": {
        action: "resolved",
        installation: { uuid: randomUuid() },
        data: issueData("resolved"),
        actor: { type: "user", id: randomDigits(7), name: "webhooks-cc-bot" },
      },
      "error.created": {
        action: "created",
        installation: { uuid: randomUuid() },
        data: {
          error: {
            event_id: eventId,
            issue_id: issueId,
            project: Number(project.id),
            title: "TypeError: undefined is not a function",
            level: "error",
            culprit: "app/main",
            url: `${apiBase}/projects/${org}/${project.slug}/events/${eventId}/`,
            web_url: `${issueWebUrl}events/${eventId}/`,
            issue_url: `${apiBase}/issues/${issueId}/`,
            datetime: nowIso,
          },
        },
        actor: sentryApp,
      },
    };
    const payload =
      bodyOverride ?? payloadByTemplate[template] ?? payloadByTemplate["issue.created"];
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: {
        "user-agent": "Sentry-Webhooks/1.0",
        "sentry-hook-timestamp": String(nowSec),
        "request-id": randomUuid(),
      },
    };
  }

  if (provider === "bitbucket") {
    // `repo:push` and `pullrequest:*` events have entirely different payload
    // shapes; emit the one matching the selected template so PR consumers get a
    // `pullrequest` object rather than a misleading `push.changes` body.
    const fullName = "webhooks-cc/demo-repo";
    const web = `https://bitbucket.org/${fullName}`;
    const api = `https://api.bitbucket.org/2.0/repositories/${fullName}`;
    const braced = () => `{${randomUuid()}}`;
    const repository = {
      type: "repository",
      name: "demo-repo",
      full_name: fullName,
      uuid: braced(),
      is_private: true,
      links: { html: { href: web }, self: { href: api } },
    };
    const actor = {
      type: "user",
      display_name: "webhooks-cc-bot",
      uuid: braced(),
      account_id: randomHex(24),
      nickname: "webhooks-cc-bot",
      links: { html: { href: "https://bitbucket.org/%7Bwebhooks-cc-bot%7D/" } },
    };
    const commit = (hash: string, message: string) => ({
      type: "commit",
      hash,
      message,
      date: nowIso,
      author: { type: "author", raw: "webhooks-cc-bot <bot@webhooks.cc>", user: actor },
      links: { html: { href: `${web}/commits/${hash}` }, self: { href: `${api}/commit/${hash}` } },
    });
    const oldHash = randomHex(40);
    const newHash = randomHex(40);
    const newCommit = commit(newHash, "Update webhook integration tests\n");
    const pullRequest = (state: string) => ({
      pullrequest: {
        type: "pullrequest",
        id: Number(randomDigits(4)),
        title: "Add tier-2 webhook providers",
        state,
        source: { branch: { name: "feature/tier-2" } },
        destination: { branch: { name: "main" } },
        author: actor,
        created_on: nowIso,
        updated_on: nowIso,
      },
      repository,
      actor,
    });
    const payloadByTemplate: Record<string, unknown> = {
      "repo:push": {
        push: {
          changes: [
            {
              new: {
                type: "branch",
                name: "main",
                target: newCommit,
                links: { html: { href: `${web}/branch/main` } },
              },
              old: {
                type: "branch",
                name: "main",
                target: commit(oldHash, "Add webhook retries\n"),
                links: { html: { href: `${web}/branch/main` } },
              },
              links: {
                html: { href: `${web}/branches/compare/${newHash}..${oldHash}` },
                diff: { href: `${api}/diff/${newHash}..${oldHash}` },
                commits: { href: `${api}/commits?include=${newHash}&exclude=${oldHash}` },
              },
              created: false,
              closed: false,
              forced: false,
              truncated: false,
              commits: [newCommit],
            },
          ],
        },
        repository,
        actor,
      },
      "pullrequest:created": pullRequest("OPEN"),
      "pullrequest:fulfilled": pullRequest("MERGED"),
    };
    const payload = bodyOverride ?? payloadByTemplate[template] ?? payloadByTemplate["repo:push"];
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: {
        "user-agent": "Bitbucket-Webhooks/2.0",
        "x-hook-uuid": randomUuid(),
        "x-request-uuid": randomUuid(),
        "x-attempt-number": "1",
      },
    };
  }

  if (provider === "docusign") {
    // Connect JSON (SIM): the envelope's state is in data.envelopeSummary.
    const statusByTemplate: Record<string, string> = {
      "envelope-completed": "completed",
      "envelope-declined": "declined",
      "recipient-completed": "sent",
    };
    const accountId = randomUuid();
    const userId = randomUuid();
    const envelopeId = randomUuid();
    const status = statusByTemplate[template] ?? "completed";
    const payload = bodyOverride ?? {
      event,
      apiVersion: "v2.1",
      uri: `/restapi/v2.1/accounts/${accountId}/envelopes/${envelopeId}`,
      retryCount: 0,
      configurationId: Number(randomDigits(8)),
      generatedDateTime: nowIso,
      data: {
        accountId,
        userId,
        envelopeId,
        ...(template === "recipient-completed" ? { recipientId: "1" } : {}),
        envelopeSummary: {
          status,
          emailSubject: "Please sign: Acme service agreement",
          envelopeId,
          sender: {
            userName: "Acme Sales",
            userId,
            accountId,
            email: "sales@example.com",
          },
          sentDateTime: nowIso,
          statusChangedDateTime: nowIso,
          ...(status === "completed" ? { completedDateTime: nowIso } : {}),
          ...(status === "declined" ? { declinedDateTime: nowIso } : {}),
        },
      },
    };
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: { "user-agent": "DocuSign Connect" },
    };
  }

  if (provider === "adyen") {
    const item: AdyenNotificationRequestItem = {
      additionalData: { hmacSignature: "" },
      amount: {
        value: event === "REFUND" ? 500 : 1130,
        currency: "EUR",
      },
      pspReference: randomDigits(16),
      originalReference: event === "AUTHORISATION" ? "" : randomDigits(16),
      eventCode: event,
      eventDate: nowIso,
      merchantAccountCode: "TestMerchant",
      merchantReference: `TestPayment-${randomDigits(13)}`,
      paymentMethod: "visa",
      success: "true",
    };
    const payload = bodyOverride ?? {
      live: "false",
      notificationItems: [{ NotificationRequestItem: item }],
    };
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: { "user-agent": "Adyen-Webhooks/1.0" },
    };
  }

  if (provider === "paypal") {
    const resourceTypeByTemplate: Record<string, string> = {
      "PAYMENT.CAPTURE.COMPLETED": "capture",
      "CHECKOUT.ORDER.APPROVED": "checkout-order",
      "BILLING.SUBSCRIPTION.CREATED": "subscription",
    };
    const api = "https://api.sandbox.paypal.com";
    const eventId = `WH-${randomHex(8).toUpperCase()}-${randomHex(16).toUpperCase()}`;
    const orderId = randomHex(17).toUpperCase();
    const payer = {
      name: { given_name: "Ada", surname: "Lovelace" },
      email_address: "ada@example.com",
      payer_id: randomHex(13).toUpperCase(),
    };
    const resourceByTemplate: Record<string, Record<string, unknown>> = {
      "PAYMENT.CAPTURE.COMPLETED": (() => {
        const id = randomHex(17).toUpperCase();
        return {
          id,
          amount: { currency_code: "USD", value: "10.00" },
          final_capture: true,
          status: "COMPLETED",
          supplementary_data: { related_ids: { order_id: orderId } },
          create_time: nowIso,
          update_time: nowIso,
          links: [
            { href: `${api}/v2/payments/captures/${id}`, rel: "self", method: "GET" },
            { href: `${api}/v2/payments/captures/${id}/refund`, rel: "refund", method: "POST" },
            { href: `${api}/v2/checkout/orders/${orderId}`, rel: "up", method: "GET" },
          ],
        };
      })(),
      "CHECKOUT.ORDER.APPROVED": {
        id: orderId,
        intent: "CAPTURE",
        status: "APPROVED",
        purchase_units: [
          { reference_id: "default", amount: { currency_code: "USD", value: "10.00" } },
        ],
        payer,
        create_time: nowIso,
        links: [
          { href: `${api}/v2/checkout/orders/${orderId}`, rel: "self", method: "GET" },
          {
            href: `${api}/v2/checkout/orders/${orderId}/capture`,
            rel: "capture",
            method: "POST",
          },
        ],
      },
      "BILLING.SUBSCRIPTION.CREATED": (() => {
        const id = `I-${randomHex(12).toUpperCase()}`;
        return {
          id,
          plan_id: `P-${randomHex(24).toUpperCase()}`,
          status: "APPROVAL_PENDING",
          start_time: nowIso,
          quantity: "1",
          subscriber: { name: payer.name, email_address: payer.email_address },
          create_time: nowIso,
          links: [
            {
              href: `https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-${randomHex(17).toUpperCase()}`,
              rel: "approve",
              method: "GET",
            },
            { href: `${api}/v1/billing/subscriptions/${id}`, rel: "self", method: "GET" },
          ],
        };
      })(),
    };
    const payload = bodyOverride ?? {
      id: eventId,
      event_version: "1.0",
      create_time: nowIso,
      resource_type: resourceTypeByTemplate[event] ?? "resource",
      resource_version: "2.0",
      event_type: event,
      summary: `Mock PayPal ${event} event`,
      resource: resourceByTemplate[template] ?? resourceByTemplate["PAYMENT.CAPTURE.COMPLETED"],
      links: [
        { href: `${api}/v1/notifications/webhooks-events/${eventId}`, rel: "self", method: "GET" },
        {
          href: `${api}/v1/notifications/webhooks-events/${eventId}/resend`,
          rel: "resend",
          method: "POST",
        },
      ],
    };
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
      body,
      contentType: "application/json",
      headers: { "user-agent": "PayPal/AUHD-214.0-56782998" },
    };
  }

  if (provider !== "twilio") {
    if (provider === "slack") {
      const teamId = `T${randomHex(8).toUpperCase()}`;
      const eventCallbackPayload = {
        token: randomHex(24),
        team_id: teamId,
        context_team_id: teamId,
        context_enterprise_id: null,
        api_app_id: `A${randomHex(8).toUpperCase()}`,
        event: {
          type: "app_mention",
          user: `U${randomHex(8).toUpperCase()}`,
          text: "hello from webhooks.cc",
          ts: `${nowSec}.000100`,
          channel: `C${randomHex(8).toUpperCase()}`,
          event_ts: `${nowSec}.000100`,
        },
        type: "event_callback",
        event_id: `Ev${randomHex(12).toUpperCase()}`,
        event_time: nowSec,
        // Slack replaced `authed_users` with `authorizations`: the installation
        // the event is delivered for.
        authorizations: [
          {
            enterprise_id: null,
            team_id: teamId,
            user_id: `U${randomHex(8).toUpperCase()}`,
            is_bot: true,
            is_enterprise_install: false,
          },
        ],
        is_ext_shared_channel: false,
        event_context: `4-${randomHex(48)}`,
      };
      const verificationPayload = {
        token: randomHex(24),
        challenge: randomHex(16),
        type: "url_verification",
      };
      const defaultSlashCommand = {
        token: randomHex(24),
        team_id: `T${randomHex(8).toUpperCase()}`,
        team_domain: "webhooks-cc",
        channel_id: `C${randomHex(8).toUpperCase()}`,
        channel_name: "general",
        user_id: `U${randomHex(8).toUpperCase()}`,
        user_name: "webhooks-bot",
        command: "/webhook-test",
        text: "hello world",
        response_url: "https://hooks.slack.com/commands/demo",
        trigger_id: randomHex(12),
      };

      if (template === "slash_command") {
        let body: string;
        if (bodyOverride === undefined) {
          body = formEncode(defaultSlashCommand);
        } else if (typeof bodyOverride === "string") {
          body = bodyOverride;
        } else {
          const params = asStringRecord(bodyOverride);
          if (!params) {
            throw new Error("Slack slash_command body override must be a string or an object");
          }
          body = formEncode(params);
        }

        return {
          body,
          contentType: "application/x-www-form-urlencoded",
          headers: {
            "user-agent": "Slackbot 1.0 (+https://api.slack.com/robots)",
          },
        };
      }

      const payload =
        bodyOverride ??
        (template === "url_verification" ? verificationPayload : eventCallbackPayload);
      const body = typeof payload === "string" ? payload : JSON.stringify(payload);
      return {
        body,
        contentType: "application/json",
        headers: {
          "user-agent": "Slackbot 1.0 (+https://api.slack.com/robots)",
        },
      };
    }

    if (provider === "paddle") {
      const productId = `pro_${randomHex(26)}`;
      const priceId = `pri_${randomHex(26)}`;
      const payloadByTemplate: Record<string, unknown> = {
        "transaction.completed": {
          event_id: `evt_${randomHex(26)}`,
          event_type: "transaction.completed",
          occurred_at: nowIso,
          notification_id: `ntf_${randomHex(26)}`,
          data: {
            id: `txn_${randomHex(26)}`,
            status: "completed",
            customer_id: `ctm_${randomHex(26)}`,
            subscription_id: null,
            origin: "web",
            collection_mode: "automatic",
            currency_code: "USD",
            // Paddle has no top-level total: amounts are strings in the lowest
            // unit of the currency, under details.totals.
            items: [
              {
                price: {
                  id: priceId,
                  product_id: productId,
                  description: "Acme Pro, monthly",
                  unit_price: { amount: "4900", currency_code: "USD" },
                  billing_cycle: { interval: "month", frequency: 1 },
                  status: "active",
                },
                quantity: 1,
              },
            ],
            details: {
              totals: {
                subtotal: "4900",
                discount: "0",
                tax: "0",
                total: "4900",
                credit: "0",
                credit_to_balance: "0",
                balance: "0",
                grand_total: "4900",
                grand_total_tax: "0",
                fee: "295",
                earnings: "4605",
                currency_code: "USD",
              },
            },
            created_at: nowIso,
            updated_at: nowIso,
            billed_at: nowIso,
          },
        },
        "subscription.created": {
          event_id: `evt_${randomHex(26)}`,
          event_type: "subscription.created",
          occurred_at: nowIso,
          notification_id: `ntf_${randomHex(26)}`,
          data: {
            id: `sub_${randomHex(26)}`,
            status: "active",
            customer_id: `ctm_${randomHex(26)}`,
            currency_code: "USD",
            next_billed_at: nowIso,
          },
        },
        "subscription.updated": {
          event_id: `evt_${randomHex(26)}`,
          event_type: "subscription.updated",
          occurred_at: nowIso,
          notification_id: `ntf_${randomHex(26)}`,
          data: {
            id: `sub_${randomHex(26)}`,
            status: "past_due",
            customer_id: `ctm_${randomHex(26)}`,
            currency_code: "USD",
            next_billed_at: nowIso,
          },
        },
      };

      const payload = bodyOverride ?? payloadByTemplate[template];
      const body = typeof payload === "string" ? payload : JSON.stringify(payload);
      return {
        body,
        contentType: "application/json",
        headers: {
          "user-agent": "Paddle/1.0",
        },
      };
    }

    if (provider === "linear") {
      // Linear's envelope: who acted, when, the entity's URL and the webhook
      // that delivered it. webhookTimestamp is Unix milliseconds, a number.
      const issueId = randomUuid();
      const nowMs = now.getTime();
      const issueUrl = `https://linear.app/acme/issue/ENG-42/investigate-webhook-retry-regression`;
      const envelope = (type: string, action: string, url: string) => ({
        action,
        actor: { id: randomUuid(), name: "Ada Lovelace", type: "user" },
        createdAt: nowIso,
        type,
        url,
        organizationId: randomUuid(),
        webhookTimestamp: nowMs,
        webhookId: randomUuid(),
      });
      const payloadByTemplate: Record<string, unknown> = {
        "issue.create": {
          ...envelope("Issue", "create", issueUrl),
          data: {
            id: issueId,
            identifier: "ENG-42",
            title: "Investigate webhook retry regression",
            description: "Created from the webhooks.cc Linear template",
            url: issueUrl,
          },
        },
        "issue.update": {
          ...envelope("Issue", "update", issueUrl),
          data: {
            id: issueId,
            identifier: "ENG-42",
            title: "Investigate webhook retry regression",
            state: {
              name: "In Progress",
            },
            url: issueUrl,
          },
          // The previous values of the fields that changed.
          updatedFrom: { updatedAt: nowIso, stateId: randomUuid() },
        },
        "comment.create": {
          ...envelope("Comment", "create", `${issueUrl}#comment-${randomHex(8)}`),
          data: {
            id: randomUuid(),
            body: "Looks good from the webhook sandbox.",
            issue: {
              id: issueId,
              identifier: "ENG-42",
              title: "Investigate webhook retry regression",
            },
            user: {
              id: randomUuid(),
              name: "webhooks.cc bot",
            },
          },
        },
      };

      const payload = bodyOverride ?? payloadByTemplate[template];
      const body = typeof payload === "string" ? payload : JSON.stringify(payload);
      return {
        body,
        contentType: "application/json; charset=utf-8",
        headers: {
          "user-agent": "Linear-Webhook",
          "linear-delivery": randomUuid(),
          "linear-event": template.startsWith("comment.") ? "Comment" : "Issue",
          "linear-timestamp": String(nowMs),
        },
      };
    }

    if (provider === "clerk") {
      const userId = `user_${randomHex(24)}`;
      // Every Clerk event names the instance and, when a request caused it, the
      // client's address and user agent.
      const envelope = (type: string, data: Record<string, unknown>) => ({
        data,
        event_attributes: {
          http_request: {
            client_ip: "192.0.2.1",
            user_agent:
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          },
        },
        instance_id: `ins_${randomHex(24)}`,
        object: "event",
        timestamp: nowSec * 1000,
        type,
      });
      const emailAddress = {
        id: `idn_${randomHex(24)}`,
        object: "email_address",
        email_address: "user@example.com",
        verification: { status: "verified", strategy: "email_code" },
      };
      const payloadByTemplate: Record<string, unknown> = {
        "user.created": envelope("user.created", {
          id: userId,
          object: "user",
          email_addresses: [emailAddress],
          primary_email_address_id: emailAddress.id,
          first_name: "Jane",
          last_name: "Doe",
          created_at: nowSec * 1000,
          updated_at: nowSec * 1000,
        }),
        "user.updated": envelope("user.updated", {
          id: userId,
          object: "user",
          email_addresses: [emailAddress],
          primary_email_address_id: emailAddress.id,
          first_name: "Jane",
          last_name: "Smith",
          created_at: nowSec * 1000,
          updated_at: nowSec * 1000,
        }),
        "user.deleted": envelope("user.deleted", {
          id: userId,
          object: "user",
          deleted: true,
        }),
        "session.created": envelope("session.created", {
          id: `sess_${randomHex(24)}`,
          object: "session",
          user_id: userId,
          client_id: `client_${randomHex(24)}`,
          status: "active",
          created_at: nowSec * 1000,
          updated_at: nowSec * 1000,
          last_active_at: nowSec * 1000,
          expire_at: (nowSec + 7 * 86400) * 1000,
          abandon_at: (nowSec + 30 * 86400) * 1000,
        }),
        "organization.created": envelope("organization.created", {
          id: `org_${randomHex(24)}`,
          object: "organization",
          name: "Acme Inc",
          slug: "acme-inc",
          image_url: "https://img.clerk.com/acme",
          has_image: false,
          created_by: userId,
          max_allowed_memberships: 5,
          admin_delete_enabled: true,
          public_metadata: {},
          private_metadata: {},
          created_at: nowSec * 1000,
          updated_at: nowSec * 1000,
        }),
      };

      const payload = bodyOverride ?? payloadByTemplate[template];
      const body = typeof payload === "string" ? payload : JSON.stringify(payload);
      return {
        body,
        contentType: "application/json",
        headers: {
          "user-agent": "Svix-Webhooks/1.0",
        },
      };
    }

    if (provider === "vercel") {
      // Vercel's payloads carry ids for the team, user and project, links to
      // the dashboard, and the deployment's target, plan and regions.
      const deploymentId = `dpl_${randomHex(20)}`;
      const projectId = `prj_${randomHex(20)}`;
      const teamId = `team_${randomHex(20)}`;
      const userId = randomHex(24);
      const deploymentPayload = (type: string, extra: Record<string, unknown> = {}) => ({
        id: randomUuid(),
        type,
        createdAt: nowSec * 1000,
        region: "iad1",
        payload: {
          team: { id: teamId },
          user: { id: userId },
          deployment: {
            id: deploymentId,
            meta: {
              githubCommitRef: "main",
              githubCommitSha: randomHex(40),
              githubCommitMessage: "Update webhook templates",
            },
            url: `acme-web-${randomHex(8)}-acme.vercel.app`,
            name: "acme-web",
          },
          links: {
            deployment: `https://vercel.com/acme/acme-web/${deploymentId.slice(4)}`,
            project: "https://vercel.com/acme/acme-web",
          },
          target: "production",
          project: { id: projectId },
          plan: "pro",
          regions: ["iad1"],
          ...extra,
        },
      });
      const payloadByTemplate: Record<string, unknown> = {
        "deployment.created": deploymentPayload("deployment.created", {
          alias: ["acme-web.vercel.app"],
        }),
        "deployment.succeeded": deploymentPayload("deployment.succeeded"),
        "deployment.error": deploymentPayload("deployment.error"),
      };

      const payload = bodyOverride ?? payloadByTemplate[template];
      const body = typeof payload === "string" ? payload : JSON.stringify(payload);
      return {
        body,
        contentType: "application/json",
        headers: {
          "user-agent": "Vercel/1.0",
        },
      };
    }

    if (provider === "gitlab") {
      const projectId = Number(randomDigits(7));
      const userId = Number(randomDigits(5));
      const web = "https://gitlab.com/webhooks-cc/demo-repo";
      const project = {
        id: projectId,
        name: "demo-repo",
        description: "",
        web_url: web,
        avatar_url: null,
        git_ssh_url: "git@gitlab.com:webhooks-cc/demo-repo.git",
        git_http_url: `${web}.git`,
        namespace: "webhooks-cc",
        visibility_level: 0,
        path_with_namespace: "webhooks-cc/demo-repo",
        default_branch: "main",
        homepage: web,
        url: "git@gitlab.com:webhooks-cc/demo-repo.git",
        ssh_url: "git@gitlab.com:webhooks-cc/demo-repo.git",
        http_url: `${web}.git`,
      };
      const before = randomHex(40);
      const after = randomHex(40);
      const user = {
        id: userId,
        name: "webhooks-cc-bot",
        username: "webhooks-cc-bot",
        avatar_url: "https://gitlab.com/uploads/-/system/user/avatar/1/avatar.png",
        email: "[REDACTED]",
      };
      const payloadByTemplate: Record<string, unknown> = {
        push: {
          object_kind: "push",
          event_name: "push",
          before,
          after,
          ref: "refs/heads/main",
          ref_protected: true,
          checkout_sha: after,
          message: null,
          user_id: userId,
          user_name: "webhooks-cc-bot",
          user_username: "webhooks-cc-bot",
          user_email: "bot@webhooks.cc",
          user_avatar: user.avatar_url,
          project_id: projectId,
          project,
          commits: [
            {
              id: after,
              message: "Update webhook integration tests\n",
              title: "Update webhook integration tests",
              timestamp: nowIso,
              url: `${web}/-/commit/${after}`,
              author: { name: "webhooks-cc-bot", email: "bot@webhooks.cc" },
              added: [],
              modified: ["src/webhooks.ts"],
              removed: [],
            },
          ],
          total_commits_count: 1,
          push_options: {},
          repository: {
            name: "demo-repo",
            url: project.url,
            description: "",
            homepage: web,
            git_http_url: project.git_http_url,
            git_ssh_url: project.git_ssh_url,
            visibility_level: 0,
          },
        },
        merge_request: {
          object_kind: "merge_request",
          event_type: "merge_request",
          user,
          project,
          object_attributes: {
            id: Number(randomDigits(7)),
            iid: 42,
            title: "Add webhook retry logic",
            description: "This MR improves retry handling for inbound webhooks.",
            state: "opened",
            action: "open",
            source_branch: "feature/webhook-retries",
            target_branch: "main",
            author_id: userId,
            created_at: nowIso,
            updated_at: nowIso,
            url: `${web}/-/merge_requests/42`,
          },
          labels: [],
          changes: {},
          repository: {
            name: "demo-repo",
            url: project.url,
            description: "",
            homepage: web,
          },
          assignees: [user],
          reviewers: [],
        },
      };

      const payload = bodyOverride ?? payloadByTemplate[template];
      const body = typeof payload === "string" ? payload : JSON.stringify(payload);
      return {
        body,
        contentType: "application/json",
        headers: {
          "x-gitlab-event": template === "merge_request" ? "Merge Request Hook" : "Push Hook",
          "x-gitlab-instance": "https://gitlab.com",
          "x-gitlab-webhook-uuid": randomUuid(),
          "x-gitlab-event-uuid": randomUuid(),
          "user-agent": "GitLab/19.6.0",
        },
      };
    }

    if (provider === "typeform") {
      const formId = randomHex(6).toUpperCase();
      const token = randomHex(32);
      const eventType = template === "payment" ? "form_response" : event;
      // Fields a completed response carries beside its answers.
      const completed = {
        response_url: `https://admin.typeform.com/form/${formId}/results?responseId=${token}#responses`,
        calculated: { score: 0 },
        variables: [{ key: "score", type: "number", number: 0 }],
      };
      const ending = { id: randomHex(12), ref: randomUuid() };
      const payloadByTemplate: Record<string, unknown> = {
        form_response: {
          event_id: randomUuid(),
          event_type: eventType,
          form_response: {
            form_id: formId,
            token,
            ...completed,
            landed_at: nowIso,
            submitted_at: nowIso,
            hidden: {
              source: "webhooks-cc",
            },
            definition: {
              id: formId,
              title: "Webhook test form",
              fields: [
                {
                  id: "field_name",
                  ref: "name",
                  type: "short_text",
                  title: "What is your name?",
                },
                {
                  id: "field_email",
                  ref: "email",
                  type: "email",
                  title: "What is your email?",
                },
              ],
            },
            answers: [
              {
                type: "text",
                text: "Ada Lovelace",
                field: {
                  id: "field_name",
                  ref: "name",
                  type: "short_text",
                },
              },
              {
                type: "email",
                email: "ada@example.com",
                field: {
                  id: "field_email",
                  ref: "email",
                  type: "email",
                },
              },
            ],
            ending,
          },
        },
        form_response_partial: {
          event_id: randomUuid(),
          event_type: eventType,
          form_response: {
            form_id: formId,
            token,
            landed_at: nowIso,
            submitted_at: null,
            definition: {
              id: formId,
              title: "Webhook test form",
              fields: [
                {
                  id: "field_email",
                  ref: "email",
                  type: "email",
                  title: "What is your email?",
                },
              ],
            },
            answers: [
              {
                type: "email",
                email: "partial@example.com",
                field: {
                  id: "field_email",
                  ref: "email",
                  type: "email",
                },
              },
            ],
          },
        },
        payment: {
          event_id: randomUuid(),
          event_type: eventType,
          form_response: {
            form_id: formId,
            token,
            ...completed,
            landed_at: nowIso,
            submitted_at: nowIso,
            definition: {
              id: formId,
              title: "Order form",
              fields: [
                {
                  id: "field_payment",
                  ref: "payment",
                  type: "payment",
                  title: "Payment",
                },
              ],
            },
            answers: [
              {
                type: "payment",
                payment: {
                  amount: "1999",
                  last4: "4242",
                  name: "Ada Lovelace",
                  success: true,
                },
                field: {
                  id: "field_payment",
                  ref: "payment",
                  type: "payment",
                },
              },
            ],
            ending,
          },
        },
      };

      const payload = bodyOverride ?? payloadByTemplate[template];
      const body = typeof payload === "string" ? payload : JSON.stringify(payload);
      return {
        body,
        contentType: "application/json",
        headers: {
          "user-agent": "Typeform Webhooks",
        },
      };
    }

    throw new Error(`Unsupported provider: ${provider}`);
  }

  const defaultTwilioParamsByTemplate: Record<string, Record<string, string>> = {
    "messaging.inbound": {
      AccountSid: randomSid("AC"),
      ApiVersion: "2010-04-01",
      MessageSid: randomSid("SM"),
      SmsSid: randomSid("SM"),
      SmsMessageSid: randomSid("SM"),
      From: "+14155550123",
      To: "+14155559876",
      Body: "Hello from webhooks.cc",
      NumMedia: "0",
      NumSegments: "1",
      MessageStatus: "received",
      SmsStatus: "received",
      FromCity: "SAN FRANCISCO",
      FromState: "CA",
      FromCountry: "US",
      FromZip: "94105",
      ToCity: "",
      ToState: "",
      ToCountry: "US",
      ToZip: "",
    },
    "messaging.status_callback": {
      AccountSid: randomSid("AC"),
      ApiVersion: "2010-04-01",
      MessageSid: randomSid("SM"),
      SmsSid: randomSid("SM"),
      MessageStatus: "delivered",
      SmsStatus: "delivered",
      To: "+14155559876",
      From: "+14155550123",
      ErrorCode: "",
    },
    "voice.incoming_call": {
      AccountSid: randomSid("AC"),
      ApiVersion: "2010-04-01",
      CallSid: randomSid("CA"),
      CallStatus: "ringing",
      Direction: "inbound",
      From: "+14155550123",
      To: "+14155559876",
      CallerCity: "SAN FRANCISCO",
      CallerState: "CA",
      CallerCountry: "US",
      CallerZip: "94105",
      CalledCity: "",
      CalledState: "",
      CalledCountry: "US",
      CalledZip: "",
    },
  };

  let twilioParams: Record<string, string>;
  if (bodyOverride !== undefined) {
    if (typeof bodyOverride === "string") {
      const entries = Array.from(new URLSearchParams(bodyOverride).entries());
      return {
        body: bodyOverride,
        contentType: "application/x-www-form-urlencoded",
        headers: {
          "user-agent": "TwilioProxy/1.1",
        },
        twilioParams: entries,
      };
    }
    const overrideParams = asStringRecord(bodyOverride);
    if (!overrideParams) {
      throw new Error("Twilio template body override must be a string or an object");
    }
    twilioParams = overrideParams;
  } else {
    twilioParams = defaultTwilioParamsByTemplate[template];
  }

  return {
    body: formEncode(twilioParams),
    contentType: "application/x-www-form-urlencoded",
    headers: {
      "user-agent": "TwilioProxy/1.1",
    },
    twilioParams: Object.entries(twilioParams),
  };
}

export async function hmacSign(
  algorithm: "SHA-256" | "SHA-1",
  secret: string,
  payload: string
): Promise<Uint8Array> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("crypto.subtle is required for template signature generation");
  }
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: algorithm },
    false,
    ["sign"]
  );
  const signature = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payload)
  );
  return new Uint8Array(signature);
}

async function sha256(payload: string): Promise<Uint8Array> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("crypto.subtle is required for template signature generation");
  }
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(payload)
  );
  return new Uint8Array(digest);
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function toBase64(bytes: Uint8Array): string {
  if (typeof btoa !== "function") {
    return Buffer.from(bytes).toString("base64");
  }
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * HubSpot v3 signs over `method + requestUri + body + timestamp`, where the URI
 * has a documented set of reserved percent-encoded characters decoded first.
 * Apply the exact same map on both the signing and verifying sides so the HMAC
 * input matches what HubSpot produces for URLs containing these characters.
 *
 * Matching is case-sensitive on the uppercase encodings HubSpot emits (RFC 3986
 * recommends uppercase hex); the `?` query separator is left untouched. None of
 * the decoded characters is `%`, so a single left-to-right pass cannot create a
 * new escape sequence.
 *
 * @see https://developers.hubspot.com/docs/apps/legacy-apps/authentication/validating-requests
 */
export function decodeHubSpotUri(uri: string): string {
  const DECODE_MAP: Record<string, string> = {
    "%3A": ":",
    "%2F": "/",
    "%3F": "?",
    "%40": "@",
    "%21": "!",
    "%24": "$",
    "%27": "'",
    "%28": "(",
    "%29": ")",
    "%2A": "*",
    "%2C": ",",
    "%3B": ";",
  };
  return uri.replace(/%(?:3A|2F|3F|40|21|24|27|28|29|2A|2C|3B)/g, (match) => DECODE_MAP[match]);
}

function fromBase64(str: string): Uint8Array {
  if (typeof atob !== "function") {
    // Buffer skips what it cannot read where atob throws, so check first: an
    // invalid secret must fall back to its raw bytes in every runtime.
    if (!isForgivingBase64(str)) {
      throw new Error("Invalid base64");
    }
    return new Uint8Array(Buffer.from(str, "base64"));
  }
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Whether atob() accepts value (WHATWG forgiving-base64). */
function isForgivingBase64(value: string): boolean {
  let data = value.replace(/[\t\n\f\r ]/g, "");
  if (data.length % 4 === 0) {
    data = data.replace(/={1,2}$/, "");
  }
  return data.length % 4 !== 1 && /^[A-Za-z0-9+/]*$/.test(data);
}

export async function hmacSignRaw(
  algorithm: "SHA-256" | "SHA-1",
  keyBytes: Uint8Array,
  payload: string | Uint8Array
): Promise<Uint8Array> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("crypto.subtle is required for signature generation");
  }
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    keyBytes.buffer as ArrayBuffer,
    { name: "HMAC", hash: algorithm },
    false,
    ["sign"]
  );
  const signature = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    (typeof payload === "string"
      ? new TextEncoder().encode(payload)
      : payload.buffer instanceof ArrayBuffer
        ? payload
        : new Uint8Array(payload)) as Uint8Array<ArrayBuffer>
  );
  return new Uint8Array(signature);
}

export function buildTwilioSignaturePayload(
  endpointUrl: string,
  params: TwilioParamEntry[]
): string {
  const sortedParams = params
    .map(([key, value], index) => ({ key, value, index }))
    .sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : a.value < b.value ? -1 : a.value > b.value ? 1 : 0
    );
  let payload = endpointUrl;
  let previous: { key: string; value: string } | undefined;
  for (const { key, value } of sortedParams) {
    // twilio-node signs each value of a repeated name once.
    if (previous && previous.key === key && previous.value === value) continue;
    payload += `${key}${value}`;
    previous = { key, value };
  }
  return payload;
}

const PUBLIC_KEY_SECRET_MESSAGE =
  "To check Standard Webhooks signatures, pass the key exactly as whpk_<key>. Signing and forwarding checks need the whsec_ secret";

/**
 * The HMAC key for a Standard Webhooks style secret (Standard Webhooks, Clerk,
 * Resend, webhooks.cc forwarding): a leading `whsec_` is stripped and the rest
 * decoded as base64, or, when that fails, the whole secret's UTF-8 bytes.
 *
 * @throws Error when the secret decodes to no key at all ("whsec_",
 *   whitespace): an HMAC keyed with nothing is one anyone can compute. Also
 *   when it contains `whpk_` in any case: that is a public key, which is no
 *   HMAC key. It never decodes as base64, which has no `_`.
 */
export function decodeStandardWebhookSecret(secret: string): Uint8Array {
  const rawSecret = secret.startsWith("whsec_") ? secret.slice(6) : secret;

  let key: Uint8Array;
  try {
    key = fromBase64(rawSecret);
  } catch {
    if (/whpk_/i.test(secret)) {
      throw new Error(PUBLIC_KEY_SECRET_MESSAGE);
    }
    key = new TextEncoder().encode(secret);
  }
  if (key.byteLength === 0) {
    throw new Error("The secret decodes to an empty key");
  }
  return key;
}

function hexToBytes(hex: string): Uint8Array {
  const normalized = hex.trim();
  if (!/^[a-fA-F0-9]+$/.test(normalized) || normalized.length % 2 !== 0) {
    throw new Error("Expected a hex-encoded value");
  }

  const bytes = new Uint8Array(normalized.length / 2);
  for (let index = 0; index < normalized.length; index += 2) {
    bytes[index / 2] = parseInt(normalized.slice(index, index + 2), 16);
  }
  return bytes;
}

function adyenField(value: unknown): string {
  if (value == null) {
    return "";
  }
  return typeof value === "string" ? value : String(value);
}

export function buildAdyenNotificationDataToSign(item: AdyenNotificationRequestItem): string {
  return [
    item.pspReference,
    item.originalReference,
    item.merchantAccountCode,
    item.merchantReference,
    item.amount?.value,
    item.amount?.currency,
    item.eventCode,
    item.success,
  ]
    .map(adyenField)
    .join(":");
}

export async function calculateAdyenHmac(
  item: AdyenNotificationRequestItem,
  hmacKey: string
): Promise<string> {
  let key: Uint8Array;
  try {
    key = hexToBytes(hmacKey);
  } catch {
    throw new Error("Adyen's HMAC key must be hex, as Adyen's Customer Area shows it");
  }
  return toBase64(await hmacSignRaw("SHA-256", key, buildAdyenNotificationDataToSign(item)));
}

function toBase64Url(input: string): string {
  // Encode via UTF-8 bytes — btoa() alone throws on non-Latin1 characters.
  const base64 = toBase64(new TextEncoder().encode(input));
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** A Discord snowflake: a 64-bit id written as a decimal string. */
function snowflake(): string {
  return `1${randomDigits(18)}`;
}

/**
 * Discord template bodies. Interactions follow the Interaction object (ids
 * are decimal strings); `application_authorized` is a Webhook Event, which
 * wraps the event in { version, application_id, type: 1, event }.
 */
function discordPayloads(timestampSec: number): Record<string, unknown> {
  const applicationId = snowflake();
  const guildId = snowflake();
  const channelId = snowflake();
  const iso = new Date(timestampSec * 1000).toISOString();
  const user = {
    id: snowflake(),
    username: "ada",
    global_name: "Ada",
    avatar: null,
    discriminator: "0",
    public_flags: 0,
  };
  const member = {
    user,
    roles: [],
    nick: null,
    avatar: null,
    joined_at: iso,
    premium_since: null,
    deaf: false,
    mute: false,
    flags: 0,
    pending: false,
    permissions: "2248473465835073",
  };
  // What every interaction from a server carries beside its own data.
  const guildInteraction = (type: number) => ({
    id: snowflake(),
    application_id: applicationId,
    type,
    guild: { id: guildId, locale: "en-US", features: [] },
    guild_id: guildId,
    guild_locale: "en-US",
    channel_id: channelId,
    member,
    token: randomHex(40),
    version: 1,
    app_permissions: "2248473465835073",
    locale: "en-US",
    entitlements: [],
    authorizing_integration_owners: { "0": guildId },
    context: 0,
    attachment_size_limit: 10485760,
  });

  return {
    interaction_create: {
      ...guildInteraction(2),
      data: {
        id: snowflake(),
        name: "webhook-test",
        type: 1,
        guild_id: guildId,
      },
    },
    message_component: {
      ...guildInteraction(3),
      data: {
        custom_id: "click_me",
        component_type: 2,
      },
      message: {
        id: snowflake(),
        channel_id: channelId,
        type: 0,
        content: "Click the button to test the webhook.",
        author: {
          id: applicationId,
          username: "Acme Bot",
          global_name: null,
          avatar: null,
          discriminator: "0",
          public_flags: 0,
          bot: true,
        },
        components: [
          {
            type: 1,
            components: [{ type: 2, style: 1, label: "Click me", custom_id: "click_me" }],
          },
        ],
        timestamp: iso,
        edited_timestamp: null,
        flags: 0,
      },
    },
    ping: {
      id: snowflake(),
      application_id: applicationId,
      type: 1,
      token: randomHex(40),
      version: 1,
    },
    application_authorized: {
      version: 1,
      application_id: applicationId,
      type: 1,
      event: {
        type: "APPLICATION_AUTHORIZED",
        timestamp: iso,
        data: {
          integration_type: 0,
          scopes: ["applications.commands", "bot"],
          user,
          guild: { id: guildId, name: "Acme", icon: null, owner_id: user.id, features: [] },
        },
      },
    },
  };
}

/**
 * Build method/headers/body for a provider template webhook.
 */
export async function buildTemplateSendOptions(
  endpointUrl: string,
  options: SendTemplateOptions
): Promise<SendOptions> {
  assertTemplateProvider(options.provider);
  // Secretless providers (secretRequired: false) early-return before the
  // signed paths below, so requireTemplateSecret is only hit when a secret
  // genuinely participates in signature generation.
  const requireTemplateSecret = (): string => {
    const secret = options.secret;
    if (!secret) {
      throw new Error(`Provider "${options.provider}" templates require a non-empty secret`);
    }
    return secret;
  };

  // Standard Webhooks uses a different signing flow — no predefined templates
  if (options.provider === "standard-webhooks") {
    const method = (options.method ?? "POST").toUpperCase();
    const payload = options.body ?? {};
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);

    const msgId =
      options.messageId ??
      (options.event ? `msg_${options.event}_${randomHex(8)}` : `msg_${randomHex(16)}`);
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
    const signingInput = `${msgId}.${timestamp}.${body}`;

    // Standard Webhooks secrets: strip whsec_ prefix, then try base64 decode.
    // If the remainder isn't valid base64 (e.g. Polar.sh raw secrets), fall back
    // to treating the original secret (with prefix) as raw UTF-8 bytes. This
    // matches how Polar's SDK passes secrets to the standardwebhooks library.
    const secretBytes = decodeStandardWebhookSecret(requireTemplateSecret());
    const signature = await hmacSignRaw("SHA-256", secretBytes, signingInput);

    return {
      method,
      headers: {
        "content-type": "application/json",
        "webhook-id": msgId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": `v1,${toBase64(signature)}`,
        ...(options.headers ?? {}),
      },
      body,
    };
  }

  // SendGrid — unsigned provider with template payloads
  if (options.provider === "sendgrid") {
    const method = (options.method ?? "POST").toUpperCase();
    const supported = PROVIDER_TEMPLATES.sendgrid;
    const template = options.template ?? DEFAULT_TEMPLATE_BY_PROVIDER.sendgrid;
    if (!supported.some((item) => item === template)) {
      throw new Error(
        `Unsupported template "${template}" for provider "sendgrid". Supported templates: ${supported.join(", ")}`
      );
    }

    const nowSec = Math.floor(Date.now() / 1000);

    const payloadByTemplate: Record<string, unknown> = {
      delivered: [
        {
          sg_event_id: randomHex(22),
          sg_message_id: `${randomHex(20)}.${randomDigits(4)}`,
          email: "recipient@example.com",
          timestamp: nowSec,
          event: "delivered",
          "smtp-id": `<${randomHex(20)}@example.com>`,
          ip: "168.1.1.1",
          response: "250 OK",
          category: ["webhooks-cc-test"],
        },
      ],
      open: [
        {
          sg_event_id: randomHex(22),
          sg_message_id: `${randomHex(20)}.${randomDigits(4)}`,
          email: "recipient@example.com",
          timestamp: nowSec,
          event: "open",
          sg_machine_open: false,
          ip: "72.14.199.28",
          useragent: "Mozilla/5.0",
          category: ["webhooks-cc-test"],
        },
      ],
      bounce: [
        {
          sg_event_id: randomHex(22),
          sg_message_id: `${randomHex(20)}.${randomDigits(4)}`,
          email: "bounced@example.com",
          timestamp: nowSec,
          event: "bounce",
          "smtp-id": `<${randomHex(20)}@example.com>`,
          type: "bounce",
          bounce_classification: "Invalid Address",
          status: "5.1.1",
          reason: "550 5.1.1 The email account does not exist.",
          ip: "168.1.1.1",
          category: ["webhooks-cc-test"],
        },
      ],
      spam_report: [
        {
          sg_event_id: randomHex(22),
          sg_message_id: `${randomHex(20)}.${randomDigits(4)}`,
          email: "complainant@example.com",
          timestamp: nowSec,
          event: "spamreport",
          "smtp-id": `<${randomHex(20)}@example.com>`,
          category: ["webhooks-cc-test"],
        },
      ],
    };

    const payload = options.body ?? payloadByTemplate[template];
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);

    return {
      method,
      headers: {
        "content-type": "application/json",
        "user-agent": "SendGrid/1.0",
        "x-webhooks-cc-template-provider": "sendgrid",
        "x-webhooks-cc-template-template": template,
        "x-webhooks-cc-template-event": template,
        ...(options.headers ?? {}),
      },
      body,
    };
  }

  // Discord — unsigned provider with template payloads
  if (options.provider === "discord") {
    const method = (options.method ?? "POST").toUpperCase();
    const supported = PROVIDER_TEMPLATES.discord;
    const template = options.template ?? DEFAULT_TEMPLATE_BY_PROVIDER.discord;
    if (!supported.some((item) => item === template)) {
      throw new Error(
        `Unsupported template "${template}" for provider "discord". Supported templates: ${supported.join(", ")}`
      );
    }

    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);

    const payloadByTemplate: Record<string, unknown> = discordPayloads(timestamp);

    const payload = options.body ?? payloadByTemplate[template];
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);

    return {
      method,
      headers: {
        "content-type": "application/json",
        "x-signature-timestamp": String(timestamp),
        "x-webhooks-cc-template-provider": "discord",
        "x-webhooks-cc-template-template": template,
        "x-webhooks-cc-template-event": template,
        ...(options.headers ?? {}),
      },
      body,
    };
  }

  // Plaid — template payloads with a JWT-shaped placeholder verification header.
  // Real Plaid verification requires fetching Plaid's JWK by the JWT kid with
  // Plaid API credentials, so generated test payloads are intentionally unsigned.
  if (options.provider === "plaid") {
    const method = (options.method ?? "POST").toUpperCase();
    const supported = PROVIDER_TEMPLATES.plaid;
    const template = options.template ?? DEFAULT_TEMPLATE_BY_PROVIDER.plaid;
    if (!supported.some((item) => item === template)) {
      throw new Error(
        `Unsupported template "${template}" for provider "plaid". Supported templates: ${supported.join(", ")}`
      );
    }

    const payloadByTemplate: Record<string, unknown> = {
      // Shapes follow the examples in Plaid's webhook reference.
      TRANSACTIONS: {
        webhook_type: "TRANSACTIONS",
        webhook_code: "SYNC_UPDATES_AVAILABLE",
        item_id: randomPlaidId(),
        user_id: `usr_${randomPlaidId().slice(0, 14)}`,
        initial_update_complete: true,
        historical_update_complete: false,
        environment: "sandbox",
      },
      ITEM: {
        webhook_type: "ITEM",
        webhook_code: "ERROR",
        item_id: randomPlaidId(),
        user_id: `usr_${randomPlaidId().slice(0, 14)}`,
        error: {
          error_type: "ITEM_ERROR",
          error_code: "ITEM_LOGIN_REQUIRED",
          error_code_reason: null,
          error_message:
            "the login details of this item have changed (credentials, MFA, or required user action) and a user login is required to update this information. use Link's update mode to restore the item to a good state",
          display_message:
            "The given credentials are no longer valid. Please update the credentials to continue.",
          request_id: randomPlaidId().slice(0, 15),
          causes: [],
          status: 400,
          documentation_url: "https://plaid.com/docs/errors/item/#item_login_required",
          suggested_action: null,
        },
        environment: "sandbox",
      },
      AUTH: {
        webhook_type: "AUTH",
        webhook_code: "AUTOMATICALLY_VERIFIED",
        item_id: randomPlaidId(),
        account_id: randomPlaidId(),
        environment: "sandbox",
        error: null,
      },
    };

    const payload = options.body ?? payloadByTemplate[template];
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    const iat = options.timestamp ?? Math.floor(Date.now() / 1000);
    const jwtHeader = toBase64Url(
      JSON.stringify({ alg: "ES256", kid: `mock-${randomHex(8)}`, typ: "JWT" })
    );
    const jwtPayload = toBase64Url(
      JSON.stringify({ iat, request_body_sha256: "mock-template-not-verifiable" })
    );

    return {
      method,
      headers: {
        "content-type": "application/json",
        "plaid-verification": `${jwtHeader}.${jwtPayload}.mock-signature`,
        "x-webhooks-cc-template-provider": "plaid",
        "x-webhooks-cc-template-template": template,
        "x-webhooks-cc-template-event": template,
        ...(options.headers ?? {}),
      },
      body,
    };
  }

  // After the early returns, provider is one of the signed template providers
  const provider = options.provider as SignedTemplateProvider;
  // PayPal's placeholder signature takes no secret.
  const secret = provider === "paypal" ? "" : requireTemplateSecret();
  const method = (options.method ?? "POST").toUpperCase();
  const template = ensureTemplate(provider, options.template);
  const event = options.event ?? defaultEvent(provider, template);
  const now = new Date();

  const built = buildTemplatePayload(provider, template, event, now, options.body);

  const headers: Record<string, string> = {
    "content-type": built.contentType,
    "x-webhooks-cc-template-provider": provider,
    "x-webhooks-cc-template-template": template,
    "x-webhooks-cc-template-event": event,
    ...built.headers,
  };

  if (provider === "stripe") {
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
    const signature = await hmacSign("SHA-256", secret, `${timestamp}.${built.body}`);
    headers["stripe-signature"] = `t=${timestamp},v1=${toHex(signature)}`;
  }

  if (provider === "github") {
    headers["x-github-event"] = event;
    headers["x-github-delivery"] = randomUuid();
    const signature = await hmacSign("SHA-256", secret, built.body);
    headers["x-hub-signature-256"] = `sha256=${toHex(signature)}`;
    // GitHub still sends the legacy SHA-1 signature beside the SHA-256 one.
    headers["x-hub-signature"] = `sha1=${toHex(await hmacSign("SHA-1", secret, built.body))}`;
  }

  if (provider === "shopify") {
    headers["x-shopify-topic"] = event;
    const signature = await hmacSign("SHA-256", secret, built.body);
    headers["x-shopify-hmac-sha256"] = toBase64(signature);
  }

  if (provider === "twilio") {
    const signaturePayload = built.twilioParams
      ? buildTwilioSignaturePayload(endpointUrl, built.twilioParams)
      : `${endpointUrl}${built.body}`;
    const signature = await hmacSign("SHA-1", secret, signaturePayload);
    headers["x-twilio-signature"] = toBase64(signature);
  }

  if (provider === "slack") {
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
    const signature = await hmacSign("SHA-256", secret, `v0:${timestamp}:${built.body}`);
    headers["x-slack-request-timestamp"] = String(timestamp);
    headers["x-slack-signature"] = `v0=${toHex(signature)}`;
  }

  if (provider === "paddle") {
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
    const signature = await hmacSign("SHA-256", secret, `${timestamp}:${built.body}`);
    headers["paddle-signature"] = `ts=${timestamp};h1=${toHex(signature)}`;
  }

  if (provider === "linear") {
    // Linear sends bare hex, with no `sha256=` prefix.
    const signature = await hmacSign("SHA-256", secret, built.body);
    headers["linear-signature"] = toHex(signature);
  }

  if (provider === "clerk") {
    const msgId = options.messageId ?? `msg_${randomHex(16)}`;
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
    const signingInput = `${msgId}.${timestamp}.${built.body}`;
    const secretBytes = decodeStandardWebhookSecret(secret);
    const signature = await hmacSignRaw("SHA-256", secretBytes, signingInput);
    // Clerk delivers through Svix, which sends only the svix-* headers.
    headers["svix-id"] = msgId;
    headers["svix-timestamp"] = String(timestamp);
    headers["svix-signature"] = `v1,${toBase64(signature)}`;
  }

  if (provider === "vercel") {
    const signature = await hmacSign("SHA-1", secret, built.body);
    headers["x-vercel-signature"] = toHex(signature);
  }

  if (provider === "gitlab") {
    // Every GitLab delivery carries webhook-id (also sent as Idempotency-Key)
    // and webhook-timestamp. A signing token (whsec_, GitLab 19.0 and later,
    // generally available in 19.1) signs them with the body the Standard Webhooks way; a secret token is sent as is.
    const msgId = options.messageId ?? randomUuid();
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
    headers["webhook-id"] = msgId;
    headers["idempotency-key"] = msgId;
    headers["webhook-timestamp"] = String(timestamp);
    if (secret.startsWith("whsec_")) {
      const signature = await hmacSignRaw(
        "SHA-256",
        decodeStandardWebhookSecret(secret),
        `${msgId}.${timestamp}.${built.body}`
      );
      headers["webhook-signature"] = `v1,${toBase64(signature)}`;
    } else {
      headers["x-gitlab-token"] = secret;
    }
  }

  if (provider === "typeform") {
    const signature = await hmacSign("SHA-256", secret, built.body);
    headers["typeform-signature"] = `sha256=${toBase64(signature)}`;
  }

  if (provider === "meta") {
    const signature = await hmacSign("SHA-256", secret, built.body);
    headers["x-hub-signature-256"] = `sha256=${toHex(signature)}`;
  }

  if (provider === "lemonsqueezy") {
    headers["x-signature"] = toHex(await hmacSign("SHA-256", secret, built.body));
  }

  if (provider === "coinbase-commerce") {
    headers["x-cc-webhook-signature"] = toHex(await hmacSign("SHA-256", secret, built.body));
  }

  if (provider === "razorpay") {
    headers["x-razorpay-signature"] = toHex(await hmacSign("SHA-256", secret, built.body));
  }

  if (provider === "cal") {
    headers["x-cal-signature-256"] = toHex(await hmacSign("SHA-256", secret, built.body));
  }

  if (provider === "intercom") {
    headers["x-hub-signature"] = `sha1=${toHex(await hmacSign("SHA-1", secret, built.body))}`;
  }

  if (provider === "telegram") {
    headers["x-telegram-bot-api-secret-token"] = secret;
  }

  if (provider === "square") {
    // Square signs the notification URL concatenated with the raw body.
    const signature = await hmacSign("SHA-256", secret, `${endpointUrl}${built.body}`);
    headers["x-square-hmacsha256-signature"] = toBase64(signature);
  }

  if (provider === "hubspot") {
    // HubSpot v3 signs method + request URI + raw body + timestamp (in ms). The
    // URI is decoded with HubSpot's reserved-character map before signing, so
    // the generated signature matches HubSpot for URLs containing those chars.
    const timestamp = (options.timestamp ?? Math.floor(Date.now() / 1000)) * 1000;
    const base = `${method}${decodeHubSpotUri(endpointUrl)}${built.body}${timestamp}`;
    const signature = await hmacSign("SHA-256", secret, base);
    headers["x-hubspot-request-timestamp"] = String(timestamp);
    headers["x-hubspot-signature-v3"] = toBase64(signature);
    // HubSpot also sends the v1 signature on subscription deliveries: the hex
    // SHA-256 (a plain hash, not an HMAC) of the client secret and the body.
    headers["x-hubspot-signature"] = toHex(await sha256(`${secret}${built.body}`));
    headers["x-hubspot-signature-version"] = "v1";
  }

  if (provider === "mailgun") {
    // Mailgun's signature lives in the body, not a header. Recompute the hex
    // HMAC-SHA256 over `timestamp + token` and patch it into the body's
    // signature object before sending.
    const parsed = JSON.parse(built.body) as {
      signature?: { timestamp?: string; token?: string; signature?: string };
      [key: string]: unknown;
    };
    const timestamp =
      parsed.signature?.timestamp ?? String(options.timestamp ?? Math.floor(Date.now() / 1000));
    const token = parsed.signature?.token ?? randomHex(50);
    const sig = toHex(await hmacSign("SHA-256", secret, `${timestamp}${token}`));
    parsed.signature = { timestamp, token, signature: sig };
    built.body = JSON.stringify(parsed);
  }

  if (provider === "calendly") {
    // Calendly uses the Stripe-style `t=<unix>,v1=<hex>` header, signing
    // `${timestamp}.${body}` with HMAC-SHA256 (hex).
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
    const signature = await hmacSign("SHA-256", secret, `${timestamp}.${built.body}`);
    headers["calendly-webhook-signature"] = `t=${timestamp},v1=${toHex(signature)}`;
  }

  if (provider === "mux") {
    // Mux uses the same Stripe-style `t=<unix>,v1=<hex>` header as Calendly,
    // signing `${timestamp}.${body}` with HMAC-SHA256 (hex).
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
    const signature = await hmacSign("SHA-256", secret, `${timestamp}.${built.body}`);
    headers["mux-signature"] = `t=${timestamp},v1=${toHex(signature)}`;
  }

  if (provider === "resend") {
    // Resend delivers through Svix: base64 HMAC-SHA256 of `${id}.${timestamp}.${body}`
    // keyed with the base64-decoded whsec_ secret, sent only as svix-* headers.
    const msgId = options.messageId ?? `msg_${randomHex(24)}`;
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
    const signature = await hmacSignRaw(
      "SHA-256",
      decodeStandardWebhookSecret(secret),
      `${msgId}.${timestamp}.${built.body}`
    );
    headers["svix-id"] = msgId;
    headers["svix-timestamp"] = String(timestamp);
    headers["svix-signature"] = `v1,${toBase64(signature)}`;
  }

  if (provider === "workos") {
    // WorkOS signs `${t}.${body}` with HMAC-SHA256 (hex), keyed with the secret
    // string as-is. `t` is in milliseconds, and the header puts a space after
    // the comma: `t=<ms>, v1=<hex>`.
    const timestampMs = options.timestamp !== undefined ? options.timestamp * 1000 : Date.now();
    const signature = await hmacSign("SHA-256", secret, `${timestampMs}.${built.body}`);
    headers["workos-signature"] = `t=${timestampMs}, v1=${toHex(signature)}`;
  }

  if (provider === "sentry") {
    // Sentry signs the raw body with HMAC-SHA256 (hex) in `sentry-hook-signature`
    // and carries the event resource (e.g. `issue`) in `sentry-hook-resource`.
    headers["sentry-hook-signature"] = toHex(await hmacSign("SHA-256", secret, built.body));
    headers["sentry-hook-resource"] = event.split(".")[0];
  }

  if (provider === "bitbucket") {
    // Bitbucket uses the GitHub-style `sha256=<hex>` scheme over the raw body in
    // `x-hub-signature`, and carries the event in the unique `x-event-key` header
    // (which is what auto-detection keys on to avoid the Intercom `sha1=` collision).
    headers["x-event-key"] = event;
    headers["x-hub-signature"] = `sha256=${toHex(await hmacSign("SHA-256", secret, built.body))}`;
  }

  if (provider === "docusign") {
    headers["x-docusign-signature-1"] = toBase64(await hmacSign("SHA-256", secret, built.body));
    headers["x-authorization-digest"] = "HMACSHA256";
  }

  if (provider === "adyen") {
    const parsed = JSON.parse(built.body) as {
      notificationItems?: Array<{ NotificationRequestItem?: AdyenNotificationRequestItem }>;
    };
    // Sign every item — verification requires each item in the batch to carry
    // its own valid signature, including items from multi-item body overrides.
    let signedAny = false;
    for (const wrapper of parsed.notificationItems ?? []) {
      const item = wrapper?.NotificationRequestItem;
      if (!item || typeof item !== "object") {
        continue;
      }
      item.additionalData = {
        ...(item.additionalData ?? {}),
        hmacSignature: await calculateAdyenHmac(item, secret),
      };
      signedAny = true;
    }
    if (signedAny) {
      built.body = JSON.stringify(parsed);
    }
  }

  if (provider === "paypal") {
    const timestamp = options.timestamp
      ? new Date(options.timestamp * 1000).toISOString()
      : new Date().toISOString();
    headers["paypal-transmission-id"] = randomUuid();
    headers["paypal-transmission-time"] = timestamp;
    headers["paypal-cert-url"] =
      `https://api.sandbox.paypal.com/v1/notifications/certs/CERT-${randomHex(16)}`;
    headers["paypal-auth-algo"] = "SHA256withRSA";
    // PayPal signs with PayPal's private key, which template generation cannot
    // possess. The verifier checks real PayPal signatures against PayPal's
    // certificate; this placeholder keeps generated requests provider-shaped
    // for detection and capture tests, and never verifies.
    headers["paypal-transmission-sig"] = toBase64Url(
      `mock-paypal-signature:${headers["paypal-transmission-id"]}`
    );
  }

  return {
    method,
    headers: {
      ...headers,
      ...(options.headers ?? {}),
    },
    body: built.body,
  };
}
