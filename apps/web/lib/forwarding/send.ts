import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { PROXY_CONTROL_HEADERS } from "./proxy-headers";
import type { Outgoing } from "./relay";
import { checkForwardUrl, resolveForwardTarget } from "./target";

/**
 * Sends one delivery. Through the notify proxy (a Cloudflare Worker,
 * infra/notify-proxy) when one is configured, so the box's IP stays hidden,
 * as notifications do; otherwise directly, with the connection pinned to
 * addresses checked by target.ts. Redirects are never followed: only a 2xx
 * from the URL itself counts as delivered.
 *
 * A POST with only the content type and Standard Webhooks headers (signed
 * JSON, chat, a mail provider's shape) uses the proxy's forward mode, which
 * sends the body's bytes as they are, so a form with a binary file arrives
 * intact; a relay (an HTTP request as received, or anything with the
 * owner's headers) its relay mode, which takes the method, headers and
 * base64 body as JSON.
 */

export interface SendResult {
  /** The response status, null when no response arrived. */
  status: number | null;
  durationMs: number;
  /** The start of the response body, for the dashboard. */
  excerpt: string | null;
  error: string | null;
  /** Seconds the destination asked us to wait (a 429's Retry-After), when it said. */
  retryAfterSeconds?: number | null;
  /** The whole answer, when `SendOptions.answer` asked for it and a response arrived. */
  answer?: SendAnswer;
}

/**
 * A response as the free webhook sender shows it: its headers and its body
 * as text, up to a limit.
 */
export interface SendAnswer {
  /**
   * The response headers in the order they came, without Set-Cookie. Null
   * when the notify proxy is older than this field and did not pass them.
   */
  headers: [string, string][] | null;
  /** The body as UTF-8 text (invalid bytes replaced, NUL removed), at most `maxBytes` of it. */
  body: string;
  /** True when the body went on past `maxBytes` or stopped part way, or (headers null) may have. */
  truncated: boolean;
}

export interface SendOptions {
  timeoutMs: number;
  proxy: { url: string; secret: string } | null;
  allowPrivate: boolean;
  /**
   * Read the response's headers and up to this many bytes of its body
   * (`SendResult.answer`), rather than only the excerpt. Relay mode only
   * through the proxy.
   */
  answer?: { maxBytes: number };
  /** Let the URL be the receiver's own (see checkForwardUrl). */
  allowOwnReceiver?: boolean;
}

/** The most a caller may ask `answer` to read; the notify proxy holds the same cap. */
export const ANSWER_MAX_BYTES = 64 * 1024;

/** Response headers never handed back: they set cookies for the target's own site. */
const ANSWER_DROPPED_HEADERS = new Set(["set-cookie", "set-cookie2"]);
/** At most this many response headers, each value cut at ANSWER_HEADER_VALUE_MAX characters. */
const ANSWER_MAX_HEADERS = 100;
const ANSWER_HEADER_VALUE_MAX = 2048;

/** Response header pairs as the sender hands them back: no cookies, bounded. */
export function answerHeaders(pairs: Iterable<readonly [string, string]>): [string, string][] {
  const kept: [string, string][] = [];
  for (const [name, value] of pairs) {
    if (ANSWER_DROPPED_HEADERS.has(name.toLowerCase())) continue;
    kept.push([name.toLowerCase(), value.slice(0, ANSWER_HEADER_VALUE_MAX)]);
    if (kept.length >= ANSWER_MAX_HEADERS) break;
  }
  return kept;
}

function answerText(bytes: Buffer): string {
  return bytes.toString("utf8").replaceAll("\u0000", "");
}

export const EXCERPT_BYTES = 1024;

export function isDelivered(result: SendResult): boolean {
  return (
    result.error === null && result.status !== null && result.status >= 200 && result.status < 300
  );
}

function excerptOf(bytes: Buffer): string | null {
  if (bytes.length === 0) return null;
  return bytes.subarray(0, EXCERPT_BYTES).toString("utf8").replaceAll("\u0000", "");
}

