import { createHmac } from "node:crypto";
import { isbot } from "isbot";
import type { SendOptions, SendResult } from "@/lib/forwarding/send";
import type { Outgoing } from "@/lib/forwarding/relay";
import { checkForwardUrl } from "@/lib/forwarding/target";
import type { NetworkBlockSurface } from "@/lib/supabase/database";
import { rateLimitIpBucket, rateLimitWideIpBucket, type RateLimitInfo } from "@/lib/rate-limit";
import {
  SENDER_LIMITS as LIMITS,
  SENDER_ANSWER_BYTES,
  SENDER_TIMEOUT_MS,
  SENDER_USER_AGENT,
  parseSenderRequest,
  type SenderAnswer,
  type SenderNoAnswer,
  type SenderRefusal,
  type SenderRefusalCode,
} from "./sender";

/**
 * POST /api/tools/send: the free webhook sender and the Zapier webhook tester
 * send one request a visitor describes and get back what the target answered.
 * Anonymous, so everything that keeps it from being a free relay is here:
 *
 * - only our own pages may call it (the Origin header), and not crawlers or
 *   scripted clients (isbot, as guest endpoint creation does);
 * - staff can pause it for everyone (the `tools_send` switch on
 *   /ops/switches) and refuse networks (the `tools_send` network-block
 *   surface; a send to one of our capture URLs also answers to the
 *   `guest_captures` surface, because the receiver only sees the proxy);
 * - per client address, per network, per target and in total, it is rate
 *   limited (SENDER_LIMITS in sender.ts, which says why those numbers),
 *   every limit looked at before any is counted;
 * - it sends through forwarding's own path (sendForward): the notify proxy
 *   when one is configured, so the target sees Cloudflare and never this
 *   box, otherwise (development only: production refuses without the proxy)
 *   directly to addresses checked against private and reserved ranges;
 *   https only, our own app hosts refused, sizes and time capped;
 * - nothing about the request (URL, headers, body) or the answer is stored,
 *   logged or reported. The per-target limit's key is a hash of the target,
 *   never the URL, because a webhook URL is a credential. Only our own
 *   failures go to reportError, without the request.
 *
 * The route file wires in the real limiter, sender and settings; tests pass
 * their own.
 */

/**
 * The JSON body a page sends. Above what the largest valid request escapes
 * to (100 KB of control characters is 600 KB as \u escapes, plus 30 headers
 * of 4,096 characters and the URL), so the parsed request's own limits are
 * the ones a visitor meets, with their own messages.
 */
const MAX_REQUEST_BYTES = 1024 * 1024;

export interface ToolSendDeps {
  send: (outgoing: Outgoing, options: SendOptions) => Promise<SendResult>;
  /** The send settings forwarding uses (proxy, private targets). */
  sendOptions: () => SendOptions;
  /**
   * One rate limit: with `peek`, whether it would allow one more send now,
   * counting nothing; without, counts the send (refusing past the limit).
   */
  limit: (key: string, max: number, windowMs: number, peek: boolean) => Promise<RateLimitInfo>;
  /** The client address the rate limits and network blocks key on. */
  clientIp: (request: Request) => string;
  /** Whether a network block refuses this request at `surface` (counted when it does). */
  networkBlocked: (request: Request, surface: NetworkBlockSurface) => Promise<boolean>;
  /** Whether staff paused the free sender (/ops/switches). */
  paused: () => Promise<boolean>;
  /** Whether sending needs the notify proxy (production): without it, refuse. */
  requireProxy: () => boolean;
  /** Our own site origins: webhooks.cc, and mailhooks.cc when configured. */
  siteOrigins: () => string[];
  /** The receiver's public URL (NEXT_PUBLIC_WEBHOOK_URL). */
  receiverUrl: () => string | undefined;
  /**
   * Whether the endpoint with this slug has no account (a guest endpoint or
   * an unclaimed agent sandbox), which is all a `guest_captures` block
   * covers. Throws when it cannot tell.
   */
  isGuestEndpoint: (slug: string) => Promise<boolean>;
  /** The key the per-target limit's hashes are made with (an HMAC), so a short hook id cannot be guessed back. */
  targetKeySecret: () => string;
  reportError: (where: string, error?: unknown) => void;
  now?: () => number;
}

