import { z } from "zod";
import { DEFAULT_IDJAG_MAX_AUTH_AGE_SECONDS } from "./agent/constants";

/**
 * Centralized environment variable validation.
 *
 * NEXT_PUBLIC_ vars are available in both server and client contexts.
 * Server-only vars (CAPTURE_SHARED_SECRET, etc.) are only validated
 * when accessed, since they are undefined in the browser.
 *
 * Both publicEnv() and serverEnv() are lazy-evaluated on first call
 * to avoid module-level crashes in contexts where some vars are unset.
 */

const publicEnvSchema = z.object({
  NEXT_PUBLIC_WEBHOOK_URL: z.string().url(),
  NEXT_PUBLIC_APP_URL: z.string().url().default("https://webhooks.cc"),
  // mailhooks.cc, the mail-first front door on the same app (lib/site.ts);
  // unset, the app serves webhooks.cc alone.
  NEXT_PUBLIC_MAILHOOKS_URL: blankToUndefined(z.string().url().optional()),
  NEXT_PUBLIC_POSTHOG_KEY: z.string().optional(),
  NEXT_PUBLIC_POSTHOG_HOST: z.string().url().optional(),
  NEXT_PUBLIC_SUPABASE_URL: z.string().url(),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(1),
});

/** Blank values (an empty line in an env file) count as unset. */
/** What lib/drops/connect.ts can use as its proxy: a socks5 URL with a host and a port. */
function isDropProxyUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "socks5:" && url.hostname !== "" && url.port !== "";
  } catch {
    return false;
  }
}

/**
 * One resolver as Resolver.setServers() takes it: an IPv4 or IPv6 address,
 * IPv4 with a port, or either in brackets with or without one. A list it would
 * refuse fails at startup instead of failing every domain check, which would
 * lapse every verified domain within the week.
 */
function isResolverAddress(entry: string): boolean {
  const port = (value: string) => /^\d{1,5}$/.test(value) && Number(value) <= 65_535;
  if (z.ipv4().safeParse(entry).success || z.ipv6().safeParse(entry).success) return true;
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
  if (bracketed) {
    return (
      (z.ipv4().safeParse(bracketed[1]).success || z.ipv6().safeParse(bracketed[1]).success) &&
      (bracketed[2] === undefined || port(bracketed[2]))
    );
  }
  const withPort = /^([^:]+):(\d+)$/.exec(entry);
  return withPort !== null && z.ipv4().safeParse(withPort[1]).success && port(withPort[2]);
}

/**
 * An organisation issuer prefix: an https URL with a host, no credentials,
 * query or fragment, ending in "/".
 */
function isIssuerPrefix(value: string): boolean {
  if (!value.endsWith("/")) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname.length > 0 &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.href === value
    );
  } catch {
    return false;
  }
}

function blankToUndefined<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    schema
  );
}

/**
 * A status page setting (lib/status/): empty counts as unset, and a value
 * that does not parse turns its check off with a warning instead of
 * stopping the app, since it only feeds monitoring.
 */
function statusSetting<T extends z.ZodTypeAny>(schema: T, name: string) {
  return z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    schema.optional().catch(() => {
      console.warn(`[status] ${name} is not valid; its check is off`);
      return undefined;
    })
  );
}

