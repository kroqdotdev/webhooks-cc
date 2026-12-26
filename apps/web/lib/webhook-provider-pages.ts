import { TEMPLATE_METADATA, TEMPLATE_PROVIDERS, type TemplateProvider } from "@webhooks-cc/sdk";
import { getSignaturePreset } from "@/lib/tools/signature";
import { getWebProviderCredentialLabel, getWebProviderInfo } from "./provider-catalog";
import { hasProviderTestSnippet, PROVIDER_TEST_SNIPPET_ADDED } from "./provider-test-snippet";

export type WebhookProviderCategory =
  "Payments & billing" | "Dev & deploy" | "Communication" | "Commerce & SaaS" | "Identity & data";

interface ProviderEditorial {
  /** What this provider's webhooks notify you about - one factual sentence. */
  blurb: string;
  /** Where webhooks are configured for this provider. */
  configHint: string;
  category: WebhookProviderCategory;
  /** Day this page's content last changed (YYYY-MM-DD). Drives its sitemap lastmod. */
  updated: string;
}

const PROVIDER_EDITORIAL: Record<TemplateProvider, ProviderEditorial> = {
  stripe: {
    blurb:
      "Stripe sends webhooks for payments, checkout sessions, invoices, subscriptions, and disputes; they are the backbone of most billing integrations.",
    configHint:
      "Stripe Workbench → Webhooks tab → Create an event destination → choose Snapshot or Thin events → Webhook endpoint",
    category: "Payments & billing",
    updated: "2026-12-12",
  },
  github: {
    blurb:
      "GitHub sends webhooks for pushes, pull requests, releases, issues, and workflow runs on repositories and organizations.",
    configHint: "Repository → Settings → Webhooks → Add webhook",
    category: "Dev & deploy",
    updated: "2026-08-21",
  },
  shopify: {
    blurb:
      "Shopify sends webhooks for orders, products, inventory, customers, and app lifecycle events in your store.",
    configHint:
      "Shopify Admin → Settings → Notifications → Webhooks for store webhooks; for an app, its configuration or the Admin API (signed with the app's client secret)",
    category: "Commerce & SaaS",
    updated: "2026-12-12",
  },
  twilio: {
    blurb:
      "Twilio sends webhooks for inbound SMS, message status callbacks, and incoming voice calls.",
    configHint: "Twilio Console → Phone Numbers → your number → Messaging/Voice webhook URL",
    category: "Communication",
    updated: "2026-12-12",
  },
  slack: {
    blurb:
      "Slack sends webhooks for workspace events, slash commands, and interactive components via the Events API.",
    configHint: "Slack API dashboard → your app → Event Subscriptions → Request URL",
    category: "Communication",
    updated: "2026-11-12",
  },
  paddle: {
    blurb:
      "Paddle sends webhooks for transactions, subscriptions, customers, and adjustments in Paddle Billing.",
    configHint: "Paddle → Events → Notifications → New destination",
    category: "Payments & billing",
    updated: "2026-12-21",
  },
  linear: {
    blurb: "Linear sends webhooks for issue, comment, project, and cycle changes in a workspace.",
    configHint: "Linear → Settings → API → Webhooks → New webhook",
    category: "Commerce & SaaS",
    updated: "2026-12-12",
  },
  sendgrid: {
    blurb:
      "SendGrid sends event webhooks for email delivery, opens, clicks, bounces, and spam reports.",
    configHint: "SendGrid → Settings → Mail Settings → Webhook Settings → Event Webhooks",
    category: "Communication",
    updated: "2026-12-12",
  },
  clerk: {
    blurb:
      "Clerk sends webhooks for user, session, and organization lifecycle events, signed with Svix-style headers.",
    configHint: "Clerk Dashboard → Webhooks → Add endpoint",
    category: "Identity & data",
    updated: "2026-12-12",
  },
  discord: {
    blurb:
      "Discord sends interaction webhooks for slash commands and message components to your interactions endpoint URL, and Webhook Events such as APPLICATION_AUTHORIZED and ENTITLEMENT_CREATE to the events URL on your app's Webhooks page.",
    configHint:
      "Discord Developer Portal → your app → General Information → Interactions Endpoint URL (interactions), or Webhooks → Endpoint with Events turned on (Webhook Events)",
    category: "Communication",
    updated: "2026-12-12",
  },
  vercel: {
    blurb:
      "Vercel sends webhooks for deployment lifecycle events (created, succeeded, failed) across your projects.",
    configHint:
      "Vercel Dashboard → your team → Settings → Webhooks (Pro and Enterprise teams, up to 20 per team)",
    category: "Dev & deploy",
    updated: "2026-12-12",
  },
  gitlab: {
    blurb:
      "GitLab sends webhooks for pushes, merge requests, pipelines, issues, and tag events on projects and groups.",
    configHint: "Project or group → Settings → Webhooks",
    category: "Dev & deploy",
    updated: "2026-12-12",
  },
  typeform: {
    blurb: "Typeform sends webhooks each time someone submits (or partially completes) a form.",
    configHint: "Typeform → your form → Connect → Webhooks",
    category: "Commerce & SaaS",
    updated: "2026-12-12",
  },
  "standard-webhooks": {
    blurb:
      "Standard Webhooks is an open specification for webhook signing and delivery adopted by providers like Svix, Clerk, and Resend.",
    configHint: "Any provider implementing the Standard Webhooks spec",
    category: "Identity & data",
    updated: "2026-12-12",
  },
  meta: {
    blurb:
      "Meta sends webhooks for WhatsApp messages, Facebook Page events, and Instagram comments through the Graph API.",
    configHint:
      "Meta App Dashboard → your app → its use case → Customize → Webhooks settings (endpoint URL, verify token, fields), or the Graph API's /app/subscriptions",
    category: "Communication",
    updated: "2026-12-12",
  },
  lemonsqueezy: {
    blurb:
      "Lemon Squeezy sends webhooks for orders, subscriptions, and license key events in your store. It stopped taking new sign-ups on 16 November 2026 and stops processing transactions on 31 March 2027.",
    configHint: "Lemon Squeezy → Settings → Webhooks",
    category: "Payments & billing",
    updated: "2026-12-12",
  },
  "coinbase-commerce": {
    blurb:
      "Coinbase Commerce sends webhooks as Charge API charges are created, pending, confirmed, or failed. Coinbase recommends moving from the Commerce Charge API to Coinbase Business Checkouts; existing Charge API webhooks keep working.",
    configHint:
      "Existing Commerce webhook subscriptions keep working for the Charge API; Checkouts webhooks are set up separately with checkout.* events",
    category: "Payments & billing",
    updated: "2026-12-12",
  },
  razorpay: {
    blurb:
      "Razorpay sends webhooks for payments, orders, settlements, refunds, and subscription events.",
    configHint: "Razorpay Dashboard → Account & Settings → Webhooks",
    category: "Payments & billing",
    updated: "2026-12-21",
  },
  cal: {
    blurb:
      "Cal.com sends webhooks when bookings are created, cancelled, rescheduled, or completed.",
    configHint: "Cal.com → Settings → Developer → Webhooks",
    category: "Commerce & SaaS",
    updated: "2026-12-12",
  },
  intercom: {
    blurb:
      "Intercom sends webhooks for conversations, contacts, and admin replies in your workspace.",
    configHint: "Intercom Developer Hub → your app → Webhooks",
    category: "Communication",
    updated: "2026-12-12",
  },
  telegram: {
    blurb:
      "Telegram bots receive updates (messages, callback queries, edits) via a webhook URL registered with setWebhook.",
    configHint: "Bot API → call setWebhook with your endpoint URL",
    category: "Communication",
    updated: "2026-12-08",
  },
  square: {
    blurb: "Square sends webhooks for payments, refunds, orders, inventory, and catalog changes.",
    configHint: "Square Developer Console → your app → Webhooks → Subscriptions",
    category: "Payments & billing",
    updated: "2026-11-30",
  },
  hubspot: {
    blurb:
      "HubSpot sends webhooks for CRM object changes: contact creation, property changes, deal updates.",
    configHint:
      "Legacy public apps: developer account → your app → Webhooks; apps on the developer platform: the webhooks configuration in the app's project",
    category: "Commerce & SaaS",
    updated: "2026-12-12",
  },
  mailgun: {
    blurb: "Mailgun sends webhooks for email delivery, failures, opens, clicks, and unsubscribes.",
    configHint: "Mailgun → Sending → Webhooks, at the account level or for one domain",
    category: "Communication",
    updated: "2026-12-12",
  },
  calendly: {
    blurb: "Calendly sends webhooks when invitees schedule, cancel, or submit routing forms.",
    configHint:
      "Calendly API → POST /webhook_subscriptions (webhooks are on every plan, Free included)",
    category: "Commerce & SaaS",
    updated: "2026-12-12",
  },
  mux: {
    blurb:
      "Mux sends webhooks for video asset lifecycle events: uploads, processing, ready states, and live streams.",
    configHint: "Mux Dashboard → Settings → Webhooks",
    category: "Dev & deploy",
    updated: "2026-10-13",
  },
  sentry: {
    blurb:
      "Sentry sends webhooks for issues, errors, and alert rule triggers via custom integrations; error webhooks need a Business or Enterprise plan.",
    configHint:
      "Sentry → Organization Settings → Integrations → Custom Integrations → your integration → Webhook URL",
    category: "Dev & deploy",
    updated: "2026-12-12",
  },
  bitbucket: {
    blurb:
      "Bitbucket sends webhooks for pushes, pull requests, and pipeline events on repositories.",
    configHint: "Repository → Settings → Webhooks → Add webhook",
    category: "Dev & deploy",
    updated: "2026-12-04",
  },
  docusign: {
    blurb:
      "DocuSign Connect sends webhooks as envelopes are sent, viewed, signed, completed, or declined.",
    configHint: "DocuSign Admin → Integrations → Connect → Add Configuration → Custom",
    category: "Identity & data",
    updated: "2026-12-12",
  },
  adyen: {
    blurb:
      "Adyen sends standard notification webhooks for authorisations, captures, refunds, and chargebacks.",
    configHint: "Adyen Customer Area → Developers → Webhooks → Create webhook",
    category: "Payments & billing",
    updated: "2026-12-12",
  },
  paypal: {
    blurb:
      "PayPal sends webhooks for captures, checkout orders, subscriptions, and disputes in your REST app.",
    configHint: "PayPal Developer Dashboard → your app → Webhooks → Add webhook",
    category: "Payments & billing",
    updated: "2026-08-21",
  },
  plaid: {
    blurb:
      "Plaid sends webhooks for transactions updates, item status changes, and auth events, verified with signed JWTs.",
    configHint: "Set the webhook URL when creating a Link token (or via /item/webhook/update)",
    category: "Identity & data",
    updated: "2026-12-04",
  },
  resend: {
    blurb:
      "Resend sends webhooks for email events such as sent, delivered, opened, clicked, bounced, and complained, plus domain and contact changes.",
    configHint: "Dashboard → Webhooks, or via the Webhooks API",
    category: "Communication",
    updated: "2026-10-02",
  },
  workos: {
    blurb:
      "WorkOS sends webhooks for authentication, user, session, organization, SSO connection, directory sync, and invitation events.",
    configHint: "Dashboard → Webhooks",
    category: "Identity & data",
    updated: "2026-10-02",
  },
};

// Keyed by both the raw SDK algorithm ids and the catalog's formatted strings,
// so the catalog-first resolution below still yields the most descriptive copy.
const ALGORITHM_LABELS: Record<string, string> = {
  "hmac-sha256": "HMAC-SHA256",
  "hmac-sha1": "HMAC-SHA1",
  "rsa-sha256": "RSA-SHA256 (certificate-based)",
  "RSA-SHA256": "RSA-SHA256 (certificate-based)",
  "jwt-es256": "JWT (ES256)",
  "JWT ES256": "JWT (ES256)",
  token: "Shared token comparison",
  Token: "Shared token comparison",
  "token-or-hmac-sha256": "Secret token comparison, or HMAC-SHA256 with a signing token",
  "Token or HMAC-SHA256": "Secret token comparison, or HMAC-SHA256 with a signing token",
};

/**
 * Providers with a page but no SDK template: webhooks.cc captures their
 * webhooks like any other, it just cannot send signed samples or verify their
 * signatures. Adding one here is a content change only; a full provider
 * (templates, verification) still goes through the SDK catalog. Every fact
 * below is taken from the provider's own developer docs.
 */
interface CaptureOnlyProvider extends ProviderEditorial {
  label: string;
  signatureHeader: string | null;
  signatureAlgorithm: string | null;
  /** How the provider authenticates deliveries, when it is not a plain signature header. */
  signatureNote: string | null;
  /** True when the header is only sent once the user turns signing or auth on. */
  signatureOptional?: boolean;
}

const CAPTURE_ONLY_PROVIDERS: Record<string, CaptureOnlyProvider> = {
  airtable: {
    label: "Airtable",
    blurb:
      "Airtable sends webhook notifications when records, fields, or tables change in a base; the change payloads are then fetched through the API.",
    configHint: "Set via the Webhooks API (POST /v0/bases/{baseId}/webhooks)",
    category: "Identity & data",
    updated: "2026-10-03",
    signatureHeader: "x-airtable-content-mac",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "The notification is only a ping with the base and webhook IDs; read the changes from the list webhook payloads endpoint. The MAC is hmac-sha256=<hex>, keyed with the base64-decoded macSecret.",
  },
  auth0: {
    label: "Auth0",
    blurb:
      "Auth0 sends webhooks for tenant log events through Custom Webhook log streams, and for user lifecycle events such as user.created and user.deleted through Event Streams.",
    configHint: "Dashboard → Monitoring → Streams → Custom Webhook",
    category: "Identity & data",
    updated: "2026-10-03",
    signatureHeader: null,
    signatureAlgorithm: null,
    signatureNote:
      "Auth0 does not sign payloads. Log streams send an optional static Authorization header value, Event Streams support bearer token auth, and log stream payloads are JSON lines.",
  },
  "aws-sns": {
    label: "Amazon SNS",
    blurb:
      "Amazon SNS sends webhooks for each message published to a subscribed topic, plus SubscriptionConfirmation and UnsubscribeConfirmation messages.",
    configHint:
      "SNS console → Subscriptions → Create subscription (protocol HTTP or HTTPS), or the Subscribe API",
    category: "Dev & deploy",
    updated: "2026-10-03",
    signatureHeader: null,
    signatureAlgorithm: "RSA-SHA1",
    signatureNote:
      "Signed in the JSON body, not a header: a base64 RSA Signature (SHA1 for SignatureVersion 1, the default; SHA256 for 2) over newline-separated field names and values. Fetch SigningCertURL only if it is an HTTPS sns.*.amazonaws.com URL, and GET SubscribeURL only after the signature verifies.",
  },
  bigcommerce: {
    label: "BigCommerce",
    blurb: "BigCommerce sends webhooks for order, product, cart, and customer events in a store.",
    configHint: "Set via the Webhooks API (POST /stores/{store_hash}/v3/hooks)",
    category: "Commerce & SaaS",
    updated: "2026-11-16",
    signatureHeader: "webhook-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "Signed with the app client secret following the Standard Webhooks protocol, which uses the webhook-id, webhook-timestamp, and webhook-signature headers.",
  },
  "bill-com": {
    label: "BILL",
    blurb:
      "BILL sends webhooks for bill, payment, vendor, and spend transaction events, such as bill.created, bill.updated, and spend.transaction.updated.",
    configHint: "Set via the Subscriptions API (POST /v3/subscriptions)",
    category: "Payments & billing",
    updated: "2026-09-29",
    signatureHeader: "x-bill-sha-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "A base64-encoded HMAC of the minified JSON payload, keyed with the one-time securityKey returned when the subscription is created.",
  },
  bitgo: {
    label: "BitGo",
    blurb:
      "BitGo sends webhooks for wallet transfers, transactions, pending approvals, address confirmations, block confirmations, and enterprise events.",
    configHint:
      "Set via the Webhooks API (POST /api/v2/{coin}/wallet/{walletId}/webhooks for wallet webhooks)",
    category: "Payments & billing",
    updated: "2026-09-29",
    signatureHeader: "x-signature-sha256",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "The secret comes from BitGo's create webhook secret endpoint, and BitGo also offers a verify webhook notification endpoint.",
  },
  chargebee: {
    label: "Chargebee",
    blurb:
      "Chargebee sends webhooks for subscription, customer, invoice, payment, order, quote, and credit note events.",
    configHint: "Settings → Configure Chargebee → API Keys and Webhooks → Webhooks",
    category: "Payments & billing",
    updated: "2026-12-17",
    signatureHeader: "authorization",
    signatureAlgorithm: "Basic auth",
    signatureNote:
      "Chargebee does not sign payloads. Protect the URL with optional HTTP Basic auth, and confirm each event by fetching it again through the Events API.",
    signatureOptional: true,
  },
  "checkout-com": {
    label: "Checkout.com",
    blurb:
      "Checkout.com sends webhooks for payment lifecycle events such as approvals, captures, refunds, and voids, plus dispute events.",
    configHint:
      "Dashboard → Developers → Webhooks → Create configuration, or the Workflows API (POST /workflows)",
    category: "Payments & billing",
    updated: "2026-12-04",
    signatureHeader: "cko-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "A hex-encoded HMAC of the raw body, keyed with the signature key of the webhook configuration or the workflow's webhook action.",
  },
  clicksign: {
    label: "Clicksign",
    blurb:
      "Clicksign sends webhooks for document events such as upload, sign, close, deadline, and cancel.",
    configHint: "Settings (Configurações) → API → Add Webhook, or register through the API",
    category: "Identity & data",
    updated: "2026-09-29",
    signatureHeader: "content-hmac",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "The header value is sha256=<hex>, computed over the raw request body with the secret generated when the webhook is registered.",
  },
  contentful: {
    label: "Contentful",
    blurb:
      "Contentful sends webhooks for entry, asset, and content type events such as create, save, publish, unpublish, archive, and delete.",
    configHint: "Space settings → Webhooks",
    category: "Commerce & SaaS",
    updated: "2026-09-29",
    signatureHeader: "x-contentful-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureOptional: true,
    signatureNote:
      "Opt in with a webhook signing secret on the space. The signature covers a canonical request built from the headers listed in x-contentful-signed-headers, including x-contentful-timestamp.",
  },
  "customer-io": {
    label: "Customer.io",
    blurb:
      "Customer.io sends reporting webhooks for message sends, deliveries, opens, clicks, conversions, bounces, and failures across channels, plus subscription changes.",
    configHint:
      "Integrations → Reporting Webhooks → Add Reporting Webhook, or the App API (POST /v1/reporting_webhooks)",
    category: "Communication",
    updated: "2026-10-02",
    signatureHeader: "x-cio-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "A hex-encoded HMAC of v0:{x-cio-timestamp}:{raw body}, keyed with the signing key shown on the Reporting Webhooks page.",
  },
  datadog: {
    label: "Datadog",
    blurb:
      "Datadog sends webhooks for monitor alerts, such as metric, log, synthetics, RUM, and SLO alerts, plus incident, case, and security signal notifications.",
    configHint:
      "Integrations → Webhooks tile → Configuration, then mention @webhook-<name> in a monitor message",
    category: "Dev & deploy",
    updated: "2026-10-02",
    signatureHeader: null,
    signatureAlgorithm: "Basic auth",
    signatureNote:
      "Datadog does not sign payloads. It supports Basic auth credentials in the webhook URL, custom headers such as a shared token, and an OAuth 2.0 client credentials Auth Method that adds a Bearer token.",
  },
  flutterwave: {
    label: "Flutterwave",
    blurb:
      "Flutterwave sends webhooks for charges, transfers, subscription cancellations, BVN verification, and bill payments.",
    configHint: "Dashboard → Settings → Webhooks",
    category: "Payments & billing",
    updated: "2026-11-23",
    signatureHeader: "verif-hash",
    signatureAlgorithm: null,
    signatureNote:
      "On the v3 API this is not an HMAC: the secret hash set in the dashboard is sent as-is in the verif-hash header, and your handler compares it with its stored value. Flutterwave's v4 docs describe a base64 HMAC-SHA256 of the body in a flutterwave-signature header instead.",
    signatureOptional: true,
  },
  jira: {
    label: "Jira",
    blurb:
      "Jira sends webhooks for issue, comment, worklog, attachment, sprint, version, project, board, and user events.",
    configHint: "Settings → System → WebHooks, or via the Jira REST API",
    category: "Dev & deploy",
    updated: "2026-10-02",
    signatureHeader: "x-hub-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "Signing is optional and applies only when a secret is set on an admin webhook. The value has the WebSub form method=signature.",
    signatureOptional: true,
  },
  juspay: {
    label: "Juspay",
    blurb:
      "Juspay sends webhooks for order, refund, transaction, chargeback, customer, mandate, and tokenization events.",
    configHint: "Juspay Dashboard → Payments → Settings → Webhooks",
    category: "Payments & billing",
    updated: "2026-09-29",
    signatureHeader: "authorization",
    signatureAlgorithm: "Basic auth",
    signatureNote:
      "Not a payload signature: you set a username and password in the Juspay dashboard, and Juspay sends them as an HTTP Basic Authorization header. Custom headers can be added as an extra check.",
  },
  loops: {
    label: "Loops",
    blurb:
      "Loops sends webhooks for contact and mailing list changes, email sends, and delivery, bounce, open, click, unsubscribe, and spam complaint events.",
    configHint: "Settings → Webhooks",
    category: "Communication",
    updated: "2026-10-02",
    signatureHeader: "webhook-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "The header holds space-separated v1,{base64} entries, each an HMAC of {webhook-id}.{webhook-timestamp}.{raw body} keyed with the signing secret minus its whsec_ prefix, base64-decoded. After a secret roll, both secrets sign for 24 hours.",
  },
  mailchimp: {
    label: "Mailchimp",
    blurb:
      "Mailchimp sends webhooks for audience events such as subscribes, unsubscribes, profile and email changes, cleaned addresses, and campaign sends.",
    configHint: "Audience → Manage Audience → Settings → Webhooks → Create New Webhook",
    category: "Communication",
    updated: "2026-12-04",
    signatureHeader: "x-mailchimp-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "Signing is optional and turned on per webhook. The header has the form t={timestamp},v1={hex}, and the HMAC covers {timestamp}.{raw_body}.",
    signatureOptional: true,
  },
  make: {
    label: "Make",
    blurb:
      "Make sends webhooks from scenarios through the HTTP app's Make a request module, which sends POST, PUT, PATCH, or other requests with data from earlier modules.",
    configHint: "Scenario → HTTP → Make a request → URL",
    category: "Commerce & SaaS",
    updated: "2026-10-02",
    signatureHeader: null,
    signatureAlgorithm: null,
    signatureNote:
      "Make does not sign requests. Make a request can attach an API key (header or query), Basic auth, or OAuth 2.0 credentials and present a client certificate over Mutual TLS, and Make publishes egress IPs per zone for allowlisting.",
  },
  mollie: {
    label: "Mollie",
    blurb:
      "Mollie sends webhooks for payment, refund, chargeback, order, subscription, payment link, payout, and invoice status changes.",
    configHint:
      "Per API resource via webhookUrl, or Dashboard → Developers → Webhooks for next-gen webhooks",
    category: "Payments & billing",
    updated: "2026-12-17",
    signatureHeader: "x-mollie-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "Only next-gen webhooks are signed, with a sha256=<hex> value. Classic webhooks post just a resource ID, and the handler fetches the resource through the API to read its status.",
    signatureOptional: true,
  },
  netlify: {
    label: "Netlify",
    blurb:
      "Netlify sends webhooks for deploy events, including deploy started, succeeded, failed, deleted, locked, unlocked, and restored.",
    configHint: "Project configuration → Notifications → Deploy notifications → HTTP POST request",
    category: "Dev & deploy",
    updated: "2026-09-29",
    signatureHeader: "x-webhook-signature",
    signatureAlgorithm: "JWT (HS256)",
    signatureNote:
      "A JWS whose iss is netlify and whose sha256 claim holds the hex SHA-256 of the payload.",
  },
  notion: {
    label: "Notion",
    blurb:
      "Notion sends webhooks for page, database, data source, and comment events in workspaces an integration can access.",
    configHint: "Integration settings → Webhooks → Create subscription",
    category: "Commerce & SaaS",
    updated: "2026-09-29",
    signatureHeader: "x-notion-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "Notion first sends a one-time verification request with a verification_token, which you paste back into the integration settings. That token is also the HMAC key for later deliveries.",
  },
  okta: {
    label: "Okta",
    blurb:
      "Okta sends webhooks for eligible System Log events through Event Hooks, such as user lifecycle changes, user sign-ins, and changes to Okta objects.",
    configHint:
      "Admin Console → Workflow → Event Hooks → Create Event Hook, or the Event Hooks API (POST /api/v1/eventHooks)",
    category: "Identity & data",
    updated: "2026-10-03",
    signatureHeader: "authorization",
    signatureAlgorithm: "Shared token",
    signatureNote:
      "Okta does not sign payloads. It sends a static secret in a header you name (usually Authorization, for example a Basic auth value). A one-time verification GET carries x-okta-verification-challenge; return its value in a JSON verification field.",
  },
  pagerduty: {
    label: "PagerDuty",
    blurb:
      "PagerDuty sends webhooks for incident events such as triggered, acknowledged, escalated, and resolved, plus service created, updated, and deleted events.",
    configHint:
      "Integrations → Generic Webhooks (v3) → New Webhook, or the REST API (POST /webhook_subscriptions)",
    category: "Dev & deploy",
    updated: "2026-10-02",
    signatureHeader: "x-pagerduty-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "The value is v1={hex}, an HMAC of the raw body keyed with the secret PagerDuty returns when the subscription is created. During secret rotation the header carries several comma-separated v1 signatures; accept a match on any.",
  },
  paystack: {
    label: "Paystack",
    blurb:
      "Paystack sends webhooks for charges, transfers, subscriptions, invoices, refunds, and disputes.",
    configHint: "Dashboard → Settings → API Keys & Webhooks",
    category: "Payments & billing",
    updated: "2026-09-29",
    signatureHeader: "x-paystack-signature",
    signatureAlgorithm: "HMAC-SHA512",
    signatureNote: "Signed with your Paystack secret key rather than a separate webhook secret.",
  },
  postmark: {
    label: "Postmark",
    blurb:
      "Postmark sends webhooks for delivery, bounce, spam complaint, open, click, subscription change, and inbound email events.",
    configHint: "Servers → your server → Message Stream → Webhooks → Add webhook",
    category: "Communication",
    updated: "2026-12-04",
    signatureHeader: null,
    signatureAlgorithm: "Basic auth",
    signatureNote:
      "Postmark does not sign payloads. It recommends HTTP Basic auth credentials in the webhook URL plus allowlisting Postmark's IP ranges.",
  },
  salesforce: {
    label: "Salesforce",
    blurb:
      "Salesforce sends webhooks as outbound messages: SOAP notifications with selected record fields, triggered by flows, workflow rules, and approval processes.",
    configHint:
      "Setup → Outbound Messages → New Outbound Message, then add it to a flow or workflow rule",
    category: "Commerce & SaaS",
    updated: "2026-10-02",
    signatureHeader: null,
    signatureAlgorithm: "Mutual TLS",
    signatureNote:
      "Outbound messages are not signed. Check that the SOAP body's OrganizationId is yours, optionally require Salesforce's client certificate and allowlist its IP ranges, and answer with a SOAP notificationsResponse whose Ack is true.",
  },
  segment: {
    label: "Segment",
    blurb:
      "Segment sends webhooks for Track, Identify, Page, Screen, Group, and Alias calls from connected sources through its Webhooks (Actions) destination.",
    configHint: "Connections → Catalog → Webhooks (Actions), then set the URL in a mapping",
    category: "Identity & data",
    updated: "2026-10-02",
    signatureHeader: "x-signature",
    signatureAlgorithm: "HMAC-SHA1",
    signatureNote:
      "Only sent when a shared secret is set under Settings → Advanced Settings. The value is a hex HMAC of the JSON request body keyed with that secret; with batching enabled, Segment signs only the first event in the batch.",
    signatureOptional: true,
  },
  supabase: {
    label: "Supabase",
    blurb:
      "Supabase Database Webhooks send an HTTP request for INSERT, UPDATE, and DELETE events on Postgres tables.",
    configHint: "Dashboard → Integrations → Webhooks",
    category: "Dev & deploy",
    updated: "2026-09-29",
    signatureHeader: null,
    signatureAlgorithm: null,
    signatureNote:
      "Supabase does not sign Database Webhook requests. Add a custom header, such as a shared secret, to each webhook and check it in your handler.",
  },
  webflow: {
    label: "Webflow",
    blurb:
      "Webflow sends webhooks for form submissions, site publishes, page changes, CMS item changes, ecommerce orders and inventory, and comments.",
    configHint:
      "Site settings → Apps & integrations → Webhooks, or the Webhooks API (POST /sites/{site_id}/webhooks)",
    category: "Commerce & SaaS",
    updated: "2026-09-29",
    signatureHeader: "x-webflow-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureOptional: true,
    signatureNote:
      "Only webhooks created through the API with an OAuth app or a site token are signed, together with an x-webflow-timestamp header. Webhooks created in the dashboard are not signed.",
  },
  woocommerce: {
    label: "WooCommerce",
    blurb:
      "WooCommerce sends webhooks for order, product, customer, and coupon events, plus custom action topics.",
    configHint: "WooCommerce → Settings → Advanced → Webhooks",
    category: "Commerce & SaaS",
    updated: "2026-09-29",
    signatureHeader: "x-wc-webhook-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote: "A base64-encoded HMAC of the payload, keyed with the webhook secret.",
  },
  yousign: {
    label: "Yousign",
    blurb:
      "Yousign sends webhooks for signature request, signer, approver, document verification, electronic seal, and workflow events.",
    configHint: "Yousign app → Developers → Webhooks → Create a Webhook",
    category: "Identity & data",
    updated: "2026-09-29",
    signatureHeader: "x-yousign-signature-256",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote: "A hex digest of the raw body with a sha256= prefix.",
  },
  zapier: {
    label: "Zapier",
    blurb:
      "Zapier sends webhooks from Zap actions: Webhooks by Zapier POST, PUT, and Custom Request steps deliver data from earlier Zap steps to any URL.",
    configHint: "Zap editor → Action → Webhooks by Zapier → POST, PUT, or Custom Request",
    category: "Commerce & SaaS",
    updated: "2026-12-08",
    signatureHeader: "authorization",
    signatureAlgorithm: "Basic auth",
    signatureNote:
      "Zapier does not sign payloads. Each action can add custom headers and HTTP Basic auth (username and password or API key); every request carries User-Agent: Zapier, and Professional and higher plans can send from static IP ranges.",
    signatureOptional: true,
  },
  zendesk: {
    label: "Zendesk",
    blurb:
      "Zendesk sends webhooks for ticket activity through triggers and automations, and for user, organization, and help center events.",
    configHint: "Admin Center → Apps and integrations → Webhooks → Create webhook",
    category: "Commerce & SaaS",
    updated: "2026-09-29",
    signatureHeader: "x-zendesk-webhook-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "The signature is base64(HMAC-SHA256(timestamp + body)), with the timestamp from x-zendesk-webhook-signature-timestamp.",
  },
  zoom: {
    label: "Zoom",
    blurb:
      "Zoom sends webhooks for meeting, webinar, recording, chat, phone, user, and account events.",
    configHint: "Zoom App Marketplace → your app → Features → Event Subscriptions",
    category: "Communication",
    updated: "2026-09-29",
    signatureHeader: "x-zm-signature",
    signatureAlgorithm: "HMAC-SHA256",
    signatureNote:
      "The value is v0={hex}, computed over v0:{x-zm-request-timestamp}:{body} with the app's secret token. Zoom also sends an endpoint.url_validation challenge that your endpoint must answer.",
  },
};