const STATUS: Record<SenderRefusalCode, number> = {
  invalid: 400,
  too_large: 413,
  origin: 403,
  automated_client: 403,
  network_blocked: 403,
  rate_limited: 429,
  paused: 503,
  unavailable: 503,
};

/** What a visitor on a blocked network reads; the support address stays open. */
const NETWORK_BLOCKED =
  "Requests from your network are blocked here. If you think this is a mistake, write to support@webhooks.cc.";
export const SENDER_PAUSED =
  "The free sender is paused for now. Try again later, or send the request with curl from your own machine.";
const UNAVAILABLE = "The free sender is not working right now. Try again later.";

function refuse(
  code: SenderRefusalCode,
  error: string,
  extra: Partial<SenderRefusal> = {},
  headers: Record<string, string> = {}
): Response {
  const body: SenderRefusal = { error, code, ...extra };
  return Response.json(body, {
    status: STATUS[code],
    headers: { "cache-control": "no-store", ...headers },
  });
}

/** Host and port in the form two URLs compare by. */
function hostKey(url: URL): string {
  return url.hostname.toLowerCase().replace(/\.$/, "");
}

function sameOrigin(a: URL, b: URL): boolean {
  const port = (url: URL) => url.port || (url.protocol === "https:" ? "443" : "80");
  return hostKey(a) === hostKey(b) && port(a) === port(b);
}

