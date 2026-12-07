import {
  REQUEST_RECEIVED,
  type RelayedRequestInfo,
  type Request as CapturedRequest,
  type RequestReceivedEvent,
  type SearchResult,
  type SignatureVerificationResult,
  type VerifySignatureOptions,
} from "./types";
import { EMAIL_RECEIVED, type EmailReceivedEvent } from "./email/types";
import { WebhookVerificationError } from "./errors";
import {
  buildTwilioSignaturePayload,
  calculateAdyenHmac,
  decodeHubSpotUri,
  decodeStandardWebhookSecret,
  hmacSign,
  hmacSignRaw,
  toBase64,
  toHex,
  TEMPLATE_PROVIDERS,
  VERIFY_PROVIDERS,
} from "./templates";

type VerifyableRequest = (
  Pick<CapturedRequest, "body" | "headers"> | Pick<SearchResult, "body" | "headers">
) & {
  /** Base64 of the exact bytes, which captures carry when the body is not UTF-8. */
  bodyRaw?: string;
};

type PayPalSignatureOptions = {
  fetchCertificate?: (url: string) => Promise<string>;
};

const PAYPAL_CERTIFICATE_CACHE = new Map<string, string>();
// PayPal rotates through very few live certificates; the URL path suffix is
// sender-controlled, so the cache must be bounded.
const PAYPAL_CERTIFICATE_CACHE_MAX = 16;
// Abort a stalled certificate download instead of hanging verification.
const PAYPAL_CERTIFICATE_FETCH_TIMEOUT_MS = 10_000;
const PAYPAL_CERTIFICATE_HOSTS = new Set([
  "api.paypal.com",
  "api-m.paypal.com",
  "api.sandbox.paypal.com",
  "api-m.sandbox.paypal.com",
]);

function requireSecret(secret: string, functionName: string): void {
  if (!secret || typeof secret !== "string") {
    throw new Error(`${functionName} requires a non-empty secret`);
  }
}

/**
 * Request headers in any common shape: a plain object (a captured request,
 * Express's `req.headers`), a Fetch `Headers` instance (Next.js, Hono, Bun,
 * Deno, Workers), or a list of name and value pairs.
 */
export type HeadersInput =
  Headers | Record<string, string | string[] | undefined> | Iterable<readonly [string, string]>;

function headerEntries(headers: HeadersInput): Iterable<readonly [string, unknown]> {
  const candidate = headers as { get?: unknown; entries?: unknown };
  if (typeof candidate.get === "function" && typeof candidate.entries === "function") {
    return (headers as Headers).entries();
  }
  if (typeof (headers as Iterable<unknown>)[Symbol.iterator] === "function") {
    return headers as Iterable<readonly [string, string]>;
  }
  return Object.entries(headers as Record<string, unknown>);
}

function getHeader(headers: HeadersInput, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of headerEntries(headers)) {
    if (key.toLowerCase() === target) {
      if (Array.isArray(value)) return value.join(", ");
      return typeof value === "string" ? value : undefined;
    }
  }
  return undefined;
}

function normalizeBody(body?: string): string {
  return body ?? "";
}

function bytesFromBase64(str: string): Uint8Array {
  if (typeof atob === "function") {
    const binary = atob(str);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  return new Uint8Array(Buffer.from(str, "base64"));
}

function pemToDer(pem: string, label: "PUBLIC KEY" | "CERTIFICATE"): Uint8Array | null {
  const pattern = new RegExp(`-----BEGIN ${label}-----([\\s\\S]+?)-----END ${label}-----`, "i");
  const match = pem.match(pattern);
  if (!match) {
    return null;
  }
  return bytesFromBase64(match[1].replace(/\s+/g, ""));
}

type DerTlv = {
  tag: number;
  start: number;
  valueStart: number;
  valueEnd: number;
  end: number;
};

function readDerTlv(bytes: Uint8Array, offset: number): DerTlv | null {
  if (offset >= bytes.length) {
    return null;
  }
  const start = offset;
  const tag = bytes[offset++];
  if (offset >= bytes.length) {
    return null;
  }
  let length = bytes[offset++];
  if (length & 0x80) {
    const lengthBytes = length & 0x7f;
    if (lengthBytes === 0 || lengthBytes > 4 || offset + lengthBytes > bytes.length) {
      return null;
    }
    length = 0;
    for (let i = 0; i < lengthBytes; i++) {
      length = (length << 8) | bytes[offset++];
    }
  }
  const valueStart = offset;
  const valueEnd = valueStart + length;
  if (valueEnd > bytes.length) {
    return null;
  }
  return { tag, start, valueStart, valueEnd, end: valueEnd };
}

function subjectPublicKeyInfoFromCertificate(certDer: Uint8Array): Uint8Array | null {
  const cert = readDerTlv(certDer, 0);
  if (!cert || cert.tag !== 0x30) {
    return null;
  }
  const tbs = readDerTlv(certDer, cert.valueStart);
  if (!tbs || tbs.tag !== 0x30) {
    return null;
  }

  let cursor = tbs.valueStart;
  const first = readDerTlv(certDer, cursor);
  if (!first) {
    return null;
  }
  if (first.tag === 0xa0) {
    cursor = first.end;
  }

  // serialNumber, signature, issuer, validity, subject
  for (let i = 0; i < 5; i++) {
    const part = readDerTlv(certDer, cursor);
    if (!part) {
      return null;
    }
    cursor = part.end;
  }

  const spki = readDerTlv(certDer, cursor);
  if (!spki || spki.tag !== 0x30) {
    return null;
  }
  return certDer.slice(spki.start, spki.end);
}

function publicKeyDerFromPem(pem: string): Uint8Array | null {
  const publicKeyDer = pemToDer(pem, "PUBLIC KEY");
  if (publicKeyDer) {
    return publicKeyDer;
  }
  const certDer = pemToDer(pem, "CERTIFICATE");
  if (!certDer) {
    return null;
  }
  return subjectPublicKeyInfoFromCertificate(certDer);
}

function hexToBytes(hex: string): Uint8Array {
  const normalized = hex.trim().toLowerCase();
  if (!/^[a-f0-9]+$/.test(normalized) || normalized.length % 2 !== 0) {
    throw new Error("Expected a hex-encoded value");
  }

  const bytes = new Uint8Array(normalized.length / 2);
  for (let index = 0; index < normalized.length; index += 2) {
    bytes[index / 2] = parseInt(normalized.slice(index, index + 2), 16);
  }
  return bytes;
}

function timingSafeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }

  let mismatch = 0;
  for (let i = 0; i < left.length; i++) {
    mismatch |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return mismatch === 0;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let j = 0; j < 8; j++) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