/**
 * Copy for pages whose searches ask for more than the generic page answers,
 * read off Search Console: "lemonsqueezy test cards" brought the Lemon Squeezy
 * page hundreds of impressions and no clicks, because the title promised only
 * a webhook tester. Facts come from the provider's own docs, linked in
 * `reference.source`.
 */
export interface ProviderReference {
  heading: string;
  intro: string;
  columns: readonly [string, string];
  /** The column holding literal values (card numbers, event names), set in monospace. */
  codeColumn?: 0 | 1;
  rows: readonly (readonly [string, string])[];
  source: { label: string; href: string };
  /** Further pages the rows come from, when one page does not hold them all. */
  alsoSources?: readonly { label: string; href: string }[];
}

export interface ProviderSeo {
  /** Replaces the page heading ("Test {label} webhooks") when the searches ask for more. */
  h1?: string;
  /** Replaces the generated title. */
  title?: string;
  /** Replaces the generated meta description. */
  description?: string;
  /** A table shown above the FAQ, for facts searchers look up (test cards, event names). */
  reference?: ProviderReference;
  /** Further tables shown after `reference`, each with its own source. */
  moreReferences?: readonly ProviderReference[];
  /** Questions added to the page FAQ and its FAQPage schema. */
  faq?: readonly { question: string; answer: string }[];
  /**
   * The free tool (lib/tools/catalog.ts) for the other direction: posting to
   * this provider's webhook URL rather than capturing what it sends. The page
   * links to it, and leaves the "tester" searches to the tool: its title, its
   * keywords and its questions do not use the word.
   */
  tool?: { slug: string; label: string; pitch: string };
  /**
   * A handler-side check, shown under the signature details, from the
   * provider's own documentation (`source`).
   */
  verifySnippet?: {
    intro: string;
    code: string;
    source: { label: string; href: string };
  };
  /**
   * Shown under the signature details of a template provider (capture-only
   * providers carry their own note). Where the SDK template has no signature
   * header it replaces the generic "no conventional signature header" line:
   * SendGrid signs with ECDSA, which the endpoint check does not cover, and
   * Adyen puts its HMAC in the body. Elsewhere it names the schemes the one
   * header in the table does not show (GitLab signing tokens, Twilio's JSON
   * and SharedKey signatures, HubSpot's older versions).
   */
  signatureNote?: string;
}

// Adyen documents the signing string and the steps; this follows them, and
// returns true for the example notification and key on that page.
const ADYEN_VERIFY = `import { createHmac, timingSafeEqual } from "node:crypto";

interface NotificationRequestItem {
  pspReference: string;
  originalReference?: string;
  merchantAccountCode: string;
  merchantReference: string;
  amount?: { value: number; currency: string };
  eventCode: string;
  success: string;
  additionalData?: { hmacSignature?: string };
}

// item: one notificationItems[n].NotificationRequestItem of the parsed body.
// hmacKey: the hexadecimal key generated for this webhook in the Customer Area.
export function isAdyenNotification(item: NotificationRequestItem, hmacKey: string): boolean {
  // A key that is not hex would silently become a shorter or empty key.
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(hmacKey)) throw new Error("Adyen HMAC key must be hex");
  const received = item.additionalData?.hmacSignature;
  if (typeof received !== "string") return false;
  const signed = [
    item.pspReference,
    item.originalReference ?? "",
    item.merchantAccountCode,
    item.merchantReference,
    item.amount?.value,
    item.amount?.currency,
    item.eventCode,
    item.success,
  ].join(":");
  const expected = createHmac("sha256", Buffer.from(hmacKey, "hex"))
    .update(signed, "utf8")
    .digest();
  const given = Buffer.from(received, "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}`;

// SendGrid's docs give the steps in Go (SHA-256 over timestamp + payload, an
// ASN.1 ECDSA signature in Base64). The verification key is a Base64 DER
// (SPKI) public key: its Python helper wraps it in PEM markers, and its Node
// helper (sendgrid-nodejs, packages/eventwebhook) hands it to a PEM reader as
// it is. This returns true for the test vectors of the Node helper.
const SENDGRID_VERIFY = `import { createPublicKey, createVerify } from "node:crypto";

// The verification key shown in the webhook's settings, as copied.
const publicKey = createPublicKey({
  key: Buffer.from(process.env.SENDGRID_WEBHOOK_PUBLIC_KEY!, "base64"),
  format: "der",
  type: "spki",
});

// rawBody: the request body exactly as received, before any JSON parsing.
export function isSendGridEventWebhook(
  rawBody: Buffer,
  signature: string | undefined, // X-Twilio-Email-Event-Webhook-Signature
  timestamp: string | undefined, // X-Twilio-Email-Event-Webhook-Timestamp
): boolean {
  if (!signature || !timestamp) return false;
  const verifier = createVerify("sha256");
  verifier.update(timestamp);
  verifier.update(rawBody);
  try {
    return verifier.verify(publicKey, signature, "base64");
  } catch {
    return false; // not a well-formed signature
  }
}`;

// Checkout.com's docs name HMAC-SHA256 keyed with the webhook's signature key
// but not the encoding; its own integrations compare lowercase hex (ckoHelper.js
// in github.com/checkout/link_checkoutcom, and hash_hmac in its WooCommerce plugin).
const CHECKOUT_COM_VERIFY = `import { createHmac, timingSafeEqual } from "node:crypto";

// rawBody: the request body exactly as received, before any JSON parsing.
export function isCheckoutComWebhook(
  rawBody: Buffer,
  signature: string | undefined, // the Cko-Signature header
  signatureKey: string,
): boolean {
  if (!signature) return false;
  const expected = Buffer.from(
    createHmac("sha256", signatureKey).update(rawBody).digest("hex"),
  );
  const received = Buffer.from(signature.toLowerCase());
  return received.length === expected.length && timingSafeEqual(received, expected);
}`;

const DOCUSIGN_VERIFY = `import { createHmac, timingSafeEqual } from "node:crypto";

// rawBody: the request body exactly as received, line endings included.
// Connect sends X-DocuSign-Signature-1, -2 and so on, one per HMAC key on
// the configuration; the message is genuine when any of them matches.
export function isDocuSignConnectMessage(
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>, // lowercase names
  hmacKey: string,
): boolean {
  const expected = createHmac("sha256", hmacKey).update(rawBody).digest();
  for (let i = 1; ; i++) {
    const value = headers[\`x-docusign-signature-\${i}\`];
    if (typeof value !== "string") return false;
    const received = Buffer.from(value, "base64");
    if (received.length === expected.length && timingSafeEqual(received, expected)) {
      return true;
    }
  }
}`;

const CHARGEBEE_VERIFY = `import { timingSafeEqual } from "node:crypto";

const SITE = process.env.CHARGEBEE_SITE!; // your site name, never from the request
const API_KEY = process.env.CHARGEBEE_API_KEY!;
const WEBHOOK_AUTH =
  "Basic " +
  Buffer.from(
    \`\${process.env.CHARGEBEE_WEBHOOK_USER}:\${process.env.CHARGEBEE_WEBHOOK_PASSWORD}\`,
  ).toString("base64");

// Check the Basic auth you set on the webhook, then fetch the event again
// from Chargebee and act on that copy, not on the posted body.
export async function receiveChargebeeEvent(
  authorization: string | undefined,
  body: { id: string },
) {
  const received = Buffer.from(authorization ?? "");
  const expected = Buffer.from(WEBHOOK_AUTH);
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    return null; // answer 401
  }
  const res = await fetch(
    \`https://\${SITE}.chargebee.com/api/v2/events/\${encodeURIComponent(body.id)}\`,
    { headers: { Authorization: "Basic " + Buffer.from(\`\${API_KEY}:\`).toString("base64") } },
  );
  if (!res.ok) return null;
  const { event } = await res.json();
  return event;
}`;