function parseUrl(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * Hosts where each webhook URL belongs to someone else, so the per-target
 * limit counts each webhook on its own rather than the host: one visitor's
 * tests must never use up everyone's Slack or Discord. The path is what
 * names the webhook on most of these (the query is left out, so adding one
 * does not make a fresh target); `webhookId` folds the spellings that reach
 * the same webhook on the rest.
 */
const SHARED_WEBHOOK_HOSTS = new Set([
  "hooks.slack.com",
  "discord.com",
  "discordapp.com",
  "ptb.discord.com",
  "canary.discord.com",
  "chat.googleapis.com",
  "api.telegram.org",
  "webhook.site",
  "maker.ifttt.com",
  "outlook.office.com",
  "hooks.airtable.com",
]);
const SHARED_WEBHOOK_HOST_PATTERNS = [
  /\.webhook\.office\.com$/,
  /^hook\.[a-z0-9-]+\.make\.com$/,
  /\.m\.pipedream\.net$/,
];

function isSharedWebhookHost(host: string): boolean {
  return (
    SHARED_WEBHOOK_HOSTS.has(host) ||
    SHARED_WEBHOOK_HOST_PATTERNS.some((pattern) => pattern.test(host))
  );
}

/**
 * 32 hex characters of an HMAC-SHA256: enough to tell targets apart, and
 * nothing to read back. Keyed, because a Zapier hook id is a few characters
 * and a plain hash of it could be guessed back from the limiter's store.
 */
function hashed(value: string, secret: string): string {
  return createHmac("sha256", secret).update(value).digest("hex").slice(0, 32);
}

/**
 * What names one webhook on a shared host, so another spelling of the same
 * URL is not a fresh target: Discord's webhook id (with or without an API
 * version, the token, or a /slack or /github suffix), a Telegram bot's token
 * whatever method is called, a webhook.site token whatever path follows it,
 * and a Pipedream source by its host. Elsewhere the path, with repeated and
 * trailing slashes folded.
 */
function webhookId(host: string, pathname: string): string {
  const path = pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  if (/(^|\.)discord(app)?\.com$/.test(host)) {
    const id = /^\/api(?:\/v\d+)?\/webhooks\/(\d+)/.exec(path)?.[1];
    if (id) return `discord:${id}`;
  }
  if (host === "api.telegram.org") {
    const bot = /^\/(bot[^/]+)/.exec(path)?.[1];
    if (bot) return `telegram:${bot}`;
  }
  if (host === "webhook.site") {
    const token = /^\/([^/]+)/.exec(path)?.[1];
    if (token) return `webhook.site:${token}`;
  }
  if (host.endsWith(".m.pipedream.net")) return `pipedream:${host}`;
  return path ? `path:${host}${path}` : "";
}

export interface Target {
  /** "url": one webhook on a shared host; "host": a whole site. */
  scope: "url" | "host";
  /** The limiter key: a hash, never the URL or any part of it. */
  key: string;
}

/**
 * What the per-target limit counts: the endpoint on our receiver, the hook
 * on Zapier, the path on other shared webhook hosts, the host anywhere else.
 * Hashed, because a webhook URL is a credential and the limiter keeps its
 * key (in Redis or memory) for the window.
 */
export function targetKey(url: URL, receiverUrl: string | undefined, secret: string): Target {
  const target = (scope: Target["scope"], id: string): Target => ({
    scope,
    key: `${scope}:${hashed(id, secret)}`,
  });
  const host = hostKey(url);
  const receiver = parseUrl(receiverUrl);
  if (receiver && sameOrigin(url, receiver)) {
    const slug = /^\/w\/([^/]+)/.exec(url.pathname)?.[1];
    return slug ? target("url", `receiver:${slug}`) : target("host", `host:${host}`);
  }
  if (host === "hooks.zapier.com" || host === "zapier.com") {
    const hook = /^\/hooks\/catch\/(\d+)\/([A-Za-z0-9,]+)/.exec(url.pathname);
    if (hook) {
      // One URL can name several hooks ("a,b"), each fired once: the same set
      // in another order, or with a repeat, is the same target.
      const ids = [...new Set(hook[2].split(",").filter(Boolean))].sort().join(",");
      if (ids) return target("url", `zapier:${hook[1]}/${ids}`);
    }
  }
  if (isSharedWebhookHost(host)) {
    const id = webhookId(host, url.pathname);
    if (id) return target("url", id);
  }
  return target("host", `host:${host}`);
}

/**
 * Whether the URL is one of our own app hosts (webhooks.cc, mailhooks.cc and
 * their subdomains), other than the receiver. A send to the app would reach
 * our API from the proxy's address instead of the visitor's, past the
 * limits and blocks that key on it, and could call this route again.
 */
export function isOwnAppUrl(
  url: URL,
  siteOrigins: readonly string[],
  receiverUrl: string | undefined
): boolean {
  const receiver = parseUrl(receiverUrl);
  if (receiver && sameOrigin(url, receiver)) return false;
  const host = hostKey(url);
  return siteOrigins.some((origin) => {
    const site = parseUrl(origin);
    if (!site) return false;
    const siteHost = hostKey(site);
    if (siteHost === "localhost" || /^[\d.]+$/.test(siteHost)) return sameOrigin(url, site);
    return host === siteHost || host.endsWith(`.${siteHost}`);
  });
}

function isReceiverUrl(url: URL, receiverUrl: string | undefined): boolean {
  const receiver = parseUrl(receiverUrl);
  return receiver !== null && sameOrigin(url, receiver);
}

type Read = { ok: true; text: string } | { ok: false; reason: "too_large" | "aborted" };

/**
 * The request body, read up to `max` bytes. A client that goes away
 * mid-upload is the client's own doing, answered 400 and never reported.
 */
async function readCapped(request: Request, max: number): Promise<Read> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > max) return { ok: false, reason: "too_large" };
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        // Stop reading; the rest is never needed.
        void reader.cancel().catch(() => {});
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "aborted" };
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}

function retryAfterSeconds(info: RateLimitInfo, now: number): number {
  return Math.max(1, Math.ceil(info.reset - now / 1000));
}

/** Failures of our own sending path rather than of the target. */
function isOwnFailure(error: string): boolean {
  return /^(The forwarding proxy|Forwarding is not configured)/.test(error);
}

interface Limit {
  key: string;
  max: number;
  windowMs: number;
  message: string;
}