function crc32Decimal(body: string): string {
  const bytes = new TextEncoder().encode(body);
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return String((crc ^ 0xffffffff) >>> 0);
}

export function buildPayPalTransmissionMessage(
  body: string | undefined,
  transmissionId: string,
  transmissionTime: string,
  webhookId: string
): string {
  return `${transmissionId}|${transmissionTime}|${webhookId}|${crc32Decimal(normalizeBody(body))}`;
}

function isAllowedPayPalCertificateUrl(certUrl: string): boolean {
  try {
    const url = new URL(certUrl);
    return (
      url.protocol === "https:" &&
      PAYPAL_CERTIFICATE_HOSTS.has(url.hostname.toLowerCase()) &&
      url.pathname.startsWith("/v1/notifications/certs/")
    );
  } catch {
    return false;
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function fetchPayPalCertificate(
  certUrl: string,
  fetchCertificate?: (url: string) => Promise<string>
): Promise<string> {
  // A custom fetcher owns its own transport and caching — sharing the module
  // cache across fetchers would let one fetcher's result leak into another's.
  if (fetchCertificate) {
    try {
      return await fetchCertificate(certUrl);
    } catch (error) {
      throw new Error(
        `Unable to download the PayPal certificate from ${certUrl}: ${describeError(error)}`
      );
    }
  }

  const cached = PAYPAL_CERTIFICATE_CACHE.get(certUrl);
  if (cached) {
    return cached;
  }
  if (typeof fetch !== "function") {
    throw new Error(
      "PayPal signature verification requires the fetch API to download the certificate"
    );
  }

  let cert: string;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), PAYPAL_CERTIFICATE_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(certUrl, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    cert = await response.text();
  } catch (error) {
    throw new Error(
      `Unable to download the PayPal certificate from ${certUrl}: ${describeError(error)}. ` +
        "Browsers may block cross-origin certificate downloads; verify server-side or pass options.fetchCertificate."
    );
  } finally {
    clearTimeout(timeoutId);
  }

  // Only parseable certificates enter the bounded cache: an error page must
  // not poison the cache, and the sender-controlled URL suffix must not grow
  // the map without limit.
  if (PAYPAL_CERTIFICATE_CACHE.size < PAYPAL_CERTIFICATE_CACHE_MAX && publicKeyDerFromPem(cert)) {
    PAYPAL_CERTIFICATE_CACHE.set(certUrl, cert);
  }
  return cert;
}

function parseStripeHeader(
  signatureHeader: string | null | undefined
): { timestamp: string; signatures: string[] } | null {
  if (!signatureHeader) {
    return null;
  }

  let timestamp: string | undefined;
  const signatures: string[] = [];

  for (const part of signatureHeader.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }

    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex === -1) {
      continue;
    }

    const key = trimmed.slice(0, separatorIndex).trim();
    const value = trimmed.slice(separatorIndex + 1).trim();
    if (!value) {
      continue;
    }

    if (key === "t") {
      timestamp = value;
      continue;
    }
    if (key === "v1") {
      signatures.push(value.toLowerCase());
    }
  }

  if (!timestamp || signatures.length === 0) {
    return null;
  }

  return { timestamp, signatures };
}

function parseStandardSignatures(signatureHeader: string | null | undefined): string[] {
  if (!signatureHeader) {
    return [];
  }

  const matches = Array.from(
    signatureHeader.matchAll(/v1,([A-Za-z0-9+/=]+)/g),
    (match) => match[1]
  );
  if (matches.length > 0) {
    return matches;
  }

  const [version, signature] = signatureHeader.split(",", 2);
  if (version?.trim() === "v1" && signature?.trim()) {
    return [signature.trim()];
  }

  return [];
}

function parsePaddleSignature(
  signatureHeader: string | null | undefined
): { timestamp: string; signatures: string[] } | null {
  if (!signatureHeader) {
    return null;
  }

  let timestamp: string | undefined;
  const signatures: string[] = [];

  for (const part of signatureHeader.split(/[;,]/)) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }

    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex === -1) {
      continue;
    }

    const key = trimmed.slice(0, separatorIndex).trim().toLowerCase();
    const value = trimmed.slice(separatorIndex + 1).trim();
    if (!value) {
      continue;
    }

    if (key === "ts") {
      timestamp = value;
      continue;
    }
    if (key === "h1") {
      signatures.push(value.toLowerCase());
    }
  }

  if (!timestamp || signatures.length === 0) {
    return null;
  }

  return { timestamp, signatures };
}

function toTwilioParams(body: string | Record<string, string> | undefined): [string, string][] {
  if (body === undefined) {
    return [];
  }

  if (typeof body === "string") {
    return Array.from(new URLSearchParams(body).entries());
  }

  return Object.entries(body).map(([key, value]) => [key, String(value)]);
}

/**
 * Verify a Stripe webhook signature header against the raw request body.
 */
export async function verifyStripeSignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyStripeSignature");
  const parsed = parseStripeHeader(signatureHeader);
  if (!parsed) {
    return false;
  }

  const expected = toHex(
    await hmacSign("SHA-256", secret, `${parsed.timestamp}.${normalizeBody(body)}`)
  ).toLowerCase();
  return parsed.signatures.some((signature) => timingSafeEqual(signature, expected));
}

/**
 * Verify a GitHub webhook signature header against the raw request body.
 */
export async function verifyGitHubSignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyGitHubSignature");
  if (!signatureHeader) {
    return false;
  }

  const match = signatureHeader.trim().match(/^sha256=(.+)$/i);
  if (!match) {
    return false;
  }

  const expected = toHex(await hmacSign("SHA-256", secret, normalizeBody(body))).toLowerCase();
  return timingSafeEqual(match[1].toLowerCase(), expected);
}

/**
 * Verify a Shopify webhook signature header against the raw request body.
 */
export async function verifyShopifySignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyShopifySignature");
  if (!signatureHeader) {
    return false;
  }

  const expected = toBase64(await hmacSign("SHA-256", secret, normalizeBody(body)));
  return timingSafeEqual(signatureHeader.trim(), expected);
}

/**
 * Verify a Twilio webhook signature against the signed URL and form body.
 */
export async function verifyTwilioSignature(
  url: string,
  body: string | Record<string, string> | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyTwilioSignature");
  if (!url) {
    throw new Error("verifyTwilioSignature requires the signed URL");
  }
  if (!signatureHeader) {
    return false;
  }

  const expected = toBase64(
    await hmacSign("SHA-1", secret, buildTwilioSignaturePayload(url, toTwilioParams(body)))
  );
  return timingSafeEqual(signatureHeader.trim(), expected);
}