/** Retry-After as whole seconds: a number of seconds (rounded up) or an HTTP date. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | null {
  if (!value) return null;
  const text = value.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.ceil(Number(text));
  // An HTTP date names a weekday and a month; never read a bare number as one.
  if (!/[A-Za-z]/.test(text)) return null;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(Math.ceil((at - now) / 1000), 0) : null;
}

function describeError(error: unknown, timeoutMs: number): string {
  const err = error as { name?: string; code?: string; message?: string; cause?: unknown };
  const code = err.code ?? (err.cause as { code?: string } | undefined)?.code;
  if (err.name === "TimeoutError" || err.name === "AbortError" || err.message === "timeout") {
    return `No answer within ${Math.max(1, Math.round(timeoutMs / 1000))} s.`;
  }
  switch (code) {
    case "ECONNREFUSED":
      return "The connection was refused.";
    case "ECONNRESET":
      return "The connection was reset.";
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "The host name could not be resolved.";
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "The host could not be reached.";
  }
  if (code && /^(CERT_|ERR_TLS|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED)/.test(code)) {
    return `TLS certificate problem (${code}).`;
  }
  return err.message ? err.message.slice(0, 300) : "The request failed.";
}

/**
 * The Worker's fetch never throws for a host it cannot reach: Cloudflare
 * answers it itself, 530 with a plain "error code: 1016" body when the name
 * does not resolve (1xxx codes are Cloudflare's own errors, never a
 * server's). Read as the connection failure it is, as a direct send would
 * report it, rather than "The URL answered 530".
 */
export function cloudflareEdgeError(
  status: number | undefined,
  body: string | null | undefined
): string | null {
  if (status !== 530 || !body) return null;
  const match = /^\s*error code: (1\d{3})\s*$/.exec(body);
  if (!match) return null;
  const code = match[1];
  if (code === "1016") return "The host name could not be resolved (Cloudflare error 1016).";
  return `The host could not be reached (Cloudflare error ${code}).`;
}