/** The limits on the sender's own address and network, in the order a refusal names them. */
function addressLimits(clientIp: string): Limit[] {
  const ip = rateLimitIpBucket(clientIp);
  const wide = rateLimitWideIpBucket(clientIp);
  return [
    {
      key: `ip:tools-send-minute:${ip}`,
      ...LIMITS.perMinute,
      message: `You can send ${LIMITS.perMinute.max} requests a minute from here.`,
    },
    {
      key: `ip:tools-send-day:${ip}`,
      ...LIMITS.perDay,
      message: `You have sent ${LIMITS.perDay.max} requests today, the most this free tool sends for one address in a day.`,
    },
    {
      key: `ipwide:tools-send-day:${wide}`,
      ...LIMITS.perNetworkDay,
      message: `Your network has sent ${LIMITS.perNetworkDay.max} requests today, the most this free tool sends for one network in a day.`,
    },
  ];
}

/** Every limit one send counts against, in the order a refusal names them. */
function limitsFor(clientIp: string, target: Target): Limit[] {
  return [
    ...addressLimits(clientIp),
    {
      key: `tools-send-target:${target.key}`,
      ...LIMITS.perTarget,
      message:
        target.scope === "url"
          ? `This webhook URL has had ${LIMITS.perTarget.max} requests from this tool in the last hour, counting every visitor.`
          : `This site has had ${LIMITS.perTarget.max} requests from this tool in the last hour, counting every visitor and every URL on its host. The limit keeps the tool from being used to flood a site.`,
    },
    {
      key: "tools-send-global",
      ...LIMITS.global,
      message: "The free sender is busy. Try again in a few minutes.",
    },
  ];
}

/** The receiver's slug rule (is_valid_slug in apps/receiver-rs). */
const SLUG = /^[a-zA-Z0-9_-]{1,50}$/;

/** True unless the slug names an endpoint that is known to have an account. */
async function guestEndpointOrUnknown(deps: ToolSendDeps, slug: string): Promise<boolean> {
  if (!SLUG.test(slug)) return true;
  try {
    return await deps.isGuestEndpoint(slug);
  } catch {
    return true;
  }
}

function rateLimited(limit: Limit, info: RateLimitInfo, now: number): Response {
  const retryAfter = retryAfterSeconds(info, now);
  return refuse(
    "rate_limited",
    limit.message,
    { retryAfter },
    { "retry-after": String(retryAfter) }
  );
}