/**
 * Verify a Slack webhook signature from x-slack-signature and x-slack-request-timestamp headers.
 */
export async function verifySlackSignature(
  body: string | undefined,
  headers: Record<string, string>,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifySlackSignature");
  const signatureHeader = getHeader(headers, "x-slack-signature");
  const timestamp = getHeader(headers, "x-slack-request-timestamp");
  if (!signatureHeader || !timestamp) {
    return false;
  }

  const match = signatureHeader.trim().match(/^v0=(.+)$/i);
  if (!match) {
    return false;
  }

  const expected = toHex(
    await hmacSign("SHA-256", secret, `v0:${timestamp}:${normalizeBody(body)}`)
  ).toLowerCase();
  return timingSafeEqual(match[1].toLowerCase(), expected);
}

/**
 * Verify a Paddle webhook signature from the paddle-signature header.
 */
export async function verifyPaddleSignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyPaddleSignature");
  const parsed = parsePaddleSignature(signatureHeader);
  if (!parsed) {
    return false;
  }

  const expected = toHex(
    await hmacSign("SHA-256", secret, `${parsed.timestamp}:${normalizeBody(body)}`)
  ).toLowerCase();
  return parsed.signatures.some((signature) => timingSafeEqual(signature, expected));
}

/**
 * Verify a Linear webhook signature against the raw request body.
 */
export async function verifyLinearSignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyLinearSignature");
  if (!signatureHeader) {
    return false;
  }

  const match = signatureHeader.trim().match(/^(?:sha256=)?(.+)$/i);
  if (!match) {
    return false;
  }

  const expected = toHex(await hmacSign("SHA-256", secret, normalizeBody(body))).toLowerCase();
  return timingSafeEqual(match[1].toLowerCase(), expected);
}

/**
 * Shared verifier for providers that send a raw hex HMAC-SHA256 of the body,
 * optionally with a `prefix=` form (e.g. `sha256=...`). Used by Lemon Squeezy,
 * Coinbase Commerce, Razorpay, and Cal.com.
 */
async function hmacSha256HexMatches(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string,
  functionName: string
): Promise<boolean> {
  requireSecret(secret, functionName);
  if (!signatureHeader) return false;
  const received = signatureHeader.trim();
  const hex = received.includes("=") ? received.slice(received.indexOf("=") + 1) : received;
  if (!hex) return false;
  const expected = toHex(await hmacSign("SHA-256", secret, normalizeBody(body))).toLowerCase();
  return timingSafeEqual(hex.toLowerCase(), expected);
}

/**
 * Verify a Meta (WhatsApp/Messenger/Instagram) webhook — identical scheme to GitHub
 * (`sha256=` hex HMAC-SHA256 over the raw body, keyed by the Meta app secret).
 */
export function verifyMetaSignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  appSecret: string
): Promise<boolean> {
  return verifyGitHubSignature(body, signatureHeader, appSecret);
}

/**
 * Verify a Lemon Squeezy webhook signature (raw hex HMAC-SHA256 over the body,
 * sent in the `X-Signature` header).
 */
export function verifyLemonSqueezySignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  return hmacSha256HexMatches(body, signatureHeader, secret, "verifyLemonSqueezySignature");
}

/**
 * Verify a Coinbase Commerce webhook signature (raw hex HMAC-SHA256 over the body,
 * sent in the `X-CC-Webhook-Signature` header).
 */
export function verifyCoinbaseCommerceSignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  return hmacSha256HexMatches(body, signatureHeader, secret, "verifyCoinbaseCommerceSignature");
}

/**
 * Verify a Razorpay webhook signature (raw hex HMAC-SHA256 over the body,
 * sent in the `X-Razorpay-Signature` header).
 */
export function verifyRazorpaySignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  return hmacSha256HexMatches(body, signatureHeader, secret, "verifyRazorpaySignature");
}

/**
 * Verify a Cal.com webhook signature (raw hex HMAC-SHA256 over the body,
 * sent in the `X-Cal-Signature-256` header).
 */
export function verifyCalSignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  return hmacSha256HexMatches(body, signatureHeader, secret, "verifyCalSignature");
}

/**
 * Verify an Intercom webhook signature (HMAC-**SHA1** hex with a `sha1=` prefix,
 * sent in the `X-Hub-Signature` header, keyed by the Intercom app secret).
 */
export async function verifyIntercomSignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyIntercomSignature");
  if (!signatureHeader) {
    return false;
  }

  const match = signatureHeader.trim().match(/^sha1=(.+)$/i);
  if (!match) {
    return false;
  }

  const expected = toHex(await hmacSign("SHA-1", secret, normalizeBody(body))).toLowerCase();
  return timingSafeEqual(match[1].toLowerCase(), expected);
}

/**
 * Verify a Telegram webhook secret token against the
 * `X-Telegram-Bot-Api-Secret-Token` header. Telegram sends the raw secret in
 * the header — no HMAC involved (same scheme as GitLab).
 */
export async function verifyTelegramSignature(
  _body: string | undefined,
  tokenHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyTelegramSignature");
  if (!tokenHeader) {
    return false;
  }

  return timingSafeEqual(tokenHeader, secret);
}

/**
 * Verify a Square webhook signature. Square computes
 * `base64(HMAC-SHA256(signatureKey, notificationUrl + rawBody))` and sends it in
 * the `x-square-hmacsha256-signature` header. The signature is bound to the exact
 * notification URL Square delivered to, so the caller must supply it.
 */
export async function verifySquareSignature(
  url: string,
  body: string | undefined,
  signatureHeader: string | null | undefined,
  signatureKey: string
): Promise<boolean> {
  requireSecret(signatureKey, "verifySquareSignature");
  if (!url) {
    throw new Error("verifySquareSignature requires the notification URL");
  }
  if (!signatureHeader) {
    return false;
  }

  const expected = toBase64(
    await hmacSign("SHA-256", signatureKey, `${url}${normalizeBody(body)}`)
  );
  return timingSafeEqual(signatureHeader.trim(), expected);
}

/**
 * Verify a HubSpot v3 webhook signature. HubSpot computes
 * `base64(HMAC-SHA256(clientSecret, requestMethod + requestUri + rawBody + timestamp))`
 * and sends it in `x-hubspot-signature-v3`, alongside the request timestamp (in
 * milliseconds) in `x-hubspot-request-timestamp`. Because the signature is bound
 * to the exact method and URI, the caller must supply both. The URI is decoded
 * with HubSpot's reserved-character map (see {@link decodeHubSpotUri}) before
 * signing, so URLs containing characters like `%2F`/`%40` verify correctly.
 * Signatures with a timestamp older than `maxAgeMs` (5 minutes by default) are
 * rejected to defeat replay attacks.
 */
