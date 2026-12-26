import { shellQuote } from "./curl";

/**
 * The rules for the two tools that send through our server: the webhook
 * sender (any URL) and the Zapier webhook tester (Zapier catch hooks only).
 * A browser cannot make either request itself: an arbitrary URL rarely
 * answers a page from another site, and Zapier's catch hooks send no CORS
 * headers. So the page posts what the visitor describes to
 * /api/tools/send, which sends it once and hands back the answer.
 *
 * The page and the route read the same limits from here, so the page can
 * say what will be refused before anything is sent; the route checks again,
 * since anyone can call it.
 */

export const SENDER_TOOLS = ["webhook-sender", "zapier-webhook-tester"] as const;
export type SenderTool = (typeof SENDER_TOOLS)[number];

export const SENDER_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type SenderMethod = (typeof SENDER_METHODS)[number];

/** Zapier documents GET, PUT and POST for Catch Hook and Catch Raw Hook. */
export const ZAPIER_METHODS: readonly SenderMethod[] = ["POST", "PUT", "GET"];

export const SENDER_MAX_HEADERS = 30;
export const SENDER_MAX_BODY_BYTES = 100 * 1024;
export const SENDER_TIMEOUT_MS = 10_000;
/** How much of the answer's body comes back. */
export const SENDER_ANSWER_BYTES = 64 * 1024;
export const SENDER_MAX_URL_LENGTH = 2048;
const MAX_HEADER_NAME = 100;
const MAX_HEADER_VALUE = 4096;

/**
 * The limits, and why these numbers:
 *
 * - 10 a minute and 100 a day per client address (IPv6 by its /64): a person
 *   testing a handler sends a few times a minute at most, and a long session
 *   of trial and error stays under a hundred. More than that is a script,
 *   which should use its own HTTP client.
 * - 300 a day per network (IPv4 by its /24, IPv6 by its /48): one holder of
 *   many nearby addresses cannot multiply the per-address day and use up the
 *   total for everyone, while an office of people sharing a range still fits.
 * - 60 an hour per target, counted across every visitor: one site gets at
 *   most about one request a minute from this tool on average, however many
 *   addresses someone uses, so it is useless as a flood relay. The target is
 *   the host, except on hosts where each URL belongs to someone else (our own
 *   capture URLs, Zapier's catch hooks, Slack's and Discord's webhooks and
 *   the like, SHARED_WEBHOOK_HOSTS in send-server.ts): there it is the
 *   endpoint, hook or path, so one visitor's tests never use up another's.
 * - 2,000 an hour in total: a ceiling on what the tool can cost or send
 *   whatever else gets past the limits above, about one request every two
 *   seconds.
 *
 * Every limit is looked at before any is counted, so a send refused by one
 * never uses up the others.
 */
export const SENDER_LIMITS = {
  perMinute: { max: 10, windowMs: 60_000 },
  perDay: { max: 100, windowMs: 24 * 60 * 60_000 },
  perNetworkDay: { max: 300, windowMs: 24 * 60 * 60_000 },
  perTarget: { max: 60, windowMs: 60 * 60_000 },
  global: { max: 2000, windowMs: 60 * 60_000 },
} as const;

/** RFC 9110 token characters. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** Tab, visible ASCII and Latin-1: what Node and fetch accept in a header value. */
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

/**
 * Headers never sent on: the connection's own (the sender sets them),
 * and the ones that would claim to be a proxy or name a client address,
 * which a target might trust. The notify proxy's control headers are
 * dropped too, though in relay mode they would only reach the target.
 */
const DROPPED_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "expect",
  "forwarded",
  "via",
  "x-real-ip",
  "true-client-ip",
  "x-client-ip",
  "x-target-url",
  "x-auth",
  "x-proxy-mode",
  "x-sender-ip",
]);

/** Whether a header the visitor named is left out of the request. */
export function isDroppedHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    DROPPED_HEADERS.has(lower) ||
    lower.startsWith("x-forwarded-") ||
    lower.startsWith("cf-") ||
    lower.startsWith("proxy-")
  );
}

/** The user agent a send carries unless the visitor names one. */
export const SENDER_USER_AGENT = "webhooks.cc-tools/1.0 (+https://webhooks.cc/tools)";

export interface SenderRequest {
  tool: SenderTool;
  method: SenderMethod;
  url: string;
  /** In the order given, without the dropped ones. */
  headers: [string, string][];
  /** Null for no body. */
  body: string | null;
}