export async function handleToolSend(request: Request, deps: ToolSendDeps): Promise<Response> {
  const now = deps.now ?? Date.now;

  // Other sites' pages, and scripts that set no Origin, cannot use it.
  const origin = request.headers.get("origin");
  if (!origin || !deps.siteOrigins().includes(origin)) {
    return refuse("origin", "This sender works only from the webhooks.cc tool pages.");
  }
  const userAgent = request.headers.get("user-agent");
  if (!userAgent || isbot(userAgent)) {
    return refuse(
      "automated_client",
      "Automated clients cannot use the free sender. Send from your own HTTP client instead."
    );
  }

  if (await deps.paused()) return refuse("paused", SENDER_PAUSED);
  const options = deps.sendOptions();
  if (deps.requireProxy() && !options.proxy) {
    // Sending directly would show an anonymous visitor this box's address.
    deps.reportError("[tools/send] no notify proxy is configured, so the sender is off");
    return refuse("unavailable", UNAVAILABLE);
  }
  if (await deps.networkBlocked(request, "tools_send")) {
    return refuse("network_blocked", NETWORK_BLOCKED);
  }

  // An address past its own limits is refused before its body is read, so a
  // flood of large bodies costs no parsing. Nothing is counted yet.
  const clientIp = deps.clientIp(request);
  for (const limit of addressLimits(clientIp)) {
    const info = await deps.limit(limit.key, limit.max, limit.windowMs, true);
    if (!info.allowed) return rateLimited(limit, info, now());
  }

  const read = await readCapped(request, MAX_REQUEST_BYTES);
  if (!read.ok) {
    return read.reason === "too_large"
      ? refuse("too_large", "The request is larger than the sender accepts.")
      : refuse("invalid", "The request did not arrive in full. Try again.");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(read.text);
  } catch {
    return refuse("invalid", "The request is not valid JSON.");
  }
  const parsed = parseSenderRequest(raw);
  if (!parsed.ok) {
    return refuse("invalid", parsed.problem, parsed.field ? { field: parsed.field } : {});
  }
  const { request: send, dropped } = parsed;

  const receiverUrl = deps.receiverUrl();
  const check = checkForwardUrl(send.url, {
    allowPrivate: options.allowPrivate,
    allowOwnReceiver: true,
    receiverUrl,
  });
  if (!check.ok) return refuse("invalid", check.reason, { field: "url" });
  if (isOwnAppUrl(check.url, deps.siteOrigins(), receiverUrl)) {
    return refuse(
      "invalid",
      "The sender does not send to webhooks.cc itself. Use your own server's URL, or a capture URL.",
      { field: "url" }
    );
  }
  // Look at every limit first and count only when all allow the send, so a
  // send one limit refuses never uses up the others (a person's own
  // allowance, a target's hour, the total).
  const limits = limitsFor(clientIp, targetKey(check.url, receiverUrl, deps.targetKeySecret()));
  for (const limit of limits) {
    const info = await deps.limit(limit.key, limit.max, limit.windowMs, true);
    if (!info.allowed) return rateLimited(limit, info, now());
  }

  // The receiver sees the proxy, not the visitor, so a network blocked from
  // guest captures is refused here before its send reaches a guest capture
  // URL. Only a guest endpoint, as at the receiver: a block never refuses
  // what is sent to an account's endpoint. When the endpoint cannot be
  // looked up, the refusal stands, and so it does for any capture URL that
  // does not name an endpoint we can find as written (an encoded or odd
  // slug the receiver might still read as a guest's).
  const slug = isReceiverUrl(check.url, receiverUrl)
    ? (/^\/w\/([^/]*)/.exec(check.url.pathname)?.[1] ?? "")
    : null;
  if (slug !== null && (await guestEndpointOrUnknown(deps, slug))) {
    if (await deps.networkBlocked(request, "guest_captures")) {
      return refuse("network_blocked", NETWORK_BLOCKED);
    }
  }

  for (const limit of limits) {
    // Another send may have counted between the look and here. A refusal
    // now leaves the limits before it counted: rare, and only ever errs
    // toward fewer sends.
    const info = await deps.limit(limit.key, limit.max, limit.windowMs, false);
    if (!info.allowed) return rateLimited(limit, info, now());
  }

  const headers = send.headers.some(([name]) => name.toLowerCase() === "user-agent")
    ? send.headers
    : [...send.headers, ["user-agent", SENDER_USER_AGENT] as [string, string]];
  const result = await deps.send(
    {
      method: send.method,
      url: check.url.toString(),
      headers,
      body: send.body === null ? null : Buffer.from(send.body, "utf8"),
      mode: "relay",
    },
    {
      ...options,
      timeoutMs: SENDER_TIMEOUT_MS,
      answer: { maxBytes: SENDER_ANSWER_BYTES },
      allowOwnReceiver: true,
    }
  );

  if (result.error !== null || result.status === null) {
    const error = result.error ?? "No answer arrived.";
    if (isOwnFailure(error)) {
      // A configuration or proxy problem: ours to fix. The message names no URL.
      deps.reportError("[tools/send] the sending path failed", new Error(error));
      return refuse("unavailable", UNAVAILABLE);
    }
    const body: SenderNoAnswer = {
      sent: false,
      code: /^No answer within/.test(error) ? "timeout" : "unreachable",
      error,
      durationMs: result.durationMs,
      dropped,
    };
    return Response.json(body, { headers: { "cache-control": "no-store" } });
  }

  const answer = result.answer ?? { headers: null, body: result.excerpt ?? "", truncated: false };
  const location = answer.headers?.find(([name]) => name.toLowerCase() === "location")?.[1] ?? null;
  const body: SenderAnswer = {
    sent: true,
    status: result.status,
    durationMs: result.durationMs,
    headers: answer.headers,
    body: answer.body,
    truncated: answer.truncated,
    location: result.status >= 300 && result.status < 400 ? location : null,
    dropped,
  };
  return Response.json(body, { headers: { "cache-control": "no-store" } });
}

export { LIMITS };