export async function verifyHubSpotSignature(
  method: string,
  url: string,
  body: string | undefined,
  signatureHeader: string | null | undefined,
  timestamp: string | null | undefined,
  secret: string,
  maxAgeMs = 5 * 60 * 1000,
  now: number = Date.now()
): Promise<boolean> {
  requireSecret(secret, "verifyHubSpotSignature");
  if (!signatureHeader || !timestamp) {
    return false;
  }
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > maxAgeMs) {
    return false;
  }
  const base = `${method.toUpperCase()}${decodeHubSpotUri(url)}${normalizeBody(body)}${timestamp}`;
  const expected = toBase64(await hmacSign("SHA-256", secret, base));
  return timingSafeEqual(signatureHeader.trim(), expected);
}

/**
 * Verify a Mailgun webhook signature. Mailgun does not send a signature header —
 * the `timestamp`, `token`, and `signature` fields live inside the JSON body
 * under `signature`. The signature is the hex HMAC-SHA256 of `timestamp + token`
 * keyed by the HTTP webhook signing key. Malformed or non-JSON bodies, or bodies
 * missing the signature fields, return `false` (this function never throws on
 * bad input).
 */
export async function verifyMailgunSignature(
  body: string | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyMailgunSignature");
  if (!body) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") {
    return false;
  }
  const sig = (parsed as { signature?: unknown }).signature;
  if (!sig || typeof sig !== "object") {
    return false;
  }
  const { timestamp, token, signature } = sig as {
    timestamp?: unknown;
    token?: unknown;
    signature?: unknown;
  };
  if (
    typeof timestamp !== "string" ||
    typeof token !== "string" ||
    typeof signature !== "string" ||
    !timestamp ||
    !token ||
    !signature
  ) {
    return false;
  }
  const expected = toHex(await hmacSign("SHA-256", secret, `${timestamp}${token}`)).toLowerCase();
  return timingSafeEqual(signature.toLowerCase(), expected);
}

/**
 * Verify a Calendly webhook signature. Calendly uses the Stripe-style header
 * format `t=<timestamp>,v1=<signature>` in `calendly-webhook-signature`, where
 * the signature is the hex HMAC-SHA256 of `${timestamp}.${body}` keyed by the
 * webhook signing key. Reuses the shared Stripe header parser.
 */
export async function verifyCalendlySignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyCalendlySignature");
  const parsed = parseStripeHeader(signatureHeader);
  if (!parsed) {
    return false;
  }
  const expected = toHex(
    await hmacSign("SHA-256", secret, `${parsed.timestamp}.${normalizeBody(body)}`)
  ).toLowerCase();
  return parsed.signatures.some((signature) => timingSafeEqual(signature, expected));
}

/**
 * Verify a Mux webhook signature. Mux uses the same Stripe-style header format
 * `t=<timestamp>,v1=<signature>` as Calendly, this time in `mux-signature`,
 * where the signature is the hex HMAC-SHA256 of `${timestamp}.${body}` keyed by
 * the webhook signing secret. Reuses the shared Stripe header parser.
 */
export async function verifyMuxSignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyMuxSignature");
  const parsed = parseStripeHeader(signatureHeader);
  if (!parsed) {
    return false;
  }
  const expected = toHex(
    await hmacSign("SHA-256", secret, `${parsed.timestamp}.${normalizeBody(body)}`)
  ).toLowerCase();
  return parsed.signatures.some((signature) => timingSafeEqual(signature, expected));
}

/**
 * Verify a WorkOS webhook signature. The `workos-signature` header is
 * `t=<milliseconds>, v1=<hex>`, where the signature is the hex HMAC-SHA256 of
 * `${t}.${body}` keyed with the signing secret string as-is. Like the other
 * `t=,v1=` providers this does not enforce a timestamp tolerance, so captured
 * requests can be verified after the fact.
 */
export async function verifyWorkOSSignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyWorkOSSignature");
  const parsed = parseStripeHeader(signatureHeader);
  if (!parsed) {
    return false;
  }
  const expected = toHex(
    await hmacSign("SHA-256", secret, `${parsed.timestamp}.${normalizeBody(body)}`)
  ).toLowerCase();
  return parsed.signatures.some((signature) => timingSafeEqual(signature, expected));
}

/**
 * Verify a Sentry webhook signature (raw hex HMAC-SHA256 over the body, sent in
 * the `sentry-hook-signature` header). Reuses the shared hex HMAC helper.
 */
export function verifySentrySignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  return hmacSha256HexMatches(body, signatureHeader, secret, "verifySentrySignature");
}

/**
 * Verify a Bitbucket webhook signature. Bitbucket uses the GitHub-style
 * `sha256=<hex>` scheme over the raw body, sent in the `x-hub-signature` header.
 * Reuses the GitHub verifier (which requires the `sha256=` prefix and therefore
 * rejects Intercom's `sha1=` signatures on the same header name).
 */
export function verifyBitbucketSignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  return verifyGitHubSignature(body, signatureHeader, secret);
}

/**
 * Verify a Docusign Connect HMAC signature. Docusign signs the exact raw body
 * with HMAC-SHA256 and sends the Base64 result in `X-DocuSign-Signature-1`.
 */
export async function verifyDocuSignSignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyDocuSignSignature");
  if (!signatureHeader) {
    return false;
  }
  const expected = toBase64(await hmacSign("SHA-256", secret, normalizeBody(body)));
  return timingSafeEqual(signatureHeader.trim(), expected);
}

/**
 * Verify an Adyen standard notification HMAC signature. The signature is stored
 * in `notificationItems[].NotificationRequestItem.additionalData.hmacSignature`
 * and covers the documented eight-field colon-delimited payload, keyed by the
 * hex HMAC key from the Adyen Customer Area.
 */