const serverEnvSchema = z
  .object({
    CAPTURE_SHARED_SECRET: z.string().min(1),
    BLOG_API_SECRET: z.string().min(1).optional(),
    // Errors and log lines to PostHog (lib/observability-posthog.ts): the
    // project token, which is public by design; unset, nothing is sent.
    // POSTHOG_HOST defaults to PostHog's EU ingest.
    POSTHOG_KEY: z.string().optional(),
    POSTHOG_HOST: z.string().url().optional(),
    POSTHOG_ENVIRONMENT: z.string().optional(),
    SUPABASE_URL: z.string().url(),
    SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
    RECEIVER_INTERNAL_URL: z.string().url(),
    // The receiver's private mail listener, for "Send test email" (the same
    // signed API the MX host uses). Optional: without it test emails are off.
    MAIL_INGEST_URL: z.string().url().optional(),
    // The domain endpoints receive email on (the MX host's MAIL_DOMAINS).
    EMAIL_CAPTURE_DOMAIN: z.string().min(1).default("mailhooks.cc"),
    // The notify proxy (infra/notify-proxy), shared with the receiver: email
    // forwarding goes through it so the box's IP stays hidden. Without it,
    // forwarding connects directly, with the SSRF checks in lib/forwarding.
    NOTIFY_PROXY_URL: z.preprocess(
      (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
      z.string().url().optional()
    ),
    NOTIFY_SECRET: z.string().optional(),
    // Where the remote MCP server (/mcp) reaches the API from inside this
    // process; default http://127.0.0.1:$PORT (lib/mcp/hosted.ts).
    MCP_INTERNAL_API_URL: z.preprocess(
      (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
      z.string().url().optional()
    ),
    // Status page heartbeats (Phare heartbeat URLs, lib/status/): the
    // forwarding and parse workers ping theirs while they claim work, and the
    // canary (lib/status/canary.ts) sends a webhook and, with
    // STATUS_CANARY_SMTP (host:port of the MX listener), an email to the
    // endpoint STATUS_CANARY_SLUG, pinging once each is found in the
    // database. Each unset URL turns its check off.
    STATUS_HEARTBEAT_FORWARDING_URL: statusSetting(
      z.string().url(),
      "STATUS_HEARTBEAT_FORWARDING_URL"
    ),
    STATUS_HEARTBEAT_PARSING_URL: statusSetting(z.string().url(), "STATUS_HEARTBEAT_PARSING_URL"),
    STATUS_HEARTBEAT_CAPTURE_URL: statusSetting(z.string().url(), "STATUS_HEARTBEAT_CAPTURE_URL"),
    STATUS_HEARTBEAT_MAIL_URL: statusSetting(z.string().url(), "STATUS_HEARTBEAT_MAIL_URL"),
    STATUS_CANARY_SLUG: statusSetting(
      z.string().regex(/^[a-zA-Z0-9_-]{1,50}$/),
      "STATUS_CANARY_SLUG"
    ),
    STATUS_CANARY_SMTP: statusSetting(z.string(), "STATUS_CANARY_SMTP"),
    // The email forwarding worker (lib/forwarding/worker.ts). On by default;
    // turn it off for a process that should not send deliveries.
    EMAIL_FORWARDING_WORKER: z
      .union([z.boolean(), z.string()])
      .transform((v) => (typeof v === "string" ? v !== "false" && v !== "0" : v))
      .default(true),
    // Lets forwarding reach http and local addresses, to try it against a
    // local server. Ignored in production.
    FORWARDING_ALLOW_PRIVATE_TARGETS: z
      .union([z.boolean(), z.string()])
      .transform((v) => (typeof v === "string" ? v === "true" || v === "1" : v))
      .default(false),
    ENDPOINT_CREATE_RATE_LIMIT: z.coerce.number().int().min(1).default(30),
    ENDPOINT_CREATE_RATE_WINDOW_MS: z.coerce.number().int().min(1000).default(600_000),
    MAX_EPHEMERAL_ENDPOINTS: z.coerce.number().int().min(1).default(500),
    AGENT_SANDBOX_MAX_ENDPOINTS: z.coerce.number().int().min(1).default(200),
    EPHEMERAL_TTL_HOURS: z.coerce.number().min(0.1).default(12),
    // Polar seat-based Teams product. Optional so deploys without Teams billing keep
    // working; without it Teams is not offered (teamPlanProductId()).
    POLAR_TEAMS_PRODUCT_ID: z.string().optional(),
    // Extra request capacity (lib/capacity.ts): one-time blocks, monthly blocks,
    // monthly blocks added mid-period, and metered overage. Offered only when all
    // four are set (getCapacityProductIds()).
    POLAR_REQUEST_BLOCKS_PRODUCT_ID: z.string().optional(),
    POLAR_MONTHLY_BLOCKS_PRODUCT_ID: z.string().optional(),
    POLAR_MONTHLY_BLOCKS_ADD_PRODUCT_ID: z.string().optional(),
    POLAR_OVERAGE_PRODUCT_ID: z.string().optional(),
    // Business (monthly and annual), and Team Business, the seat-based plan
    // product a team's subscription moves to from Teams (monthly and annual,
    // migration 00083). Optional: without them they are not offered. The
    // names differ from the retired $49 add-on's POLAR_TEAM_BUSINESS_PRODUCT_ID
    // so a stale value can never be read as the seat product.
    POLAR_BUSINESS_PRODUCT_ID: z.string().optional(),
    POLAR_BUSINESS_ANNUAL_PRODUCT_ID: z.string().optional(),
    POLAR_TEAM_BUSINESS_MONTHLY_PRODUCT_ID: z.string().optional(),
    POLAR_TEAM_BUSINESS_ANNUAL_PRODUCT_ID: z.string().optional(),
    // Parsed-page add-ons, the same four kinds as extra requests; offered
    // only when all four are set (getPageProductIds()).
    POLAR_PAGE_BLOCKS_PRODUCT_ID: z.string().optional(),
    POLAR_MONTHLY_PAGE_BLOCKS_PRODUCT_ID: z.string().optional(),
    POLAR_MONTHLY_PAGE_BLOCKS_ADD_PRODUCT_ID: z.string().optional(),
    POLAR_PAGE_OVERAGE_PRODUCT_ID: z.string().optional(),
    // Extra inbound domains (migration 00073): monthly units and the
    // mid-period add; offered only when both are set (getDomainProductIds()).
    POLAR_DOMAINS_PRODUCT_ID: z.string().optional(),
    POLAR_DOMAINS_ADD_PRODUCT_ID: z.string().optional(),
    // Refunds for charges that bought nothing (lib/billing/refunds.ts,
    // migration 00086). Off: every one is held for a person; on: the clear
    // cases are refunded, up to the cap in cents before tax per refund.
    POLAR_AUTO_REFUNDS: z
      .union([z.boolean(), z.string()])
      .transform((v) => (typeof v === "string" ? v === "true" || v === "1" || v === "on" : v))
      .default(false),
    POLAR_AUTO_REFUND_MAX_CENTS: z.coerce.number().int().min(0).default(30_000),
    // Resolvers for custom inbound domain checks (lib/supabase/inbound-domains.ts),
    // comma separated; public ones by default, so a customer's nameservers
    // never see this host.
    DOMAIN_DNS_SERVERS: blankToUndefined(
      z
        .string()
        .refine(
          (value) => {
            const entries = value.split(",").map((entry) => entry.trim());
            return entries.every((entry) => entry !== "" && isResolverAddress(entry));
          },
          { message: "DOMAIN_DNS_SERVERS takes comma separated IP addresses, with optional ports" }
        )
        .optional()
    ),
    // File drops (lib/drops): the SOCKS5 egress on the MX host,
    // socks5://user:secret@<private address>:<port>. Required in production
    // for drops to be offered; without it, development connects directly.
    FILE_DROP_PROXY_URL: blankToUndefined(
      z
        .string()
        .refine(isDropProxyUrl, {
          message: "FILE_DROP_PROXY_URL is socks5://user:secret@<private address>:<port>",
        })
        .optional()
    ),
    // Tunnels (lib/tunnels): the secret the edge (apps/edge-rs) and the web
    // app share for /api/edge/* and the edge's control port, the control
    // port's URL, and the origin previews are served under (a preview is
    // that origin with its name before the host). Sharing is off unless the
    // secret and the origin are set.
    EDGE_SECRET: blankToUndefined(z.string().min(32).optional()),
    EDGE_URL: blankToUndefined(z.string().url().default("http://127.0.0.1:4001")),
    SHARE_PREVIEW_ORIGIN: blankToUndefined(z.string().url().optional()),
    // Cloudflare Turnstile on the public report form (/report): both keys,
    // or neither (no check, as in development without keys).
    TURNSTILE_SITE_KEY: blankToUndefined(z.string().optional()),
    TURNSTILE_SECRET_KEY: blankToUndefined(z.string().optional()),
    // Google Web Risk (the commercial Safe Browsing): the daily check of the
    // preview domain's reputation (lib/tunnels/reputation.ts) runs only
    // with a key.
    WEB_RISK_API_KEY: blankToUndefined(z.string().optional()),
    // How many request lists `wait=` may hold open (lib/waits/slots.ts), for
    // the process and per account; past either a call answers at once. 0
    // holds none.
    WAIT_MAX_HELD: z.coerce.number().int().min(0).default(200),
    WAIT_MAX_HELD_PER_ACCOUNT: z.coerce.number().int().min(0).default(25),
    // AI setup and repair (lib/ai): the Anthropic API key; without it the
    // feature is not offered. AI_API_BASE_URL points tests at a fake model.
    ANTHROPIC_API_KEY: blankToUndefined(z.string().optional()),
    AI_API_BASE_URL: blankToUndefined(z.string().url().optional()),
    // S3-compatible object storage where the receiver keeps captured email
    // (raw message and attachments, lib/storage). All four, or none; region
    // defaults to us-east-1, which S3-compatible services accept.
    OBJECT_STORAGE_ENDPOINT: blankToUndefined(z.string().url().optional()),
    OBJECT_STORAGE_REGION: blankToUndefined(z.string().default("us-east-1")),
    OBJECT_STORAGE_BUCKET: blankToUndefined(z.string().optional()),
    OBJECT_STORAGE_ACCESS_KEY_ID: blankToUndefined(z.string().optional()),
    OBJECT_STORAGE_SECRET_ACCESS_KEY: blankToUndefined(z.string().optional()),
    // Google Sheets destinations (lib/integrations/google.ts): an OAuth web
    // client whose redirect URI is {APP_URL}/api/integrations/google/callback.
    // Without both, Sheets is not offered.
    GOOGLE_OAUTH_CLIENT_ID: blankToUndefined(z.string().optional()),
    GOOGLE_OAUTH_CLIENT_SECRET: blankToUndefined(z.string().optional()),
    // Outbound email (lib/email/mailer.ts): required in production, where it is
    // Amazon SES's SMTP endpoint. Non-production always uses the dev transport
    // regardless of these values.
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(587),
    // STARTTLS on 587 -> false; implicit TLS on 465 -> true.
    SMTP_SECURE: z
      .union([z.boolean(), z.string()])
      .transform((v) => (typeof v === "string" ? v === "true" || v === "1" : v))
      .default(false),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    // The SES configuration set each message names, with its kind as a message
    // tag (lib/email/smtp-transport.ts). Unset sends neither header.
    SES_CONFIGURATION_SET: blankToUndefined(z.string().optional()),
    // Shared from-address for all outbound email; AGENT_EMAIL_FROM is the
    // legacy name and remains the fallback so existing deployments keep working.
    // Blank values normalize to undefined: the transports fall back with ??,
    // and an empty From header would break delivery outright.
    EMAIL_FROM: z.preprocess(
      (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
      z.string().optional()
    ),
    AGENT_EMAIL_FROM: z.string().default("webhooks.cc <noreply@webhooks.cc>"),
    // Where staff hear about new tickets and replies (lib/support/notifications.ts).
    SUPPORT_ALERT_EMAIL: z.string().email().default("support@webhooks.cc"),
    // Emails free users whose quota ran out (lib/quota-emails.ts). Opt-in so a
    // local production build, which sends real SMTP mail, never emails users
    // in the dev database. Set it on the production host only.
    QUOTA_EMAILS_ENABLED: z
      .union([z.boolean(), z.string()])
      .transform((v) => (typeof v === "string" ? v === "true" || v === "1" : v))
      .default(false),
    // Sends each new account one getting-started email (lib/welcome-emails.ts).
    // Opt-in for the same reason as QUOTA_EMAILS_ENABLED: a local production
    // build sends real SMTP mail. Set it on the production host only.
    WELCOME_EMAILS_ENABLED: z
      .union([z.boolean(), z.string()])
      .transform((v) => (typeof v === "string" ? v === "true" || v === "1" : v))
      .default(false),
    AGENT_REGISTER_RATE_LIMIT: z.coerce.number().int().min(1).default(5),
    AGENT_REGISTER_RATE_WINDOW_MS: z.coerce.number().int().min(1000).default(3_600_000),
    AGENT_IDJAG_RATE_LIMIT: z.coerce.number().int().min(1).default(60),
    AGENT_IDJAG_PROVIDERS: z.string().default("[]"),
    // auth.md v0.5: an ID-JAG whose auth_time is older than this answers
    // login_required, and the agent has the user sign in at the provider again.
    AGENT_IDJAG_MAX_AUTH_AGE_SECONDS: z.coerce
      .number()
      .int()
      .min(60)
      .default(DEFAULT_IDJAG_MAX_AUTH_AGE_SECONDS),
    // Organisation ID-JAG issuers (lib/agent/org-issuers.ts): a team owner
    // may trust an issuer only under one of these https prefixes, each ending
    // in "/" so a prefix can never match another host. Empty turns the
    // feature off entirely (routes 404, the settings section hidden).
    AGENT_IDJAG_ORG_ISSUER_PREFIXES: z
      .string()
      .default("")
      .transform((value, ctx) => {
        const prefixes = value
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry !== "");
        for (const prefix of prefixes) {
          if (!isIssuerPrefix(prefix)) {
            ctx.addIssue({
              code: "custom",
              message:
                "AGENT_IDJAG_ORG_ISSUER_PREFIXES takes comma separated https URL prefixes ending in /",
            });
            return z.NEVER;
          }
        }
        return prefixes;
      }),
    // Agent registration (auth.md v0.6, lib/agent). Identity assertions are
    // ES256 JWTs signed with this P-256 key (PKCS#8 PEM; newlines may be
    // written as \n). The kid defaults to the key's RFC 7638 thumbprint. A
    // retired key's public JWK (JSON) stays in /.well-known/jwks.json until its
    // assertions have expired. Without the key, registration answers
    // temporarily_unavailable.
    AGENT_ASSERTION_SIGNING_KEY: blankToUndefined(z.string().optional()),
    AGENT_ASSERTION_SIGNING_KID: blankToUndefined(z.string().max(128).optional()),
    AGENT_ASSERTION_PREVIOUS_PUBLIC_JWK: blankToUndefined(z.string().optional()),
    // HMAC key for proof-of-work challenges (32 random bytes, base64). The
    // previous secret keeps challenges issued before a rotation valid.
    AGENT_POW_SECRET: blankToUndefined(z.string().min(32).optional()),
    AGENT_POW_SECRET_PREVIOUS: blankToUndefined(z.string().min(32).optional()),
    // Leading zero bits per sub-puzzle and the number of sub-puzzles: the
    // expected work is AGENT_POW_COUNT x 2^AGENT_POW_DIFFICULTY hashes.
    AGENT_POW_DIFFICULTY: z.coerce.number().int().min(0).max(24).default(18),
    AGENT_POW_COUNT: z.coerce.number().int().min(1).max(64).default(32),
    // Anonymous registration (the sandbox). Off answers anonymous_not_enabled.
    AGENT_ANONYMOUS_ENABLED: z
      .union([z.boolean(), z.string()])
      .transform((v) => (typeof v === "string" ? v !== "false" && v !== "0" : v))
      .default(true),
    // Anonymous registrations per hour across all clients, and per IPv4 /24
    // or IPv6 /48 (the per-address limit is AGENT_REGISTER_RATE_LIMIT).
    AGENT_ANONYMOUS_GLOBAL_RATE: z.coerce.number().int().min(1).default(100),
    AGENT_REGISTER_WIDE_RATE_LIMIT: z.coerce.number().int().min(1).default(20),
    // Live unclaimed anonymous registrations at once (backstop).
    AGENT_MAX_LIVE_ANONYMOUS: z.coerce.number().int().min(1).default(500),
    // Unclaimed service_auth registrations naming one email at a time.
    AGENT_MAX_PENDING_PER_LOGIN_HINT: z.coerce.number().int().min(1).default(3),
    // Per-email cap on concurrent pending verified_email OTP claims (anti-spam /
    // brute-force throttle).
    AGENT_MAX_PENDING_OTP_PER_EMAIL: z.coerce.number().int().min(1).default(3),
  })
  .superRefine((env, ctx) => {
    // Fail closed in production: a real email transport MUST be configured,
    // or every email (sign-in codes included) would fail to send.
    if (process.env.NODE_ENV === "production" && !env.SMTP_HOST) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Production requires an email transport: set SMTP_HOST (+ SMTP_USER/SMTP_PASS).",
        path: ["SMTP_HOST"],
      });
    }
  });