export type ParsedSenderRequest =
  | { ok: true; request: SenderRequest; dropped: string[] }
  | { ok: false; problem: string; field?: "url" | "headers" | "body" | "method" };

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Bytes as "100 KB". */
export function formatBytes(bytes: number): string {
  return bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} bytes`;
}

/**
 * Checks what a page posts to /api/tools/send. A problem names a header at
 * most, never a value, the URL or the body.
 */
export function parseSenderRequest(raw: unknown): ParsedSenderRequest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, problem: "The request is not a JSON object." };
  }
  const data = raw as Record<string, unknown>;

  const tool = data.tool;
  if (typeof tool !== "string" || !(SENDER_TOOLS as readonly string[]).includes(tool)) {
    return { ok: false, problem: "Unknown tool." };
  }

  const method = typeof data.method === "string" ? data.method.toUpperCase() : "";
  if (!(SENDER_METHODS as readonly string[]).includes(method)) {
    return {
      ok: false,
      field: "method",
      problem: `The method must be one of ${SENDER_METHODS.join(", ")}.`,
    };
  }

  const url = typeof data.url === "string" ? data.url.trim() : "";
  if (!url) return { ok: false, field: "url", problem: "Enter the URL to send to." };
  if (url.length > SENDER_MAX_URL_LENGTH) {
    return {
      ok: false,
      field: "url",
      problem: `The URL is longer than ${SENDER_MAX_URL_LENGTH.toLocaleString("en-US")} characters.`,
    };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return {
      ok: false,
      field: "url",
      problem: "Enter a full URL, like https://example.com/webhook.",
    };
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return { ok: false, field: "url", problem: "The URL must start with https://." };
  }

  const rawHeaders = data.headers ?? [];
  if (!Array.isArray(rawHeaders)) {
    return { ok: false, field: "headers", problem: "Headers must be a list of name and value." };
  }
  if (rawHeaders.length > SENDER_MAX_HEADERS) {
    return {
      ok: false,
      field: "headers",
      problem: `Send at most ${SENDER_MAX_HEADERS} headers.`,
    };
  }
  const headers: [string, string][] = [];
  const dropped: string[] = [];
  for (const pair of rawHeaders) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      typeof pair[0] !== "string" ||
      typeof pair[1] !== "string"
    ) {
      return { ok: false, field: "headers", problem: "Headers must be a list of name and value." };
    }
    const name = pair[0].trim();
    const value = pair[1].trim();
    if (!name || name.length > MAX_HEADER_NAME || !HEADER_NAME.test(name)) {
      return {
        ok: false,
        field: "headers",
        problem:
          "A header name can hold only letters, digits and !#$%&'*+-.^_`|~, up to 100 of them.",
      };
    }
    if (value.length > MAX_HEADER_VALUE || !HEADER_VALUE.test(value)) {
      return {
        ok: false,
        field: "headers",
        problem: `The value of ${name} is longer than ${MAX_HEADER_VALUE.toLocaleString("en-US")} characters or holds a line break or a character a header cannot carry.`,
      };
    }
    if (isDroppedHeader(name)) {
      if (!dropped.includes(name.toLowerCase())) dropped.push(name.toLowerCase());
      continue;
    }
    headers.push([name, value]);
  }

  let body: string | null = null;
  if (data.body !== undefined && data.body !== null) {
    if (typeof data.body !== "string") {
      return { ok: false, field: "body", problem: "The body must be text." };
    }
    body = data.body.length > 0 ? data.body : null;
  }
  if (body !== null && utf8Length(body) > SENDER_MAX_BODY_BYTES) {
    return {
      ok: false,
      field: "body",
      problem: `The body is larger than ${formatBytes(SENDER_MAX_BODY_BYTES)}.`,
    };
  }
  if (body !== null && method === "GET") {
    return {
      ok: false,
      field: "body",
      problem: "A GET request carries no body here. Choose POST, or clear the body.",
    };
  }

  if (tool === "zapier-webhook-tester") {
    const hook = parseZapierHookUrl(url);
    if (!hook.ok) return { ok: false, field: "url", problem: hook.problem };
    if (!ZAPIER_METHODS.includes(method as SenderMethod)) {
      return {
        ok: false,
        field: "method",
        problem: "Zapier's catch hooks take GET, PUT and POST.",
      };
    }
  }

  return {
    ok: true,
    request: { tool: tool as SenderTool, method: method as SenderMethod, url, headers, body },
    dropped,
  };
}

/** Hosts Zapier's own documentation gives catch hook URLs on. */
const ZAPIER_HOSTS = new Set(["hooks.zapier.com", "zapier.com"]);

/**
 * /hooks/catch/{user id}/{hook id}, with optional extra hook ids after
 * commas (Zapier triggers each at once) and an optional silent suffix.
 */
const ZAPIER_HOOK_PATH = /^\/hooks\/catch\/(\d+)\/([A-Za-z0-9]+(?:,[A-Za-z0-9]+)*)(\/silent)?\/?$/;

export const ZAPIER_URL_EXAMPLE = "https://hooks.zapier.com/hooks/catch/1234567/abcd123/";