const PROVIDER_SEO: Partial<Record<string, ProviderSeo>> = {
  lemonsqueezy: {
    title: "Lemon Squeezy Test Cards & Webhook Tester (Free)",
    description:
      "Lemon Squeezy test card numbers for successful, declined, expired and 3D Secure payments, plus a free endpoint that captures each test purchase's webhooks.",
    reference: {
      heading: "Lemon Squeezy test cards",
      intro:
        "Use these in test mode with any future expiry date (such as 12/35), any three-digit CVC and any value in the other fields. Each test purchase fires the same webhooks a live one does. Lemon Squeezy is winding down: it stopped taking new sign-ups on 16 November 2026 and stops processing transactions on 31 March 2027.",
      columns: ["Card", "Number"],
      codeColumn: 1,
      rows: [
        ["Visa (succeeds)", "4242 4242 4242 4242"],
        ["Mastercard (succeeds)", "5555 5555 5555 4444"],
        ["American Express (succeeds)", "3782 822463 10005"],
        ["Insufficient funds (declined)", "4000 0000 0000 9995"],
        ["Expired card (declined)", "4000 0000 0000 0069"],
        ["3D Secure authentication", "4000 0027 6000 3184"],
      ],
      source: {
        label: "Lemon Squeezy test mode docs",
        href: "https://docs.lemonsqueezy.com/help/getting-started/test-mode",
      },
      alsoSources: [
        { label: "Lemon Squeezy migration guide", href: "https://docs.lemonsqueezy.com/migration" },
      ],
    },
    faq: [
      {
        question: "What card numbers work in Lemon Squeezy test mode?",
        answer:
          "4242 4242 4242 4242 (Visa), 5555 5555 5555 4444 (Mastercard) and 3782 822463 10005 (American Express) succeed. 4000 0000 0000 9995 is declined for insufficient funds, 4000 0000 0000 0069 as expired, and 4000 0027 6000 3184 asks for 3D Secure. Use any future expiry date and any three-digit CVC.",
      },
      {
        question: "Do Lemon Squeezy test purchases send webhooks?",
        answer:
          "Yes. In test mode webhooks fire for every event, as in live mode, and you can also simulate subscription webhooks from the Lemon Squeezy dashboard. Test and live webhooks are configured separately, so point the test-mode webhook at a webhooks.cc endpoint to see each payload, then add a live webhook for production. Existing stores keep working this way until Lemon Squeezy stops processing transactions on 31 March 2027.",
      },
      {
        question: "Is Lemon Squeezy shutting down?",
        answer:
          "Yes. Lemon Squeezy stopped accepting new users and store sign-ups on 16 November 2026, and on 31 March 2027 it stops processing transactions, subscription renewals included. Until then existing stores keep working as usual. Lemon Squeezy recommends moving to Stripe Managed Payments, whose webhooks are Stripe events, so a handler for Lemon Squeezy's events has to be rewritten for the new provider.",
      },
    ],
  },
  clerk: {
    title: "Clerk Webhooks: Free Tester, Svix Signatures & Events",
    description:
      "Capture Clerk webhooks such as user.created on a free endpoint, check the svix-signature header, send signed sample events, and forward deliveries to localhost.",
    faq: [
      {
        question: "How do I verify a Clerk webhook?",
        answer:
          "Clerk delivers webhooks through Svix, so every request carries svix-id, svix-timestamp and svix-signature headers. In your handler, call verifyWebhook() from @clerk/backend/webhooks; it reads the signing secret from CLERK_WEBHOOK_SIGNING_SECRET, which you copy from the endpoint on the Webhooks page of the Clerk Dashboard. On webhooks.cc, add the same secret to the endpoint and every captured delivery is marked valid or invalid.",
      },
      {
        question: "Why do I get the same Clerk webhook twice?",
        answer:
          "Clerk retries each event until your endpoint returns a 2xx response or the retries run out, and every attempt for one event carries the same svix-id. Store the svix-id you have processed and skip repeats.",
      },
      {
        question: "Can I test Clerk webhooks without a public server?",
        answer:
          "Yes. Point the Clerk endpoint at a webhooks.cc URL to see each user.created or session.created payload as it arrives, and run whk tunnel <port> --endpoint <slug> with that endpoint's slug to forward the deliveries to your app on localhost.",
      },
    ],
  },
  discord: {
    // "Discord webhook tester" belongs to /tools/discord-webhook-tester, which
    // posts to a webhook URL; this page is about capturing.
    title: "Discord Webhooks: Inspect Payloads & Capture Interactions",
    h1: "Capture and inspect Discord webhooks",
    description:
      "See the JSON your app sends to a Discord webhook before it reaches a channel, and capture the interaction webhooks Discord sends your app. Free, no account.",
    tool: {
      slug: "discord-webhook-tester",
      label: "Discord webhook tester",
      pitch: "Have a webhook URL and want to see whether a message posts to the channel?",
    },
    faq: [
      {
        question: "How do I test what my app sends to a Discord webhook?",
        answer:
          "Swap the Discord webhook URL in your app for a webhooks.cc endpoint URL. Each message your app would have posted is captured with its full JSON body (content, embeds, username), so you can check the payload before it reaches a real channel. When it looks right, turn on forwarding to a Discord webhook URL to pass captured requests on to the channel.",
      },
      {
        question: "How do I check if a Discord webhook URL is valid?",
        answer:
          "Send a GET request to the webhook URL itself (https://discord.com/api/webhooks/{id}/{token}). Discord answers without any other authentication and returns the webhook object, with its name, channel and server ids, when the URL works. A 404 means the webhook was deleted and a 401 that the token is wrong. The free Discord webhook tester at webhooks.cc/tools/discord-webhook-tester does this from your browser with its Check URL button, and can post a test message too.",
      },
      {
        question: "What is the difference between a Discord webhook and an interactions endpoint?",
        answer:
          "A channel webhook is a URL you post messages to. An interactions endpoint is a URL on your server that Discord calls for slash commands and buttons, signed with Ed25519 in the x-signature-ed25519 header. webhooks.cc can capture both: the messages your app posts, and the interactions Discord sends.",
      },
      {
        question: "What are Discord Webhook Events?",
        answer:
          "Webhook Events are app events Discord posts to a URL you set on your app's Webhooks page in the developer portal, with Events turned on: APPLICATION_AUTHORIZED and APPLICATION_DEAUTHORIZED when someone adds or removes your app, ENTITLEMENT_CREATE, ENTITLEMENT_UPDATE and ENTITLEMENT_DELETE for purchases, and lobby and game direct message events. They are signed like interactions, with x-signature-ed25519 and x-signature-timestamp. Answer each with a 204 and an empty body within three seconds, including the type 0 ping sent when you save the URL. Discord also sends requests with invalid signatures on purpose and removes the URL if your endpoint accepts them, so answer those with a 401.",
      },
    ],
  },
  slack: {
    // "Slack webhook tester" belongs to /tools/slack-webhook-tester, which
    // posts to an incoming webhook; this page is about the events Slack sends.
    title: "Slack Webhooks: Capture Events, Signatures & Samples",
    h1: "Capture and inspect Slack webhooks",
    tool: {
      slug: "slack-webhook-tester",
      label: "Slack webhook tester",
      pitch: "Have an incoming webhook URL and want to see whether a message posts to the channel?",
    },
    faq: [
      {
        question: "What is the difference between a Slack incoming webhook and the Events API?",
        answer:
          "An incoming webhook is a URL you post messages to, and Slack shows them in a channel. The Events API, slash commands and interactive components go the other way: Slack sends a request to a URL on your server, signed with your signing secret in the x-slack-signature header. This page is about capturing those requests; to post a test message to an incoming webhook URL, use the free Slack webhook tester at webhooks.cc/tools/slack-webhook-tester.",
      },
    ],
  },
  telegram: {
    // "Telegram webhook checker" and getWebhookInfo belong to
    // /tools/telegram-webhook-checker, which reads and sets a bot's webhook
    // with its token; this page is about capturing the updates Telegram sends.
    // Facts from core.telegram.org/bots/api (setWebhook, getWebhookInfo),
    // read 2026-12-08.
    tool: {
      slug: "telegram-webhook-checker",
      label: "Telegram webhook checker",
      pitch: "Have a bot token and want to see where its webhook points, or why deliveries fail?",
    },
    faq: [
      {
        question: "How do I see the updates Telegram sends to my bot's webhook?",
        answer:
          "Call setWebhook with a webhooks.cc endpoint URL as the url. Telegram then POSTs each update to the endpoint as JSON, and every one is captured with its headers and body. Run whk tunnel <port> --endpoint <slug> to forward the updates on to your bot on localhost.",
      },
      {
        question: "What is the X-Telegram-Bot-Api-Secret-Token header?",
        answer:
          "When a webhook is set with a secret_token, Telegram sends that value in the X-Telegram-Bot-Api-Secret-Token header of every webhook request, so your handler can check that a request comes from the webhook you set. The token is 1 to 256 characters, using only A-Z, a-z, 0-9, _ and -. On webhooks.cc, add the same token to the endpoint and each captured update is marked valid or invalid.",
      },
      {
        question: "How do I check why my Telegram webhook is failing?",
        answer:
          "Call getWebhookInfo with the bot token. Its pending_update_count says how many updates are waiting, and last_error_date and last_error_message say when and why the last delivery failed. The free Telegram webhook checker at webhooks.cc/tools/telegram-webhook-checker reads them from your browser and explains the error.",
      },
    ],
  },
  zapier: {
    // "Zapier webhook tester" belongs to /tools/zapier-webhook-tester, which
    // sends to a catch hook; this page is about what a Zap's webhook actions send.
    title: "Zapier Webhooks: Capture & Inspect What Your Zaps Send",
    h1: "Capture and inspect Zapier webhooks",
    tool: {
      slug: "zapier-webhook-tester",
      label: "Zapier webhook tester",
      pitch:
        "Have a Catch Hook URL and want to see what Zapier answers when something posts to it?",
    },
  },
  mux: {
    title: "Mux Webhooks: Events, mux-signature & Free Tester",
    description:
      "Capture Mux webhooks such as video.asset.ready on a free endpoint, check the mux-signature header, send sample events, and forward deliveries to localhost.",
    reference: {
      heading: "Common Mux webhook events",
      intro:
        "Mux names events after the object they describe. These are the ones most integrations handle first.",
      columns: ["Event", "When it fires"],
      codeColumn: 0,
      rows: [
        ["video.asset.ready", "An asset finished processing and can be played"],
        ["video.asset.errored", "An asset failed to process"],
        ["video.asset.deleted", "An asset was deleted"],
        ["video.upload.asset_created", "A direct upload created its asset"],
        ["video.upload.errored", "A direct upload failed"],
        ["video.live_stream.active", "A live stream started receiving video"],
        ["video.live_stream.idle", "A live stream ended"],
      ],
      source: {
        label: "Mux webhook docs",
        href: "https://www.mux.com/docs/core/listen-for-webhooks",
      },
    },
    faq: [
      {
        question: "How do I verify Mux webhooks?",
        answer:
          "Mux signs every delivery with the mux-signature header. Set MUX_WEBHOOK_SECRET to the signing secret of your environment and call mux.webhooks.unwrap(body, headers, secret) from the Mux SDK, which verifies the signature and parses the event.",
      },
      {
        question: "Does Mux retry failed webhooks?",
        answer:
          "Yes. Without a 2xx response Mux retries for 24 hours with growing delays, and an attempt that takes longer than 5 seconds counts as failed. Deliveries can repeat even after a 2xx, so make your handler idempotent.",
      },
    ],
  },
  linear: {
    title: "Linear Webhooks: Events, linear-signature & Free Tester",
    description:
      "Inspect Linear webhook events (Issue, Comment, Project, Cycle), verify the linear-signature HMAC-SHA256 header, send signed samples, and forward to localhost.",
    reference: {
      heading: "Linear webhook events and headers",
      intro:
        "Linear sends a JSON body with action (create, update, remove), type, data, url, actor, and webhookTimestamp (Unix milliseconds), plus four headers on every delivery.",
      columns: ["Header or resource type", "Purpose"],
      codeColumn: 0,
      rows: [
        ["linear-signature", "Hex HMAC-SHA256 digest of the raw request body, with no prefix"],
        ["linear-delivery", "UUID v4 unique to each webhook delivery attempt"],
        ["linear-event", "Entity type that changed (such as Issue or Comment)"],
        ["linear-timestamp", "When the delivery was sent, in Unix milliseconds"],
        ["Issue", "Issue created, updated (state, assignee, priority), or removed"],
        ["Comment", "Comment posted, edited, or deleted on an issue"],
        ["Project", "Project or ProjectUpdate created, modified, or archived"],
        ["Cycle", "Cycle started, updated, or completed in a team"],
      ],
      source: {
        label: "Linear webhooks documentation",
        href: "https://linear.app/developers/webhooks",
      },
    },
    faq: [
      {
        question: "How do I verify Linear's linear-signature header?",
        answer:
          "Compute an HMAC-SHA256 hex digest over the raw request body using your webhook signing secret and compare it in constant time against the linear-signature header. Also check that payload.webhookTimestamp is within 60 seconds of the current time to prevent replay attacks.",
      },
      {
        question: "What is Linear's webhook retry schedule?",
        answer:
          "If your endpoint does not respond with HTTP 200 within 5 seconds, Linear retries the delivery up to 3 times after 1 minute, 1 hour, and 6 hours. If an endpoint fails repeatedly, Linear disables the webhook subscription automatically.",
      },
    ],
  },
  docusign: {
    title: "DocuSign Connect Webhooks: Events, HMAC & Best Practices",
    h1: "DocuSign Connect webhooks: events, HMAC and best practices",
    description:
      "DocuSign Connect events, custom configurations, Recipient Connect, the X-DocuSign-Signature-1 HMAC and retries, plus a free endpoint that captures each one.",
    reference: {
      heading: "DocuSign Connect webhook events",
      intro:
        "DocuSign Connect is DocuSign's webhook service. In the recommended JSON SIM format (Connect 2.0) every message carries an event string, a uri, retryCount, configurationId, apiVersion and generatedDateTime, and a data object holding accountId, envelopeId and whatever else the configuration subscribes to. These are the envelope and recipient events; the docs also list template, Workflow Builder, notary and other events.",
      columns: ["Event", "When DocuSign sends it"],
      codeColumn: 0,
      rows: [
        [
          "envelope-created",
          "An envelope is created in the DocuSign UI or its status is set to created through the API (JSON SIM only)",
        ],
        [
          "envelope-sent",
          "The email with the envelope link goes to at least one recipient, or it is a recipient's turn in embedded signing",
        ],
        [
          "envelope-delivered",
          "All recipients have opened the envelope on the DocuSign signing site (not an email delivery)",
        ],
        ["envelope-completed", "All recipients have completed the envelope"],
        ["envelope-declined", "One of the recipients declined the envelope"],
        [
          "envelope-voided",
          "The sender voided the envelope or it expired; the void reason says which",
        ],
        ["envelope-resent", "The envelope is resent in the UI or through the API (JSON SIM only)"],
        [
          "envelope-corrected",
          "The envelope is corrected in the UI or through the API (JSON SIM only)",
        ],
        [
          "envelope-reminder-sent",
          "The automated reminders feature sends a reminder for the envelope (JSON SIM only)",
        ],
        ["envelope-discard", "A created or draft envelope is deleted or discarded (JSON SIM only)"],
        ["envelope-deleted", "An envelope that was already sent is deleted (JSON SIM only)"],
        ["envelope-purge", "The envelope is queued to be purged (JSON SIM only)"],
        [
          "envelope-removed",
          "DocuSign permanently deletes an envelope after its retention period (JSON SIM only)",
        ],
        ["recipient-sent", "The recipient is emailed that it is their turn to sign"],
        [
          "recipient-delivered",
          "The recipient has viewed the documents on the DocuSign signing site",
        ],
        [
          "recipient-completed",
          "The recipient has completed their actions for the envelope, typically by signing",
        ],
        ["recipient-declined", "The recipient declines to sign"],
        [
          "recipient-authenticationfailed",
          "The recipient fails an authentication check, after every allowed attempt",
        ],
        [
          "recipient-autoresponded",
          "DocuSign is told that email delivery to the recipient failed, for example a bad address or an auto-reply",
        ],
        ["recipient-resent", "The envelope is resent to a recipient (JSON SIM only)"],
        ["recipient-reassign", "A recipient reassigns the envelope (JSON SIM only)"],
        [
          "recipient-delegate",
          "A delegated signer is sent the envelope under a delegation rule (JSON SIM only)",
        ],
        ["recipient-finish-later", "The recipient selects Finish Later (JSON SIM only)"],
      ],
      source: {
        label: "DocuSign webhook event triggers",
        href: "https://developers.docusign.com/platform/webhooks/connect/event-triggers/",
      },
    },
    moreReferences: [
      {
        heading: "DocuSign Connect HMAC signature",
        intro:
          "With Include HMAC Signature turned on for a Connect configuration, every message carries one signature header per HMAC key defined under Connect Keys. Header names are case-insensitive, so your framework may show them as x-docusign-signature-1.",
        columns: ["Detail", "What DocuSign documents"],
        rows: [
          [
            "Headers",
            "X-DocuSign-Signature-1, X-DocuSign-Signature-2 and so on, one for each HMAC key on the account",
          ],
          ["Algorithm", "HMAC with SHA-256, keyed with the HMAC secret key"],
          ["Signed content", "The entire body of the POST request as bytes, line endings included"],
          ["Encoding", "The hash is Base64-encoded"],
          [
            "Passing rule",
            "A hash computed with one of your keys must exactly match its header; one match is enough, and with no match the message should not be trusted",
          ],
          ["Comparison", "Use a constant-time comparison, as for any HMAC"],
          [
            "When it fails",
            "Read the body with the right string encoding, and remove any double quote characters from the secret before computing",
          ],
        ],
        source: {
          label: "DocuSign: How to validate an HMAC signature",
          href: "https://developers.docusign.com/platform/webhooks/connect/validate/",
        },
      },
      {
        heading: "DocuSign custom Connect configuration settings",
        intro:
          "In eSignature Admin, open Integrations, Connect, then Add Configuration and Custom. These are the settings on that form; at minimum a configuration needs a name, the URL to publish and its trigger events.",
        columns: ["Setting", "What it does"],
        rows: [
          [
            "URL to Publish",
            "Your listener. HTTPS only, query parameters allowed, on port 443 or one of 1443, 2443 and so on up to 9443. The certificate must chain to a certificate authority on Microsoft's trust list: self-signed certificates fail, Let's Encrypt works",
          ],
          [
            "Data Format",
            "REST v2.1 JSON (the default) or legacy XML. It cannot be changed after the configuration is saved",
          ],
          [
            "Event Message Delivery Mode",
            "SIM, the default: one message per event, with the data as it was at the event. Aggregate: messages grouped, with the data as it is when sent. Some events, such as envelope-created and envelope-resent, exist only in SIM. It cannot be changed after saving",
          ],
          [
            "Trigger Events",
            "The envelope, recipient and other events to send; the list depends on the format and mode",
          ],
          [
            "Include Data",
            "What else each message carries, such as recipients, tabs, custom fields or documents. Leave documents out unless you need them: they make messages large",
          ],
          [
            "Associated Users/Groups",
            "Whose envelopes it follows: all users (new ones included), chosen users or groups, or everyone except chosen ones",
          ],
          [
            "Security",
            "Include HMAC Signature (keys come from Connect Keys), OAuth, a Basic Authentication header, or mutual TLS",
          ],
          [
            "Enable Log",
            "On by default. The account keeps the 100 most recent log entries across all its Connect configurations",
          ],
          [
            "Pause Configuration",
            "Holds delivery; held events go out at the next scheduled retry once it is unpaused. Events whose 15-day retry window ends while paused must be republished, and a configuration paused for 14 days in a row is disabled",
          ],
        ],
        source: {
          label: "DocuSign: Connect Configuration Settings",
          href: "https://support.docusign.com/s/document-item?bundleId=vob1727899215236&topicId=zjq1665170940873.html",
        },
      },
    ],
    faq: [
      {
        question: "What is DocuSign Connect?",
        answer:
          "DocuSign Connect is DocuSign's webhook service: when an event you subscribed to happens in an eSignature workflow, such as an envelope being sent or completed, Connect sends an HTTPS POST to your listener, a web service that must be reachable on the public internet. DocuSign recommends it over polling, which it limits to one status check per envelope every 15 minutes, and Connect messages do not count against API request limits.",
      },
      {
        question: "How do I verify the DocuSign webhook HMAC signature?",
        answer:
          "Add a secret key under Connect Keys in DocuSign Admin and tick Include HMAC Signature on the Connect configuration. For each delivery, compute HMAC-SHA256 over the entire raw request body with that key, Base64-encode the result, and compare it in constant time with the X-DocuSign-Signature-1 header (X-DocuSign-Signature-2 for a second key, and so on). One match is enough. On webhooks.cc, add one of your keys to the endpoint and every captured delivery is marked valid when any of its X-DocuSign-Signature headers matches that key.",
      },
      {
        question: "How many DocuSign HMAC keys can I have, and how do I rotate them?",
        answer:
          "An account can define up to one hundred HMAC keys, and each message gets one signature header per key, though DocuSign recommends using one key when possible. Removing a key shifts every key below it up a number, so key 3 becomes key 2 and the header numbers move with them. To rotate, DocuSign recommends stopping your app, deleting the old key, creating a new one, adding it to your app and starting it again. A key is shown in full only when it is created.",
      },
      {
        question: "What are the DocuSign webhook listener best practices?",
        answer:
          "DocuSign's guidance: always answer with a 200, even for messages you do not need; respond within five seconds; queue each message and process it asynchronously rather than inside the request; keep the listener available 99% of the time or put a cloud queue in front of it; use the JSON SIM format; and do not include documents on every event, since most apps only need the final completed document. For production, DocuSign recommends securing messages with both HMAC and OAuth for Connect. Because a failed delivery is retried, make your handler idempotent, for example by keying on the envelopeId, event and generatedDateTime of each message.",
      },
      {
        question: "What is the DocuSign Connect retry schedule?",
        answer:
          "When delivery of a message fails, Connect retries with exponential back-off: after five minutes, then 10, 20 and 40 minutes, then one hour, two hours and one day later, and then once a day for a 15-day span. JSON SIM messages carry a retryCount field.",
      },
      {
        question:
          "What is the difference between account-level Connect and envelope-level eventNotification?",
        answer:
          "An account-level Connect configuration, made in DocuSign Admin or through the API, notifies your listener about the subscribed events for every envelope in the account or for chosen users, including envelopes sent from the DocuSign web and mobile apps; DocuSign does not publish which plans include it, so ask DocuSign if your account lacks it. Envelope-level Connect is set per envelope by adding an eventNotification object when your app creates the envelope through the eSignature API, so each envelope can ask for different events and data; it is available on all plans. DocuSign offers HMAC for every Connect configuration type; for envelope-level messages, Connect must be enabled on the account.",
      },
      {
        question: "Does DocuSign Connect support mutual TLS?",
        answer:
          "Yes. Your listener can request DocuSign's client certificate during the TLS handshake and authorize it, in both XML and JSON modes. DocuSign notes that mutual TLS is often difficult to configure and must be updated when its certificate is renewed, about once a year, and recommends HMAC over mutual TLS for access control because HMAC also proves the message was not changed.",
      },
      {
        question: "How do I create a custom DocuSign Connect configuration?",
        answer:
          "In eSignature Admin, open the Accounts view, choose Connect under Integrations, then Add Configuration and Custom. Give it a name, the HTTPS URL to publish and the trigger events, pick what data to include and whose envelopes it follows, tick Include HMAC Signature if you added a key under Connect Keys, and select Add Configuration. For a first test, DocuSign suggests Envelope Sent and Envelope Delivered without documents, then sending an envelope. Through the API, POST to /restapi/v2.1/accounts/{accountId}/connect with configurationType custom, as an account administrator. Configurations made in the developer environment have to be made again in production, and an account can have 20 custom and custom recipient configurations in all.",
      },
      {
        question: "What is DocuSign Recipient Connect?",
        answer:
          "Recipient Connect is a Connect configuration for envelopes your users receive rather than envelopes your account sends. When someone whose email address is in a domain your DocuSign organization has claimed is a recipient, it posts JSON events to your listener, such as recipient-completed or envelope-completed, without any access to or permission from the sender's account. It needs a webhook listener, an account with Recipient Connect enabled (developer accounts have it by default; for a production account, ask your DocuSign account team), an organization that has claimed one or more domains (claiming a domain needs the Access Management with SSO feature), and that organization linked to the accounts that receive the envelopes.",
      },
      {
        question: "How do I set up DocuSign Recipient Connect?",
        answer:
          "In eSignature Admin, open Connect under Integrations and choose Add Configuration, then Custom Recipient. If the organization or claimed domain is missing, DocuSign walks you through them first. The form is like a custom configuration's, but JSON only, with recipient events, the data to include and which domain users to follow. Through the API it is configurationType customrecipient. Its messages look the same as ordinary Connect messages and one goes out for each recipient for each event, so send them to a separate listener or add a query parameter such as ?customrecipient to the URL to tell them apart.",
      },
      {
        question: "Does DocuSign Connect send an event for delayed routing or scheduled sending?",
        answer:
          "No. DocuSign states that workflow and delayed routing statuses are not included in Connect messages, and no trigger event fires for a delay or a scheduled send. During a routing delay the envelope shows as On Hold in the web app, while the API reports the envelope as sent and its workflow as paused. A scheduled send is different: until it goes out, the API reports the envelope as created, its workflow as scheduled and scheduled sending as started. To read either state, call Envelopes:get with include=workflow, no more than once every 15 minutes. A delay or schedule can last up to 30 days, and an envelope that expires before it ends is not sent.",
      },
      {
        question: "How do I resend DocuSign Connect messages that failed?",
        answer:
          "Open Connect and its Publish tab, pick the envelopes (filter by sender, recipient, subject, status or date), select Publish and choose which configurations get them; the job runs as a bulk action. Through the API, PUT the envelope to the account's Connect retry queue (/connect/envelopes/{envelopeId}/retry_queue, or retryForEnvelopes for several). The Connect Dashboard lists the most recent 500 events with their retry counts and errors. A delivery counts as failed when your listener has not answered HTTP 200 within 100 seconds (DocuSign still asks for an answer within five seconds), and a configuration that fails nearly every time for three days becomes Active - Pending Deactivation, then System Deactivated after 14 days; fix the listener and reactivate it.",
      },
    ],
    verifySnippet: {
      intro:
        "In a Node.js listener, compute the HMAC over the raw body and compare it with each X-DocuSign-Signature header in constant time:",
      code: DOCUSIGN_VERIFY,
      source: {
        label: "DocuSign: validate HMAC messages",
        href: "https://developers.docusign.com/platform/webhooks/connect/validate/",
      },
    },
  },
  sendgrid: {
    title: "SendGrid Event Webhook: Events, Signature Check & Retries",
    h1: "SendGrid Event Webhook: event types, signature check and retries",
    description:
      "Every SendGrid Event Webhook event type, the main payload fields, the ECDSA signature check with code, batching, 24 hours of retries, and a free capture URL.",
    signatureNote:
      "SendGrid signs an Event Webhook only once you turn on Signed Event Webhook for it. The ECDSA signature arrives Base64-encoded in X-Twilio-Email-Event-Webhook-Signature, and the timestamp it covers in X-Twilio-Email-Event-Webhook-Timestamp. webhooks.cc does not check this signature itself: capture a delivery to see both headers and the raw body they sign. The sample SendGrid events webhooks.cc sends are unsigned, so a handler with the check on rejects them.",
    reference: {
      heading: "SendGrid Event Webhook event types",
      intro:
        "SendGrid POSTs a JSON array of event objects to your Post URL. Each object names what happened in its event field. Delivery events report what happened to the message on its way out, engagement events what the recipient did with it, and one event reports a change to your account. Under Actions to be posted you choose the event types a webhook receives.",
      columns: ["event", "When SendGrid sends it"],
      codeColumn: 0,
      rows: [
        ["processed", "SendGrid accepted the message and can deliver it"],
        ["delivered", "SendGrid delivered the message to the receiving server"],
        [
          "deferred",
          "The receiving server rejected the message temporarily; attempt counts the delivery tries so far",
        ],
        [
          "bounce",
          'The receiving server refused the message: type is "bounce" for a permanent refusal (a hard bounce) and "blocked" for a temporary one (a soft bounce)',
        ],
        [
          "dropped",
          "SendGrid did not send the message; reason says why, for example Bounced Address, Unsubscribed Address, Spam Reporting Address or Invalid SMTPAPI header",
        ],
        ["open", "The recipient opened the HTML message (needs Open Tracking)"],
        ["click", "The recipient clicked a link in the message (needs Click Tracking)"],
        ["spamreport", "The recipient marked the message as spam"],
        [
          "unsubscribe",
          "The recipient clicked the Opt Out of All Emails link (needs Subscription Tracking)",
        ],
        ["group_unsubscribe", "The recipient unsubscribed from one unsubscribe group"],
        ["group_resubscribe", "The recipient resubscribed to one unsubscribe group"],
        [
          "account_status_change",
          "SendGrid changed your account's status for compliance reasons; type is compliance_suspend, compliance_deactivate, compliance_ban or reactivate",
        ],
      ],
      source: {
        label: "SendGrid Event Webhook reference",
        href: "https://www.twilio.com/docs/sendgrid/for-developers/tracking-events/event",
      },
    },
    moreReferences: [
      {
        heading: "Fields in a SendGrid event",
        intro:
          "Which fields an event carries depends on its type. Your own unique arguments and custom arguments can come back as extra fields on the message's events, and SendGrid warns against putting personal data in them or in categories.",
        columns: ["Field", "What it holds"],
        codeColumn: 0,
        rows: [
          ["email", "The address the message was sent to"],
          ["timestamp", "When the event happened, as a Unix timestamp"],
          ["sg_event_id", "A unique, URL-safe id for this event: the value to deduplicate on"],
          [
            "sg_message_id",
            "SendGrid's id for the message; missing on a delayed (asynchronous) bounce",
          ],
          ["smtp-id", "The id the originating system attached to the message"],
          [
            "category",
            "The categories you set on the message: an array if you sent an array, a string if you sent a string",
          ],
          [
            "reason",
            "Why a message bounced, was deferred or was dropped: the receiving server's error response, or SendGrid's reason for the drop",
          ],
          ["status", "A bounce's status code as three digits, such as 5.0.0"],
          ["response", "The full text of the receiving server's response"],
          [
            "bounce_classification",
            "The bounce's group: Invalid Address, Technical, Content, Reputation, Frequency/Volume, Mailbox Unavailable or Unclassified",
          ],
          ["url", "The link the recipient clicked, on click"],
          ["useragent", "The program that opened or clicked, usually a browser"],
          ["ip", "The sending IP on delivered; the recipient's IP on open and click"],
          [
            "sg_machine_open",
            "On open: true when a recipient with Apple Mail Privacy Protection turned on triggered the open, false for a conventional open",
          ],
          ["asm_group_id", "The id of the unsubscribe group that includes the recipient's address"],
        ],
        source: {
          label: "SendGrid Event Webhook reference",
          href: "https://www.twilio.com/docs/sendgrid/for-developers/tracking-events/event",
        },
      },
      {
        heading: "SendGrid Event Webhook batching, retries and duplicates",
        intro:
          "What SendGrid documents about how the Event Webhook delivers, and so what a receiving endpoint has to cope with.",
        columns: ["Detail", "What SendGrid documents"],
        rows: [
          [
            "Batching",
            "Events post within approximately 30 seconds, or when the batch reaches 768 kilobytes. That is per SendGrid server, so a high-volume sender can see tens or even hundreds of posts a second",
          ],
          ["Success", "Any 2xx response"],
          [
            "Retries",
            "After any other response SendGrid retries the POST at increasing intervals for up to 24 hours after the event occurred. The 24 hours roll: each new failing event gets its own",
          ],
          ["Redirects", "The Event Webhook does not follow redirects"],
          ["Duplicates", "The same event can be posted more than once; deduplicate on sg_event_id"],
          ["TLS", "To receive encrypted posts, the Post URL must support TLS 1.2"],
          [
            "Source addresses",
            "SendGrid says its IP addresses often change because it constantly adds machines; make sure you are not blocking them",
          ],
          [
            "Test events",
            "Test Your Integration, in the webhook's settings, posts a JSON array of example events to the Post URL; it carries no data from your own mail",
          ],
        ],
        source: {
          label: "Twilio SendGrid Event Webhook overview",
          href: "https://www.twilio.com/docs/sendgrid/for-developers/tracking-events/twilio-sendgrid-event-webhook-overview",
        },
        alsoSources: [
          {
            label: "Getting started with the Event Webhook",
            href: "https://www.twilio.com/docs/sendgrid/for-developers/tracking-events/getting-started-event-webhook",
          },
        ],
      },
    ],
    faq: [
      {
        question: "How do I verify SendGrid's X-Twilio-Email-Event-Webhook-Signature header?",
        answer:
          "Turn on Signed Event Webhook for the webhook (Settings, Mail Settings, Event Webhooks, edit the webhook, Security features) and save: SendGrid makes an ECDSA key pair and shows the public verification key when you open the webhook again. Each POST then carries a Base64 signature in X-Twilio-Email-Event-Webhook-Signature and a timestamp in X-Twilio-Email-Event-Webhook-Timestamp. Verify the signature with the public key over the SHA-256 hash of the timestamp followed by the request body. Use the body's raw bytes: SendGrid warns that turning them into a JSON string first can remove characters the signature covers.",
      },
      {
        question: "How do I send a test event from SendGrid?",
        answer:
          "Create a free webhooks.cc endpoint, enter its URL as the Post URL of an Event Webhook (Settings, Mail Settings, Event Webhooks, Create new webhook), and click Test Your Integration: SendGrid posts a JSON array of example events, which shows up on the endpoint with its headers and body. To see a signed test, save the webhook with Signed Event Webhook on first, because the key pair is made only when the webhook is saved. To reach code on your machine, run whk tunnel <port> --endpoint <slug>: every POST is forwarded to localhost and kept on the endpoint.",
      },
      {
        question: "What is the SendGrid Event Webhook retry policy?",
        answer:
          "SendGrid treats any 2xx response as success. After anything else it retries the POST at increasing intervals until it gets a 2xx or 24 hours have passed since the event occurred; the docs do not give the intervals. The window rolls, so each new failing event gets its own 24 hours. The Event Webhook does not follow redirects, so give it the final address as the Post URL.",
      },
      {
        question: "Why does SendGrid send an array of events instead of a single JSON object?",
        answer:
          "SendGrid batches events: a POST goes out within approximately 30 seconds, or sooner when the batch reaches 768 kilobytes, and its body is a JSON array with one object per event. Loop over the array in your handler, and skip any object whose sg_event_id you have already processed, because SendGrid says duplicates are possible.",
      },
      {
        question: "What is the difference between bounce, blocked, deferred and dropped?",
        answer:
          'A bounce event with type "bounce" is a permanent refusal by the receiving server, a hard bounce. A bounce event with type "blocked" is a temporary refusal, a soft bounce, and the server may accept the message later. deferred means the receiving server rejected the message temporarily; the event carries the attempt count. dropped means SendGrid itself did not send the message, for example because the address had bounced, unsubscribed or reported spam before; the reason field says which.',
      },
      {
        question: "Can the SendGrid Event Webhook use OAuth instead of a signature?",
        answer:
          "Yes, and the two can be on together. With OAuth 2.0 on, SendGrid gets an access token from your Token URL with the client credentials grant, using the Client ID and Client Secret you enter, and sends it in the Authorization header of every POST; checking the token is your job. When your endpoint finds a token expired or invalid, answer with a 4xx status and a body containing invalid_request, invalid_token or insufficient_scope: SendGrid then requests a new token and retries the webhook.",
      },
    ],
    verifySnippet: {
      intro:
        "In a Node.js handler, load the verification key once, then check each request's signature over the timestamp header followed by the raw body:",
      code: SENDGRID_VERIFY,
      source: {
        label: "SendGrid: Event Webhook security features",
        href: "https://www.twilio.com/docs/sendgrid/for-developers/tracking-events/getting-started-event-webhook-security-features",
      },
    },
  },
  paddle: {
    title: "Paddle Webhooks: Test Cards, Simulator & paddle-signature",
    h1: "Paddle webhooks: test cards, simulator, retries and paddle-signature",
    description:
      "Paddle sandbox test card numbers, the webhook simulator and its scenarios, the retry schedule in sandbox and live, and the paddle-signature check.",
    reference: {
      heading: "Paddle sandbox test cards",
      intro:
        "These work at a checkout opened with a Paddle sandbox account. Enter any cardholder name and a valid expiry date in the future. A sandbox account rejects real card numbers, and test cards do not work in a live account.",
      columns: ["Card type", "Card number"],
      codeColumn: 1,
      rows: [
        ["Valid Visa debit card", "4000 0566 5566 5556"],
        ["Valid card without 3DS", "4242 4242 4242 4242"],
        ["Valid card with 3DS", "4000 0038 0000 0446"],
        ["Declined card", "4000 0000 0000 0002"],
        ["Initial success, subsequent decline", "4000 0027 6000 3184"],
      ],
      source: {
        label: "Paddle sandbox docs",
        href: "https://developer.paddle.com/sdks/sandbox/",
      },
      alsoSources: [
        {
          label: "Paddle: credit or debit cards",
          href: "https://developer.paddle.com/concepts/payment-methods/card/",
        },
      ],
    },
    moreReferences: [
      {
        heading: "Paddle webhook retries in sandbox and live",
        intro:
          "Paddle asks your server for a 200 within five seconds. Any other status code, or no answer in that time, counts as a failed attempt, and Paddle tries again on an exponential backoff schedule that differs between the two kinds of account. Times are approximate.",
        columns: ["Case", "Delivery attempts"],
        rows: [
          [
            "Sandbox",
            "3 attempts in total, all within about two minutes: the second 20 seconds after the first, the third 43 seconds after the second",
          ],
          [
            "Live",
            "Up to 60 attempts in total over about two days, around 10 of them in the first hour and around 45 in the first day",
          ],
          [
            "Live, wait before the next attempt",
            "60 × n^1.1 seconds, where n is the number of attempts made so far: 1 minute, then 2 minutes 9 seconds, then 3 minutes 21 seconds",
          ],
          [
            "After the last attempt",
            "The notification's status becomes failed; it is not retried again, and you can replay it through the Paddle API",
          ],
        ],
        source: {
          label: "Paddle: handle webhook delivery",
          href: "https://developer.paddle.com/webhooks/about/respond-to-webhooks/",
        },
      },
      {
        heading: "Paddle webhook simulator scenarios",
        intro:
          "The webhook simulator sends test webhooks to a notification destination without a transaction taking place, in sandbox and in live accounts. A single event simulation sends one event, whose payload you can customize after running it. A scenario sends the events of a subscription flow in order, and its options pick the flow, such as a renewal whose payment fails.",
        columns: ["Scenario", "What it sends"],
        codeColumn: 0,
        rows: [
          [
            "subscription_creation",
            "Subscription created from a checkout: 12 events, from transaction.created through customer.created, address.created, transaction.paid, subscription.created and subscription.activated to transaction.completed",
          ],
          [
            "subscription_renewal",
            "Subscription renewed successfully: subscription.updated, then transaction.created, transaction.billed, transaction.paid and transaction.completed, with transaction.updated between them",
          ],
          [
            "subscription_pause",
            "Subscription paused by customer: subscription.updated and subscription.paused",
          ],
          [
            "subscription_resume",
            "Subscription resumed after being paused: subscription.updated and subscription.resumed, then the transaction events of a renewal",
          ],
          [
            "subscription_cancellation",
            "Subscription canceled by customer: subscription.updated and subscription.canceled",
          ],
        ],
        source: {
          label: "Paddle: simulate webhooks",
          href: "https://developer.paddle.com/webhooks/simulator/test-webhooks/",
        },
        alsoSources: [
          {
            label: "Paddle: webhook simulator",
            href: "https://developer.paddle.com/webhooks/simulator/",
          },
        ],
      },
      {
        heading: "Paddle Billing events and Classic signature headers",
        intro:
          "Paddle Billing sends JSON webhooks signed with paddle-signature. Legacy Paddle Classic sends URL-encoded form POSTs with a p_signature field inside the body.",
        columns: ["Event or field", "Description"],
        codeColumn: 0,
        rows: [
          ["paddle-signature", "Paddle Billing header: ts=<unix_timestamp>;h1=<hmac_sha256_hex>"],
          ["p_signature", "Paddle Classic form field: base64 RSA-SHA1 over PHP-serialized fields"],
          ["transaction.completed", "Paddle Billing transaction payment succeeded"],
          ["transaction.payment_failed", "Paddle Billing payment attempt failed"],
          ["subscription.created", "New subscription started in Paddle Billing"],
          ["subscription.updated", "Subscription plan, quantity, or billing cycle changed"],
          ["subscription.canceled", "Subscription canceled by customer or billing failure"],
        ],
        source: {
          label: "Paddle webhooks documentation",
          href: "https://developer.paddle.com/webhooks/",
        },
      },
    ],
    faq: [
      {
        question: "Which test cards does Paddle accept?",
        answer:
          "A Paddle sandbox checkout takes 4242 4242 4242 4242 (valid, without 3DS), 4000 0038 0000 0446 (valid, with 3DS) and 4000 0566 5566 5556 (valid Visa debit), with any cardholder name and a valid expiry date in the future. 4000 0000 0000 0002 is declined, and 4000 0027 6000 3184 succeeds at first and is declined on a later charge. Real card details cannot be used in a sandbox account.",
      },
      {
        question: "How do I test Paddle webhooks?",
        answer:
          "Create a free webhooks.cc endpoint. In your Paddle sandbox account go to Paddle > Events > Notifications, click New destination, choose the URL type, paste the endpoint's URL and pick the events. Then open a sandbox checkout and pay with a test card such as 4242 4242 4242 4242: the transaction and subscription events appear on the endpoint with their headers and JSON bodies. To skip the checkout, create a simulation under Paddle > Events > Simulations; it needs a destination whose Usage type is Platform and simulation, or Simulation. To reach code on your machine, run whk tunnel <port> --endpoint <slug> with that endpoint's slug: every delivery is forwarded to localhost and kept on the endpoint.",
      },
      {
        question: "What is the Paddle webhook retry schedule?",
        answer:
          "Paddle expects a 200 within five seconds and retries anything else with exponential backoff. A sandbox account makes 3 attempts in total within about two minutes, 20 seconds and then 43 seconds apart. A live account makes up to 60 attempts over about two days, around 10 in the first hour and around 45 in the first day, waiting 60 × n^1.1 seconds after the nth attempt. When the attempts run out the notification is marked failed, and you can send it again with the Paddle API's replay operation.",
      },
      {
        question: "Why does my handler get the same Paddle event twice, or out of order?",
        answer:
          "Paddle guarantees at-least-once delivery, so a retry can deliver an event your handler already processed. Every payload carries an event_id (evt_...): store it and skip an event whose id you have seen. The notification_id (ntf_...) is different for each destination subscribed to the event, so it is not the key to deduplicate on across destinations. Paddle does not guarantee the order of delivery either; compare occurred_at before overwriting newer state with an older event.",
      },
      {
        question: "How do Paddle sandbox and live differ for webhooks?",
        answer:
          "They are separate accounts with separate data: notification destinations and their secret keys are not shared, so a handler under test needs the sandbox destination's key. A sandbox API key contains _sdbx, a sandbox client-side token starts with test_, and the API base URL is https://sandbox-api.paddle.com. Sandbox webhooks come from their own set of IP addresses, are attempted 3 times instead of up to 60, and refund adjustments are approved automatically every 10 minutes, where a live account needs Paddle's approval for most refunds.",
      },
      {
        question: "How do I verify paddle-signature in Paddle Billing?",
        answer:
          "Split the paddle-signature header on ';' to extract ts and h1. Build the signed payload string `${ts}:${rawBody}` using the exact raw request body, compute its hex HMAC-SHA256 digest with your endpoint's secret key (pdl_ntfset_...), and compare it to h1. While a secret is being rotated the header can carry more than one h1, and one match is enough. Paddle's SDKs reject a ts more than five seconds old to stop replays; webhooks.cc checks only the signature, so a captured delivery still verifies later. The secret key is on the destination under Paddle > Events > Notifications (Edit destination).",
      },
      {
        question: "How do I verify p_signature in Paddle Classic?",
        answer:
          "Parse the application/x-www-form-urlencoded body, extract and remove the p_signature field, sort the remaining keys alphabetically, stringify every value, serialize the sorted key-value map using PHP's serialize() format, and verify the base64 p_signature with RSA-SHA1 against your Paddle Classic public key.",
      },
    ],
  },
  intercom: {
    title: "Intercom Webhooks: x-hub-signature, Topics & Free Tester",
    description:
      "Capture Intercom webhook topics (conversation.user.created, conversation.admin.replied), verify x-hub-signature HMAC-SHA1 with your client secret, and test.",
    reference: {
      heading: "Common Intercom webhook topics",
      intro:
        "Intercom notifications wrap every event in a notification_event object whose topic field identifies what happened in your workspace.",
      columns: ["Topic", "When it fires"],
      codeColumn: 0,
      rows: [
        ["conversation.user.created", "A user or lead started a new conversation"],
        ["conversation.user.replied", "A user or lead replied to an existing conversation"],
        ["conversation.admin.replied", "A teammate or admin replied to a conversation"],
        ["conversation.admin.closed", "An admin closed a conversation"],
        ["contact.user.created", "A new user contact was created"],
        ["ticket.created", "A new support ticket was created"],
      ],
      source: {
        label: "Intercom webhooks documentation",
        href: "https://developers.intercom.com/docs/webhooks",
      },
      alsoSources: [
        {
          label: "Intercom: webhook notifications",
          href: "https://developers.intercom.com/docs/webhooks/webhook-notifications",
        },
      ],
    },
    faq: [
      {
        question: "How do I verify Intercom's x-hub-signature header?",
        answer:
          "Intercom signs the raw JSON body with HMAC-SHA1 using your Intercom app's client_secret and sends the result as sha1=<hex> in the x-hub-signature header. Compute sha1=<hex> over the unparsed request body with your client secret and compare in constant time.",
      },
      {
        question: "What happens if an Intercom webhook endpoint times out?",
        answer:
          "If Intercom gets no HTTP 200 within 5 seconds, it resends the notification. A 429 answer throttles further notifications with a delay that starts at 1 minute and grows to 2 hours, and throttled notifications without a successful answer by then are dropped. More than 1,000 consecutive error codes in 15 minutes pause the topic's notifications for 15 minutes, and after more than seven days of errors Intercom suspends the subscription, though only for private apps.",
      },
    ],
  },
  square: {
    title: "Square Webhooks: Events, Retries & Sandbox Test Cards",
    h1: "Square webhooks: events, signature, retries and sandbox test cards",
    description:
      "Square webhook events, the x-square-hmacsha256-signature check, the 11-retry schedule over 24 hours, sandbox test cards and tokens, and a free capture URL.",
    reference: {
      heading: "Square webhook events",
      intro:
        "Square posts JSON with merchant_id, type, event_id, created_at and a data object (the type, the id and the affected object), plus location_id when the event belongs to a location. A subscription lists the event types it wants, for one Square API version. These are the main payment, refund, order, invoice, subscription, customer, dispute, payout, inventory and catalog events; Square's reference lists every type, most with the OAuth permission they need.",
      columns: ["Event", "When Square sends it"],
      codeColumn: 0,
      rows: [
        ["payment.created", "A payment was created"],
        [
          "payment.updated",
          "A payment field changed, for example its status when the payment is authorized, canceled or completed",
        ],
        ["refund.created", "A refund was created"],
        ["refund.updated", "A refund changed, typically its status when the refund completes"],
        ["order.created", "An order was created, by a Square product or by your application"],
        [
          "order.updated",
          "An order was updated through UpdateOrder or by a seller in a Square product",
        ],
        ["order.fulfillment.updated", "An order fulfillment was created or updated"],
        [
          "invoice.published",
          "An invoice was published, including one scheduled to be processed later",
        ],
        ["invoice.payment_made", "A payment was made for an invoice"],
        ["invoice.scheduled_charge_failed", "A scheduled automatic payment failed"],
        ["subscription.created", "A customer's subscription (Subscriptions API) was created"],
        ["subscription.updated", "A customer's subscription (Subscriptions API) was updated"],
        ["customer.created", "A customer profile was created, including by merging profiles"],
        [
          "customer.updated",
          "An attribute of a customer profile changed, except the segment_ids field",
        ],
        ["dispute.created", "A dispute was created"],
        [
          "dispute.state.updated",
          "The state of a dispute changed, including the WON or LOST resolution the bank reports",
        ],
        ["payout.sent", "A payout was sent"],
        ["payout.paid", "A payout was completed"],
        ["payout.failed", "A payout failed"],
        ["inventory.count.updated", "The quantity changed for a catalog item variation"],
        ["catalog.version.updated", "The catalog was updated"],
      ],
      source: {
        label: "Square webhook events reference",
        href: "https://developer.squareup.com/docs/webhooks/v2webhook-events-tech-ref",
      },
    },
    moreReferences: [
      {
        heading: "Square webhook retry schedule",
        intro:
          "Square asks for a 2xx response as soon as possible. Any other status, or no answer in 10 seconds, counts as a failed delivery, and Square resends for up to 24 hours after the event with exponential backoff. After 24 hours the notification is discarded.",
        columns: ["Retry", "When Square sends it"],
        rows: [
          ["1", "1 minute after the first attempt"],
          ["2", "2 minutes after retry 1 (3 minutes after the event)"],
          ["3", "4 minutes after retry 2 (7 minutes after the event)"],
          ["4", "8 minutes after retry 3 (15 minutes after the event)"],
          ["5", "16 minutes after retry 4 (31 minutes after the event)"],
          ["6", "32 minutes after retry 5 (63 minutes after the event)"],
          ["7", "60 minutes after retry 6 (2 hours after the event)"],
          ["8", "2 hours after retry 7 (4 hours after the event)"],
          ["9", "4 hours after retry 8 (8 hours after the event)"],
          ["10", "8 hours after retry 9 (16 hours after the event)"],
          ["11", "8 hours after retry 10 (24 hours after the event)"],
        ],
        source: {
          label: "Square webhooks overview",
          href: "https://developer.squareup.com/docs/webhooks/overview",
        },
      },
      {
        heading: "Headers on a Square webhook",
        intro:
          "Every notification carries the first three headers. The two retry headers appear only once a delivery has failed, which makes them the quickest way to tell a retry from a first attempt.",
        columns: ["Header", "What it holds"],
        codeColumn: 0,
        rows: [
          [
            "x-square-hmacsha256-signature",
            "The HMAC-SHA256 signature used to check that the notification came from Square",
          ],
          ["square-environment", "The environment that generated the event: Production or Sandbox"],
          [
            "square-initial-delivery-timestamp",
            "The time of the first delivery attempt, as an RFC 3339 timestamp",
          ],
          [
            "square-retry-number",
            "How many times Square has resent the notification, counting this retry and not the original",
          ],
          [
            "square-retry-reason",
            "Why the last delivery failed: http_timeout (no answer in 10 seconds), http_error (a non-2xx status), ssl_error or other_error",
          ],
        ],
        source: {
          label: "Square: Subscribe to event notifications",
          href: "https://developer.squareup.com/docs/webhooks/step2subscribe",
        },
      },
      {
        heading: "Square sandbox test cards",
        intro:
          "Enter these in a Web Payments SDK or In-App Payments SDK card form in the Sandbox, with any future expiry month and year. Payments in USD, CAD or GBP need a valid postal code. The Sandbox does not accept real cards.",
        columns: ["Card", "Number"],
        codeColumn: 1,
        rows: [
          ["Visa (CVV 111)", "4111 1111 1111 1111"],
          ["Mastercard (CVV 111)", "5105 1051 0510 5100"],
          ["Discover (CVV 111)", "6011 0000 0000 0004"],
          ["Diners Club (CVV 111)", "3000 000000 0004"],
          ["JCB (CVV 111)", "3569 9900 1009 5841"],
          ["American Express (CVV 1111)", "3400 000000 00009"],
          ["China UnionPay (CVV 123)", "6222 9888 1234 0000"],
          ["Square Gift Card", "7783 3200 0000 0000"],
        ],
        source: {
          label: "Square Sandbox payments",
          href: "https://developer.squareup.com/docs/devtools/sandbox/payments",
        },
      },
      {
        heading: "Square sandbox card values that fail a payment",
        intro:
          "Enter one of these in the card form and the payment token it returns fails at CreatePayment with that error.",
        columns: ["Card form value", "Error"],
        rows: [
          ["CVV 911", "Card CVV incorrect"],
          ["Postal code 99999", "Card postal code incorrect"],
          ["Expiration date 01/40", "Card expiration date incorrect"],
          ["Card number 4000000000000002", "Card declined"],
          ["Card number 4000000000000010", "Card on file auth declined"],
        ],
        source: {
          label: "Square Sandbox payments",
          href: "https://developer.squareup.com/docs/devtools/sandbox/payments",
        },
      },
      {
        heading: "Square sandbox payment tokens (source_id values)",
        intro:
          "These skip the card form: send one as the source_id of a CreatePayment request in the Sandbox. The cnon: values stand for a card payment token, the ccof: values for a card on file.",
        columns: ["source_id", "Result"],
        codeColumn: 0,
        rows: [
          ["cnon:card-nonce-ok", "A successful credit or debit card payment"],
          ["cnon:card-nonce-declined", "Card declined"],
          ["cnon:card-nonce-rejected-cvv", "Bad CVV"],
          ["cnon:card-nonce-rejected-postalcode", "Bad postal code"],
          ["cnon:card-nonce-rejected-expiration", "Bad expiration date"],
          ["cnon:card-nonce-already-used", "Card payment token already used"],
          ["ccof:customer-card-id-ok", "A successful card-on-file payment"],
          ["ccof:customer-card-id-declined", "Card declined, for a card on file"],
        ],
        source: {
          label: "Square Sandbox payments",
          href: "https://developer.squareup.com/docs/devtools/sandbox/payments",
        },
      },
    ],
    faq: [
      {
        question: "Why does Square x-square-hmacsha256-signature verification fail?",
        answer:
          "Unlike providers that sign only the body, Square signs the notification URL together with the raw body: base64(HMAC-SHA256(notificationUrl + rawBody, signatureKey)). Pass the exact URL saved on the subscription, which a proxy, a different host name or a trailing slash can change, and the body as raw bytes. Square's troubleshooting page names one more cause: two subscriptions sending to the same listener, each with a signature key of its own, so a notification is checked against the wrong key. Square's SDKs ship a WebhooksHelper that takes the body, the header, the key and the URL.",
      },
      {
        question: "How do I test Square webhooks on localhost?",
        answer:
          "Create a free webhooks.cc endpoint. In the Square Developer Console, open your application, set the environment toggle at the top of the page to Sandbox, and add the endpoint's URL as the notification URL of a subscription (Webhooks, Subscriptions, Add subscription). Then cause an event: call an API from API Explorer, for example CreatePayment in the Sandbox with the source_id cnon:card-nonce-ok, or call TestWebhookSubscription (POST /v2/webhooks/subscriptions/{subscription_id}/test) with an event type the subscription lists; the Webhook Subscriptions API takes the application's own access token from the Credentials page (the Sandbox access token for a sandbox subscription), not an OAuth token. To reach code on your machine, run whk tunnel <port> --endpoint <slug>: each delivery is forwarded to localhost and kept on the endpoint. The signature is bound to the notification URL, so verify against the endpoint's URL, not your localhost address.",
      },
      {
        question: "What is the Square webhook retry schedule?",
        answer:
          "When a notification is not answered with a 2xx in time, Square resends it up to 11 times over 24 hours: 1, 2, 4, 8, 16 and 32 minutes after the previous attempt, then 60 minutes, 2 hours, 4 hours, 8 hours and 8 hours. After 24 hours the notification is discarded. Retries carry the square-retry-number and square-retry-reason headers, and the Events API can return events from the last 28 days, but only those that occurred after you turned it on with EnableEvents (it is off by default).",
      },
      {
        question: "Why do I get the same Square webhook twice?",
        answer:
          "Square says webhooks can be sent more than once, and a notification that is not acknowledged in time is sent again. Every notification body carries an event_id that identifies the event: store the ones you have processed and skip repeats. Square also gives no guarantee about delivery order, so do not rely on payment.created arriving before payment.updated.",
      },
      {
        question: "What card numbers work in the Square sandbox?",
        answer:
          "4111 1111 1111 1111 (Visa), 5105 1051 0510 5100 (Mastercard) and 6011 0000 0000 0004 (Discover) succeed with CVV 111, and 3400 000000 00009 (American Express) with CVV 1111. Use any future expiry date. To force an error, enter CVV 911, postal code 99999 or expiry 01/40, or use card number 4000000000000002 for a decline. Without a card form, send cnon:card-nonce-ok as the source_id of CreatePayment.",
      },
      {
        question: "Does Square disable a webhook subscription that keeps failing?",
        answer:
          "Yes. If the notification URL does not return a single 2xx response within three weeks, Square sends a warning email after the first week, another after the second and a final one after the third, and then disables the subscription. The webhook logs in the Developer Console, kept for a rolling 28 days and with a Sandbox and Production toggle, show the status code your endpoint returned for each delivery.",
      },
    ],
  },
  cal: {
    title: "Cal.com Webhooks: x-cal-signature-256, Triggers & Tester",
    description:
      "Capture Cal.com booking webhooks (BOOKING_CREATED, BOOKING_RESCHEDULED, BOOKING_CANCELLED), verify the x-cal-signature-256 HMAC-SHA256 header, and test locally.",
    reference: {
      heading: "Cal.com webhook trigger events",
      intro:
        "Cal.com webhooks send triggerEvent, createdAt, and payload with booking details, attendee emails, and custom responses. The x-cal-webhook-version header names the payload version, such as 2021-10-20.",
      columns: ["triggerEvent", "When it fires"],
      codeColumn: 0,
      rows: [
        ["BOOKING_CREATED", "An attendee schedules a new booking"],
        ["BOOKING_RESCHEDULED", "An existing booking is moved to a new time"],
        ["BOOKING_CANCELLED", "A booking is cancelled by attendee or host"],
        ["BOOKING_REJECTED", "A host rejects a booking request that required confirmation"],
        ["MEETING_ENDED", "A scheduled meeting's end time is reached"],
        ["RECORDING_READY", "A Cal Video recording is ready for download"],
      ],
      source: {
        label: "Cal.com webhooks guide",
        href: "https://cal.com/help/webhooks",
      },
    },
    faq: [
      {
        question: "How do I verify Cal.com's x-cal-signature-256 header?",
        answer:
          "When you set a Secret on a Cal.com webhook, Cal.com computes a hex-encoded HMAC-SHA256 digest of the raw request body using that secret and sends it in the x-cal-signature-256 header. Recompute HMAC-SHA256(rawBody, secret) in hex and compare with timingSafeEqual.",
      },
    ],
  },
  "coinbase-commerce": {
    title: "Coinbase Commerce Webhooks: x-cc-webhook-signature & Events",
    description:
      "Verify Coinbase Commerce x-cc-webhook-signature (HMAC-SHA256), inspect charge:created, charge:pending, and charge:confirmed payloads, and test on a free URL.",
    reference: {
      heading: "Coinbase Commerce webhook events",
      intro:
        "Coinbase Commerce wraps each Charge API notification in an event object with id, type, api_version, created_at, and data holding the charge resource.",
      columns: ["Event type", "When it fires"],
      codeColumn: 0,
      rows: [
        ["charge:created", "A new crypto checkout charge is created"],
        ["charge:pending", "A transaction is detected on-chain but not yet confirmed"],
        ["charge:confirmed", "On-chain payment reached the required block confirmations"],
        ["charge:failed", "Charge expired or payment failed to complete"],
        ["charge:delayed", "Payment was received after the charge expiration window"],
        ["charge:resolved", "An underpaid, overpaid, or delayed charge was resolved"],
      ],
      source: {
        // Coinbase took the Commerce docs down when it moved merchants to
        // Checkouts; its migration FAQ is the page that still says how Commerce
        // webhooks behave.
        label: "Coinbase: Commerce to Checkouts migration FAQ",
        href: "https://docs.cdp.coinbase.com/coinbase-business/checkout-apis/migrate-from-commerce/faq",
      },
    },
    faq: [
      {
        question: "How do I verify the x-cc-webhook-signature header?",
        answer:
          "Use the shared secret of your existing Commerce webhook subscription. Compute a lowercase hex HMAC-SHA256 digest over the raw request body using that shared secret and compare it in constant time with the x-cc-webhook-signature header.",
      },
      {
        question: "Is Coinbase Commerce still supported?",
        answer:
          "Coinbase recommends moving from the Commerce Charge API to Coinbase Business Checkouts, and existing Charge API webhooks keep working. Checkouts webhooks are new subscriptions with checkout.* event types (checkout.payment.success is the signal to fulfil). Checkouts webhooks are signed differently, in an X-Webhook-Signature header that covers a timestamp and chosen headers as well as the body, so the Coinbase Commerce check on webhooks.cc does not apply to them; capture them to inspect the payloads.",
      },
      {
        question: "Should I fulfill orders on charge:pending or charge:confirmed?",
        answer:
          "Always wait for charge:confirmed before fulfilling an order or granting access. charge:pending only means a transaction was broadcast; it has not yet finalized on-chain.",
      },
    ],
  },
  adyen: {
    title: "Adyen Webhooks: HMAC Check, Test Cards & Retries",
    h1: "Adyen webhooks: HMAC verification, event codes, test cards and retries",
    signatureNote:
      "Adyen's standard webhooks carry no signature header: the HMAC is in each item's additionalData.hmacSignature, inside the notification body. Its rarer non-standard webhooks, such as the recurring tokens life cycle events, sign the raw body instead and send the Base64 HMAC-SHA256 in an hmacsignature header, with protocol: HmacSHA256 beside it. webhooks.cc checks both forms with the same hex HMAC key.",
    description:
      "Adyen standard webhook eventCodes, the hmacSignature check with code, test card numbers and the values that force a refusal, and the 30-day retry schedule.",
    reference: {
      heading: "Common Adyen standard webhook eventCodes",
      intro:
        'A standard webhook is a JSON POST with a notificationItems array. Each NotificationRequestItem carries an eventCode, success ("true" or "false"), a pspReference, the amount, eventDate, and additionalData.hmacSignature.',
      columns: ["eventCode", "When Adyen sends it"],
      codeColumn: 0,
      rows: [
        ["AUTHORISATION", "A payment was authorised or refused; read the success field"],
        ["CAPTURE", "A capture request was processed (not sent for automatic captures by default)"],
        ["CAPTURE_FAILED", "The card scheme rejected a capture"],
        ["CANCELLATION", "An authorised payment was cancelled"],
        ["REFUND", "A refund request was processed"],
        ["REFUND_FAILED", "A refund failed"],
        [
          "CANCEL_OR_REFUND",
          "The outcome of a request to cancel or refund a payment; originalReference holds the payment's pspReference",
        ],
        ["NOTIFICATION_OF_CHARGEBACK", "A dispute was opened"],
        ["CHARGEBACK", "The disputed amount was debited from your account"],
        ["REPORT_AVAILABLE", "A report is ready; the reason field holds its download URL"],
        ["OFFER_CLOSED", "An offer expired (off by default; card offers expire after 12 hours)"],
      ],
      source: {
        label: "Adyen webhook types",
        href: "https://docs.adyen.com/development-resources/webhooks/webhook-types",
      },
    },
    moreReferences: [
      {
        heading: "The Adyen HMAC signing string",
        intro:
          "Join these fields of the NotificationRequestItem with a colon, in this order, using an empty string for a field that is empty. Adyen's example: 7914073381342284::TestMerchant:TestPayment-1407325143704:1130:EUR:AUTHORISATION:true.",
        columns: ["Field", "Example"],
        rows: [
          ["pspReference", "7914073381342284"],
          ["originalReference", "(empty)"],
          ["merchantAccountCode", "TestMerchant"],
          ["merchantReference", "TestPayment-1407325143704"],
          ["amount.value", "1130"],
          ["amount.currency", "EUR"],
          ["eventCode", "AUTHORISATION"],
          ["success", "true"],
        ],
        source: {
          label: "Adyen: verify HMAC signatures",
          href: "https://docs.adyen.com/development-resources/webhooks/secure-webhooks/verify-hmac-signatures",
        },
      },
      {
        heading: "Adyen test flows and the webhooks they send",
        intro:
          "Adyen recommends starting each test with a test payment with the amount 100 and then testing every modification your integration uses. Each step below ends with a webhook on your server, so a test endpoint shows the whole sequence.",
        columns: ["Test", "Webhook to expect"],
        codeColumn: 1,
        rows: [
          ["Make a test payment", "AUTHORISATION"],
          ["Capture the payment manually, in full or in part", "CAPTURE"],
          ['Pay by card with holderName "capture failed", then capture it', "CAPTURE_FAILED"],
          [
            "Cancel an authorised payment (one set for delayed automatic or manual capture)",
            "CANCELLATION",
          ],
          ["Refund the payment, in full or in part", "REFUND"],
          ['Pay by card with holderName "refund failed", then refund it', "REFUND_FAILED"],
          ["Reverse the payment", "CANCEL_OR_REFUND"],
        ],
        source: {
          label: "Adyen: testing payments and modifications",
          href: "https://docs.adyen.com/development-resources/testing/payments-and-modifications",
        },
      },
      {
        heading: "Adyen test card numbers",
        intro:
          "A selection of Adyen's test cards for online payments. Use expiry date 03/2030 and security code 737, or 7373 for American Express. They work only on Adyen's test platform, and if you use RevenueProtect a test payment that looks fraudulent can still be blocked. For online Maestro payments 3D Secure is mandatory.",
        columns: ["Card", "Number"],
        codeColumn: 1,
        rows: [
          ["Visa consumer (NL)", "4111 1111 1111 1111"],
          ["Visa credit (US)", "4000 0200 0000 0000"],
          ["Visa debit (US)", "4400 0000 0000 0008"],
          ["Visa corporate (GB)", "4444 3333 2222 1111"],
          ["Mastercard credit (GB)", "5555 5555 5555 4444"],
          ["Mastercard consumer (GB)", "5555 4444 3333 1111"],
          ["Mastercard credit (CA)", "2222 4000 1000 0008"],
          ["Mastercard debit (NL)", "2223 5204 4356 0010"],
          ["American Express (NL)", "3700 0000 0000 002"],
          ["Discover (US)", "6011 6011 6011 6611"],
          ["Diners (US)", "3600 6666 3333 44"],
          ["JCB consumer (US)", "3569 9900 1009 5841"],
          ["Maestro (US)", "6771 7980 2100 0008"],
          ["Cartes Bancaires (FR)", "4360 0000 0100 0005"],
          ["Dankort (DK)", "5019 5555 4444 5555"],
          ["Elo (BR)", "5066 9911 1111 1118"],
        ],
        source: {
          label: "Adyen test card numbers",
          href: "https://docs.adyen.com/development-resources/test-cards-and-credentials/test-card-numbers",
        },
      },
      {
        heading: "Adyen 3D Secure 2 test cards",
        intro:
          'These cards are enrolled in 3D Secure 2: expiry date 03/2030, security code 737 (7373 for American Express, none for Maestro). When a text challenge asks for a password, enter the word "password" in a web or mobile browser integration and "1234" in a native app; a wrong value fails the challenge.',
        columns: ["Card or scenario", "Number"],
        codeColumn: 1,
        rows: [
          ["Visa", "4917 6100 0000 0000"],
          ["Mastercard", "5454 5454 5454 5454"],
          ["American Express", "3714 4963 5398 431"],
          ["Discover", "6011 1111 1111 1117"],
          ["Diners", "3056 9309 0259 04"],
          ["Maestro", "5000 5500 0000 0029"],
          ["Challenge action, Advanced flow (Visa)", "4212 3456 7891 0006"],
          ["Frictionless flow, Advanced flow (Mastercard)", "5201 2815 0512 9736"],
          ["Authentication response with transStatus N (Mastercard)", "5201 2812 6243 5268"],
        ],
        source: {
          label: "Adyen: test 3D Secure 2 authentication",
          href: "https://docs.adyen.com/development-resources/testing/3d-secure-2-authentication",
        },
      },
      {
        heading: "Values that force an Adyen result code in test",
        intro:
          "To get a chosen result from a test /payments request, set paymentMethod.holderName to the value below, or additionalData.RequestedTestAcquirerResponseCode to the number in parentheses. Adyen's example: CARD_EXPIRED, or 6, returns resultCode Refused with refusalReason Expired Card and refusalReasonCode 6. These are the common ones; Adyen's page lists the rest.",
        columns: ["holderName (response code)", "resultCode and refusalReason"],
        codeColumn: 0,
        rows: [
          ["APPROVED (1)", "Authorised"],
          ["DECLINED (2)", "Refused: Refused"],
          ["REFERRAL (3)", "Refused: Referral"],
          ["ERROR (4)", "Error: Acquirer Error"],
          ["BLOCK_CARD (5)", "Refused: Blocked Card"],
          ["CARD_EXPIRED (6)", "Refused: Expired Card"],
          ["INVALID_AMOUNT (7)", "Refused: Invalid Amount"],
          ["INVALID_CARD_NUMBER (8)", "Refused: Invalid Card Number"],
          ["ISSUER_UNAVAILABLE (9)", "Refused: Issuer Unavailable"],
          ["NOT_3D_AUTHENTICATED (11)", "Refused: 3D Not Authenticated"],
          ["NOT_ENOUGH_BALANCE (12)", "Refused: Not enough balance"],
          ["PENDING (13)", "Received"],
          ["FRAUD (20)", "Refused: FRAUD"],
          ["TRANSACTION_NOT_PERMITTED (23)", "Refused: Transaction Not Permitted"],
          ["CVC_DECLINED (24)", "Refused: CVC Declined"],
          ["RESTRICTED_CARD (25)", "Refused: Restricted Card"],
          ["ISSUER_SUSPECTED_FRAUD (31)", "Refused: Issuer Suspected Fraud"],
          ["AUTHENTICATION_REQUIRED (38)", "Refused: Authentication required"],
        ],
        source: {
          label: "Adyen: testing result codes and refusal reasons",
          href: "https://docs.adyen.com/development-resources/testing/result-codes",
        },
      },
    ],
    faq: [
      {
        question: "How do I verify Adyen's hmacSignature?",
        answer:
          "Build the signing string from the NotificationRequestItem (the eight fields above, joined with colons), convert your HMAC key from hexadecimal to binary, compute an HMAC-SHA256 of the string with it, and Base64-encode the result. It must equal additionalData.hmacSignature. Each HMAC key belongs to one webhook endpoint, so generate a new one for your live endpoint. On webhooks.cc, add the HMAC key to the endpoint and every captured delivery is checked.",
      },
      {
        question: "What response does Adyen expect from a webhook endpoint?",
        answer:
          "A successful (2xx) status such as 200 or 202 within 10 seconds, and no redirects. Store the webhook first, answer, then process it. Without that answer Adyen marks the webhook Failing and puts it in a retry queue, together with every later webhook for that endpoint. Before fulfilling an AUTHORISATION, check the HMAC and that success is true.",
      },
      {
        question: "What is the Adyen webhook retry schedule?",
        answer:
          "Adyen retries a few times, then marks the webhook Failing and retries from the queue for up to 30 days, at intervals of 30 seconds, 30 seconds, 1, 2, 5, 10, 15 and 30 minutes, then 1, 2, 4 and 8 hours. When a retry succeeds, the next webhook in the queue goes out. In the Customer Area, under Developers and Webhooks, you can see failing webhooks and retry or ignore their events.",
      },
      {
        question: "How do I send a test Adyen webhook?",
        answer:
          "In the Customer Area, go to Developers, Webhooks, edit the webhook, choose Test configuration and pick an event. Point the webhook at a webhooks.cc endpoint first to see exactly what Adyen sends, headers and body. Adyen also offers HTTP Basic auth on the webhook, set under Security.",
      },
      {
        question: "Why did I get the same Adyen webhook twice?",
        answer:
          "Duplicates carry the same eventCode and pspReference. Use the most recent one, and check eventDate to put events in order. Adyen also notes it sends no webhook when a payment settles successfully.",
      },
      {
        question: "Which test card numbers does Adyen accept?",
        answer:
          "Adyen publishes test cards for many card brands. 4111 1111 1111 1111 (Visa), 5555 5555 5555 4444 (Mastercard) and 3700 0000 0000 002 (American Express) are three of them, with expiry date 03/2030 and security code 737, or 7373 for American Express. They work only on Adyen's test platform. To call /payments from your server before your client side is ready, send the card details with a test_ prefix, for example encryptedCardNumber test_5555555555554444 and encryptedSecurityCode test_737.",
      },
      {
        question: "How do I test a declined payment with Adyen?",
        answer:
          "With a test card, a field of the /payments request picks the outcome. Set paymentMethod.holderName to a value such as DECLINED, CARD_EXPIRED or NOT_ENOUGH_BALANCE, or set additionalData.RequestedTestAcquirerResponseCode to its number (2, 6 or 12), and the /payments response carries resultCode Refused with the matching refusalReason. Payment methods that send you to a simulator to pick the result ignore the holder name. An AUTHORISATION webhook reports the outcome of a payment request in its success field, so a test endpoint shows you what a refusal looks like on your server.",
      },
      {
        question: "How do I trigger CAPTURE_FAILED and REFUND_FAILED webhooks in test?",
        answer:
          'Make a card payment with holderName set to "capture failed", wait for its AUTHORISATION webhook, then capture it, automatically or by hand: Adyen sends CAPTURE_FAILED. For a failed refund, set holderName to "refund failed" and then refund the payment from the Customer Area or with an API request: Adyen sends REFUND_FAILED. Adyen says either simulation can take up to 24 hours to finish, so use an endpoint on a free account: a guest endpoint expires after 12 hours.',
      },
      {
        question: "How do I test 3D Secure 2 with Adyen?",
        answer:
          'Pay with one of Adyen\'s 3D Secure 2 test cards, such as 4917 6100 0000 0000 (Visa) or 5454 5454 5454 5454 (Mastercard). At a text challenge enter the word "password" in a browser integration, or "1234" in a native app; a wrong value fails the authentication. If Dynamic 3D Secure is set to Prefer Not, set the default rule to Always, send authenticationData.attemptAuthentication, or use an amount that triggers authentication. The AUTHORISATION webhook\'s success field tells you how the payment ended.',
      },
    ],
    verifySnippet: {
      intro:
        "In a Node.js handler, check every NotificationRequestItem of the body before acting on it. This follows Adyen's documented steps; its server libraries ship a validator that does the same:",
      code: ADYEN_VERIFY,
      source: {
        label: "Adyen: verify HMAC signatures",
        href: "https://docs.adyen.com/development-resources/webhooks/secure-webhooks/verify-hmac-signatures",
      },
    },
  },
  bigcommerce: {
    title: "BigCommerce Webhooks: Scopes, Payloads, Retries & Setup",
    h1: "BigCommerce webhooks: scopes, payloads, retries and setup",
    description:
      "BigCommerce webhook scopes such as store/order/created, the light payload and its hash, retries and Standard Webhooks signatures, with a free capture URL.",
    reference: {
      heading: "Common BigCommerce webhook scopes",
      intro:
        "Every BigCommerce callback is a light JSON payload with scope, store_id, data, hash, created_at and producer. The data object holds little more than the id of what changed, so your handler fetches the full resource from the API.",
      columns: ["Scope", "When BigCommerce sends it"],
      codeColumn: 0,
      rows: [
        [
          "store/order/created",
          "A new order is created, including incomplete ones such as failed payments",
        ],
        ["store/order/updated", "An existing order changes"],
        ["store/order/statusUpdated", "An order's status changes"],
        ["store/order/archived", "An order is archived"],
        ["store/product/created", "A product is created"],
        ["store/product/updated", "A product is edited"],
        ["store/product/deleted", "A product is deleted"],
        ["store/product/inventory/updated", "Inventory levels change for a base product"],
        ["store/cart/created", "A cart is created"],
        ["store/cart/updated", "A cart's line items change"],
        ["store/cart/abandoned", "A cart has had no changes for at least an hour"],
        ["store/customer/created", "A customer is created"],
        ["store/shipment/created", "A shipment is created"],
        [
          "store/order/*",
          "Every order scope (the wildcards listed in the reference also cover product, cart, customer and shipment)",
        ],
      ],
      source: {
        label: "BigCommerce webhook events",
        href: "https://docs.bigcommerce.com/docs/integrations/webhooks/event-reference",
      },
    },
    faq: [
      {
        question: "How do I create a BigCommerce webhook?",
        answer:
          "Through the REST API: POST to https://api.bigcommerce.com/stores/{store_hash}/v3/hooks with your X-Auth-Token and a JSON body holding scope (such as store/order/created) and destination, the HTTPS URL to call. is_active and headers are optional. The destination must answer with a 2xx response and be served on port 443; custom ports are not supported. An API account's default scope is enough to create and manage webhooks.",
      },
      {
        question: "How do I test BigCommerce webhooks?",
        answer:
          "Create a free webhooks.cc endpoint and use its URL as the destination when you create the hook, then make the change the scope watches, such as placing an order on the store. Each callback appears on the endpoint with its headers and payload, so you can see the scope, the hash and the ids in data before writing a handler. To try your own handler, run whk tunnel <port> --endpoint <slug> with that endpoint's slug, and every callback is also forwarded to localhost.",
      },
      {
        question: "How do I verify a BigCommerce webhook?",
        answer:
          "BigCommerce documents signature checks with the Standard Webhooks libraries, which read the webhook-id, webhook-timestamp and webhook-signature headers. Verify with your app's client secret, base64-encoded first as BigCommerce's samples do; the timestamp guards against replays. You can also pass a headers object when creating the hook, and BigCommerce sends those headers with every callback, for example as a shared secret your handler checks.",
      },
      {
        question: "What is the BigCommerce webhook retry schedule?",
        answer:
          "A 2xx response counts as success; no response or a timeout counts as a failure. Failed callbacks are retried after 60, 180, 300, 600, 900, 1800, 3600, 7200, 21600, 50400 and 86400 seconds. After the last retry, 48 hours after the first attempt, the hook is deactivated and an email goes to the address registered for the app; set is_active back to true to turn it on again. Separately, once at least 100 callbacks go out within two minutes, a destination domain whose success rate falls below 90% is blocklisted for that app for three minutes, and a hook with no activity for 90 days is deactivated.",
      },
      {
        question: "Why does the BigCommerce payload only contain an id?",
        answer:
          "BigCommerce sends a light payload by design. For store/order/statusUpdated, for example, data holds the order id, and you call the Get an order endpoint for the full order. Because retries can deliver an event more than once, make the handler idempotent; the payload's hash, a SHA-1 of the JSON payload data, can be used to skip events you have already handled.",
      },
    ],
  },
  chargebee: {
    title: "Chargebee Test Cards, Webhook Events & Local Testing",
    h1: "Chargebee test cards and webhooks: events and local testing",
    description:
      "Chargebee Test Gateway card numbers, 3D Secure test amounts, webhook event types, retries and basic auth, and a free endpoint for your test site.",
    reference: {
      heading: "Common Chargebee webhook events",
      intro:
        "Every Chargebee webhook is an event object with id, occurred_at, source, api_version, event_type, and a content object holding the resources it is about (the subscription, customer, invoice or transaction). These are the events most billing integrations subscribe to.",
      columns: ["event_type", "When Chargebee sends it"],
      codeColumn: 0,
      rows: [
        ["subscription_created", "A new subscription is created"],
        ["subscription_activated", "A subscription moves from trial to active"],
        ["subscription_renewed", "A subscription renews from its current term"],
        ["subscription_renewal_reminder", "3 days before each subscription renews"],
        ["subscription_changed", "A subscription's recurring items change"],
        [
          "subscription_cancellation_scheduled",
          "A subscription is set to cancel at the end of its term",
        ],
        ["subscription_cancelled", "A subscription is cancelled"],
        ["subscription_reactivated", "A cancelled subscription becomes active or in trial again"],
        ["customer_created", "A customer is created"],
        ["customer_changed", "A customer's details or payment method role change"],
        ["invoice_generated", "An invoice is created (except one created as pending)"],
        ["invoice_updated", "A finalized invoice changes, for example voided or paid"],
        ["payment_succeeded", "A payment is collected"],
        ["payment_failed", "A payment collection fails"],
        ["payment_refunded", "A payment is refunded"],
      ],
      source: {
        label: "Chargebee event types",
        href: "https://apidocs.chargebee.com/docs/api/events/event-types",
      },
    },
    moreReferences: [
      {
        heading: "Chargebee test card numbers",
        intro:
          "The Chargebee Test Gateway is set up by default on your test site and works there only. Use any valid future expiry date and any 3 or 4 digit CVV.",
        columns: ["Card", "Number"],
        codeColumn: 1,
        rows: [
          ["Visa (succeeds, 3DS not enrolled)", "4111 1111 1111 1111"],
          ["Mastercard (succeeds)", "5555 5555 5555 4444"],
          ["American Express (succeeds)", "3782 822463 10005"],
          ["Discover (succeeds)", "6011 1111 1111 1117"],
          ["JCB (succeeds)", "3530 1113 3330 0000"],
          ["Diners Club (succeeds)", "3852 0000 0232 37"],
          ["Insufficient funds (charge declined)", "4005 5192 0000 0004"],
          ["Verification failure (card not stored)", "4119 8627 6033 8320"],
        ],
        source: {
          label: "Chargebee Test Gateway docs",
          href: "https://www.chargebee.com/docs/payments/2.0/payment-gateways-and-configuration/chargebee-test-gateway",
        },
      },
      {
        heading: "Chargebee 3D Secure test amounts",
        intro:
          "With the card 4556 7610 2998 3886, the amount (in cents) picks the 3D Secure flow the Test Gateway runs.",
        columns: ["Amount", "3D Secure flow"],
        codeColumn: 0,
        rows: [
          ["3001", "3D Secure 2 full frictionless flow (immediate transaction)"],
          ["3002", "Fallback from 3D Secure 2 to 3D Secure 1"],
          ["3003", "Device fingerprint flow with direct authorization"],
          ["3004", "Device fingerprint flow to a challenge"],
          ["3103", "Device fingerprint flow with a forced failure"],
          ["3104", "Challenge flow with a forced failure"],
        ],
        source: {
          label: "Chargebee Test Gateway docs",
          href: "https://www.chargebee.com/docs/payments/2.0/payment-gateways-and-configuration/chargebee-test-gateway",
        },
      },
    ],
    faq: [
      {
        question: "How do I test Chargebee webhooks locally?",
        answer:
          "Create a free webhooks.cc endpoint and add its URL as a webhook on your Chargebee test site (Settings, Configure Chargebee, API Keys and Webhooks, Webhooks tab). Click Test Webhook on the webhook's card and pick an event, or make a test purchase with a Test Gateway card, and the delivery appears on the endpoint with its headers and body. To reach code on your machine, run whk tunnel <port> --endpoint <slug> with that endpoint's slug, and every delivery is forwarded to localhost as well as kept on the endpoint.",
      },
      {
        question: "Does Chargebee sign its webhooks?",
        answer:
          "No. Chargebee does not sign webhook payloads. It recommends protecting the webhook URL with HTTP Basic authentication (turn on Protect webhook URL with basic authentication and set a username and password) and HTTPS, and confirming an event by fetching it again with the Retrieve an Event API call. Chargebee also publishes the IP addresses it sends webhooks from, per region, in its webhooks API docs.",
      },
      {
        question: "What is the Chargebee webhook retry schedule?",
        answer:
          "Anything other than a 2xx response, or a timeout, counts as a failure. Chargebee then retries up to 7 times: 2 minutes after the failure, then 6 minutes, 30 minutes, 1 hour, 5 hours, 1 day and 2 days after each previous attempt, about 3 days and 7 hours in all. You can also resend an event by hand from Logs, Events in the Chargebee app.",
      },
      {
        question: "How long does Chargebee wait for my webhook endpoint?",
        answer:
          "On a test site Chargebee allows 10 seconds to connect, 10 seconds to read and 20 seconds for the whole call; on a live site 20, 20 and 60 seconds. A call that runs past them is a timeout, which counts as a failure and is retried. Chargebee recommends Basic auth and HTTPS on the URL, and calls a key in the URL a less secure alternative.",
      },
      {
        question: "Why do I get a Chargebee webhook twice or out of order?",
        answer:
          "Retries mean the same event can arrive more than once, and Chargebee says webhooks can arrive out of order. Store the event id you have processed (for at least 3 days and 7 hours, the retry window) and skip repeats, and compare the resource_version of the resource in the payload with the one you stored, processing the event only when it is newer.",
      },
      {
        question: "How many webhooks can a Chargebee site have?",
        answer:
          "Up to five. Chargebee calls them one after another for every event. Each Chargebee account has a test site and a live site, so set up the webhook you test with on the test site, where the Test Gateway cards work.",
      },
    ],
    verifySnippet: {
      intro:
        "Chargebee signs nothing, so check the Basic auth credentials in constant time and fetch the event again through the Events API (Basic auth with your API key as the username):",
      code: CHARGEBEE_VERIFY,
      source: {
        label: "Chargebee Events API",
        href: "https://apidocs.chargebee.com/docs/api/events",
      },
    },
  },
  "checkout-com": {
    title: "Checkout.com Webhooks: Events, Retries & Test Cards",
    h1: "Checkout.com webhooks: events, signature, retries and test cards",
    description:
      "Checkout.com webhook event types, the Cko-Signature check, the 10-second limit and eight-retry schedule, sandbox test cards, and a free capture URL.",
    reference: {
      heading: "Checkout.com webhook event types",
      intro:
        "A Checkout.com webhook is a JSON POST: the documented payment_approved example carries the event's id (evt_...), type, version and created_on, a data object holding the payment, and _links. A webhook configuration in the Dashboard, or a workflow made through the API, subscribes to the types it needs. These are the main payment, card verification and dispute types; the docs list the rest, plus types for authentication, balances, issuing and other products.",
      columns: ["Event type", "When Checkout.com sends it"],
      codeColumn: 0,
      rows: [
        ["payment_approved", "A payment authorization is approved"],
        [
          "payment_declined",
          "An authorization request times out or is rejected, for example for insufficient funds, a blocked card or a Do Not Honor instruction",
        ],
        [
          "payment_pending",
          "An asynchronous payment request is initiated, such as one waiting for the customer to complete a redirect",
        ],
        ["payment_captured", "A capture is successful"],
        ["payment_capture_declined", "A capture is declined"],
        ["payment_voided", "A void is successful"],
        [
          "payment_void_declined",
          "The card scheme rejects a void request after authorization but before capture",
        ],
        ["payment_refunded", "A refund is successful"],
        ["payment_refund_declined", "A refund is declined"],
        ["payment_refund_pending", "A refund request is initiated"],
        [
          "payment_expired",
          "An alternative payment method payment expires (not a 3DS payment expiry)",
        ],
        [
          "payment_canceled",
          "The customer cancels the payment on the provider's side in some alternative payment method flows",
        ],
        ["card_verified", "A card verification is successful"],
        ["card_verification_declined", "A card verification is declined"],
        ["dispute_received", "Checkout.com receives a dispute notification from the card scheme"],
        ["dispute_evidence_required", "A dispute arrives that you need to provide evidence for"],
        [
          "dispute_resolved",
          "A dispute notification arrives but needs nothing from you, because you already refunded the customer",
        ],
        ["dispute_won", "The issuer accepts your evidence and you win the dispute"],
        ["dispute_lost", "The issuer rejects your evidence and you lose the dispute"],
        ["dispute_canceled", "The issuer cancels the dispute"],
        ["dispute_expired", "The time limit to act on a dispute runs out"],
      ],
      source: {
        label: "Checkout.com webhook event types",
        href: "https://www.checkout.com/docs/developer-resources/event-notifications/event-types",
      },
    },
    moreReferences: [
      {
        heading: "Checkout.com webhook retries and resends",
        intro:
          "Checkout.com guarantees to send each webhook at least once and says the order may vary, so a handler has to cope with repeats and with events out of sequence.",
        columns: ["Detail", "What Checkout.com documents"],
        rows: [
          [
            "Time limit",
            "Your server must acknowledge every webhook within 10 seconds; after that the webhook times out and fails",
          ],
          [
            "Automatic retries",
            "Up to eight, each timed from the previous attempt: 5 minutes, 10 minutes, 15 minutes, 30 minutes, 1 hour, 4 hours, 12 hours and 12 hours",
          ],
          [
            "When retries stop",
            "A successful attempt cancels the retries that remain; if every attempt fails, the webhook is canceled",
          ],
          [
            "Resend in the Dashboard",
            "Developers, the Webhooks tab, then a configuration. Its Webhooks tab lists what was sent in the previous two weeks by default: open a failed webhook for Retry now, or use Retry selected, Retry all or Retry by date",
          ],
          [
            "Resend through the API",
            "POST /workflows/events/{eventId}/reflow answers 202; other reflow endpoints resend several events, or every event of one subject",
          ],
          [
            "Resend limits",
            "Only events from the last 90 days can be resent, and a manual resend may cause a duplicate while an automatic retry is still scheduled",
          ],
        ],
        source: {
          label: "Checkout.com: Receive webhooks",
          href: "https://www.checkout.com/docs/developer-resources/event-notifications/receive-webhooks",
        },
      },
      {
        heading: "Checkout.com test cards that are approved",
        intro:
          "Use these in the sandbox with any future expiry date, as MM/YY or MM/YYYY, and any valid CVV: three digits for Visa and Mastercard, four for American Express. Each returns response code 10000, Approved. Two exceptions: 4242424242424242 at an amount of 101 returns 20051, Insufficient funds, and the JCB card (CVV 100) returns 20150 when the request sets 3ds.enabled to true. Never use real card details in the sandbox.",
        columns: ["Card", "Number"],
        codeColumn: 1,
        rows: [
          ["Visa credit (GB)", "4242424242424242"],
          ["Visa credit (US)", "4000020000000000"],
          ["Visa debit", "4659105569051157"],
          ["Mastercard credit", "5436031030606378"],
          ["Mastercard debit", "5305484748800098"],
          ["American Express", "345678901234564"],
          ["Discover", "6011111111111117"],
          ["Diners", "36160940933914"],
          ["JCB (EEA and UK only)", "3530111333300000"],
          ["Cartes Bancaires debit", "4010061700000021"],
        ],
        source: {
          label: "Checkout.com test cards",
          href: "https://www.checkout.com/docs/developer-resources/testing/test-cards",
        },
      },
      {
        heading: "Checkout.com test cards for declines and 3D Secure",
        intro:
          "Each of these card numbers returns a fixed outcome in the sandbox. The decline cards return the response code shown. The 3D Secure cards run their authentication flow when the payment requests 3D Secure, and when a challenge sends you to the 3DS simulator page, the password is Checkout1!.",
        columns: ["Outcome", "Number"],
        codeColumn: 1,
        rows: [
          ["20005 Declined, do not honour (Visa)", "4539467987109256"],
          ["20005 Declined, do not honour (Mastercard)", "5585076576791786"],
          ["20005 Declined, do not honour (American Express)", "341829238058580"],
          ["20051 Insufficient funds (Visa)", "4544249167673670"],
          ["20051 Insufficient funds (Mastercard)", "5437821135399682"],
          ["20014 Invalid card number (Visa)", "4485381577182090"],
          ["20059 Suspected fraud (Visa)", "4897453568485113"],
          ["20062 Restricted card (Visa)", "4818924250131070"],
          ["30041 Lost card, pick up (Visa)", "4941202060999329"],
          ["30043 Stolen card, pick up (Visa)", "4539253655711767"],
          ["20154 3DS authentication required (Visa)", "4500622868341387"],
          ["3DS2 frictionless, authentication successful (Visa)", "4485040371536584"],
          ["3DS2 frictionless, authentication successful (Mastercard)", "5588686116426417"],
          ["3DS2 frictionless, not authenticated (Visa)", "4539628347117863"],
          ["3DS2 challenge, authentication successful (Mastercard)", "5385308360135181"],
          ["3DS2 challenge, authentication successful (American Express)", "372688581899681"],
          ["3DS2 challenge, not authenticated (Visa)", "4243754271700719"],
          [
            "20150 Card not 3D Secure enabled, when the request sets 3ds.enabled to true (Visa, CVV 257)",
            "4532432452900131",
          ],
        ],
        source: {
          label: "Checkout.com test cards",
          href: "https://www.checkout.com/docs/developer-resources/testing/test-cards",
        },
      },
    ],
    faq: [
      {
        question: "How do I send a test webhook from the Checkout.com sandbox?",
        answer:
          "Create a free webhooks.cc endpoint and enter its URL as the Endpoint URL of a webhook configuration (Dashboard, Developers, the Webhooks tab, Create configuration), or as the URL of a webhook action in a workflow made with POST /workflows on your sandbox API host. Then request a sandbox payment with a test card, or call POST /workflows/{workflowId}/test with the event types you want: Checkout.com sends those with an isTest flag. Each one shows up on the endpoint with its headers and body. To reach code on your machine, run whk tunnel <port> --endpoint <slug>: every webhook is forwarded to localhost and kept on the endpoint.",
      },
      {
        question: "How do I verify Checkout.com's Cko-Signature header?",
        answer:
          "Checkout.com computes an HMAC-SHA256 of the webhook payload, keyed with the signature key of the webhook configuration (or of the workflow's webhook action), and sends it hex-encoded in the Cko-Signature header. Compute the same HMAC over the raw request body and compare the two in constant time. Use the raw bytes: Checkout.com warns that a payload parsed and serialized again can change the precision of some values, which changes the signature. A configuration can also send a key in the Authorization header of every webhook, generated in the Dashboard or set by you through the API.",
      },
      {
        question: "What is the Checkout.com webhook retry schedule?",
        answer:
          "Your server has 10 seconds to acknowledge a webhook. When it does not, or the delivery fails, Checkout.com resends up to eight times, each interval counted from the previous attempt: 5, 10, 15 and 30 minutes, then 1 hour, 4 hours, 12 hours and 12 hours. That puts the last retry about 30 hours after the first attempt. A success cancels the rest, and if every attempt fails the webhook is canceled; you can still resend it from the Dashboard or with the reflow endpoints for 90 days.",
      },
      {
        question: "Which card numbers work in the Checkout.com sandbox?",
        answer:
          "4242424242424242 (Visa), 5436031030606378 (Mastercard) and 345678901234564 (American Express) are approved with response code 10000; the Visa number is declined with 20051 at an amount of 101. Use any future expiry date and any valid CVV, three digits for Visa and Mastercard and four for American Express. Never use real card details in the sandbox. It stores a test payment for 30 days, so finish a test payment flow within that time.",
      },
      {
        question: "How do I test a declined payment with Checkout.com?",
        answer:
          "Pick the card for the response code you want: 4539467987109256 is declined with 20005 (do not honour) and 4544249167673670 with 20051 (insufficient funds). Two Mastercard numbers, 5333170000000008 and 5318773000000008, depend on the amount instead: 100.00 or less is approved, and anything above is declined with 20051. The Visa 4242424242424242 is declined with 20051 at an amount of 101. A rejected authorization is what the payment_declined event reports, so these cards are how you see that webhook on demand.",
      },
      {
        question: "How do I test Checkout.com dispute webhooks?",
        answer:
          "Request a sandbox payment that matches one of Checkout.com's dispute test scenarios, which are set by the payment amount and a card expiry date of 01/2099. For example, a Visa payment with 4242424242424242 and an amount of 1040 through the API in GBP (10.4 in the Dashboard) creates a dispute in status evidence_required. Checkout.com authorizes and captures the payment within five minutes and then creates the test dispute; without a scenario none is created. Add the dispute event types to the webhook configuration first: Checkout.com's dispute lifecycle page pairs the evidence_required status with the dispute_evidence_required webhook, though its testing page does not say which webhooks a test dispute sends.",
      },
      {
        question: "Why did the same Checkout.com webhook arrive twice, or out of order?",
        answer:
          "Checkout.com guarantees at least one delivery, not exactly one, and says the order in which webhooks are sent may vary. A manual resend can also duplicate a retry that was still scheduled. Skip an event whose id you have already processed, and read where a payment stands from the payment itself rather than from the order its events arrived in.",
      },
    ],
    verifySnippet: {
      intro:
        "In a Node.js handler, compute the HMAC over the raw body and compare it with the Cko-Signature header in constant time:",
      code: CHECKOUT_COM_VERIFY,
      source: {
        label: "Checkout.com: configure your webhook server",
        href: "https://www.checkout.com/docs/developer-resources/event-notifications/receive-webhooks/configure-your-webhook-server",
      },
    },
  },
  mollie: {
    title: "Mollie Test Cards, Failure Amounts & Webhook Testing",
    h1: "Mollie test cards and webhooks: failure amounts and retries",
    description:
      "Mollie test card numbers, the EUR test amounts that set a failureReason, what the webhook POST carries and how it retries, and a free URL to capture it.",
    reference: {
      heading: "Mollie test cards",
      intro:
        "These work in test mode on Mollie Checkout and Mollie Components, with any expiry date and any CVV. The number only changes the card logo shown in the card field: Mollie's docs say a test payment is, for the time being, always processed as Mastercard.",
      columns: ["Brand", "Card number"],
      codeColumn: 1,
      rows: [
        ["Visa", "4543 4740 0224 9996"],
        ["Mastercard", "2223 0000 1047 9399"],
        ["American Express", "3782 822463 10005"],
      ],
      source: {
        label: "Mollie testing docs",
        href: "https://docs.mollie.com/reference/testing",
      },
    },
    moreReferences: [
      {
        heading: "Mollie test amounts for failed card payments",
        intro:
          "Create a test mode card payment for one of these amounts, then set it to failed on the test mode checkout screen, and the payment comes back with that failureReason. For now, Mollie's test mode supports EUR only.",
        columns: ["failureReason", "Amount"],
        codeColumn: 0,
        rows: [
          ["invalid_card_number", "EUR 1001.00"],
          ["invalid_cvv", "EUR 1002.00"],
          ["invalid_card_holder_name", "EUR 1003.00"],
          ["card_expired", "EUR 1004.00"],
          ["invalid_card_type", "EUR 1005.00"],
          ["refused_by_issuer", "EUR 1006.00"],
          ["insufficient_funds", "EUR 1007.00"],
          ["inactive_card", "EUR 1008.00"],
          ["possible_fraud", "EUR 1009.00"],
          ["authentication_failed", "EUR 1010.00"],
          ["card_declined", "EUR 1011.00"],
        ],
        source: {
          label: "Mollie testing docs",
          href: "https://docs.mollie.com/reference/testing",
        },
      },
      {
        heading: "When Mollie calls a payment webhook",
        intro:
          "A classic webhook is the webhookUrl you pass when creating a payment, subscription or payment link (an order takes one too, with triggers of its own). Mollie calls it when the payment changes in one of these ways, in test mode as in live mode.",
        columns: ["Change", "What happened"],
        rows: [
          ["Status paid", "The customer completed the payment"],
          ["Status authorized", "The payment was authorized and can be captured"],
          ["Status expired", "The payment expired"],
          ["Status failed", "The payment failed"],
          ["Status canceled", "The payment was canceled"],
          ["A refund", "A refund on the payment reached processing, refunded or failed"],
          ["A chargeback", "A chargeback was received on the payment"],
        ],
        source: {
          label: "Mollie webhooks reference",
          href: "https://docs.mollie.com/reference/webhooks",
        },
      },
    ],
    faq: [
      {
        question: "How do I test Mollie webhooks?",
        answer:
          "Create a free webhooks.cc endpoint and pass its URL as webhookUrl when you create a payment with your Test API key. Open the payment's checkout URL, which in test mode is a screen where you pick the status the payment should end in, and Mollie calls the endpoint as it would for a live payment. Mollie does not accept a localhost webhook URL, so to reach code on your machine run whk tunnel <port> --endpoint <slug> with that endpoint's slug: every call is forwarded to localhost and kept on the endpoint.",
      },
      {
        question: "What does a Mollie webhook contain?",
        answer:
          "A classic Mollie webhook is a form-encoded POST with a single parameter, id, such as id=tr_5B8cwPMGnU6qLbRvo7qEZo. It carries no status on purpose: your handler fetches the payment through the API with that id and acts on the status it reads there, so a forged call can never mark an order as paid. Mollie recommends answering 200 OK even when the id is unknown to you, so the response tells an outsider nothing.",
      },
      {
        question: "What is the Mollie webhook retry schedule?",
        answer:
          "Mollie expects a 200 OK within 15 seconds; a slower answer counts as failed even if it is a 200. Until it gets one, it calls the webhook up to 10 times: right after the status change, then 1, 2, 4, 8, 16 and 29 minutes after the previous attempt, then 1 hour, 2 hours and 22 hours, which puts the last attempt 26 hours after the change. You cannot trigger a call again yourself; for a webhook that already succeeded, Mollie's docs point to its support team.",
      },
      {
        question: "Are Mollie webhooks signed?",
        answer:
          "Classic webhooks are not: they hold only an id, and fetching the resource with your API key is the check. Mollie advises against allowing its IP addresses only, because they change. Next-gen webhooks (in beta), which you subscribe to by event type in the dashboard or through the API, carry an X-Mollie-Signature header of the form sha256=<hex>, an HMAC-SHA256 of the unaltered request body keyed with the signing secret. Remove the prefix, compute the same HMAC and compare in constant time. Rotating the secret needs care: Mollie's next-gen webhooks page says a new secret replaces the old one at once, with no overlap, so have your handler accept both the old and the new secret while you switch.",
      },
      {
        question: "How does Mollie test mode work?",
        answer:
          "Each website profile has a Live API key and a Test API key, managed under Developers, API keys in the Mollie dashboard, and anything created with the test key is kept apart from live data; with advanced access tokens or app tokens you pass the testmode parameter instead. Test payments replace the hosted checkout with a test mode checkout screen where you choose the outcome, and payment methods are active in test mode at once, even while they show as pending. Endpoints for business operations do not support test mode.",
      },
      {
        question: "How do I test Mollie refunds, chargebacks and recurring payments?",
        answer:
          "A paid test mode payment includes a changePaymentState URL, where you can create a refund or a chargeback for it from Mollie's hosted page. A test mode recurring payment has no checkout URL, since the customer takes no part in it; it carries a changePaymentState URL too, where you set its final state. Mollie calls the payment's webhook for these changes as it does in live mode.",
      },
      {
        question: "Why does Mollie say the webhook location is invalid?",
        answer:
          "The URL has to be reachable from Mollie's side, so a localhost URL is not accepted. Use a public URL, such as a webhooks.cc endpoint. A separate trap is a redirect: after a 301 or 302 the call turns from POST into GET and the id is lost, so point webhookUrl at the final URL. A 307 or 308 keeps the POST, though Mollie discourages relying on one.",
      },
    ],
  },
  flutterwave: {
    title: "Flutterwave Test Cards, Webhook Events & verif-hash",
    h1: "Flutterwave webhooks: test cards, events and verif-hash",
    description:
      "Flutterwave test card numbers with expiry, CVV, PIN and OTP, webhook events such as charge.completed, the verif-hash check, timeout and retries.",
    reference: {
      heading: "Flutterwave test cards for successful payments",
      intro:
        "These are the main test cards of the v3 API and work in test mode only. Each card triggers one authorization flow (PIN, 3D Secure, address verification or none), so pick the one your integration has to handle; the last card is for preauthorized charges.",
      columns: ["Card", "Number"],
      codeColumn: 1,
      rows: [
        ["Mastercard, PIN (09/32, CVV 564, PIN 3310, OTP 12345)", "5531 8866 5214 2950"],
        ["Mastercard, 3DS (10/31, CVV 564, PIN 3310, OTP 12345)", "5438 8980 1456 0229"],
        ["Visa, 3DS (09/32, CVV 828, PIN 3310, OTP 12345)", "4187 4274 1556 4246"],
        ["Visa, AVS (09/32, CVV 899, PIN 3310, OTP 12345)", "4556 0527 0417 2643"],
        ["Verve, PIN (10/31, CVV 780, PIN 3310, OTP 12345)", "5061 4604 1012 0223 210"],
        ["Verve, no authentication (10/29, CVV 564, PIN 3310)", "5061 4601 6697 6054 667"],
        [
          "Mastercard, pre-authentication test card (09/31, CVV 789, PIN 3310)",
          "5377 2836 4507 7450",
        ],
      ],
      source: {
        label: "Flutterwave testing docs",
        href: "https://developer.flutterwave.com/docs/testing",
      },
    },
    moreReferences: [
      {
        heading: "Flutterwave test cards for failed payments",
        intro:
          "For the v3 API, in test mode only. In the payment modal any OTP passes, except 5548, which mocks a wrong OTP, and 6648, which mocks insufficient funds.",
        columns: ["Card", "Number"],
        codeColumn: 1,
        rows: [
          ["Do not honour (08/32, CVV 276, PIN 3310, OTP 12345)", "5143 0105 2233 9965"],
          ["Card fraudulent (11/32, CVV 887, PIN 3310, OTP 12345)", "5590 1317 4329 4314"],
          ["Insufficient funds (09/31, CVV 883, PIN 3310, OTP 12345)", "5258 5859 2266 6506"],
          ["Incorrect PIN (09/31, CVV 883, PIN 3310, OTP 12345)", "5399 8346 9789 4723"],
        ],
        source: {
          label: "Flutterwave testing docs",
          href: "https://developer.flutterwave.com/docs/testing",
        },
      },
      {
        heading: "Flutterwave webhook events",
        intro:
          "On the v3 API a Flutterwave webhook is a POST with a JSON body: an event field naming the event and a data object with the transaction's id, status and payment or customer details. These are the events in the sample payloads of Flutterwave's docs. One event name covers both outcomes, so read data.status. Virtual card notifications, and the refund sample in Flutterwave's docs, are shaped differently and have no event field.",
        columns: ["event", "What it reports"],
        codeColumn: 0,
        rows: [
          ["charge.completed", "A payment finished; data.status is successful or failed"],
          [
            "transfer.completed",
            "A transfer finished, a wallet funding included; data.status is SUCCESSFUL or FAILED",
          ],
          ["subscription.cancelled", "A payment plan subscription was cancelled"],
          ["bvn.completed", "A BVN verification completed"],
          ["singlebillpayment.status", "A bill payment reported its status"],
        ],
        source: {
          label: "Flutterwave webhooks docs",
          href: "https://developer.flutterwave.com/docs/webhooks",
        },
      },
    ],
    faq: [
      {
        question: "What are the Flutterwave test card details?",
        answer:
          "For a successful PIN payment use Mastercard 5531 8866 5214 2950 with expiry 09/32, CVV 564, PIN 3310 and OTP 12345. For 3D Secure use Visa 4187 4274 1556 4246 (09/32, CVV 828) or Mastercard 5438 8980 1456 0229 (10/31, CVV 564). To see a decline, 5258 5859 2266 6506 (09/31, CVV 883) fails with insufficient funds and 5143 0105 2233 9965 (08/32, CVV 276) with do not honour. All of them work only with test keys.",
      },
      {
        question: "How do I test Flutterwave webhooks?",
        answer:
          "Create a free webhooks.cc endpoint and add its URL in the Flutterwave dashboard under Settings, Webhooks, with a secret hash and the retry option ticked. Use a secret hash made for testing: on the v3 API the header carries the value itself, so anyone who can open the capture can read it. Then make a test mode payment with a test card, and the charge.completed call appears on the endpoint with its headers and JSON body. To reach code on your machine, run whk tunnel <port> --endpoint <slug> with that endpoint's slug, and every call is forwarded to localhost as well as kept on the endpoint.",
      },
      {
        question: "How do I verify a Flutterwave webhook?",
        answer:
          "Set a secret hash where you add the webhook URL. On the v3 API, Flutterwave sends that value as it is in a header named verif-hash; it is not an HMAC of the body. Your handler compares the header with the value it has stored and discards the request when the header is missing or different. Flutterwave also tells you to call its transaction verification endpoint before giving value, and to check that status, amount, currency and tx_ref match what you expect.",
      },
      {
        question: "Does Flutterwave retry failed webhooks?",
        answer:
          "Only when webhook retries are turned on in the dashboard. Your endpoint has to answer with status 200 within 60 seconds; any other code, a 3xx included, counts as a failure. With retries on, Flutterwave tries 3 more times, 30 minutes apart. It can also send the same event more than once, so record what you have processed and skip repeats, and poll the verification endpoint for payments still pending in case a webhook never arrives.",
      },
      {
        question: "How do I know a Flutterwave key is a test key?",
        answer:
          "On the v3 API, test keys carry _TEST, as in FLWPUBK_TEST-..., and the toggle in the dashboard's settings switches both the mode and the keys shown. No real money moves in test mode, and the test cards, bank accounts and mobile money numbers work there only. Transaction receipts in test mode go to your business email, not to the customer's.",
      },
      {
        question: "How do I test Flutterwave transfers?",
        answer:
          "On the v3 API a test transfer stays PENDING unless its reference says otherwise: put _PMCK at the end of the reference to mock a successful transfer, or _PMCK_ST_F to mock a failed one. The status changes after 10 minutes by default; add DU_ and a number of minutes after it, as in _PMCKDU_1 or _PMCK_ST_FDU_1, to change the wait. Flutterwave asks you to whitelist the IP addresses of the servers that make the transfer calls.",
      },
      {
        question: "Do Flutterwave v4 webhooks work the same way?",
        answer:
          "No. The cards, events and verif-hash check on this page follow the v3 docs. On v4 you must set a secret hash, and the docs describe Flutterwave using it as the key for an HMAC-SHA256 of the webhook body, sent base64-encoded in a flutterwave-signature header. The payload names the event in a type field, beside an id and a timestamp, with statuses such as succeeded. The sandbox picks the outcome of a mock card payment from an X-Scenario-Key header on the API call. The 200-only rule, the 60-second timeout and the 3 retries 30 minutes apart, once turned on, are the same.",
      },
    ],
  },
  razorpay: {
    title: "Razorpay Test Cards, Test UPI IDs & Webhook Testing",
    h1: "Razorpay test cards, test UPI IDs and webhooks",
    description:
      "Razorpay test card numbers and test UPI IDs for successful and failed payments in test mode, webhook events, the X-Razorpay-Signature check and retries.",
    reference: {
      heading: "Razorpay test cards for successful payments",
      intro:
        "These work in test mode only, with test API keys. Enter any CVV and any future expiry date. Checkout then shows a sample payment page, where an OTP of 4 to 10 digits makes the payment succeed and a shorter one makes it fail. Used in live mode, the numbers are refused with card issuer is invalid or invalid card input.",
      columns: ["Card", "Number"],
      codeColumn: 1,
      rows: [
        ["Visa, debit (Indian payments)", "4100 2800 0000 1007"],
        ["Mastercard, credit, business (Indian payments)", "5555 5100 0008 1006"],
        ["Mastercard, prepaid (Indian payments)", "5180 2872 0009 1001"],
        ["RuPay, credit (Indian payments)", "6527 6589 0000 1005"],
        ["Diners, credit (Indian payments)", "3608 280009 1007"],
        ["Amex, credit (Indian payments)", "3402 560004 01007"],
        ["Visa (international payments)", "4012 8888 8888 1881"],
        ["Mastercard (international payments)", "5555 5555 5555 4444, 5104 0600 0000 0008"],
        ["Mastercard (international payments, may ask for an address)", "5105 1051 0510 5100"],
      ],
      source: {
        label: "Razorpay test card details",
        href: "https://razorpay.com/docs/payments/payments/test-card-details",
      },
    },
    moreReferences: [
      {
        heading: "Razorpay test cards for failed payments",
        intro:
          "Each pair of cards, a Visa and a Mastercard, returns one error reason. Start the payment, then choose failure on the success or failure screen to get that error. Any CVV and any future expiry date work. The first six reasons come back as a BAD_REQUEST_ERROR, the last two as a GATEWAY_ERROR, and card_declined has two more pairs in Razorpay's docs.",
        columns: ["Error reason", "Card numbers (Visa, Mastercard)"],
        codeColumn: 1,
        rows: [
          ["payment_timed_out", "4100 2800 0009 0000, 5305 6200 0006 0000"],
          ["insufficient_fund", "4100 2800 0008 0001, 5305 6200 0005 0001"],
          ["payment_cancelled", "4100 2800 0007 0002, 5305 6200 0004 0002"],
          ["card_declined", "4100 2800 0006 0003, 5305 6200 0003 0003"],
          ["card_disabled_for_online_payments", "4100 2800 0003 0006, 5305 6200 0000 0006"],
          ["card_number_invalid", "4100 2800 0001 0008, 5305 6200 0008 0008"],
          ["gateway_technical_error", "4100 2800 0002 0007, 5305 6200 0009 0007"],
          ["authentication_failed", "4100 2800 0000 0009, 5305 6200 0007 0009"],
        ],
        source: {
          label: "Razorpay test card details",
          href: "https://razorpay.com/docs/payments/payments/test-card-details",
        },
      },
      {
        heading: "Razorpay test UPI IDs",
        intro:
          "For domestic (Indian) one-time payments in test mode: choose UPI at Checkout and enter one of these IDs. No money is deducted. Cancelling a UPI payment in test mode results in a successful payment, so Razorpay's docs say to test cancellation in live mode.",
        columns: ["UPI ID", "Result"],
        codeColumn: 0,
        rows: [
          ["success@razorpay", "The payment is successful"],
          ["failure@razorpay", "The payment fails"],
        ],
        source: {
          label: "Razorpay test UPI ID details",
          href: "https://razorpay.com/docs/payments/payments/test-upi-details",
        },
      },
      {
        heading: "Razorpay test cards for subscriptions and EMI",
        intro:
          "Any CVV and any future expiry date work here too. In test mode a card token is valid for 3 days, so a subsequent debit on a subscription can only be made within 3 days of creating the token.",
        columns: ["Card", "Number"],
        codeColumn: 1,
        rows: [
          ["Subscriptions, domestic: Visa credit card", "4718 6091 0820 4366"],
          ["Subscriptions, international: Mastercard credit card", "5104 0155 5555 5558"],
          ["Subscriptions, international: Mastercard debit card", "5104 0600 0000 0008"],
          ["EMI payments: Mastercard", "5241 8100 0000 0000"],
        ],
        source: {
          label: "Razorpay test card details",
          href: "https://razorpay.com/docs/payments/payments/test-card-details",
        },
      },
      {
        heading: "Common Razorpay webhook events",
        intro:
          "Razorpay sends an HTTP POST with a JSON payload for each event you subscribe to, with separate webhook URLs for Live and Test mode. Every delivery carries an x-razorpay-event-id header that is unique per event.",
        columns: ["Event", "When it fires"],
        codeColumn: 0,
        rows: [
          ["payment.authorized", "A payment is authorised"],
          ["payment.captured", "A payment is successfully captured"],
          ["payment.failed", "A payment fails"],
          ["order.paid", "An order is successfully paid"],
          ["refund.created", "A refund is created"],
          ["refund.processed", "A refund is successfully processed"],
          ["refund.failed", "Razorpay could not process a refund"],
        ],
        source: {
          label: "Razorpay's list of all webhook events",
          href: "https://razorpay.com/docs/webhooks/all",
        },
        alsoSources: [
          { label: "Razorpay webhooks documentation", href: "https://razorpay.com/docs/webhooks" },
        ],
      },
    ],
    faq: [
      {
        question: "Which test card numbers does Razorpay accept?",
        answer:
          "In test mode, 4100 2800 0000 1007 (Visa debit) and 5555 5100 0008 1006 (Mastercard credit) pay as Indian cards, and 4012 8888 8888 1881 (Visa) and 5555 5555 5555 4444 (Mastercard) as international ones. Enter any CVV and any future expiry date. On the sample payment page that follows, an OTP of 4 to 10 digits completes the payment and a shorter one fails it. For a specific error, use one of the error cards, such as 4100 2800 0008 0001 for insufficient_fund, and choose failure.",
      },
      {
        question: "What is the Razorpay test UPI ID?",
        answer:
          "success@razorpay makes a test mode UPI payment succeed, and failure@razorpay makes it fail. Choose UPI at Checkout with your test API keys and enter the ID; no money is deducted. The IDs are for domestic (Indian) one-time payments. A cancelled UPI payment ends as a successful one in test mode, so cancellation has to be tested in live mode.",
      },
      {
        question: "How do I test Razorpay webhooks?",
        answer:
          "Create a free webhooks.cc endpoint. With the Razorpay Dashboard in Test mode, open Account & Settings, Webhooks, click Add New Webhook, paste the endpoint's URL, enter a secret and select the events; when test mode asks for an OTP, enter 754081. Then pay with a test card or a test UPI ID, and the events you selected, such as payment.authorized or payment.failed, arrive on the endpoint with their headers and JSON bodies. The payload structure is the same in Test and Live mode. To reach code on your machine, run whk tunnel <port> --endpoint <slug> with that endpoint's slug: every delivery is forwarded to localhost and kept on the endpoint.",
      },
      {
        question: "Which webhook URLs does Razorpay refuse?",
        answer:
          "A webhook URL has to be public and use port 80 or 443. Saving a localhost URL fails with the error private ip found for host, and a URL with razorpay as its domain cannot be added. Razorpay's docs also list domains that are blacklisted for security reasons, among them webhook.site, requestbin.com, hookbin.com, beeceptor.com, mockbin.org, ngrok.io and loca.lt, as well as local names such as localhost, .local and .internal. A webhooks.cc capture URL is on go.webhooks.cc, which was not on that list in December 2026, and whk tunnel forwards what the endpoint captures to localhost, so Razorpay only ever calls the capture URL.",
      },
      {
        question: "How do I verify the X-Razorpay-Signature header?",
        answer:
          "Razorpay computes a hex HMAC-SHA256 of the raw request body, keyed with the secret you set on the webhook, and sends it in X-Razorpay-Signature. Recompute it over the unparsed body and compare in constant time: Razorpay's docs warn against parsing or casting the body first. The webhook secret is your own value and does not need to be the API key secret. After you change the secret, retries of older events are still signed with the old one.",
      },
      {
        question: "Why does Razorpay retry or disable my webhook?",
        answer:
          "A non-2xx response, or no response within 5 seconds, is a failed delivery. Razorpay retries with exponential backoff for 24 hours after the event was created, and disables the webhook if deliveries keep failing for those 24 hours; you re-enable it in the Dashboard once it is fixed. Delivery is at least once, so deduplicate on x-razorpay-event-id.",
      },
      {
        question: "Can I replay a Razorpay webhook event?",
        answer:
          "Yes, from the Dashboard under Developers, Webhooks, Replay events, which Razorpay's docs list for India. It sends again the events your server never acknowledged with a 2xx, either all of them in a date range or those of up to 500 payment, order, invoice, subscription, refund or QR code IDs. Events can be up to 7 days old, and you can start 5 replays in 24 hours; for an event up to 15 days old, or where your Dashboard has no Replay events, ask Razorpay support, one event at a time. A Dashboard replay is signed with your current webhook secret and keeps its x-razorpay-event-id, so a handler that stores the ids it has processed skips the repeats.",
      },
    ],
  },
  bitbucket: {
    title: "Bitbucket Webhooks: Event Keys, Signature & Retries",
    h1: "Bitbucket webhooks: event keys, signatures and retries",
    description:
      "Bitbucket Cloud webhook event keys and headers, the X-Hub-Signature HMAC check, the 10-second timeout and retries, and a free endpoint for every delivery.",
    reference: {
      heading: "Bitbucket Cloud webhook event keys",
      intro:
        "Every delivery names its event in the X-Event-Key header, and the JSON body carries the actor, the repository and the object the event is about (a pull request, an issue, a commit status). These are the events most integrations subscribe to.",
      columns: ["X-Event-Key", "When Bitbucket sends it"],
      codeColumn: 0,
      rows: [
        ["repo:push", "A user pushes 1 or more commits to a repository"],
        ["repo:fork", "A user forks a repository"],
        ["repo:updated", "A user changes the repository's details in its settings"],
        ["repo:commit_comment_created", "A user comments on a commit"],
        [
          "repo:commit_status_created",
          "A build system reports a status for a recently pushed commit",
        ],
        ["repo:commit_status_updated", "A commit's build status changes"],
        ["issue:created", "A user creates an issue"],
        ["issue:comment_created", "A user comments on an issue"],
        ["pullrequest:created", "A user creates a pull request"],
        ["pullrequest:updated", "A user updates a pull request"],
        ["pullrequest:approved", "A user approves a pull request"],
        ["pullrequest:unapproved", "A user removes an approval"],
        ["pullrequest:changes_request_created", "A user requests changes on a pull request"],
        ["pullrequest:fulfilled", "A user merges a pull request"],
        ["pullrequest:rejected", "A user declines a pull request"],
        ["pullrequest:comment_created", "A user comments on a pull request"],
      ],
      source: {
        label: "Bitbucket Cloud event payloads",
        href: "https://support.atlassian.com/bitbucket-cloud/docs/event-payloads/",
      },
    },
    moreReferences: [
      {
        heading: "Bitbucket webhook request headers",
        intro: "Every delivery carries these headers, which you can see on a captured request.",
        columns: ["Header", "What it holds"],
        codeColumn: 0,
        rows: [
          ["X-Event-Key", "The event that triggered the webhook, such as repo:push"],
          ["X-Hook-UUID", "The UUID of the webhook"],
          ["X-Request-UUID", "The UUID of this request"],
          ["X-Attempt-Number", "Which attempt this is; Bitbucket tries up to two more times"],
          ["X-Hub-Signature", "sha256= and the HMAC of the body, when the webhook has a secret"],
        ],
        source: {
          label: "Bitbucket Cloud event payloads",
          href: "https://support.atlassian.com/bitbucket-cloud/docs/event-payloads/",
        },
        alsoSources: [
          {
            label: "Manage webhooks (X-Hub-Signature)",
            href: "https://support.atlassian.com/bitbucket-cloud/docs/manage-webhooks/",
          },
          {
            label: "Troubleshoot webhooks (size limit, timeout, retries)",
            href: "https://support.atlassian.com/bitbucket-cloud/kb/troubleshoot-webhooks/",
          },
        ],
      },
    ],
    faq: [
      {
        question: "How do I verify a Bitbucket webhook signature?",
        answer:
          "Give the webhook a secret when you add it (Bitbucket marks the field Recommended and can generate one; it cannot be viewed again once saved). Bitbucket then sends X-Hub-Signature: sha256= followed by the hex HMAC-SHA256 of the payload, computed over the body exactly as sent. Compute the same HMAC over the raw request body with your secret and compare in constant time, never with ==. Bitbucket says the algorithm might change, so read the method before the = sign. On webhooks.cc, add the secret to the endpoint and every captured delivery is checked.",
      },
      {
        question: "How long does Bitbucket wait for my endpoint, and does it retry?",
        answer:
          "Bitbucket times a request out after 10 seconds, so answer before any slow work. When your endpoint answers with a status from 500 to 599, Bitbucket sends the request up to two more times, and X-Attempt-Number says which attempt arrived. The request log shows TIMEOUT when the request timed out before connecting and NETWORK ERROR when Bitbucket could not connect.",
      },
      {
        question: "How do I see the webhook requests Bitbucket sent?",
        answer:
          "Open Repository settings, Webhooks, View requests on the webhook, and select Enable history. Bitbucket records every request from then on, with the payload and headers it sent and the status your server returned. A webhooks.cc endpoint keeps every delivery too, from the moment you add its URL.",
      },
      {
        question: "Are there limits on Bitbucket webhooks?",
        answer:
          "Only repository administrators can add a webhook, a repository can have up to 50, and a payload is limited to 256 KB: Bitbucket says a webhook may silently fail to trigger when its payload is larger.",
      },
    ],
  },
  plaid: {
    title: "Plaid Webhooks: Codes, Verification & Sandbox Tests",
    h1: "Plaid webhooks: codes, verification and sandbox tests",
    description:
      "Plaid webhook codes, the Plaid-Verification JWT check, the 10-second limit and 24 hours of retries, sandbox fire_webhook, and a free endpoint to capture them.",
    reference: {
      heading: "Common Plaid webhook codes",
      intro:
        "Plaid POSTs raw JSON with a webhook_type and a webhook_code, the item_id it is about and, for transactions, the environment (sandbox or production) and an error object. These are the codes most integrations handle.",
      columns: ["webhook_code", "What Plaid says it means"],
      codeColumn: 0,
      rows: [
        ["SYNC_UPDATES_AVAILABLE", "TRANSACTIONS: new updates are available"],
        ["RECURRING_TRANSACTIONS_UPDATE", "TRANSACTIONS: new recurring updates are available"],
        ["INITIAL_UPDATE", "TRANSACTIONS: initial transactions are ready"],
        ["HISTORICAL_UPDATE", "TRANSACTIONS: historical transactions are ready"],
        ["DEFAULT_UPDATE", "TRANSACTIONS: new transactions are available"],
        ["TRANSACTIONS_REMOVED", "TRANSACTIONS: deleted transactions were detected"],
        [
          "PENDING_EXPIRATION",
          "An Item's access consent expires in 7 days (institutions in Europe, the UK included)",
        ],
        [
          "PENDING_DISCONNECT",
          "An Item will be disconnected in 7 days (US and Canadian institutions)",
        ],
        ["USER_PERMISSION_REVOKED", "The end user revoked the permission they gave for an Item"],
        ["USER_ACCOUNT_REVOKED", "The end user revoked access on the data provider's portal"],
        ["LOGIN_REPAIRED", "An Item recovered from ITEM_LOGIN_REQUIRED without update mode"],
        ["PRODUCT_READY", "ASSETS: an Asset Report was generated"],
      ],
      source: {
        label: "Plaid Transactions webhooks",
        href: "https://plaid.com/docs/api/products/transactions/#webhooks",
      },
      alsoSources: [
        { label: "Plaid Item webhooks", href: "https://plaid.com/docs/api/items/" },
        { label: "Plaid Assets webhooks", href: "https://plaid.com/docs/api/products/assets/" },
        { label: "Plaid Sandbox", href: "https://plaid.com/docs/sandbox/" },
      ],
    },
    faq: [
      {
        question: "How do I verify a Plaid webhook?",
        answer:
          "Each webhook carries a JWT in the Plaid-Verification header. Reject it unless its header says alg ES256, take its kid, and get that key by calling /webhook_verification_key/get with your own client_id and secret. Verify the JWT with the key, check that iat is no more than 5 minutes old, and compare the SHA-256 of the raw body with the request_body_sha256 claim; Plaid notes the hash is sensitive to whitespace in the body. Plaid calls verification optional. webhooks.cc does not check Plaid's JWT for you, but it keeps the header and the exact body so you can test your own check.",
      },
      {
        question: "What happens when my endpoint does not answer a Plaid webhook?",
        answer:
          "Without a 2xx answer within 10 seconds, Plaid keeps trying for up to 24 hours, waiting 30 seconds before the first retry and four times longer before each next one. A 4xx other than 408, 425 and 429 is permanent and is not retried, and for a 429 Plaid honours Retry-After for up to 4 hours. Plaid lists the webhooks it sent over the past 7 days at /beta/webhook_events/list.",
      },
      {
        question: "How do I trigger a Plaid webhook in the Sandbox?",
        answer:
          "Call /sandbox/item/fire_webhook with an Item's access_token and a webhook_code such as SYNC_UPDATES_AVAILABLE or DEFAULT_UPDATE (for Transactions), PENDING_EXPIRATION, USER_PERMISSION_REVOKED or LOGIN_REPAIRED. Plaid says every webhook that would fire in Production also fires in the Sandbox, except when using the Transfer product and except Investments DEFAULT_UPDATE webhooks. Point the Item's webhook URL at a webhooks.cc endpoint and each one is captured with its headers and body.",
      },
      {
        question: "Where do I set the Plaid webhook URL, and which IPs send it?",
        answer:
          "Usually in the webhook parameter of /link/token/create (Identity Verification is set up in the Dashboard instead). Plaid sends webhooks from 52.21.26.131, 52.21.47.157, 52.41.247.19 and 52.88.82.239, and says these addresses can change.",
      },
    ],
  },
  mailchimp: {
    title: "Mailchimp Webhooks: Audience Events, Signing & Tests",
    h1: "Mailchimp webhooks: audience events, signing and testing",
    description:
      "Mailchimp audience webhook events, the form-encoded payload, the optional X-Mailchimp-Signature check, retries, and a free endpoint that captures each one.",
    reference: {
      heading: "Mailchimp audience webhook events",
      intro:
        "An audience webhook is a POST of application/x-www-form-urlencoded data, not JSON: type, fired_at and data fields such as data[id], data[list_id], data[email] and data[merges]. You choose the events, and the sources (user, admin, api) that trigger them.",
      columns: ["type", "When Mailchimp sends it"],
      codeColumn: 0,
      rows: [
        ["subscribe", "A subscriber is added to the audience"],
        ["unsubscribe", "A member unsubscribes"],
        ["profile", "A contact's profile is updated"],
        ["upemail", "A subscriber's email address changes"],
        ["cleaned", "A subscriber's address is cleaned from the audience"],
        ["campaign", "A campaign is sent or cancelled"],
      ],
      source: {
        label: "Mailchimp Marketing API: list webhooks",
        href: "https://mailchimp.com/developer/marketing/api/list-webhooks/",
      },
    },
    moreReferences: [
      {
        heading: "Mailchimp webhook sources",
        intro:
          "Each source is a switch on the webhook: an event fires only for the sources turned on.",
        columns: ["Source", "Actions it covers"],
        codeColumn: 0,
        rows: [
          ["user", "Actions the subscriber takes"],
          ["admin", "Actions taken by an admin in the web interface"],
          ["api", "Actions made through the API"],
        ],
        source: {
          label: "Mailchimp Marketing API: list webhooks",
          href: "https://mailchimp.com/developer/marketing/api/list-webhooks/",
        },
      },
    ],
    faq: [
      {
        question: "Does Mailchimp sign audience webhooks?",
        answer:
          "When HMAC signing is enabled on a webhook, every delivery carries X-Mailchimp-Signature: t={timestamp},v1={hex}, an HMAC-SHA256 keyed with the webhook's signing secret over {timestamp}.{raw body}. Compute it over the exact bytes received, compare in constant time, and reject a timestamp more than 5 minutes old. Mailchimp shows the signing secret once, when the webhook is saved, and calls verification optional.",
      },
      {
        question: "Why is the Mailchimp webhook body not JSON?",
        answer:
          "Mailchimp sends audience webhooks as application/x-www-form-urlencoded form data, so parse them as a form: type, fired_at, and fields such as data[email] and data[merges][FNAME]. A captured delivery on webhooks.cc shows the raw body and the parsed fields side by side.",
      },
      {
        question: "Does Mailchimp retry a failed webhook?",
        answer:
          "Yes. When the URL is unavailable or takes more than 10 seconds to answer, Mailchimp cancels the request and tries again later, at increasing intervals over 75 minutes. Mailchimp may drop or disable webhooks that fail too often or do not respond.",
      },
      {
        question: "Are Mailchimp Transactional (Mandrill) webhooks the same?",
        answer:
          "No. Transactional webhooks POST a single mandrill_events parameter holding a JSON array of up to 1,000 events (sends, opens, clicks, hard and soft bounces, and others), and are signed with X-Mandrill-Signature: a Base64 HMAC-SHA1 over the webhook URL followed by each POST key and value sorted by key. Mailchimp checks a new Transactional webhook URL with a HEAD request.",
      },
    ],
  },
  postmark: {
    title: "Postmark Webhooks: RecordTypes, Retries & Inbound",
    h1: "Postmark webhooks: event types, retries and inbound email",
    description:
      "Postmark webhook RecordTypes, the retry schedules for outbound and inbound webhooks, Basic auth and webhook IPs, and a free endpoint that captures each one.",
    reference: {
      heading: "Postmark webhook types",
      intro:
        "Outbound webhooks are set per message stream (Server, Message Stream, Webhooks) and each carries a RecordType. An inbound stream has one inbound webhook URL; its JSON has MessageStream inbound and no RecordType.",
      columns: ["RecordType", "When Postmark sends it"],
      codeColumn: 0,
      rows: [
        ["Delivery", "The receiving server accepted the message (not that it reached the inbox)"],
        ["Bounce", "Postmark processed a bounce report"],
        [
          "SpamComplaint",
          "A recipient marked the message as spam; Postmark deactivates the address",
        ],
        ["Open", "A recipient opened a tracked email (the first open, unless set otherwise)"],
        ["Click", "A recipient clicked a tracked link, once per recipient and link"],
        [
          "SubscriptionChange",
          "An address was added to or removed from a stream's suppression list",
        ],
      ],
      source: {
        label: "Postmark webhooks overview",
        href: "https://postmarkapp.com/developer/webhooks/webhooks-overview",
      },
      alsoSources: [
        { label: "Delivery", href: "https://postmarkapp.com/developer/webhooks/delivery-webhook" },
        { label: "Bounce", href: "https://postmarkapp.com/developer/webhooks/bounce-webhook" },
        {
          label: "SpamComplaint",
          href: "https://postmarkapp.com/developer/webhooks/spam-complaint-webhook",
        },
        { label: "Open", href: "https://postmarkapp.com/developer/webhooks/open-tracking-webhook" },
        { label: "Click", href: "https://postmarkapp.com/developer/webhooks/click-webhook" },
        {
          label: "SubscriptionChange",
          href: "https://postmarkapp.com/developer/webhooks/subscription-change-webhook",
        },
      ],
    },
    moreReferences: [
      {
        heading: "Postmark webhook retries",
        intro:
          "Each request carries X-PM-Retries-Remaining, and X-PM-Webhook-Trace-Id stays the same across retries of one event.",
        columns: ["Webhook", "Retries"],
        rows: [
          [
            "Outbound (Delivery, Bounce, SpamComplaint, Open, Click, SubscriptionChange)",
            "After 1, 5, 10, 10, 10 and 15 minutes, for 5xx, 408, 429 and network failures; other 4xx answers drop the event",
          ],
          [
            "Inbound",
            "Ten retries, after 1, 5, 10, 10, 10, 15 and 30 minutes, then 1, 2 and 6 hours; a 403 stops them",
          ],
        ],
        source: {
          label: "Postmark webhooks overview",
          href: "https://postmarkapp.com/developer/webhooks/webhooks-overview",
        },
        alsoSources: [
          {
            label: "Postmark inbound webhook",
            href: "https://postmarkapp.com/developer/webhooks/inbound-webhook",
          },
        ],
      },
    ],
    faq: [
      {
        question: "Does Postmark sign its webhooks?",
        answer:
          "No. Postmark says it does not support HMAC webhook signature verification. It recommends HTTP Basic auth credentials in the webhook URL (https://user:password@example.com/webhook), HTTPS, and allowing only Postmark's webhook IPs: 3.134.147.250, 50.31.156.6, 50.31.156.77 and 18.217.206.57. The address can change from one attempt to the next.",
      },
      {
        question: "What happens when my endpoint keeps failing Postmark webhooks?",
        answer:
          "When an outbound event type fails every attempt, Postmark sends a warning and gives you 48 hours to fix it, then turns that event type off until the webhook is verified again. An inbound message whose retries all fail shows as Inbound Error and can be retried through the Messages API.",
      },
      {
        question: "How do I test Postmark webhooks?",
        answer:
          "Add a webhooks.cc endpoint's URL to the message stream's webhooks and click Verify webhook, which sends each event type you turned on and expects a 200. Inbound webhooks are not verified that way: send an email to the inbound stream's address, or post the sample JSON from Postmark's docs. Every delivery appears on the endpoint with its headers and body.",
      },
      {
        question: "What does the Postmark inbound webhook contain?",
        answer:
          "The parsed email as JSON: From, FromFull, To, ToFull, Cc, Subject, MessageID, Date, TextBody, HtmlBody, StrippedTextReply (only the reply when Postmark can strip the quoted text), MailboxHash (the part after + in user+12345@example.com), Headers (with SpamAssassin's X-Spam-Status and X-Spam-Score) and Attachments.",
      },
    ],
  },
  twilio: {
    signatureNote:
      "Twilio signs a form-encoded webhook with HMAC-SHA1 over the full URL followed by each POST field and its value, sorted by name. A JSON webhook is signed over the URL alone, which carries a bodySHA256 query parameter holding the hex SHA-256 of the body. Both are keyed with your auth token unless the webhook uses a SharedKey: then an X-Twilio-Webhooks-Signature-Settings header names the key and its algorithm (HMAC_SHA256 or HMAC_SHA1) and the SharedKey's secret signs instead. webhooks.cc checks all of these, against the URL with and without its port, since Twilio's own libraries try both.",
  },
  gitlab: {
    signatureNote:
      "GitLab has two ways to authenticate a webhook. A secret token is sent as written in X-Gitlab-Token. A signing token (GitLab 19.0 and later, generally available in 19.1) signs each delivery the Standard Webhooks way: webhook-id, webhook-timestamp and webhook-signature (v1, then a Base64 HMAC-SHA256) headers, keyed with the whsec_ token. A webhook can have both. On webhooks.cc, a secret that starts with whsec_ is checked as a signing token, and any other secret against X-Gitlab-Token.",
  },
  "standard-webhooks": {
    signatureNote:
      "Standard Webhooks signs id.timestamp.body. A whsec_ secret makes the symmetric v1 signature, a Base64 HMAC-SHA256. When a whpk_ public key is saved in an endpoint's signature settings in the dashboard, the endpoint checks the asymmetric v1a (Ed25519) signature, and v2a as well when the key is saved as whpk_<key>:<endpoint_id>. A webhook-signature header can carry several signatures separated by spaces, and one match is enough.",
  },
  hubspot: {
    signatureNote:
      "X-HubSpot-Signature-v3 is a Base64 HMAC-SHA256 of the method, the full URL, the body and X-HubSpot-Request-Timestamp, keyed with the app's client secret, and a timestamp more than five minutes old is rejected. Requests also carry the older signatures for backward compatibility, in X-HubSpot-Signature with X-HubSpot-Signature-Version: v1 (SHA-256 of the secret and body) for webhook subscriptions and legacy formats, and v2 (SHA-256 of the secret, method, URI and body) for workflow actions and app cards. webhooks.cc checks v3 and falls back to v1 or v2 when only the older header is present; the SDKs fall back only to the version named in hubspotLegacy, since a request that carried both could be replayed with v3 removed. The five-minute limit only holds when the v3 header is present: v1 and v2 carry no timestamp, so a request with only the older signature can be replayed.",
  },
  mailgun: {
    signatureNote:
      "Mailgun signs inside the body, not in a header: the signature object holds timestamp, token and signature, a hex HMAC-SHA256 of timestamp and token keyed with your account's HTTP webhook signing key. Events for a subaccount can also carry a parent-signature made with the parent account's key. Routes that forward() or store() a message post a form instead, with timestamp, token and signature as form fields and the same algorithm. webhooks.cc checks event webhooks and Routes posts sent as application/x-www-form-urlencoded (messages without attachments), and a delivery verifies when either signature matches the key you store. Routes posts for messages with attachments arrive as multipart/form-data, and a forward() to a URL ending in json sends JSON with X-Mailgun-Signature headers; neither of those is checked.",
  },
};

