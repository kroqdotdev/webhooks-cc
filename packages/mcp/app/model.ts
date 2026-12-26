/**
 * What the inspector shows, read from a tool's JSON: get_request's request
 * (an HTTP request, or an email in its compact form), or get_email's
 * email. Everything here is captured data from strangers: it is only ever
 * put on the page as text.
 */

type Rec = Record<string, unknown>;

export interface HttpView {
  kind: "http";
  id: string | null;
  /** The endpoint's slug, when the answer names it (a request read by id). */
  slug: string | null;
  endpointId: string | null;
  method: string;
  path: string;
  query: string;
  receivedAt: number | null;
  size: number | null;
  contentType: string | null;
  ip: string | null;
  headers: [string, string][];
  headersNote: string | null;
  body: string | null;
  /** Not text: only its size is shown. */
  bodyBinary: boolean;
  /** Text that is not clean UTF-8, so `body` is a lossy copy of it. */
  bodyLossy: boolean;
  bodyTruncated: boolean;
  bodySize: number | null;
  answer: { status: number; rule: string | null } | null;
  live: { status: number | null; outcome: string | null; ms: number | null } | null;
  signature: { verified: boolean; provider: string | null; error: string | null } | null;
  provider: string | null;
  event: string | null;
  note: string | null;
  shortened: boolean;
}

export interface Address {
  name: string | null;
  address: string | null;
}

export interface Attachment {
  name: string | null;
  type: string | null;
  size: number | null;
  inline: boolean;
}

export interface EmailView {
  kind: "email";
  id: string | null;
  /** The endpoint's slug when the answer names it, or else the capture address shows it. */
  slug: string | null;
  endpointId: string | null;
  /** From get_email: codes and links are there when the endpoint shows them. */
  full: boolean;
  subject: string | null;
  from: Address | null;
  to: Address[];
  cc: Address[];
  date: string | null;
  receivedAt: number | null;
  address: string | null;
  tag: string | null;
  codes: string[];
  links: { url: string; text: string | null }[];
  fields: [string, string | null][];
  text: string | null;
  textTruncated: boolean;
  /** The email has no text part: `text` is what the receiver made from its HTML part. */
  textFromHtml: boolean;
  htmlSize: number;
  /**
   * The email's page in the dashboard, which renders the HTML part in its
   * sandboxed frame: from the result's _meta, which the server fills in.
   */
  dashboardUrl: string | null;
  attachments: Attachment[];
  attachmentsTotal: number | null;
  auth: { spf: string | null; dkim: string | null; dmarc: string | null } | null;
  spam: { score: number | null; required: number | null; action: string | null } | null;
  test: boolean;
  size: number | null;
  note: string | null;
}

export type View = HttpView | EmailView;

/** One line of an endpoint's recent requests. */
export interface RecentItem {
  id: string;
  email: boolean;
  method: string;
  label: string;
  receivedAt: number | null;
}

const isRec = (value: unknown): value is Rec =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/** Milliseconds from a number of milliseconds or an ISO string. */
export function timeOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

function address(value: unknown): Address | null {
  if (!isRec(value)) return null;
  return { name: str(value.name), address: str(value.address) };
}

function addresses(value: unknown): Address[] {
  return Array.isArray(value) ? value.map(address).filter((a): a is Address => a !== null) : [];
}

/** The capture domain (the SDK's DEFAULT_EMAIL_DOMAIN), where an address is {slug}[+tag]@. */
const CAPTURE_DOMAIN = "mailhooks.cc";

/**
 * The slug of an endpoint from its capture address ({slug}[+tag]@mailhooks.cc).
 * Null for any other domain: mail to a custom inbound domain keeps the
 * recipient's own local part, which names no endpoint.
 */
export function slugFromAddress(value: string | null): string | null {
  if (!value) return null;
  const at = value.lastIndexOf("@");
  if (at <= 0 || value.slice(at + 1).toLowerCase() !== CAPTURE_DOMAIN) return null;
  return value.slice(0, at).split("+")[0].toLowerCase() || null;
}

/**
 * Names that usually hold secrets, signatures or one-time values, and the
 * query parameters that do (OAuth codes and state, API keys, signatures):
 * copied from the share-link redaction (SENSITIVE_NAME and
 * SENSITIVE_QUERY_NAME in apps/web/lib/request-share.ts), whose test keeps
 * them equal.
 */
export const SENSITIVE_NAME =
  /token|secret|passw|api[-_]?key|apikey|key$|signature|hmac|session|csrf|xsrf|auth|jwt|assertion|credential/i;
export const SENSITIVE_QUERY_NAME = /^(code|key|sig|state)$/i;

/** Headers that carry credentials (CREDENTIAL_HEADERS there). */
const CREDENTIAL_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie)$/i;

/** Header names whose values are shown masked until revealed. */
export function isSecretHeader(name: string): boolean {
  return CREDENTIAL_HEADER.test(name) || SENSITIVE_NAME.test(name);
}

