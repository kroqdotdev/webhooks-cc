/**
 * Cloudflare Worker: outbound delivery proxy.
 *
 * The web app POSTs here instead of directly to a destination, so the
 * destination sees a Cloudflare edge IP instead of the origin server's real
 * IP.
 *
 * Two modes; a request without one of them is refused (400):
 * - Forwarding (`X-Proxy-Mode: forward`, the web app's email forwarding,
 *   apps/web/lib/forwarding): the content type and the Standard Webhooks
 *   headers pass through, the body goes on as the exact bytes it came as
 *   (never decoded as text: a SendGrid or Mailgun form carries binary files,
 *   apps/web/lib/forwarding/notify-proxy.test.ts checks it), redirects are
 *   not followed, and the answer is
 *   always JSON: `{ status, body, durationMs, retryAfter }` with the
 *   destination's status, the start of its body, its own time and its
 *   Retry-After header, or `{ error }` when it could not be reached.
 * - Relay (`X-Proxy-Mode: relay`, forwarding a captured HTTP request as
 *   received, or JSON with the owner's headers): the body is JSON
 *   `{ url, method, headers, body }` with the body in base64 and the target
 *   inside (no X-Target-URL), and the request goes out with that method, those headers (minus
 *   hop-by-hop ones) and those exact bytes. Answers like forward mode.
 *   An envelope may also carry `answer: { maxBytes }` (the free webhook
 *   sender, apps/web/app/api/tools/send): the answer then adds the response
 *   headers (without Set-Cookie) and up to maxBytes (64 KB at most) of the body
 *   as text with a `truncated` flag, also when the body stops part way; and
 *   `timeoutMs`, which can only shorten the 15 s wait.
 */

interface Env {
  NOTIFY_SECRET: string;
}

const BLOCKED_PORTS = new Set([22, 25, 53, 110, 143, 445, 3306, 5432, 6379]);

/** Headers a forwarded delivery keeps; everything else is dropped. */
const FORWARD_HEADERS = [
  "content-type",
  "user-agent",
  "webhook-id",
  "webhook-timestamp",
  "webhook-signature",
];
/**
 * Above the largest email JSON the web app can build (its text and HTML parts
 * are capped at 256 KB each and headers at 512 KB, but JSON escaping can
 * multiply them); the web app refuses anything larger before sending.
 */
const MAX_FORWARD_BODY = 10 * 1024 * 1024;
/** A relay envelope carries the body in base64 (4/3 of it) plus the headers. */
const MAX_RELAY_ENVELOPE = 15 * 1024 * 1024;
const RELAY_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
/** Never relayed: connection-level headers, and what fetch sets itself. */
const RELAY_DROPPED_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "expect",
]);
const FORWARD_TIMEOUT_MS = 15_000;
const EXCERPT_BYTES = 1024;
/** The most an envelope's `answer.maxBytes` can ask for. */
const ANSWER_MAX_BYTES = 64 * 1024;
const ANSWER_MAX_HEADERS = 100;
const ANSWER_HEADER_VALUE_MAX = 2048;

function isBlockedUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }

  // HTTPS only
  if (parsed.protocol !== "https:") return true;

  // No IP literals — require real hostnames
  const host = parsed.hostname;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  if (host.startsWith("[") || host.includes(":")) return true;

  // Block localhost aliases
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return true;

  // Block dangerous ports
  if (parsed.port && BLOCKED_PORTS.has(Number(parsed.port))) return true;

  return false;
}

/** Compares in time that does not depend on where the strings differ. */
function sameSecret(given: string | null, expected: string): boolean {
  if (!given || !expected) return false;
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ b[i];
  return diff === 0;
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Up to `limit` bytes of a response body as text, and whether it went on.
 * One byte past the limit is read to tell the two apart. With `keepPartial`,
 * a body that stops arriving (the timeout, a dropped connection) counts as
 * cut short; without, it throws.
 */
async function readText(
  response: Response,
  limit: number,
  keepPartial: boolean
): Promise<{ text: string | null; truncated: boolean }> {
  if (!response.body) return { text: null, truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let broken = false;
  try {
    while (size <= limit) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      size += value.length;
    }
  } catch (error) {
    if (!keepPartial) throw error;
    broken = true;
  }
  await reader.cancel().catch(() => {});
  if (size === 0) return { text: null, truncated: broken };
  const bytes = new Uint8Array(Math.min(size, limit));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, bytes.length - offset);
    bytes.set(part, offset);
    offset += part.length;
    if (offset >= bytes.length) break;
  }
  // Postgres text cannot hold NUL, and the web app stores this excerpt.
  return {
    text: new TextDecoder().decode(bytes).replaceAll("\u0000", ""),
    truncated: broken || size > limit,
  };
}

/** Response headers for the webhook sender: no cookies, bounded. */
function answerHeaders(response: Response): [string, string][] {
  const pairs: [string, string][] = [];
  for (const [name, value] of response.headers) {
    if (name === "set-cookie" || name === "set-cookie2") continue;
    pairs.push([name, value.slice(0, ANSWER_HEADER_VALUE_MAX)]);
    if (pairs.length >= ANSWER_MAX_HEADERS) break;
  }
  return pairs;
}