export interface WebhookProviderPage {
  slug: string;
  label: string;
  blurb: string;
  configHint: string;
  category: WebhookProviderCategory;
  /** Sample event templates webhooks.cc can send for this provider. */
  templates: readonly string[];
  defaultTemplate: string | null;
  signatureHeader: string | null;
  signatureAlgorithm: string | null;
  signatureAlgorithmLabel: string | null;
  secretRequired: boolean;
  /** Whether the dashboard/SDK can verify inbound signatures for this provider. */
  verifySupported: boolean;
  /** Human label for the credential users add to verify (e.g. "Signing Secret", "Public Key"). */
  credentialLabel: string;
  /** How the provider authenticates deliveries, when it is not a plain signature header. */
  signatureNote: string | null;
  /** False for capture-only providers: no SDK templates and no signature verification. */
  inSdk: boolean;
  /** True when deliveries only carry the signature or auth header once the user configures it. */
  signatureOptional: boolean;
  /**
   * True when the webhook signature checker (/tools/webhook-signature-checker)
   * has this provider's scheme: the page links to it with the scheme chosen.
   */
  signatureChecker: boolean;
  /** When the page's content last changed; the sitemap lastmod. */
  lastModified: Date;
  seo: ProviderSeo | null;
}

export const WEBHOOK_PROVIDER_SLUGS: readonly string[] = [
  ...TEMPLATE_PROVIDERS,
  ...Object.keys(CAPTURE_ONLY_PROVIDERS),
];