export async function verifyAdyenSignature(
  body: string | undefined,
  hmacKey: string
): Promise<boolean> {
  requireSecret(hmacKey, "verifyAdyenSignature");
  if (!body) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") {
    return false;
  }
  const notificationItems = (parsed as { notificationItems?: unknown }).notificationItems;
  if (!Array.isArray(notificationItems) || notificationItems.length === 0) {
    return false;
  }

  // Every notification item must carry its own valid signature: one genuine
  // item must not vouch for forged or unsigned siblings in the same batch.
  let signedItems = 0;
  for (const notification of notificationItems) {
    const item = (notification as { NotificationRequestItem?: unknown })?.NotificationRequestItem;
    if (!item || typeof item !== "object") {
      continue;
    }
    const signature = (item as { additionalData?: { hmacSignature?: unknown } }).additionalData
      ?.hmacSignature;
    if (typeof signature !== "string" || signature.length === 0) {
      return false;
    }
    let expected: string;
    try {
      expected = await calculateAdyenHmac(
        item as Parameters<typeof calculateAdyenHmac>[0],
        hmacKey
      );
    } catch {
      return false;
    }
    if (!timingSafeEqual(signature, expected)) {
      return false;
    }
    signedItems++;
  }
  return signedItems > 0;
}

/**
 * Verify a PayPal webhook self-verification signature. PayPal signs
 * `transmissionId|timeStamp|webhookId|crc32(rawBody)` with RSA-SHA256 and
 * publishes the public key in the certificate URL from `paypal-cert-url`.
 *
 * Returns `false` for invalid or missing signature material. Throws when the
 * certificate cannot be downloaded — a transport failure is not a signature
 * verdict. In browsers, cross-origin restrictions usually block the PayPal
 * certificate download; pass `options.fetchCertificate` or verify server-side.
 */
export async function verifyPayPalSignature(
  body: string | undefined,
  headers: Record<string, string>,
  webhookId: string,
  options: PayPalSignatureOptions = {}
): Promise<boolean> {
  requireSecret(webhookId, "verifyPayPalSignature");
  const transmissionId = getHeader(headers, "paypal-transmission-id");
  const transmissionTime = getHeader(headers, "paypal-transmission-time");
  const certUrl = getHeader(headers, "paypal-cert-url");
  const authAlgo = getHeader(headers, "paypal-auth-algo");
  const signatureHeader = getHeader(headers, "paypal-transmission-sig");

  if (!transmissionId || !transmissionTime || !certUrl || !signatureHeader) {
    return false;
  }
  if (authAlgo && authAlgo.toUpperCase() !== "SHA256WITHRSA") {
    return false;
  }
  if (!isAllowedPayPalCertificateUrl(certUrl)) {
    return false;
  }
  if (!globalThis.crypto?.subtle) {
    throw new Error("crypto.subtle is required for PayPal signature verification");
  }

  const certificate = await fetchPayPalCertificate(certUrl, options.fetchCertificate);
  const publicKeyDer = publicKeyDerFromPem(certificate);
  if (!publicKeyDer) {
    return false;
  }

  try {
    const keyData = new Uint8Array(publicKeyDer.byteLength);
    keyData.set(publicKeyDer);
    const decodedSignature = bytesFromBase64(signatureHeader);
    const signatureData = new Uint8Array(decodedSignature.byteLength);
    signatureData.set(decodedSignature);
    const key = await globalThis.crypto.subtle.importKey(
      "spki",
      keyData,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    return await globalThis.crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      signatureData,
      new TextEncoder().encode(
        buildPayPalTransmissionMessage(body, transmissionId, transmissionTime, webhookId)
      )
    );
  } catch {
    return false;
  }
}

/**
 * Verify a Vercel webhook signature against the raw request body.
 * Vercel signs with HMAC-SHA1 and sends the hex-encoded signature in x-vercel-signature.
 */
export async function verifyVercelSignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyVercelSignature");
  if (!signatureHeader) {
    return false;
  }

  const expected = toHex(await hmacSign("SHA-1", secret, normalizeBody(body))).toLowerCase();
  return timingSafeEqual(signatureHeader.trim().toLowerCase(), expected);
}

/**
 * Verify a GitLab webhook token against the x-gitlab-token header.
 * GitLab sends the raw secret in the header — no HMAC involved.
 */
export async function verifyGitLabSignature(
  _body: string | undefined,
  tokenHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyGitLabSignature");
  if (!tokenHeader) {
    return false;
  }

  return timingSafeEqual(tokenHeader, secret);
}

/**
 * Verify a Typeform webhook signature header against the raw request body.
 * Typeform signs the exact JSON body with HMAC-SHA256 and sends sha256={base64}.
 */
export async function verifyTypeformSignature(
  body: string | undefined,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyTypeformSignature");
  if (!signatureHeader) {
    return false;
  }

  const received = signatureHeader.trim();
  const signature = received.startsWith("sha256=") ? received.slice("sha256=".length) : received;
  if (!signature) {
    return false;
  }

  const expected = toBase64(await hmacSign("SHA-256", secret, normalizeBody(body)));
  return timingSafeEqual(signature, expected);
}

/**
 * Verify a Clerk webhook signature using Standard Webhooks (Svix) signing.
 * Delegates to verifyStandardWebhookSignature.
 */
export async function verifyClerkSignature(
  body: string | undefined,
  headers: Record<string, string>,
  secret: string
): Promise<boolean> {
  // Clerk sends both svix-* and webhook-* headers via Svix. Normalize
  // svix-* to webhook-* so verifyStandardWebhookSignature can find them
  // even if only the svix-* variants are present.
  const normalized = { ...headers };
  const svixId = getHeader(headers, "svix-id");
  const svixTs = getHeader(headers, "svix-timestamp");
  const svixSig = getHeader(headers, "svix-signature");
  if (svixId && !getHeader(headers, "webhook-id")) normalized["webhook-id"] = svixId;
  if (svixTs && !getHeader(headers, "webhook-timestamp")) normalized["webhook-timestamp"] = svixTs;
  if (svixSig && !getHeader(headers, "webhook-signature"))
    normalized["webhook-signature"] = svixSig;
  return verifyStandardWebhookSignature(body, normalized, secret);
}

/**
 * Verify a Resend webhook signature. Resend delivers through Svix, the same
 * scheme as Clerk: the svix-signature header carries space-separated
 * `v1,<base64>` entries, each an HMAC-SHA256 of `${svix-id}.${svix-timestamp}.${body}`
 * keyed with the base64-decoded `whsec_` signing secret.
 */
export function verifyResendSignature(
  body: string | undefined,
  headers: Record<string, string>,
  secret: string
): Promise<boolean> {
  return verifyClerkSignature(body, headers, secret);
}

/**
 * Verify a Discord interaction signature using the application's Ed25519 public key.
 */