/** Makes one delivery and describes how it went, in the JSON every mode answers with. */
async function deliver(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  /** Bytes of the response body to hand back, with its headers; null for the excerpt only. */
  answerBytes: number | null
): Promise<Response> {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const durationMs = Date.now() - started;
    // The free sender shows what arrived; a forwarded delivery fails and is retried.
    const { text, truncated } = await readText(
      response,
      answerBytes ?? EXCERPT_BYTES,
      answerBytes !== null
    );
    return json({
      status: response.status,
      body: text,
      ...(answerBytes !== null && { truncated, headers: answerHeaders(response) }),
      durationMs,
      // A throttled destination's wait, passed on so the web app waits that long.
      retryAfter: response.headers.get("retry-after")?.slice(0, 64) ?? null,
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return json({
      error: timedOut
        ? `No answer within ${Math.round(timeoutMs / 1000)} s.`
        : "The connection failed.",
    });
  }
}

async function forward(request: Request, targetUrl: string): Promise<Response> {
  if (isBlockedUrl(targetUrl)) return json({ error: "The URL is not allowed." });
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_FORWARD_BODY) return json({ error: "The body is larger than 10 MB." });
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_FORWARD_BODY) return json({ error: "The body is larger than 10 MB." });

  const headers = new Headers();
  for (const name of FORWARD_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  return deliver(targetUrl, { method: "POST", headers, body }, FORWARD_TIMEOUT_MS, null);
}

interface RelayEnvelope {
  url: string;
  method: string;
  headers: [string, string][];
  body: string | null;
  /** Bytes of the response body to hand back, with its headers; null for the excerpt only. */
  answerBytes: number | null;
  timeoutMs: number;
}

function parseRelayEnvelope(raw: string): RelayEnvelope | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const { url, method, headers, body, answer, timeoutMs } = data as Record<string, unknown>;
  if (typeof url !== "string" || url.length === 0 || url.length > 4096) return null;
  if (typeof method !== "string" || !RELAY_METHODS.has(method)) return null;
  if (!Array.isArray(headers)) return null;
  const pairs: [string, string][] = [];
  for (const pair of headers) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      typeof pair[0] !== "string" ||
      typeof pair[1] !== "string"
    ) {
      return null;
    }
    pairs.push([pair[0], pair[1]]);
  }
  if (body !== null && typeof body !== "string") return null;
  let answerBytes: number | null = null;
  if (answer !== undefined) {
    const maxBytes = (answer as { maxBytes?: unknown } | null)?.maxBytes;
    if (typeof maxBytes !== "number" || !Number.isInteger(maxBytes) || maxBytes < 1) return null;
    answerBytes = Math.min(maxBytes, ANSWER_MAX_BYTES);
  }
  let timeout = FORWARD_TIMEOUT_MS;
  if (timeoutMs !== undefined) {
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 1) return null;
    timeout = Math.min(Math.ceil(timeoutMs), FORWARD_TIMEOUT_MS);
  }
  return { url, method, headers: pairs, body: body ?? null, answerBytes, timeoutMs: timeout };
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** The target travels inside the envelope, not in X-Target-URL. */
async function relay(request: Request): Promise<Response> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_RELAY_ENVELOPE) return json({ error: "The body is larger than 10 MB." });
  const raw = await request.text();
  if (raw.length > MAX_RELAY_ENVELOPE) return json({ error: "The body is larger than 10 MB." });
  const envelope = parseRelayEnvelope(raw);
  if (!envelope) return json({ error: "The relay request is malformed." });
  const targetUrl = envelope.url;
  if (isBlockedUrl(targetUrl)) return json({ error: "The URL is not allowed." });

  const body = envelope.body === null ? null : fromBase64(envelope.body);
  if (envelope.body !== null && !body) return json({ error: "The relay request is malformed." });
  if (body && body.byteLength > MAX_FORWARD_BODY) {
    return json({ error: "The body is larger than 10 MB." });
  }

  const headers = new Headers();
  for (const [name, value] of envelope.headers) {
    const lower = name.toLowerCase();
    if (RELAY_DROPPED_HEADERS.has(lower) || lower.startsWith("proxy-") || lower.startsWith("cf-")) {
      continue;
    }
    try {
      headers.append(name, value);
    } catch {
      // A name or value fetch refuses: leave it out rather than fail the delivery.
    }
  }

  const { method, timeoutMs, answerBytes } = envelope;
  return deliver(
    targetUrl,
    { method, headers, body: method === "GET" || method === "HEAD" ? null : body },
    timeoutMs,
    answerBytes
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    // Authenticate with shared secret
    if (!sameSecret(request.headers.get("X-Auth"), env.NOTIFY_SECRET)) {
      return new Response("Unauthorized", { status: 401 });
    }

    const mode = request.headers.get("X-Proxy-Mode");
    if (mode === "relay") return relay(request);
    if (mode !== "forward") return new Response("Unknown X-Proxy-Mode", { status: 400 });

    const targetUrl = request.headers.get("X-Target-URL");
    if (!targetUrl) {
      return new Response("Missing X-Target-URL", { status: 400 });
    }
    return forward(request, targetUrl);
  },
};