// All page data derives from static SDK metadata, so build it once at module
// load and serve lookups from a Map.
let pagesBySlug: ReadonlyMap<string, WebhookProviderPage> | null = null;

/**
 * The last change to copy every page shares, so no page is dated earlier:
 * on 26 October the "More providers" links (the next three of the category
 * instead of the first three, plus comparison links for Stripe and Standard
 * Webhooks); on 3 November the shared steps, checklist and questions (the
 * Python and Go SDKs, destinations).
 */
export const SHARED_COPY_CHANGED = "2026-11-03";

/** The day pages whose scheme the signature checker has gained their link to it. */
export const SIGNATURE_CHECKER_LINK_ADDED = "2026-11-12";

/** The latest of several YYYY-MM-DD days. */
function latestDay(...days: string[]): string {
  return days.reduce((latest, day) => (day > latest ? day : latest));
}

function getPagesBySlug(): ReadonlyMap<string, WebhookProviderPage> {
  if (!pagesBySlug) {
    pagesBySlug = new Map([
      ...TEMPLATE_PROVIDERS.map(
        (slug) => [slug as string, buildWebhookProviderPage(slug)] as const
      ),
      ...Object.entries(CAPTURE_ONLY_PROVIDERS).map(
        ([slug, provider]) => [slug, buildCaptureOnlyPage(slug, provider)] as const
      ),
    ]);
  }
  return pagesBySlug;
}