async function viaProxy(
  outgoing: Outgoing,
  options: SendOptions & { proxy: { url: string; secret: string } }
): Promise<Omit<SendResult, "durationMs"> & { durationMs?: number }> {
  if (!options.proxy.secret) {
    return {
      status: null,
      excerpt: null,
      error: "Forwarding is not configured on this server (NOTIFY_SECRET is missing).",
    };
  }
  const proxyHeaders: Record<string, string> = {};
  let body: string | Uint8Array<ArrayBuffer> | null;
  if (outgoing.mode === "relay") {
    // The Worker sends this method, these headers and these bytes as they are.
    // The target goes inside the envelope, not in X-Target-URL, so a Worker
    // from before relay mode refuses the request instead of posting it on.
    proxyHeaders["content-type"] = "application/json";
    body = JSON.stringify({
      url: outgoing.url,
      method: outgoing.method,
      headers: outgoing.headers,
      body: outgoing.body ? outgoing.body.toString("base64") : null,
      // A Worker from before these fields ignores them: it answers with the
      // excerpt and no headers, which the answer below reports as such.
      ...(options.answer
        ? {
            answer: { maxBytes: Math.min(options.answer.maxBytes, ANSWER_MAX_BYTES) },
            timeoutMs: options.timeoutMs,
          }
        : {}),
    });
  } else {
    // The Worker passes the content type and webhook headers through; the
    // proxy's own control headers can never come from here.
    for (const [name, value] of outgoing.headers) {
      if (!PROXY_CONTROL_HEADERS.has(name.toLowerCase())) proxyHeaders[name] = value;
    }
    // The exact bytes (a view, no copy): the Worker posts the body it
    // receives as it is (request.arrayBuffer()), so a form's binary file
    // part survives.
    body = outgoing.body
      ? (new Uint8Array(
          outgoing.body.buffer,
          outgoing.body.byteOffset,
          outgoing.body.byteLength
        ) as Uint8Array<ArrayBuffer>)
      : null;
  }
  // Set last, so they always win.
  if (outgoing.mode !== "relay") proxyHeaders["x-target-url"] = outgoing.url;
  proxyHeaders["x-auth"] = options.proxy.secret;
  proxyHeaders["x-proxy-mode"] = outgoing.mode;
  let response: Response;
  let text: string;
  try {
    response = await fetch(options.proxy.url, {
      method: "POST",
      headers: proxyHeaders,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs + 5000),
    });
    text = await response.text();
  } catch (error) {
    // The Worker answers within the target's timeout, so a failure to reach
    // it or to read its answer is ours, never the target's: said as such,
    // so a caller never blames the URL it was given.
    return {
      status: null,
      excerpt: null,
      error: `The forwarding proxy could not be reached: ${describeError(error, options.timeoutMs + 5000)}`,
    };
  }
  if (response.status !== 200) {
    return {
      status: null,
      excerpt: null,
      error:
        outgoing.mode === "relay" && response.status === 400
          ? "The forwarding proxy does not support this delivery yet."
          : `The forwarding proxy answered ${response.status}.`,
    };
  }
  let result: {
    status?: number;
    body?: string | null;
    error?: string;
    durationMs?: number;
    retryAfter?: string | null;
    headers?: unknown;
    truncated?: boolean;
  };
  try {
    result = JSON.parse(text);
  } catch {
    // An older proxy without this mode answers plain text.
    return {
      status: null,
      excerpt: null,
      error:
        outgoing.mode === "relay"
          ? "The forwarding proxy does not support forwarding requests as received yet."
          : "The forwarding proxy does not support forwarding yet.",
    };
  }
  if (result.error) return { status: null, excerpt: null, error: result.error.slice(0, 300) };
  const edgeError = cloudflareEdgeError(result.status, result.body);
  if (edgeError) return { status: null, excerpt: null, error: edgeError };
  const answer = options.answer ? proxyAnswer(result) : undefined;
  return {
    status: result.status ?? null,
    excerpt: result.body ? result.body.slice(0, EXCERPT_BYTES) : null,
    error: null,
    retryAfterSeconds: parseRetryAfter(result.retryAfter),
    ...(answer ? { answer } : {}),
    // The destination's own time, measured by the Worker, when it says.
    ...(typeof result.durationMs === "number" && result.durationMs >= 0
      ? { durationMs: Math.round(result.durationMs) }
      : {}),
  };
}

/** The answer from the proxy's JSON; headers null when the Worker predates them. */
function proxyAnswer(result: {
  body?: string | null;
  headers?: unknown;
  truncated?: boolean;
}): SendAnswer {
  const body = typeof result.body === "string" ? result.body : "";
  const pairs = Array.isArray(result.headers)
    ? result.headers.filter(
        (pair): pair is [string, string] =>
          Array.isArray(pair) &&
          pair.length === 2 &&
          typeof pair[0] === "string" &&
          typeof pair[1] === "string"
      )
    : null;
  if (!pairs) {
    // An older Worker sends only its 1 KB excerpt, so a body that long may go on.
    return { headers: null, body, truncated: Buffer.byteLength(body) >= EXCERPT_BYTES };
  }
  return { headers: answerHeaders(pairs), body, truncated: result.truncated === true };
}