export type ZapierHook =
  | {
      ok: true;
      url: string;
      userId: string;
      hookIds: string[];
      silent: boolean;
    }
  | { ok: false; problem: string };

/** A Zapier Catch Hook or Catch Raw Hook URL, as Zapier's documentation shows them. */
export function parseZapierHookUrl(raw: string): ZapierHook {
  const text = raw.trim();
  if (!text) return { ok: false, problem: "Paste the webhook URL from your Zap's trigger." };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, problem: `Paste the whole URL, starting with https://hooks.zapier.com/.` };
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (url.protocol !== "https:" || !ZAPIER_HOSTS.has(host) || url.port) {
    return {
      ok: false,
      problem:
        "This is not a Zapier webhook URL. Catch hook URLs start with https://hooks.zapier.com/hooks/catch/.",
    };
  }
  if (url.username || url.password) {
    return { ok: false, problem: "A Zapier webhook URL has no user name or password in it." };
  }
  const match = ZAPIER_HOOK_PATH.exec(url.pathname);
  if (!match) {
    return {
      ok: false,
      problem:
        "The path does not look like a catch hook: it should be /hooks/catch/ followed by two parts, like /hooks/catch/1234567/abcd123/.",
    };
  }
  return {
    ok: true,
    url: text,
    userId: match[1],
    hookIds: match[2].split(","),
    silent: Boolean(match[3]),
  };
}

/** What /api/tools/send answers when it sent the request and the target answered. */
export interface SenderAnswer {
  sent: true;
  status: number;
  durationMs: number;
  /** Null when our proxy could not pass them on. */
  headers: [string, string][] | null;
  body: string;
  truncated: boolean;
  /** A redirect's target, which the sender does not follow. */
  location: string | null;
  /** Header names the visitor gave that were left out. */
  dropped: string[];
}

/** It sent the request and no answer came. */
export interface SenderNoAnswer {
  sent: false;
  code: "timeout" | "unreachable";
  error: string;
  durationMs: number;
  dropped: string[];
}

/** Why the route refused before sending, with the HTTP status it answered. */
export type SenderRefusalCode =
  | "invalid"
  | "too_large"
  | "origin"
  | "automated_client"
  | "network_blocked"
  | "rate_limited"
  | "paused"
  | "unavailable";

export interface SenderRefusal {
  error: string;
  code: SenderRefusalCode;
  /** Which value was wrong, so the page can mark it. */
  field?: "url" | "headers" | "body" | "method";
  /** Seconds until a refused send may be tried again. */
  retryAfter?: number;
}

export type SenderResponse = SenderAnswer | SenderNoAnswer;

/** A curl command for the same request, for the page to show. */
export function senderCurl(request: {
  method: SenderMethod;
  url: string;
  headers: readonly (readonly [string, string])[];
  body: string | null;
}): string {
  const lines = [`curl -i -X ${request.method} ${shellQuote(request.url)}`];
  for (const [name, value] of request.headers) {
    lines.push(`-H ${shellQuote(`${name}: ${value}`)}`);
  }
  if (request.body !== null && request.body !== "") {
    // Not --data-binary, which reads a file for a body that starts with @.
    lines.push(`--data-raw ${shellQuote(request.body)}`);
  }
  return lines.join(" \\\n  ");
}

export type HeaderLines =
  { ok: true; headers: [string, string][] } | { ok: false; problem: string };

/**
 * Headers as typed on the page, one "Name: value" per line, names kept as
 * written. Empty lines are skipped, so no headers at all is fine.
 */
export function parseHeaderLines(text: string): HeaderLines {
  const headers: [string, string][] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) {
      return { ok: false, problem: `"${line.slice(0, 40)}" is not a header. Write Name: value.` };
    }
    const name = line.slice(0, colon).trim();
    if (!HEADER_NAME.test(name) || name.length > MAX_HEADER_NAME) {
      return { ok: false, problem: `"${name.slice(0, 40)}" is not a header name.` };
    }
    headers.push([name, line.slice(colon + 1).trim()]);
  }
  if (headers.length > SENDER_MAX_HEADERS) {
    return { ok: false, problem: `Send at most ${SENDER_MAX_HEADERS} headers.` };
  }
  return { ok: true, headers };
}

/** The headers with `extra` set: a header of the same name (any case) is replaced. */
export function withHeaders(
  headers: readonly [string, string][],
  extra: readonly (readonly [string, string])[]
): [string, string][] {
  const names = new Set(extra.map(([name]) => name.toLowerCase()));
  return [
    ...headers.filter(([name]) => !names.has(name.toLowerCase())),
    ...extra.map(([name, value]) => [name, value] as [string, string]),
  ];
}

export function hasHeader(headers: readonly [string, string][], name: string): boolean {
  const lower = name.toLowerCase();
  return headers.some(([key]) => key.toLowerCase() === lower);
}