export function getWebhookProviderPage(slug: string): WebhookProviderPage | null {
  return getPagesBySlug().get(slug) ?? null;
}

function buildWebhookProviderPage(provider: TemplateProvider): WebhookProviderPage {
  const meta = TEMPLATE_METADATA[provider];
  const editorial = PROVIDER_EDITORIAL[provider];
  const info = getWebProviderInfo(provider);
  const sdkAlgorithm = "signatureAlgorithm" in meta ? meta.signatureAlgorithm : null;
  const sdkHeader = "signatureHeader" in meta ? (meta.signatureHeader ?? null) : null;

  // The web provider catalog carries hand-tuned overrides the raw SDK template
  // metadata lacks - e.g. Discord verifies with the x-signature-ed25519 header
  // using Ed25519, neither of which is in its SDK template. Prefer the catalog
  // so this page never contradicts the catalog the dashboard verifies against.
  const catalogHeader = info?.header ? info.header : null;
  const catalogAlgorithm =
    info?.algorithm && info.algorithm !== "Not applicable" ? info.algorithm : null;
  const signatureHeader = catalogHeader ?? sdkHeader;
  // Catalog overrides win (consistent with signatureHeader above), falling back
  // to the SDK's raw algorithm id; either form is enriched via ALGORITHM_LABELS.
  const resolvedAlgorithm = catalogAlgorithm ?? sdkAlgorithm ?? null;
  const signatureAlgorithmLabel = resolvedAlgorithm
    ? (ALGORITHM_LABELS[resolvedAlgorithm] ?? resolvedAlgorithm)
    : null;

  const label = info?.label ?? provider;
  const defaultTemplate = "defaultTemplate" in meta ? meta.defaultTemplate : null;
  // A page that shows the CI test snippet changed when the snippet arrived.
  const showsSnippet = hasProviderTestSnippet({
    slug: provider,
    label,
    inSdk: true,
    secretRequired: meta.secretRequired,
    defaultTemplate,
  });
  const signatureChecker = getSignaturePreset(provider) !== null;
  const updated = latestDay(
    editorial.updated,
    showsSnippet ? PROVIDER_TEST_SNIPPET_ADDED : editorial.updated,
    signatureChecker ? SIGNATURE_CHECKER_LINK_ADDED : editorial.updated,
    SHARED_COPY_CHANGED
  );

  return {
    slug: provider,
    label,
    blurb: editorial.blurb,
    configHint: editorial.configHint,
    category: editorial.category,
    templates: meta.templates,
    defaultTemplate,
    signatureHeader,
    signatureAlgorithm: resolvedAlgorithm,
    signatureAlgorithmLabel,
    secretRequired: meta.secretRequired,
    verifySupported: info?.verificationMode === "secret" || info?.verificationMode === "publicKey",
    credentialLabel: getWebProviderCredentialLabel(provider),
    signatureNote: PROVIDER_SEO[provider]?.signatureNote ?? null,
    inSdk: true,
    signatureOptional: false,
    signatureChecker,
    lastModified: new Date(`${updated}T00:00:00.000Z`),
    seo: PROVIDER_SEO[provider] ?? null,
  };
}