export async function verifyDiscordSignature(
  body: string | undefined,
  headers: Record<string, string>,
  publicKey: string
): Promise<boolean> {
  if (!publicKey || typeof publicKey !== "string") {
    throw new Error("verifyDiscordSignature requires a non-empty public key");
  }

  const signatureHeader = getHeader(headers, "x-signature-ed25519");
  const timestamp = getHeader(headers, "x-signature-timestamp");
  if (!signatureHeader || !timestamp) {
    return false;
  }
  if (!globalThis.crypto?.subtle) {
    throw new Error("crypto.subtle is required for Discord signature verification");
  }

  try {
    const publicKeyBytes = hexToBytes(publicKey);
    const signatureBytes = hexToBytes(signatureHeader);
    const publicKeyData = new Uint8Array(publicKeyBytes.byteLength);
    publicKeyData.set(publicKeyBytes);
    const signatureData = new Uint8Array(signatureBytes.byteLength);
    signatureData.set(signatureBytes);
    const key = await globalThis.crypto.subtle.importKey(
      "raw",
      publicKeyData,
      { name: "Ed25519" },
      false,
      ["verify"]
    );

    return await globalThis.crypto.subtle.verify(
      "Ed25519",
      key,
      signatureData,
      new TextEncoder().encode(`${timestamp}${normalizeBody(body)}`)
    );
  } catch {
    return false;
  }
}

/**
 * Verify a Standard Webhooks signature from webhook-id/timestamp/signature headers.
 * The body is the raw body: a string (as UTF-8), or its bytes, which a body
 * that is not UTF-8 text needs (a forwarded SendGrid or Mailgun form with a
 * binary file); decoding such a body as text changes it and fails the check.
 */
export async function verifyStandardWebhookSignature(
  body: string | Uint8Array | ArrayBuffer | undefined,
  headers: HeadersInput,
  secret: string
): Promise<boolean> {
  requireSecret(secret, "verifyStandardWebhookSignature");
  // Decoded first, so a secret with no key throws whatever the request carries.
  const key = decodeStandardWebhookSecret(secret);
  const messageId = getHeader(headers, "webhook-id");
  const timestamp = getHeader(headers, "webhook-timestamp");
  const signatureHeader = getHeader(headers, "webhook-signature");

  if (!messageId || !timestamp || !signatureHeader) {
    return false;
  }

  const prefix = `${messageId}.${timestamp}.`;
  let signed: string | Uint8Array;
  if (body === undefined || typeof body === "string") {
    signed = `${prefix}${normalizeBody(body)}`;
  } else {
    const head = new TextEncoder().encode(prefix);
    const bytes = bodyBytes(body);
    signed = new Uint8Array(head.length + bytes.length);
    signed.set(head);
    signed.set(bytes, head.length);
  }
  const expected = toBase64(await hmacSignRaw("SHA-256", key, signed));
  return parseStandardSignatures(signatureHeader).some((signature) =>
    timingSafeEqual(signature, expected)
  );
}

/** Options for `verifyForwardedEmail()` and `verifyForwardedRequest()`. */
export interface VerifyForwardedEmailOptions {
  /** How far `webhook-timestamp` may be from now, in seconds (default: 300) */
  toleranceSeconds?: number;
  /** The current time in ms, for tests (default: Date.now()) */
  now?: number;
}

function isEmailReceivedEvent(value: unknown): value is EmailReceivedEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as { type?: unknown; timestamp?: unknown; data?: unknown };
  if (event.type !== EMAIL_RECEIVED || typeof event.timestamp !== "string") return false;
  const data = event.data as { id?: unknown; address?: unknown; headers?: unknown } | null;
  return (
    !!data &&
    typeof data === "object" &&
    typeof data.id === "string" &&
    typeof data.address === "string" &&
    !!data.headers &&
    typeof data.headers === "object"
  );
}

function isRequestReceivedEvent(value: unknown): value is RequestReceivedEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as { type?: unknown; timestamp?: unknown; data?: unknown };
  if (event.type !== REQUEST_RECEIVED || typeof event.timestamp !== "string") return false;
  const data = event.data as {
    id?: unknown;
    method?: unknown;
    path?: unknown;
    headers?: unknown;
  } | null;
  return (
    !!data &&
    typeof data === "object" &&
    typeof data.id === "string" &&
    typeof data.method === "string" &&
    typeof data.path === "string" &&
    !!data.headers &&
    typeof data.headers === "object"
  );
}

/**
 * The body's bytes. Views and buffers are told apart without `instanceof`,
 * which fails for one from another realm (Jest's node environment, a `vm`
 * sandbox), where `request.arrayBuffer()` gives the host's ArrayBuffer.
 */
function bodyBytes(body: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  return new Uint8Array(body);
}

function bodyText(body: string | Uint8Array | ArrayBuffer): string {
  return typeof body === "string" ? body : new TextDecoder().decode(bodyBytes(body));
}

/** Checks the Standard Webhooks headers of a forwarded delivery and parses its JSON body. */
async function verifySignedForward(
  body: string | Uint8Array | ArrayBuffer,
  headers: HeadersInput,
  secret: string,
  options: VerifyForwardedEmailOptions,
  functionName: string
): Promise<unknown> {
  requireSecret(secret, functionName);
  // A secret with no key is a setup error, reported before the request is looked at.
  decodeStandardWebhookSecret(secret);
  const text = bodyText(body);

  const messageId = getHeader(headers, "webhook-id");
  const timestampHeader = getHeader(headers, "webhook-timestamp");
  const signatureHeader = getHeader(headers, "webhook-signature");
  if (!messageId || !timestampHeader || !signatureHeader) {
    throw new WebhookVerificationError(
      "missing_headers",
      "Missing webhook-id, webhook-timestamp or webhook-signature header"
    );
  }

  const timestamp = Number(timestampHeader);
  const tolerance = options.toleranceSeconds ?? 300;
  const now = (options.now ?? Date.now()) / 1000;
  if (!Number.isFinite(timestamp) || Math.abs(now - timestamp) > tolerance) {
    throw new WebhookVerificationError(
      "timestamp_out_of_range",
      `webhook-timestamp is more than ${tolerance} seconds from now`
    );
  }

  if (!(await verifyStandardWebhookSignature(body, headers, secret))) {
    throw new WebhookVerificationError(
      "invalid_signature",
      "The webhook-signature does not match the body and secret"
    );
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new WebhookVerificationError("invalid_payload", "The body is not JSON");
  }
}