/** Validated public env vars (available in both server and client). */
let _publicEnv: z.infer<typeof publicEnvSchema> | null = null;
export function publicEnv() {
  if (!_publicEnv) {
    _publicEnv = publicEnvSchema.parse({
      NEXT_PUBLIC_WEBHOOK_URL: process.env.NEXT_PUBLIC_WEBHOOK_URL,
      NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
      NEXT_PUBLIC_MAILHOOKS_URL: process.env.NEXT_PUBLIC_MAILHOOKS_URL,
      NEXT_PUBLIC_POSTHOG_KEY: process.env.NEXT_PUBLIC_POSTHOG_KEY,
      NEXT_PUBLIC_POSTHOG_HOST: process.env.NEXT_PUBLIC_POSTHOG_HOST,
      NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    });
  }
  return _publicEnv;
}

/**
 * Validated server env vars. Only call this in server contexts (API routes,
 * server components). Will throw in the browser since these vars are undefined.
 */
let _serverEnv: z.infer<typeof serverEnvSchema> | null = null;
export function serverEnv() {
  if (!_serverEnv) {
    _serverEnv = serverEnvSchema.parse({
      CAPTURE_SHARED_SECRET: process.env.CAPTURE_SHARED_SECRET,
      BLOG_API_SECRET: process.env.BLOG_API_SECRET,
      POSTHOG_KEY: process.env.POSTHOG_KEY || undefined,
      POSTHOG_HOST: process.env.POSTHOG_HOST || undefined,
      POSTHOG_ENVIRONMENT: process.env.POSTHOG_ENVIRONMENT || undefined,
      SUPABASE_URL: process.env.SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
      RECEIVER_INTERNAL_URL: process.env.RECEIVER_INTERNAL_URL,
      MAIL_INGEST_URL: process.env.MAIL_INGEST_URL || undefined,
      EMAIL_CAPTURE_DOMAIN: process.env.EMAIL_CAPTURE_DOMAIN || undefined,
      NOTIFY_PROXY_URL: process.env.NOTIFY_PROXY_URL,
      NOTIFY_SECRET: process.env.NOTIFY_SECRET || undefined,
      MCP_INTERNAL_API_URL: process.env.MCP_INTERNAL_API_URL,
      STATUS_HEARTBEAT_FORWARDING_URL: process.env.STATUS_HEARTBEAT_FORWARDING_URL,
      STATUS_HEARTBEAT_PARSING_URL: process.env.STATUS_HEARTBEAT_PARSING_URL,
      STATUS_HEARTBEAT_CAPTURE_URL: process.env.STATUS_HEARTBEAT_CAPTURE_URL,
      STATUS_HEARTBEAT_MAIL_URL: process.env.STATUS_HEARTBEAT_MAIL_URL,
      STATUS_CANARY_SLUG: process.env.STATUS_CANARY_SLUG,
      STATUS_CANARY_SMTP: process.env.STATUS_CANARY_SMTP,
      EMAIL_FORWARDING_WORKER: process.env.EMAIL_FORWARDING_WORKER,
      FORWARDING_ALLOW_PRIVATE_TARGETS: process.env.FORWARDING_ALLOW_PRIVATE_TARGETS,
      ENDPOINT_CREATE_RATE_LIMIT: process.env.ENDPOINT_CREATE_RATE_LIMIT,
      ENDPOINT_CREATE_RATE_WINDOW_MS: process.env.ENDPOINT_CREATE_RATE_WINDOW_MS,
      MAX_EPHEMERAL_ENDPOINTS: process.env.MAX_EPHEMERAL_ENDPOINTS,
      AGENT_SANDBOX_MAX_ENDPOINTS: process.env.AGENT_SANDBOX_MAX_ENDPOINTS,
      EPHEMERAL_TTL_HOURS: process.env.EPHEMERAL_TTL_HOURS,
      POLAR_TEAMS_PRODUCT_ID: process.env.POLAR_TEAMS_PRODUCT_ID,
      POLAR_REQUEST_BLOCKS_PRODUCT_ID: process.env.POLAR_REQUEST_BLOCKS_PRODUCT_ID,
      POLAR_MONTHLY_BLOCKS_PRODUCT_ID: process.env.POLAR_MONTHLY_BLOCKS_PRODUCT_ID,
      POLAR_MONTHLY_BLOCKS_ADD_PRODUCT_ID: process.env.POLAR_MONTHLY_BLOCKS_ADD_PRODUCT_ID,
      POLAR_OVERAGE_PRODUCT_ID: process.env.POLAR_OVERAGE_PRODUCT_ID,
      POLAR_BUSINESS_PRODUCT_ID: process.env.POLAR_BUSINESS_PRODUCT_ID,
      POLAR_BUSINESS_ANNUAL_PRODUCT_ID: process.env.POLAR_BUSINESS_ANNUAL_PRODUCT_ID,
      POLAR_TEAM_BUSINESS_MONTHLY_PRODUCT_ID: process.env.POLAR_TEAM_BUSINESS_MONTHLY_PRODUCT_ID,
      POLAR_TEAM_BUSINESS_ANNUAL_PRODUCT_ID: process.env.POLAR_TEAM_BUSINESS_ANNUAL_PRODUCT_ID,
      POLAR_PAGE_BLOCKS_PRODUCT_ID: process.env.POLAR_PAGE_BLOCKS_PRODUCT_ID,
      POLAR_MONTHLY_PAGE_BLOCKS_PRODUCT_ID: process.env.POLAR_MONTHLY_PAGE_BLOCKS_PRODUCT_ID,
      POLAR_MONTHLY_PAGE_BLOCKS_ADD_PRODUCT_ID:
        process.env.POLAR_MONTHLY_PAGE_BLOCKS_ADD_PRODUCT_ID,
      POLAR_PAGE_OVERAGE_PRODUCT_ID: process.env.POLAR_PAGE_OVERAGE_PRODUCT_ID,
      POLAR_DOMAINS_PRODUCT_ID: process.env.POLAR_DOMAINS_PRODUCT_ID,
      POLAR_DOMAINS_ADD_PRODUCT_ID: process.env.POLAR_DOMAINS_ADD_PRODUCT_ID,
      POLAR_AUTO_REFUNDS: process.env.POLAR_AUTO_REFUNDS,
      POLAR_AUTO_REFUND_MAX_CENTS: process.env.POLAR_AUTO_REFUND_MAX_CENTS,
      DOMAIN_DNS_SERVERS: process.env.DOMAIN_DNS_SERVERS,
      FILE_DROP_PROXY_URL: process.env.FILE_DROP_PROXY_URL,
      EDGE_SECRET: process.env.EDGE_SECRET,
      EDGE_URL: process.env.EDGE_URL,
      SHARE_PREVIEW_ORIGIN: process.env.SHARE_PREVIEW_ORIGIN,
      TURNSTILE_SITE_KEY: process.env.TURNSTILE_SITE_KEY,
      TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY,
      WEB_RISK_API_KEY: process.env.WEB_RISK_API_KEY,
      WAIT_MAX_HELD: process.env.WAIT_MAX_HELD,
      WAIT_MAX_HELD_PER_ACCOUNT: process.env.WAIT_MAX_HELD_PER_ACCOUNT,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      AI_API_BASE_URL: process.env.AI_API_BASE_URL,
      OBJECT_STORAGE_ENDPOINT: process.env.OBJECT_STORAGE_ENDPOINT,
      OBJECT_STORAGE_REGION: process.env.OBJECT_STORAGE_REGION,
      OBJECT_STORAGE_BUCKET: process.env.OBJECT_STORAGE_BUCKET,
      OBJECT_STORAGE_ACCESS_KEY_ID: process.env.OBJECT_STORAGE_ACCESS_KEY_ID,
      OBJECT_STORAGE_SECRET_ACCESS_KEY: process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY,
      GOOGLE_OAUTH_CLIENT_ID: process.env.GOOGLE_OAUTH_CLIENT_ID,
      GOOGLE_OAUTH_CLIENT_SECRET: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
      SMTP_HOST: process.env.SMTP_HOST,
      SMTP_PORT: process.env.SMTP_PORT,
      SMTP_SECURE: process.env.SMTP_SECURE,
      SMTP_USER: process.env.SMTP_USER,
      SMTP_PASS: process.env.SMTP_PASS,
      SES_CONFIGURATION_SET: process.env.SES_CONFIGURATION_SET,
      EMAIL_FROM: process.env.EMAIL_FROM,
      AGENT_EMAIL_FROM: process.env.AGENT_EMAIL_FROM,
      SUPPORT_ALERT_EMAIL: process.env.SUPPORT_ALERT_EMAIL || undefined,
      QUOTA_EMAILS_ENABLED: process.env.QUOTA_EMAILS_ENABLED,
      WELCOME_EMAILS_ENABLED: process.env.WELCOME_EMAILS_ENABLED,
      AGENT_REGISTER_RATE_LIMIT: process.env.AGENT_REGISTER_RATE_LIMIT,
      AGENT_REGISTER_RATE_WINDOW_MS: process.env.AGENT_REGISTER_RATE_WINDOW_MS,
      AGENT_IDJAG_RATE_LIMIT: process.env.AGENT_IDJAG_RATE_LIMIT,
      AGENT_IDJAG_PROVIDERS: process.env.AGENT_IDJAG_PROVIDERS,
      AGENT_IDJAG_MAX_AUTH_AGE_SECONDS: process.env.AGENT_IDJAG_MAX_AUTH_AGE_SECONDS,
      AGENT_IDJAG_ORG_ISSUER_PREFIXES: process.env.AGENT_IDJAG_ORG_ISSUER_PREFIXES,
      AGENT_ASSERTION_SIGNING_KEY: process.env.AGENT_ASSERTION_SIGNING_KEY,
      AGENT_ASSERTION_SIGNING_KID: process.env.AGENT_ASSERTION_SIGNING_KID,
      AGENT_ASSERTION_PREVIOUS_PUBLIC_JWK: process.env.AGENT_ASSERTION_PREVIOUS_PUBLIC_JWK,
      AGENT_POW_SECRET: process.env.AGENT_POW_SECRET,
      AGENT_POW_SECRET_PREVIOUS: process.env.AGENT_POW_SECRET_PREVIOUS,
      AGENT_POW_DIFFICULTY: process.env.AGENT_POW_DIFFICULTY,
      AGENT_POW_COUNT: process.env.AGENT_POW_COUNT,
      AGENT_ANONYMOUS_ENABLED: process.env.AGENT_ANONYMOUS_ENABLED,
      AGENT_ANONYMOUS_GLOBAL_RATE: process.env.AGENT_ANONYMOUS_GLOBAL_RATE,
      AGENT_REGISTER_WIDE_RATE_LIMIT: process.env.AGENT_REGISTER_WIDE_RATE_LIMIT,
      AGENT_MAX_LIVE_ANONYMOUS: process.env.AGENT_MAX_LIVE_ANONYMOUS,
      AGENT_MAX_PENDING_PER_LOGIN_HINT: process.env.AGENT_MAX_PENDING_PER_LOGIN_HINT,
      AGENT_MAX_PENDING_OTP_PER_EMAIL: process.env.AGENT_MAX_PENDING_OTP_PER_EMAIL,
    });
  }
  return _serverEnv;
}