function buildCaptureOnlyPage(slug: string, provider: CaptureOnlyProvider): WebhookProviderPage {
  return {
    slug,
    label: provider.label,
    blurb: provider.blurb,
    configHint: provider.configHint,
    category: provider.category,
    templates: [],
    defaultTemplate: null,
    signatureHeader: provider.signatureHeader,
    signatureAlgorithm: provider.signatureAlgorithm,
    signatureAlgorithmLabel: provider.signatureAlgorithm
      ? (ALGORITHM_LABELS[provider.signatureAlgorithm] ?? provider.signatureAlgorithm)
      : null,
    secretRequired: false,
    verifySupported: false,
    credentialLabel: "",
    signatureNote: provider.signatureNote,
    inSdk: false,
    signatureOptional: provider.signatureOptional ?? false,
    signatureChecker: false,
    lastModified: new Date(`${latestDay(provider.updated, SHARED_COPY_CHANGED)}T00:00:00.000Z`),
    seo: PROVIDER_SEO[slug] ?? null,
  };
}

/**
 * "Stripe webhooks", but "Standard Webhooks" for a provider whose name
 * already ends in the word.
 */
export function webhooksOf(label: string, capital = false): string {
  return /webhooks$/i.test(label) ? label : `${label} ${capital ? "Webhooks" : "webhooks"}`;
}