/**
 * Verifies an email webhooks.cc forwarded to your server and returns it.
 *
 * Checks the Standard Webhooks headers (`webhook-id`, `webhook-timestamp`,
 * `webhook-signature`) against your endpoint's `whsec_` secret, rejects a
 * timestamp more than five minutes from now, and parses the body as an
 * `email.received` event. Pass the raw body, before any JSON parsing.
 * Headers may be a Fetch `Headers`, a plain object or name and value pairs.
 *
 * @throws WebhookVerificationError with `code` "missing_headers",
 *   "timestamp_out_of_range", "invalid_signature" or "invalid_payload"
 * @throws Error when the secret decodes to an empty key, such as "whsec_"
 *
 * @example
 * ```ts
 * export async function POST(request: Request) {
 *   try {
 *     const email = await verifyForwardedEmail(
 *       await request.text(),
 *       request.headers,
 *       process.env.FORWARD_SECRET!
 *     );
 *     await handleInboundEmail(email.data);
 *     return new Response(null, { status: 204 });
 *   } catch (error) {
 *     if (error instanceof WebhookVerificationError) {
 *       return new Response(error.message, { status: 401 });
 *     }
 *     throw error;
 *   }
 * }
 * ```
 */
export async function verifyForwardedEmail(
  body: string | Uint8Array | ArrayBuffer,
  headers: HeadersInput,
  secret: string,
  options: VerifyForwardedEmailOptions = {}
): Promise<EmailReceivedEvent> {
  const parsed = await verifySignedForward(body, headers, secret, options, "verifyForwardedEmail");
  if (!isEmailReceivedEvent(parsed)) {
    throw new WebhookVerificationError(
      "invalid_payload",
      "The body is not an email.received event"
    );
  }
  return parsed;
}

/**
 * Verifies a captured HTTP request webhooks.cc forwarded as signed JSON (the
 * "Signed JSON" format) and returns it: the same checks as
 * `verifyForwardedEmail()`, for a `request.received` event.
 *
 * @throws WebhookVerificationError with `code` "missing_headers",
 *   "timestamp_out_of_range", "invalid_signature" or "invalid_payload"
 * @throws Error when the secret decodes to an empty key, such as "whsec_"
 */
export async function verifyForwardedRequest(
  body: string | Uint8Array | ArrayBuffer,
  headers: HeadersInput,
  secret: string,
  options: VerifyForwardedEmailOptions = {}
): Promise<RequestReceivedEvent> {
  const parsed = await verifySignedForward(
    body,
    headers,
    secret,
    options,
    "verifyForwardedRequest"
  );
  if (!isRequestReceivedEvent(parsed)) {
    throw new WebhookVerificationError(
      "invalid_payload",
      "The body is not a request.received event"
    );
  }
  return parsed;
}

/**
 * Verifies a delivery of a destination that sends your own JSON (the "Your
 * JSON" format, `format: "template"`) and returns its body: the same
 * Standard Webhooks checks as `verifyForwardedRequest()`, but the body is
 * whatever the template produced, so only its being JSON is checked. Pass a
 * type for the shape your template makes.
 *
 * @throws WebhookVerificationError with `code` "missing_headers",
 *   "timestamp_out_of_range", "invalid_signature" or "invalid_payload"
 * @throws Error when the secret decodes to an empty key, such as "whsec_"
 */
export async function verifyForwardedJson<T = unknown>(
  body: string | Uint8Array | ArrayBuffer,
  headers: HeadersInput,
  secret: string,
  options: VerifyForwardedEmailOptions = {}
): Promise<T> {
  return (await verifySignedForward(body, headers, secret, options, "verifyForwardedJson")) as T;
}

async function hmacSha256(key: Uint8Array, parts: Uint8Array[]): Promise<Uint8Array> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("crypto.subtle is required for signature verification");
  }
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const message = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    message.set(part, offset);
    offset += part.byteLength;
  }
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    key.slice().buffer as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(
    await globalThis.crypto.subtle.sign("HMAC", cryptoKey, message.buffer as ArrayBuffer)
  );
}

/**
 * Verifies that a request reached your server through webhooks.cc's
 * forwarding as received (the "As received" format), by its
 * `webhooks-cc-signature` header: "v1," and the base64 HMAC-SHA256, with
 * your endpoint's `whsec_` secret, of the request id, a dot, the received-at
 * time, a dot, and the raw body bytes. Returns the metadata headers.
 *
 * The sender's own signature (Stripe, GitHub, ...) still verifies with its
 * own secret; this proves the copy came from your endpoint. There is no
 * freshness window: a retry a day later carries the original received-at
 * time. Remember `requestId` to ignore repeats. Pass the exact body bytes.
 *
 * @throws WebhookVerificationError with `code` "missing_headers" or
 *   "invalid_signature"
 * @throws Error when the secret decodes to an empty key, such as "whsec_"
 */
export async function verifyRelayedRequest(
  body: string | Uint8Array | ArrayBuffer,
  headers: HeadersInput,
  secret: string
): Promise<RelayedRequestInfo> {
  requireSecret(secret, "verifyRelayedRequest");
  // Decoded first, so a secret with no key throws whatever the request carries.
  const key = decodeStandardWebhookSecret(secret);
  const requestId = getHeader(headers, "webhooks-cc-request-id");
  const receivedAt = getHeader(headers, "webhooks-cc-received-at");
  const signatureHeader = getHeader(headers, "webhooks-cc-signature");
  if (!requestId || !receivedAt || !signatureHeader) {
    throw new WebhookVerificationError(
      "missing_headers",
      "Missing webhooks-cc-request-id, webhooks-cc-received-at or webhooks-cc-signature header"
    );
  }
  const expected = toBase64(
    await hmacSha256(key, [
      new TextEncoder().encode(`${requestId}.${receivedAt}.`),
      bodyBytes(body),
    ])
  );
  if (!parseStandardSignatures(signatureHeader).some((given) => timingSafeEqual(given, expected))) {
    throw new WebhookVerificationError(
      "invalid_signature",
      "The webhooks-cc-signature does not match the body and secret"
    );
  }
  const attempt = Number(getHeader(headers, "webhooks-cc-attempt"));
  return {
    requestId,
    receivedAt,
    endpoint: getHeader(headers, "webhooks-cc-endpoint") ?? null,
    attempt: Number.isInteger(attempt) && attempt > 0 ? attempt : null,
  };
}

/**
 * Verify a captured request using the provider-specific signature scheme.
 */