async function direct(
  outgoing: Outgoing,
  options: SendOptions
): Promise<Omit<SendResult, "durationMs">> {
  const check = checkForwardUrl(outgoing.url, {
    allowPrivate: options.allowPrivate,
    allowOwnReceiver: options.allowOwnReceiver,
  });
  if (!check.ok) return { status: null, excerpt: null, error: check.reason };
  const addresses = await resolveForwardTarget(check.url, { allowPrivate: options.allowPrivate });

  // Connect only to the addresses checked above, whatever a second lookup says.
  const pinned: LookupFunction = (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  };
  const client = check.url.protocol === "https:" ? https : http;

  return new Promise((resolve, reject) => {
    // Answer mode only (the tools' sender), once the answer has started: from
    // then on the timeout or a dropped connection ends the read with what
    // arrived, marked as cut short. A forwarded delivery keeps failing on a
    // timeout or a reset, so the worker retries it as before; an answer the
    // server closes cleanly before its end counts by its status.
    let finishEarly: (() => void) | null = null;
    // An object, not raw pairs, so Node still sets Host; a repeated name
    // becomes a list.
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of outgoing.headers) {
      const existing = headers[name];
      headers[name] =
        existing === undefined
          ? value
          : Array.isArray(existing)
            ? [...existing, value]
            : [existing, value];
    }
    if (outgoing.body) headers["content-length"] = String(outgoing.body.byteLength);
    const request = client.request(
      check.url,
      {
        method: outgoing.method,
        headers,
        lookup: pinned,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        // Whether the whole body arrived, or this side stopped reading on purpose.
        let ended = false;
        let stopped = false;
        // One byte past the limit tells a body that ends there from one that goes on.
        const wanted = options.answer
          ? Math.min(options.answer.maxBytes, ANSWER_MAX_BYTES) + 1
          : EXCERPT_BYTES;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const retryAfter = response.headers["retry-after"];
          const bytes = Buffer.concat(chunks);
          let answer: SendAnswer | undefined;
          if (options.answer) {
            const limit = wanted - 1;
            const pairs: [string, string][] = [];
            for (let i = 0; i + 1 < response.rawHeaders.length; i += 2) {
              pairs.push([response.rawHeaders[i], response.rawHeaders[i + 1]]);
            }
            answer = {
              headers: answerHeaders(pairs),
              body: answerText(bytes.subarray(0, limit)),
              // Cut at the limit, or cut short: the timeout, a dropped connection.
              truncated: bytes.length > limit || (!ended && !stopped),
            };
          }
          resolve({
            status: response.statusCode ?? null,
            excerpt: excerptOf(bytes),
            error: null,
            retryAfterSeconds: parseRetryAfter(
              Array.isArray(retryAfter) ? retryAfter[0] : retryAfter
            ),
            ...(answer ? { answer } : {}),
          });
        };
        response.on("data", (chunk: Buffer) => {
          if (size < wanted) {
            chunks.push(chunk);
            size += chunk.length;
          }
          // Nothing past what was asked for is needed.
          if (size >= wanted) {
            stopped = true;
            response.destroy();
          }
        });
        if (options.answer) {
          finishEarly = () => {
            finish();
            response.destroy();
          };
        }
        response.on("end", () => {
          ended = true;
          finish();
        });
        response.on("close", finish);
        response.on("error", finish);
      }
    );
    const timer = setTimeout(() => {
      if (finishEarly) finishEarly();
      else request.destroy(new Error("timeout"));
    }, options.timeoutMs);
    request.on("error", (error) => {
      clearTimeout(timer);
      if (finishEarly) finishEarly();
      else reject(error);
    });
    request.end(outgoing.body ?? undefined);
  });
}

/**
 * A signed JSON, chat or mail provider delivery: a POST with these headers
 * and this body (text as UTF-8, or the exact bytes of a form with a binary
 * file). The proxy's forward mode passes only the content type and the
 * Standard Webhooks headers, so a delivery with the owner's own headers goes
 * through its relay mode, which sends every header.
 */
export function jsonForward(
  url: string,
  headers: Record<string, string>,
  body: string | Buffer,
  options: { ownerHeaders?: boolean } = {}
): Outgoing {
  return {
    method: "POST",
    url,
    headers: Object.entries(headers),
    body: typeof body === "string" ? Buffer.from(body, "utf8") : body,
    mode: options.ownerHeaders ? "relay" : "forward",
  };
}

export async function sendForward(outgoing: Outgoing, options: SendOptions): Promise<SendResult> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  try {
    const result = options.proxy
      ? await viaProxy(outgoing, { ...options, proxy: options.proxy })
      : await direct(outgoing, options);
    // The Worker's own measure leaves out the hop to it.
    const { durationMs, ...rest } = result as typeof result & { durationMs?: number };
    return { ...rest, durationMs: durationMs ?? elapsed() };
  } catch (error) {
    return {
      status: null,
      excerpt: null,
      error: describeError(error, options.timeoutMs),
      durationMs: elapsed(),
    };
  }
}