/**
 * "a" or "an" for a provider label, by its first letter: "an Amazon SNS
 * webhook", "a Stripe webhook". No label starts with a "you"-sounding U.
 */
export function indefiniteArticle(label: string): "a" | "an" {
  return /^[aeiou]/i.test(label) ? "an" : "a";
}

export function getAllWebhookProviderPages(): readonly WebhookProviderPage[] {
  return [...getPagesBySlug().values()];
}

/**
 * The providers listed after this one in its category, wrapping around, so
 * every page is linked from the same number of siblings. Taking the first few
 * of the category gave three pages every link and left most with none.
 */
export function getRelatedProviderPages(slug: string, count = 3): WebhookProviderPage[] {
  const page = getWebhookProviderPage(slug);
  if (!page) return [];
  const siblings = getAllWebhookProviderPages().filter((p) => p.category === page.category);
  const position = siblings.findIndex((p) => p.slug === slug);
  const related: WebhookProviderPage[] = [];
  for (let step = 1; step < siblings.length && related.length < count; step++) {
    related.push(siblings[(position + step) % siblings.length]);
  }
  return related;
}

/** Newest provider page change: the /webhooks hub lists them all, so it changes with them. */
export function getWebhookProvidersLastModified(): Date {
  return getAllWebhookProviderPages().reduce(
    (latest, page) => (page.lastModified > latest ? page.lastModified : latest),
    new Date(0)
  );
}

export const WEBHOOK_PROVIDER_CATEGORIES: readonly WebhookProviderCategory[] = [
  "Payments & billing",
  "Dev & deploy",
  "Communication",
  "Commerce & SaaS",
  "Identity & data",
];