export async function verifySignature(
  request: VerifyableRequest,
  options: VerifySignatureOptions
): Promise<SignatureVerificationResult> {
  // SendGrid and Plaid are known, and refused below with the reason.
  if (!(TEMPLATE_PROVIDERS as readonly string[]).includes(options.provider)) {
    throw new Error(
      `Unknown provider "${String(options.provider)}". Supported providers: ${VERIFY_PROVIDERS.join(", ")}`
    );
  }
  let valid = false;

  if (options.provider === "stripe") {
    valid = await verifyStripeSignature(
      request.body,
      getHeader(request.headers, "stripe-signature"),
      options.secret
    );
  }

  if (options.provider === "github") {
    valid = await verifyGitHubSignature(
      request.body,
      getHeader(request.headers, "x-hub-signature-256"),
      options.secret
    );
  }

  if (options.provider === "shopify") {
    valid = await verifyShopifySignature(
      request.body,
      getHeader(request.headers, "x-shopify-hmac-sha256"),
      options.secret
    );
  }

  if (options.provider === "twilio") {
    if (!options.url) {
      throw new Error('verifySignature for provider "twilio" requires options.url');
    }
    valid = await verifyTwilioSignature(
      options.url,
      request.body,
      getHeader(request.headers, "x-twilio-signature"),
      options.secret
    );
  }

  if (options.provider === "slack") {
    valid = await verifySlackSignature(request.body, request.headers, options.secret);
  }

  if (options.provider === "paddle") {
    valid = await verifyPaddleSignature(
      request.body,
      getHeader(request.headers, "paddle-signature"),
      options.secret
    );
  }

  if (options.provider === "linear") {
    valid = await verifyLinearSignature(
      request.body,
      getHeader(request.headers, "linear-signature"),
      options.secret
    );
  }

  if (options.provider === "clerk") {
    valid = await verifyClerkSignature(request.body, request.headers, options.secret);
  }

  if (options.provider === "vercel") {
    valid = await verifyVercelSignature(
      request.body,
      getHeader(request.headers, "x-vercel-signature"),
      options.secret
    );
  }

  if (options.provider === "gitlab") {
    valid = await verifyGitLabSignature(
      request.body,
      getHeader(request.headers, "x-gitlab-token"),
      options.secret
    );
  }

  if (options.provider === "typeform") {
    valid = await verifyTypeformSignature(
      request.body,
      getHeader(request.headers, "typeform-signature"),
      options.secret
    );
  }

  if (options.provider === "sendgrid") {
    throw new Error(
      "SendGrid signs Event Webhooks with ECDSA (X-Twilio-Email-Event-Webhook-Signature), which this SDK does not verify yet."
    );
  }

  if (options.provider === "discord") {
    valid = await verifyDiscordSignature(request.body, request.headers, options.publicKey);
  }

  if (options.provider === "standard-webhooks") {
    // A binary body (a forwarded form with a file) is captured only as bodyRaw.
    const body = request.bodyRaw ? bytesFromBase64(request.bodyRaw) : request.body;
    valid = await verifyStandardWebhookSignature(body, request.headers, options.secret);
  }

  if (options.provider === "meta") {
    valid = await verifyMetaSignature(
      request.body,
      getHeader(request.headers, "x-hub-signature-256"),
      options.secret
    );
  }

  if (options.provider === "lemonsqueezy") {
    valid = await verifyLemonSqueezySignature(
      request.body,
      getHeader(request.headers, "x-signature"),
      options.secret
    );
  }

  if (options.provider === "coinbase-commerce") {
    valid = await verifyCoinbaseCommerceSignature(
      request.body,
      getHeader(request.headers, "x-cc-webhook-signature"),
      options.secret
    );
  }

  if (options.provider === "razorpay") {
    valid = await verifyRazorpaySignature(
      request.body,
      getHeader(request.headers, "x-razorpay-signature"),
      options.secret
    );
  }

  if (options.provider === "cal") {
    valid = await verifyCalSignature(
      request.body,
      getHeader(request.headers, "x-cal-signature-256"),
      options.secret
    );
  }

  if (options.provider === "intercom") {
    valid = await verifyIntercomSignature(
      request.body,
      getHeader(request.headers, "x-hub-signature"),
      options.secret
    );
  }

  if (options.provider === "telegram") {
    valid = await verifyTelegramSignature(
      request.body,
      getHeader(request.headers, "x-telegram-bot-api-secret-token"),
      options.secret
    );
  }

  if (options.provider === "square") {
    if (!options.url) {
      throw new Error('verifySignature for provider "square" requires options.url');
    }
    valid = await verifySquareSignature(
      options.url,
      request.body,
      getHeader(request.headers, "x-square-hmacsha256-signature"),
      options.secret
    );
  }

  if (options.provider === "hubspot") {
    if (!options.url) {
      throw new Error('verifySignature for provider "hubspot" requires options.url');
    }
    valid = await verifyHubSpotSignature(
      options.method ?? "POST",
      options.url,
      request.body,
      getHeader(request.headers, "x-hubspot-signature-v3"),
      getHeader(request.headers, "x-hubspot-request-timestamp"),
      options.secret,
      undefined,
      options.now
    );
  }

  if (options.provider === "mailgun") {
    valid = await verifyMailgunSignature(request.body, options.secret);
  }

  if (options.provider === "calendly") {
    valid = await verifyCalendlySignature(
      request.body,
      getHeader(request.headers, "calendly-webhook-signature"),
      options.secret
    );
  }

  if (options.provider === "mux") {
    valid = await verifyMuxSignature(
      request.body,
      getHeader(request.headers, "mux-signature"),
      options.secret
    );
  }

  if (options.provider === "sentry") {
    valid = await verifySentrySignature(
      request.body,
      getHeader(request.headers, "sentry-hook-signature"),
      options.secret
    );
  }

  if (options.provider === "bitbucket") {
    valid = await verifyBitbucketSignature(
      request.body,
      getHeader(request.headers, "x-hub-signature"),
      options.secret
    );
  }

  if (options.provider === "docusign") {
    valid = await verifyDocuSignSignature(
      request.body,
      getHeader(request.headers, "x-docusign-signature-1"),
      options.secret
    );
  }

  if (options.provider === "adyen") {
    valid = await verifyAdyenSignature(request.body, options.secret);
  }

  if (options.provider === "paypal") {
    valid = await verifyPayPalSignature(request.body, request.headers, options.secret, {
      fetchCertificate: options.fetchCertificate,
    });
  }

  if (options.provider === "plaid") {
    throw new Error(
      "Plaid webhook verification requires Plaid JWT/JWK lookup credentials and is not supported by verifySignature yet."
    );
  }

  if (options.provider === "resend") {
    valid = await verifyResendSignature(request.body, request.headers, options.secret);
  }

  if (options.provider === "workos") {
    valid = await verifyWorkOSSignature(
      request.body,
      getHeader(request.headers, "workos-signature"),
      options.secret
    );
  }

  return { valid };
}