/** Query parameter names whose values are masked, as a share link hides them by default. */
export function isSecretQueryName(name: string): boolean {
  return SENSITIVE_NAME.test(name) || SENSITIVE_QUERY_NAME.test(name);
}

/** What a masked value is shown as. */
export const MASK = "\u2022".repeat(6);

function decodedName(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return raw;
  }
}

/**
 * A query string ("?a=1&b=2") with the values of sensitive parameters
 * masked, for the heading: the rest is kept exactly as sent.
 */
export function maskQuery(query: string): string {
  if (!query) return query;
  const body = query.startsWith("?") ? query.slice(1) : query;
  const parts = body.split("&").map((part) => {
    const eq = part.indexOf("=");
    if (eq < 0 || eq === part.length - 1) return part;
    return isSecretQueryName(decodedName(part.slice(0, eq)))
      ? `${part.slice(0, eq + 1)}${MASK}`
      : part;
  });
  return `${query.startsWith("?") ? "?" : ""}${parts.join("&")}`;
}

function queryString(data: Rec): string {
  const raw = str(data.queryRaw);
  if (raw) return raw.startsWith("?") ? raw : `?${raw}`;
  if (!isRec(data.queryParams)) return "";
  const parts = Object.entries(data.queryParams).map(
    ([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`
  );
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

/** Content types whose body is text to read, whatever its encoding. */
const TEXTUAL_TYPE = /^\s*(?:text\/|[^;]*[/+](?:xml|json|x-www-form-urlencoded)\s*(?:;|$))/i;

function httpView(data: Rec): HttpView {
  const headers = isRec(data.headers)
    ? Object.entries(data.headers).map(([key, value]): [string, string] => [key, String(value)])
    : [];
  const status = num(data.responseStatus);
  const live = isRec(data.liveResponse) ? data.liveResponse : null;
  const verified = data.signatureVerified;
  // The exact bytes come along only when the text is a lossy copy of them.
  const lossy = typeof data.bodyRaw === "string" && data.bodyRaw.length > 0;
  const textual = TEXTUAL_TYPE.test(str(data.contentType) ?? "");
  return {
    kind: "http",
    id: str(data.id),
    slug: str(data.endpointSlug),
    endpointId: str(data.endpointId),
    method: (str(data.method) ?? "?").toUpperCase(),
    path: str(data.path) ?? "/",
    query: maskQuery(queryString(data)),
    receivedAt: timeOf(data.receivedAt),
    size: num(data.size),
    contentType: str(data.contentType),
    ip: str(data.ip),
    headers,
    headersNote: str(data.headersOmitted),
    body: str(data.body),
    bodyBinary: lossy && !textual,
    bodyLossy: lossy && textual,
    bodyTruncated: data.bodyTruncated === true,
    bodySize: num(data.bodySize),
    answer: status === null ? null : { status, rule: str(data.responseRule) },
    live: live ? { status: num(live.status), outcome: str(live.outcome), ms: num(live.ms) } : null,
    signature:
      typeof verified === "boolean"
        ? {
            verified,
            provider: str(data.signingProvider),
            error: str(data.signatureError),
          }
        : null,
    provider: str(data.detectedProvider),
    event: str(data.detectedEvent),
    note: str(data.note),
    shortened: data.shortened === true,
  };
}

function attachments(value: unknown): Attachment[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRec).map((item) => ({
    name: str(item.filename),
    type: str(item.contentType),
    size: num(item.size),
    inline: item.inline === true,
  }));
}

function fields(value: unknown): [string, string | null][] {
  if (!isRec(value)) return [];
  return Object.entries(value).map(([key, found]): [string, string | null] => [key, str(found)]);
}

function spam(value: unknown): EmailView["spam"] {
  if (!isRec(value)) return null;
  const view = {
    score: num(value.score),
    required: num(value.required),
    action: str(value.action),
  };
  return view.score === null && view.action === null ? null : view;
}

/** get_email's answer: the email.received JSON's data, trimmed to the output. */
function emailDetailView(data: Rec, dashboardUrl: string | null): EmailView {
  const auth = isRec(data.auth) ? data.auth : null;
  const codes = Array.isArray(data.codes)
    ? data.codes.filter((c): c is string => typeof c === "string")
    : [];
  const code = str(data.code);
  if (code && !codes.includes(code)) codes.unshift(code);
  const links = Array.isArray(data.links)
    ? data.links.filter(isRec).flatMap((link) => {
        const url = str(link.url);
        return url ? [{ url, text: str(link.text) }] : [];
      })
    : [];
  const link = str(data.link);
  if (link && !links.some((item) => item.url === link)) links.unshift({ url: link, text: null });
  const endpoint = isRec(data.endpoint) ? data.endpoint : null;
  return {
    kind: "email",
    id: str(data.id),
    slug: str(endpoint?.slug) ?? slugFromAddress(str(data.address)),
    endpointId: str(data.endpointId),
    full: true,
    subject: str(data.subject),
    from: address(data.from),
    to: addresses(data.to),
    cc: addresses(data.cc),
    date: str(data.date),
    receivedAt: timeOf(data.receivedAt),
    address: str(data.address),
    tag: str(data.tag),
    codes,
    links,
    fields: fields(data.fields),
    text: str(data.text),
    textTruncated: data.textTruncated === true,
    textFromHtml: data.textFromHtml === true,
    htmlSize: num(data.htmlSize) ?? 0,
    dashboardUrl,
    attachments: attachments(data.attachments),
    attachmentsTotal: num(data.attachmentsTotal),
    auth: auth ? { spf: str(auth.spf), dkim: str(auth.dkim), dmarc: str(auth.dmarc) } : null,
    spam: spam(data.spam),
    test: data.test === true,
    size: num(data.size),
    note: null,
  };
}

/** A check's verdict from the capture's own auth object. */
function checkResult(value: unknown): string | null {
  if (Array.isArray(value)) {
    const results = value.filter(isRec).map((check) => str(check.result));
    return results.includes("pass") ? "pass" : (results[0] ?? null);
  }
  return isRec(value) ? str(value.result) : null;
}

/** get_request's answer for an email: the request with its parsed message. */
function emailRequestView(data: Rec, dashboardUrl: string | null): EmailView {
  const email = isRec(data.email) ? data.email : {};
  const auth = isRec(email.auth) ? email.auth : null;
  const from = addresses(email.from);
  return {
    kind: "email",
    id: str(data.id),
    slug: str(data.endpointSlug) ?? slugFromAddress(str(data.path)),
    endpointId: str(data.endpointId),
    full: false,
    // The compact form keeps the subject beside the message, not in it.
    subject: str(email.subject) ?? str(data.subject),
    from: from[0] ?? null,
    to: addresses(email.to),
    cc: addresses(email.cc),
    date: str(email.date),
    receivedAt: timeOf(data.receivedAt),
    address: str(data.path),
    tag: str(email.tag),
    codes: [],
    links: [],
    fields: [],
    text: str(email.text),
    textTruncated: email.textTruncated === true,
    textFromHtml: email.textFromHtml === true,
    htmlSize: num(email.htmlSize) ?? 0,
    dashboardUrl,
    attachments: attachments(email.attachments),
    attachmentsTotal: num(email.attachmentsTotal),
    auth: auth
      ? { spf: checkResult(auth.spf), dkim: checkResult(auth.dkim), dmarc: checkResult(auth.dmarc) }
      : null,
    spam: spam(email.spam),
    test: isRec(email.smtp) && email.smtp.test === true,
    size: num(data.size),
    note: str(data.note),
  };
}

/** Where a tool result's _meta carries an email's dashboard link (DASHBOARD_URL_META in src/app.ts). */
export const DASHBOARD_URL_META = "cc.webhooks/dashboardUrl";

/** The dashboard link in a tool result's _meta: an http(s) URL, or null. */
export function dashboardUrlOf(meta: unknown): string | null {
  const value = isRec(meta) ? str(meta[DASHBOARD_URL_META]) : null;
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * The view for a tool's JSON (and the result's _meta), or null when it is
 * neither a request nor an email.
 */
export function viewOf(data: unknown, meta?: unknown): View | null {
  if (!isRec(data)) return null;
  if (isRec(data.endpoint) && typeof data.address === "string" && data.method === undefined) {
    return emailDetailView(data, dashboardUrlOf(meta));
  }
  if (data.kind === "email") return emailRequestView(data, dashboardUrlOf(meta));
  if (typeof data.method === "string" || typeof data.path === "string") return httpView(data);
  return null;
}

/** list_requests' answer as lines: an array, or { items } when the output cut it. */
export function recentOf(data: unknown): RecentItem[] {
  const list = Array.isArray(data)
    ? data
    : isRec(data) && Array.isArray(data.items)
      ? data.items
      : [];
  return list.filter(isRec).flatMap((item) => {
    const id = str(item.id);
    if (!id) return [];
    const email = item.kind === "email";
    const subject = isRec(item.email) ? str(item.email.subject) : null;
    return [
      {
        id,
        email,
        method: email ? "MAIL" : (str(item.method) ?? "?").toUpperCase(),
        label: email ? (subject ?? str(item.subject) ?? "(no subject)") : (str(item.path) ?? "/"),
        receivedAt: timeOf(item.receivedAt),
      },
    ];
  });
}

/**
 * An endpoint's slug from list_endpoints' answer, by its id. `listed` is
 * false when the answer was cut to fit the output and the id is not in what
 * is left, so the endpoint may still exist.
 */
export function slugForEndpoint(
  data: unknown,
  endpointId: string
): { slug: string | null; listed: boolean } {
  const cut = isRec(data) && Array.isArray(data.items);
  const list = Array.isArray(data) ? data : cut ? (data.items as unknown[]) : [];
  for (const item of list) {
    if (isRec(item) && item.id === endpointId) return { slug: str(item.slug), listed: true };
  }
  return { slug: null, listed: !(cut && (data as Rec).truncated === true) };
}
