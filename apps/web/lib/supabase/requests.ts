import { withStatus } from "@/lib/transient-errors";
import { createAdminClient } from "./admin";
import { inChunks } from "./in-chunks";
import type { Database, Json } from "./database";
import { resolveEndpointAccess } from "./teams";
import { deriveWebhookDetection } from "@/lib/webhook-detection";
import { toEmailCapture, type EmailCapture } from "@/lib/email-capture";
import {
  extractFromEmailSteps,
  replyText,
  type EmailExtracts,
  type ParsedEmail,
} from "@webhooks-cc/sdk/email";
import { emailFieldValues, storedEmailFields } from "@/lib/email-fields";
import type { RequestKind } from "@/lib/supabase/search";
import { retentionDays } from "@/lib/entitlements";
import { redactSignatureError } from "@/lib/signature-error";
import { forAccount } from "@/lib/thread";
import { inTurns, nextTurn } from "@/lib/turns";
import {
  heldIdKey,
  MAX_CHANGES_LIMIT,
  type RequestChanges,
  type RequestHead,
} from "@/lib/recent-requests";
import { fromMicros, toMicros, type Arrival } from "@/lib/waits/cursor";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LIST_LIMIT = 1000;

type RequestRow = Database["public"]["Tables"]["requests"]["Row"];
type SelectedRequestRow = Pick<
  RequestRow,
  | "id"
  | "endpoint_id"
  | "method"
  | "path"
  | "headers"
  | "body"
  | "body_raw"
  | "query_params"
  | "content_type"
  | "ip"
  | "size"
  | "received_at"
  | "team_id"
  | "kind"
  | "email"
> & {
  signature_verified?: boolean | null;
  signature_error?: string | null;
  signing_provider?: string | null;
  response_status?: number | null;
  response_rule?: string | null;
  /** What the app answered a live capture (column from migration 00091, written by 00092's record_live_response()). */
  live_response?: Json | null;
};
type OwnedEndpointRow = Pick<Database["public"]["Tables"]["endpoints"]["Row"], "id" | "slug">;
/** Present when the select asked for it (the forwarding worker does). */
type SelectedRequestRowWithQuery = SelectedRequestRow & {
  query_raw?: string | null;
  /** Embedded (migration 00069): the parse of an email on an endpoint with layouts. */
  request_parses?: SelectedParse | SelectedParse[] | null;
};
type UserPlan = Database["public"]["Tables"]["users"]["Row"]["plan"];

/**
 * An email's parse as a select embeds it: the whole result (one request),
 * or for lists only its summary, since a result can be about 1 MB.
 */
type SelectedParse = {
  status: string;
  result?: Json | null;
  /** status, layout, fields, pages and truncated, stored when the parse completed. */
  summary?: Json | null;
};

export interface RequestRecord {
  id: string;
  endpointId: string;
  /**
   * The slug of the endpoint that captured it, on a request read by id
   * (getRequestByIdForUser, getSandboxRequest), which looks the endpoint up
   * anyway. Lists leave it out: their caller named the endpoint.
   */
  endpointSlug?: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
  /** Base64-encoded raw bytes, present only for non-UTF-8 payloads */
  bodyRaw?: string;
  /** True in a list read with `bodies=false`: the body was left out, not empty. */
  bodyOmitted?: true;
  queryParams: Record<string, string>;
  /** The query string exactly as sent (since migration 00058; only where loaded for forwarding). */
  queryRaw?: string;
  contentType?: string;
  ip: string;
  size: number;
  receivedAt: number;
  signatureVerified?: boolean | null;
  signatureError?: string | null;
  signingProvider?: string | null;
  /**
   * The HTTP status the receiver answered with (since migration 00090; null
   * for email and for requests captured before it).
   */
  responseStatus?: number | null;
  /** The response rule that chose the answer, by name or "Rule N"; null when no rule did. */
  responseRule?: string | null;
  /** What the local app answered, for a live capture (`whk tunnel --live`; column from migration 00091, written by 00092's record_live_response()). */
  liveResponse?: LiveResponseRecord | Omit<LiveResponseRecord, "body"> | null;
  detectedProvider?: string | null;
  detectedEvent?: string | null;
  /** "email" for captured emails (`email` is set), "http" for everything else. */
  kind: "http" | "email";
  email?: EmailCapture | null;
  /**
   * For an email in an API response that asked for it, the one-time codes
   * and links found in it (see withEmailExtracts).
   */
  extracts?: EmailExtracts | null;
  /** With extracts: the endpoint's named fields (null when it has none) and the reply text. */
  emailFields?: Record<string, string | null> | null;
  /**
   * For an email on an endpoint with layouts: what they found; null while
   * the parse is pending or when it failed.
   */
  parsed?: ParsedEmail | null;
  replyText?: string | null;
}

export interface PaginatedRequestPage {
  items: RequestRecord[];
  cursor?: string;
  hasMore: boolean;
}

export interface ClearRequestsResult {
  deleted: number;
  complete: true;
}

function parseMillis(timestamp: string): number {
  return Date.parse(timestamp);
}

function asStringRecord(value: Json): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => typeof item === "string")
  ) as Record<string, string>;
}

/**
 * Convert Postgres bytea to base64.
 *
 * PostgREST returns hex with prefix: "\\x808182"
 * Supabase Realtime (via wal2json) can return hex without prefix: "808182"
 * or a double-encoded bytea text representation: "\\x383038313832"
 *
 * Both are normalized to base64.
 */
export function byteaToBase64(value: string): string {
  const hex = value.startsWith("\\x") ? value.slice(2) : value;
  const bytes = Buffer.from(hex, "hex");

  // Realtime can serialize bytea as the text representation of the hex value,
  // then encode that string as bytea again. Since body_raw is only stored for
  // non-UTF-8 payloads, an all-hex ASCII first decode is safe to unwrap.
  if (bytes.length > 0 && bytes.length % 2 === 0 && isAsciiHex(bytes)) {
    return Buffer.from(bytes.toString("ascii"), "hex").toString("base64");
  }

  return bytes.toString("base64");
}

function isAsciiHex(bytes: Buffer): boolean {
  return bytes.every(
    (byte) =>
      (byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 70) || (byte >= 97 && byte <= 102)
  );
}

/**
 * The API's `liveResponse` on a request: what the local app answered a live
 * capture (`whk tunnel --live`; the column is from migration 00091, written
 * by 00092's record_live_response()), or what stood in for an answer.
 * `outcome` is "answered" when the app answered, else, each a 503 (502 or
 * 504 in rows from before November 2026): "offline" (no live session),
 * "timeout" (no answer within 25 s), "unreachable" (nothing on the port, or
 * the edge out of reach), "busy" or "refused": 400 for a path that would
 * have left the endpoint, 503 for an
 * answer not passed back (a download, a script or another non-API type, a
 * stated size over 1 MB), or the app's own status when the answer streamed
 * past 1 MB and was cut off.
 * `status` is what the sender got; `body` holds the first 64 KB as UTF-8
 * text or base64.
 */
export interface LiveResponseRecord {
  status: number | null;
  headers: Record<string, string>;
  body: string;
  bodyTruncated: boolean;
  bodyEncoding: "utf8" | "base64";
  ms: number | null;
  outcome: "answered" | "offline" | "timeout" | "unreachable" | "busy" | "refused";
}

const LIVE_OUTCOMES = new Set<LiveResponseRecord["outcome"]>([
  "answered",
  "offline",
  "timeout",
  "unreachable",
  "busy",
  "refused",
]);

/** `requests.live_response` as the API returns it; null when there is none. */
export function toLiveResponse(value: Json | null | undefined): LiveResponseRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, Json | undefined>;
  const outcome = raw.outcome as LiveResponseRecord["outcome"];
  return {
    status: typeof raw.status === "number" ? raw.status : null,
    headers: asStringRecord(raw.headers ?? null),
    body: typeof raw.body === "string" ? raw.body : "",
    bodyTruncated: raw.bodyTruncated === true,
    bodyEncoding: raw.bodyEncoding === "base64" ? "base64" : "utf8",
    ms: typeof raw.ms === "number" ? raw.ms : null,
    outcome: LIVE_OUTCOMES.has(outcome) ? outcome : "answered",
  };
}

function normalizeRequest(row: SelectedRequestRowWithQuery): RequestRecord {
  const headers = asStringRecord(row.headers);
  const body = row.body ?? undefined;
  const kind = row.kind === "email" ? "email" : "http";
  // Provider detection reads webhook headers and payloads; emails have neither.
  const detection =
    kind === "email"
      ? { detectedProvider: null, detectedEvent: null }
      : deriveWebhookDetection({
          headers,
          body,
          contentType: row.content_type ?? undefined,
        });

  return {
    id: row.id,
    endpointId: row.endpoint_id,
    method: row.method,
    path: row.path,
    headers,
    body,
    bodyRaw: row.body_raw ? byteaToBase64(row.body_raw) : undefined,
    queryParams: asStringRecord(row.query_params),
    ...(row.query_raw ? { queryRaw: row.query_raw } : {}),
    contentType: row.content_type ?? undefined,
    ip: row.ip,
    size: row.size,
    receivedAt: parseMillis(row.received_at),
    signatureVerified: row.signature_verified ?? null,
    signatureError: redactSignatureError(row.signature_error),
    signingProvider: row.signing_provider ?? null,
    responseStatus: row.response_status ?? null,
    responseRule: row.response_rule ?? null,
    liveResponse: toLiveResponse(row.live_response),
    detectedProvider: detection.detectedProvider,
    detectedEvent: detection.detectedEvent,
    kind,
    email: kind === "email" ? toEmailCapture(row.email) : null,
    ...(kind === "email" && row.request_parses ? { parsed: parsedOf(row.request_parses) } : {}),
  };
}

function parsedOf(
  value: NonNullable<SelectedRequestRowWithQuery["request_parses"]>
): ParsedEmail | null {
  const parse = Array.isArray(value) ? value[0] : value;
  if (!parse || parse.status !== "done") return null;
  if (parse.result && typeof parse.result === "object") {
    return parse.result as unknown as ParsedEmail;
  }
  const summary = (parse.summary ?? null) as {
    status?: unknown;
    layout?: ParsedEmail["layout"];
    fields?: ParsedEmail["fields"];
    pages?: unknown;
    truncated?: unknown;
  } | null;
  if (!summary || (summary.status !== "matched" && summary.status !== "no_layout")) return null;
  // A list's summary: line items and attachments are fetched with the request.
  return {
    status: summary.status,
    layout: summary.layout ?? null,
    fields: summary.fields ?? {},
    lineItems: [],
    lineItemColumns: [],
    attachments: [],
    pages: Number(summary.pages ?? 0),
    ...(summary.truncated === true ? { truncated: true } : {}),
    partial: true,
  };
}

/**
 * The `extracts` query parameter of the request routes: "true" asks for
 * withEmailExtracts(), "false" or no parameter does not, and anything else is
 * invalid (null).
 */
export function parseExtractsParam(value: string | null): boolean | null {
  if (value === null || value === "false") return false;
  return value === "true" ? true : null;
}

/**
 * The `bodies` query parameter of the request lists: "false" leaves the
 * bodies out, "true" or no parameter does not, and anything else is invalid
 * (null).
 */
export function parseBodiesParam(value: string | null): boolean | null {
  if (value === null || value === "true") return true;
  return value === "false" ? false : null;
}

/**
 * Adds `extracts` to the emails among `records`: the codes and links the
 * dashboard's "Found in this email" shows, computed by the same function, so
 * SDKs in other languages read them instead of reimplementing the extraction.
 * Like forwarding, it honours the endpoint's "Show codes and links found in
 * emails": `extracts` is null when that is off. `emailFields` (the
 * endpoint's named fields, run with RE2) and `replyText` come with them,
 * whatever that switch says.
 *
 * The routes add it only on `extracts=true`. Up to 20 links can make it tens
 * of kilobytes, which would break the MCP server's output budget and cost the
 * dashboard's refreshes for nothing. Extraction takes time linear in the
 * message, but text and HTML may be 256 KB each, so it yields between emails
 * instead of holding the event loop for a whole page.
 */
export async function withEmailExtracts(records: RequestRecord[]): Promise<RequestRecord[]> {
  const endpointIds = [
    ...new Set(records.filter((record) => record.kind === "email").map((r) => r.endpointId)),
  ];
  if (endpointIds.length === 0) return records;

  const admin = createAdminClient();
  const { data, error } = await admin
    .from("endpoints")
    .select("id, user_id, show_email_extracts, email_fields")
    .in("id", endpointIds);
  if (error) throw error;
  const ownerOf = new Map((data ?? []).map((row) => [row.id, row.user_id]));
  const enabled = new Set(
    (data ?? []).filter((row) => row.show_email_extracts !== false).map((row) => row.id)
  );
  const fieldsOf = new Map(
    (data ?? []).map((row) => [row.id, storedEmailFields(row.email_fields)])
  );

  const out: RequestRecord[] = [];
  for (const record of records) {
    if (record.kind !== "email") {
      out.push(record);
      continue;
    }
    const derived = {
      emailFields: await forAccount(ownerOf.get(record.endpointId) ?? null, () =>
        emailFieldValues(record, fieldsOf.get(record.endpointId) ?? [])
      ),
      replyText: replyText(record.email?.text),
    };
    if (!record.email || !enabled.has(record.endpointId)) {
      out.push({ ...record, extracts: null, ...derived });
    } else {
      out.push({
        ...record,
        extracts: await inTurns(extractFromEmailSteps(record.email)),
        ...derived,
      });
    }
    await nextTurn();
  }
  return out;
}

function clampLimit(limit: number | undefined, fallback: number): number {
  return Math.min(Math.max(1, Math.floor(limit ?? fallback)), MAX_LIST_LIMIT);
}

/**
 * A page cursor: the last row's position in (received_at, id) order and the
 * retention cutoff pinned for the walk. The next page reads strictly after
 * that row, so requests arriving or deleted while someone pages through
 * never shift a page: none is skipped, none comes twice. Cursors written
 * before this hold an offset instead and are still read, the old way.
 */
type PageCursor =
  | { at: string; id: string; cutoff: number; offset?: undefined }
  | { offset: number; cutoff: number; at?: undefined; id?: undefined };

function encodeCursor(at: string, id: string, cutoff: number): string {
  return Buffer.from(JSON.stringify({ at, id, cutoff }), "utf8").toString("base64url");
}

/** How far back a page cursor may hold the retention cutoff (see listPaginatedRequestsForEndpointByUser). */
const CURSOR_PIN_MS = DAY_MS;

// A cursor is the client's to forge, and its position goes into a PostgREST
// filter, so only a plain timestamp and a uuid are accepted.
const CURSOR_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)?$/;
const CURSOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeCursor(cursor: string | undefined): PageCursor | null {
  if (!cursor) return null;

  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      offset?: unknown;
      at?: unknown;
      id?: unknown;
      cutoff?: unknown;
    };

    if (
      typeof parsed.cutoff !== "number" ||
      !Number.isFinite(parsed.cutoff) ||
      parsed.cutoff < 0 ||
      // A cutoff from the future is not one this server wrote.
      parsed.cutoff > Date.now() + DAY_MS
    ) {
      return null;
    }

    if (
      typeof parsed.at === "string" &&
      typeof parsed.id === "string" &&
      CURSOR_TIMESTAMP.test(parsed.at) &&
      Number.isFinite(Date.parse(parsed.at)) &&
      CURSOR_ID.test(parsed.id)
    ) {
      return { at: parsed.at, id: parsed.id, cutoff: parsed.cutoff };
    }

    if (
      parsed.at === undefined &&
      typeof parsed.offset === "number" &&
      Number.isInteger(parsed.offset) &&
      parsed.offset >= 0
    ) {
      return { offset: parsed.offset, cutoff: parsed.cutoff };
    }

    return null;
  } catch {
    return null;
  }
}

async function getOwnedEndpoint(userId: string, slug: string): Promise<OwnedEndpointRow | null> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("endpoints")
    .select("id, slug")
    .eq("user_id", userId)
    .eq("slug", slug.toLowerCase())
    .returns<OwnedEndpointRow>()
    .maybeSingle();

  if (error) {
    throw error;
  }

  return data;
}

/**
 * Like getOwnedEndpoint, but also allows access if the user is a team member
 * with shared access to the endpoint. Returns the endpoint info plus the owner's
 * userId for retention lookups.
 */
async function getAccessibleEndpoint(
  userId: string,
  slug: string
): Promise<{
  id: string;
  slug: string;
  ownerId: string;
  retentionDays: number | null;
  verifiesSignatures: boolean;
} | null> {
  const access = await resolveEndpointAccess(userId, slug);
  if (!access) return null;
  return {
    id: access.endpointId,
    slug,
    ownerId: access.ownerId,
    retentionDays: access.retentionDays,
    verifiesSignatures: access.verifiesSignatures,
  };
}

/**
 * Where an endpoint that keeps its requests fewer days than its plan stops
 * showing them, or null. cleanup_expired_requests() deletes them, team-billed
 * rows too, every 10 minutes; reads hide what it has not reached yet.
 */
function endpointCutoff(retentionDays: number | null): number | null {
  return retentionDays ? Date.now() - retentionDays * DAY_MS : null;
}

/** Hides rows past the endpoint's own retention, whoever is billed for them. */
function applyEndpointCutoff<Q extends { gte: (column: string, value: string) => unknown }>(
  query: Q,
  retentionDays: number | null
): void {
  const cutoff = endpointCutoff(retentionDays);
  if (cutoff !== null) query.gte("received_at", new Date(cutoff).toISOString());
}

interface Retention {
  /** Rows received before this instant are outside the owner's window. */
  cutoff: number;
  /**
   * A request billed to a team's pooled quota keeps the team's retention, not
   * the owner's (cleanup_expired_requests() deletes it by the team's), so the
   * owner's window never hides it. Always true since migration 00067.
   */
  exemptTeamBilled: boolean;
}

async function getUserRetention(userId: string): Promise<Retention> {
  const admin = createAdminClient();
  const { data: user, error } = await admin
    .from("users")
    .select("plan, retention_floor_days, retention_floor_until")
    .eq("id", userId)
    .maybeSingle<{
      plan: UserPlan;
      retention_floor_days: number | null;
      retention_floor_until: string | null;
    }>();

  if (error) {
    throw error;
  }

  // The hourly cleanup deletes what is older; this hides what it has not
  // reached yet.
  const days = retentionDays(user?.plan, {
    days: user?.retention_floor_days ?? null,
    until: user?.retention_floor_until ?? null,
  });
  return {
    cutoff: Date.now() - days * DAY_MS,
    exemptTeamBilled: true,
  };
}

/**
 * PostgREST `or()` filter that keeps team-billed rows past the cutoff. It stays
 * a separate conjunct from any caller-supplied `since`/`after` bound, which must
 * keep applying to team-billed rows too.
 */
function retentionOrFilter(cutoff: number): string {
  return `team_id.not.is.null,received_at.gte.${new Date(cutoff).toISOString()}`;
}

/**
 * Requests by id with no access check, for server work that already knows
 * which rows it may read (the email forwarding worker claims them).
 */
/**
 * Hides rows past retention on a query of one endpoint's requests, as the
 * readers do: the owner's plan window (team-billed rows keep the team's)
 * and the endpoint's own shorter one. For code that selects requests itself
 * (replay, the previews), which would otherwise show or resend rows the
 * cleanup has not deleted yet.
 */
export async function applyRequestRetention<
  Q extends { or: (filter: string) => unknown; gte: (column: string, value: string) => unknown },
>(query: Q, endpointId: string): Promise<void> {
  const { data, error } = await createAdminClient()
    .from("endpoints")
    .select("user_id, retention_days")
    .eq("id", endpointId)
    .maybeSingle<{ user_id: string | null; retention_days: number | null }>();
  if (error) throw error;
  if (data?.user_id) {
    const retention = await getUserRetention(data.user_id);
    query.or(retentionOrFilter(retention.cutoff));
  }
  applyEndpointCutoff(query, data?.retention_days ?? null);
}

/** An endpoint's requests among `ids`, within retention (the previews' and replays' reader). */
export async function getRetainedRequestsByIds(
  endpointId: string,
  ids: string[]
): Promise<RequestRecord[]> {
  if (ids.length === 0) return [];
  const query = createAdminClient()
    .from("requests")
    .select(
      "id, endpoint_id, method, path, headers, body, body_raw, query_params, query_raw, content_type, ip, size, received_at, team_id, signature_verified, signature_error, signing_provider, response_status, response_rule, live_response, kind, email, request_parses(status, result)"
    )
    .eq("endpoint_id", endpointId)
    .in("id", ids);
  await applyRequestRetention(query, endpointId);
  const { data, error } = await query.returns<SelectedRequestRowWithQuery[]>();
  if (error) throw error;
  return (data ?? []).map(normalizeRequest);
}

/** The columns the live stream sends (see toStreamRequest in app/api/stream). */
const STREAM_REQUEST_COLUMNS =
  "id, endpoint_id, method, path, headers, body, body_raw, query_params, content_type, ip, size, received_at, team_id, signature_verified, signature_error, signing_provider, response_status, response_rule, live_response, kind, email";

/** An endpoint's retained requests among `ids`, with only what the live stream sends. */
export async function getStreamRequestsByIds(
  endpointId: string,
  ids: string[]
): Promise<RequestRecord[]> {
  if (ids.length === 0) return [];
  const query = createAdminClient()
    .from("requests")
    .select(STREAM_REQUEST_COLUMNS)
    .eq("endpoint_id", endpointId)
    .in("id", ids);
  await applyRequestRetention(query, endpointId);
  const { data, error } = await query.returns<SelectedRequestRow[]>();
  if (error) throw error;
  return (data ?? []).map(normalizeRequest);
}

/**
 * The ids of an endpoint's retained requests received after `fromMs`, newest
 * first, at most `limit`: the live stream's look-back for a capture whose
 * signal it never got (behind its cursor or ahead of it). Ids only.
 */
export async function listStreamRequestIdsSince(
  endpointId: string,
  fromMs: number,
  limit: number
): Promise<string[]> {
  const query = createAdminClient()
    .from("requests")
    .select("id")
    .eq("endpoint_id", endpointId)
    .gt("received_at", new Date(fromMs).toISOString());
  await applyRequestRetention(query, endpointId);
  const { data, error } = await query
    .order("received_at", { ascending: false })
    .limit(limit)
    .returns<{ id: string }[]>();
  if (error) throw error;
  return (data ?? []).map((row) => row.id);
}

/** Whether one of an endpoint's requests is within retention (an id check, no body read). */
export async function isRequestRetained(endpointId: string, requestId: string): Promise<boolean> {
  const query = createAdminClient()
    .from("requests")
    .select("id")
    .eq("endpoint_id", endpointId)
    .eq("id", requestId);
  await applyRequestRetention(query, endpointId);
  const { data, error } = await query.maybeSingle<{ id: string }>();
  if (error) throw error;
  return data !== null;
}

/** The id of an endpoint's newest request of a kind within retention, or null. */
export async function getNewestRetainedRequestId(
  endpointId: string,
  kind: "http" | "email"
): Promise<string | null> {
  const query = createAdminClient()
    .from("requests")
    .select("id")
    .eq("endpoint_id", endpointId)
    .eq("kind", kind);
  await applyRequestRetention(query, endpointId);
  const { data, error } = await query
    .order("received_at", { ascending: false })
    .limit(1)
    .maybeSingle<{ id: string }>();
  if (error) throw error;
  return data?.id ?? null;
}

/** Requests by id, in no particular order; one that is no longer stored is missing. */
export async function getRequestsByIds(ids: string[]): Promise<RequestRecord[]> {
  if (ids.length > SMALL_AT_ONCE) {
    const records: RequestRecord[] = [];
    for await (const piece of getRequestsInPieces(ids)) records.push(...piece.requests);
    return records;
  }
  // Nearly every request is small: those come with one query, and only what
  // is missing from its answer is asked for by size.
  const records = await requestsById(ids, ids.length > 1);
  if (records.length === ids.length || ids.length <= 1) return records;
  const read = new Set(records.map((record) => record.id));
  const others = ids.filter((id) => !read.has(id));
  for await (const piece of getRequestsInPieces(others)) records.push(...piece.requests);
  return records;
}

/** As many requests up to this size are read with one query (about 4 MB, as a piece). */
const SMALL_AT_ONCE = 10;
const SMALL_BYTES = 128 * 1024;
const SMALL_LINE_ITEMS = 100;

/** Ids per query, which keeps them short enough for its URL. */
const PIECE_IDS = 50;
/** The rows of one query, about, at most: an answer is read in one piece. */
const PIECE_BYTES = 4 * 1024 * 1024;

/**
 * Requests by id in pieces of a few megabytes, in the order of the ids: with
 * its body, its text and what its attachments gave, one can take 4 MB. A
 * request that is no longer stored is missing from its piece.
 */
export async function* getRequestsInPieces(
  ids: string[]
): AsyncGenerator<{ ids: string[]; requests: RequestRecord[] }, void, void> {
  for (let start = 0; start < ids.length; start += PIECE_IDS) {
    const some = ids.slice(start, start + PIECE_IDS);
    const sizes = some.length > 1 ? await rowSizes(some) : new Map<string, number>();
    let piece: string[] = [];
    let bytes = 0;
    for (const id of some) {
      const size = sizes.get(id) ?? 0;
      if (piece.length > 0 && bytes + size > PIECE_BYTES) {
        yield { ids: piece, requests: await requestsById(piece) };
        piece = [];
        bytes = 0;
      }
      piece.push(id);
      bytes += size;
    }
    yield { ids: piece, requests: await requestsById(piece) };
  }
}

/** About how large each request's row is, at most, once it is read whole. */
async function rowSizes(ids: string[]): Promise<Map<string, number>> {
  const { data, error, status } = await createAdminClient()
    .from("requests")
    .select("id, size, request_parses(status)")
    .in("id", ids)
    .returns<{ id: string; size: number; request_parses: unknown }[]>();
  if (error) throw withStatus(error, status);
  const MiB = 1024 * 1024;
  return new Map(
    (data ?? []).map((row) => {
      const parses = Array.isArray(row.request_parses)
        ? row.request_parses.length > 0
        : !!row.request_parses;
      // The body, then an email's text, HTML and headers again.
      return [row.id, 3 * Math.min(row.size, MiB) + (parses ? MiB : 0)];
    })
  );
}

/** Requests by id; with `onlySmall`, without the larger ones and those a parse found many line items in. */
async function requestsById(ids: string[], onlySmall = false): Promise<RequestRecord[]> {
  if (ids.length === 0) return [];
  let query = createAdminClient()
    .from("requests")
    .select(
      "id, endpoint_id, method, path, headers, body, body_raw, query_params, query_raw, content_type, ip, size, received_at, team_id, signature_verified, signature_error, signing_provider, response_status, response_rule, live_response, kind, email, request_parses(status, result), parse:request_parses(status)"
    )
    .in("id", ids);
  if (onlySmall) {
    query = query
      .lte("size", SMALL_BYTES)
      .is(`request_parses.result->lineItems->${SMALL_LINE_ITEMS}`, null);
  }
  const { data, error, status } =
    await query.returns<(SelectedRequestRowWithQuery & { parse: unknown })[]>();
  if (error) throw withStatus(error, status);
  // A large result is left out of its row, which only `parse` tells from having none.
  const whole = (data ?? []).filter((row) => !onlySmall || !row.parse || row.request_parses);
  return whole.map(normalizeRequest);
}

export async function getRequestByIdForUser(
  userId: string,
  requestId: string
): Promise<RequestRecord | null> {
  const admin = createAdminClient();

  // Fetch request without user_id filter — we check access via endpoint ownership or team membership
  const { data, error } = await admin
    .from("requests")
    .select(
      "id, endpoint_id, method, path, headers, body, body_raw, query_params, content_type, ip, size, received_at, team_id, signature_verified, signature_error, signing_provider, response_status, response_rule, live_response, kind, email, request_parses(status, result)"
    )
    .eq("id", requestId)
    .returns<SelectedRequestRow>()
    .maybeSingle();

  if (error) {
    throw error;
  }

  const row = data as SelectedRequestRow | null;
  if (!row) return null;

  // Verify user has access to this endpoint (owner or team member)
  const endpointData = await admin
    .from("endpoints")
    .select("slug, user_id")
    .eq("id", row.endpoint_id)
    .maybeSingle();

  if (!endpointData.data || !endpointData.data.user_id) return null;

  const access = await resolveEndpointAccess(userId, endpointData.data.slug);
  if (!access) return null;

  const retention = await getUserRetention(access.ownerId);
  const teamBilled = row.team_id !== null;
  if (
    !(retention.exemptTeamBilled && teamBilled) &&
    parseMillis(row.received_at) < retention.cutoff
  ) {
    return null;
  }
  const ownCutoff = endpointCutoff(access.retentionDays);
  if (ownCutoff !== null && parseMillis(row.received_at) < ownCutoff) return null;

  return { ...normalizeRequest(row), endpointSlug: endpointData.data.slug };
}

/** What a list of one endpoint's requests may show its reader. */
export interface RequestScope {
  endpoint: NonNullable<Awaited<ReturnType<typeof getAccessibleEndpoint>>>;
  retention: Retention;
}

/** Null when the user may not read the endpoint (or there is none). */
export async function requestScope(userId: string, slug: string): Promise<RequestScope | null> {
  const endpoint = await getAccessibleEndpoint(userId, slug);
  if (!endpoint) return null;
  return { endpoint, retention: await getUserRetention(endpoint.ownerId) };
}

const LIST_REQUEST_COLUMNS =
  "id, endpoint_id, method, path, headers, body, body_raw, query_params, content_type, ip, size, received_at, team_id, signature_verified, signature_error, signing_provider, response_status, response_rule, live_response, kind, email, request_parses(status, summary)";

/** The same without what was sent and what a local app answered: most of a page's weight. */
const LIST_COLUMNS_WITHOUT_BODIES =
  "id, endpoint_id, method, path, headers, query_params, content_type, ip, size, received_at, team_id, signature_verified, signature_error, signing_provider, response_status, response_rule, live_status:live_response->status, live_headers:live_response->headers, live_truncated:live_response->bodyTruncated, live_encoding:live_response->bodyEncoding, live_ms:live_response->ms, live_outcome:live_response->outcome, kind, email, request_parses(status, summary)";

type RowWithoutBody = Omit<
  SelectedRequestRowWithQuery,
  "body" | "body_raw" | "live_response" | "query_raw"
> &
  Record<
    | "live_status"
    | "live_headers"
    | "live_truncated"
    | "live_encoding"
    | "live_ms"
    | "live_outcome",
    Json | null
  >;

/** A list's columns for a caller that wants the bodies, or not. */
function listColumns(bodies: boolean | undefined): string {
  return bodies === false ? LIST_COLUMNS_WITHOUT_BODIES : LIST_REQUEST_COLUMNS;
}

/** Rows read with listColumns(bodies), as the API returns them. */
function normalizeListed(
  rows: (SelectedRequestRow | RowWithoutBody)[],
  bodies: boolean | undefined
): RequestRecord[] {
  return bodies === false
    ? (rows as RowWithoutBody[]).map(normalizeWithoutBody)
    : (rows as SelectedRequestRow[]).map(normalizeRequest);
}

/**
 * A request read without its body. The body can change what the headers seem
 * to say (Meta signs with GitHub's header, and most providers name the event
 * only in the body), so a provider is named only when the headers settle it,
 * the event never, and what is not known is left out: null would claim there
 * is none.
 */
function normalizeWithoutBody(row: RowWithoutBody): RequestRecord {
  const live = {
    status: row.live_status,
    headers: row.live_headers,
    bodyTruncated: row.live_truncated,
    bodyEncoding: row.live_encoding,
    ms: row.live_ms,
    outcome: row.live_outcome,
  };
  const liveResponse = toLiveResponse(Object.values(live).some((v) => v != null) ? live : null);
  const record: RequestRecord = {
    ...normalizeRequest({ ...row, body: null, body_raw: null }),
    bodyOmitted: true,
  };
  if (liveResponse) {
    const answer: Partial<LiveResponseRecord> = { ...liveResponse };
    delete answer.body;
    record.liveResponse = answer as Omit<LiveResponseRecord, "body">;
  }
  if (record.kind === "http") {
    delete record.detectedEvent;
    delete record.detectedProvider;
    const { detectedProvider } = deriveWebhookDetection({
      headers: record.headers,
      bodyOmitted: true,
    });
    if (detectedProvider) record.detectedProvider = detectedProvider;
  }
  return record;
}

/** What a head is made of: nothing a capture stores out of line, so a page of them is cheap to read. */
const HEAD_COLUMNS =
  "id, received_at, kind, signature_verified, signature_error, signing_provider, response_status, response_rule, live_outcome:live_response->>outcome, request_parses(status, summary)";

type HeadRow = Pick<
  SelectedRequestRowWithQuery,
  | "id"
  | "received_at"
  | "kind"
  | "signature_verified"
  | "signature_error"
  | "signing_provider"
  | "response_status"
  | "response_rule"
  | "request_parses"
> & { live_outcome: string | null };

interface ListRequestsInput {
  userId: string;
  slug: string;
  limit?: number;
  since?: number;
  /** Only HTTP requests or only emails. */
  kind?: RequestKind;
  /** false leaves the bodies out (see normalizeWithoutBody). */
  bodies?: boolean;
}

/** The newest page of an endpoint's retained requests, with `columns` of each. */
async function newestRequests<Row>(
  endpoint: { id: string; retentionDays: number | null },
  retention: Retention,
  input: ListRequestsInput,
  columns: string,
  limit: number
): Promise<Row[]> {
  const query = createAdminClient().from("requests").select(columns).eq("endpoint_id", endpoint.id);

  if (retention.exemptTeamBilled) {
    query.or(retentionOrFilter(retention.cutoff));
    if (input.since !== undefined) {
      query.gte("received_at", new Date(input.since).toISOString());
    }
  } else {
    const floor =
      input.since === undefined ? retention.cutoff : Math.max(input.since, retention.cutoff);
    query.gte("received_at", new Date(floor).toISOString());
  }
  applyEndpointCutoff(query, endpoint.retentionDays);
  if (input.kind) {
    query.eq("kind", input.kind);
  }

  const { data, error } = await query
    .order("received_at", { ascending: false })
    .limit(limit)
    .returns<Row[]>();

  if (error) {
    throw error;
  }

  return data ?? [];
}

export async function listRequestsForEndpointByUser(
  input: ListRequestsInput
): Promise<RequestRecord[] | null> {
  const scope = await requestScope(input.userId, input.slug);
  if (!scope) {
    return null;
  }

  const rows = await newestRequests<SelectedRequestRow | RowWithoutBody>(
    scope.endpoint,
    scope.retention,
    input,
    listColumns(input.bodies),
    clampLimit(input.limit, 50)
  );
  return normalizeListed(rows, input.bodies);
}

function toRequestHead(row: HeadRow): RequestHead {
  const signatureError = redactSignatureError(row.signature_error);
  const live = row.live_outcome as LiveResponseRecord["outcome"] | null;
  return {
    id: row.id,
    receivedAt: parseMillis(row.received_at),
    ...(row.signature_verified != null ? { signatureVerified: row.signature_verified } : {}),
    ...(signatureError != null ? { signatureError } : {}),
    ...(row.signing_provider != null ? { signingProvider: row.signing_provider } : {}),
    ...(row.response_status != null ? { responseStatus: row.response_status } : {}),
    ...(row.response_rule != null ? { responseRule: row.response_rule } : {}),
    ...(live !== null ? { liveOutcome: LIVE_OUTCOMES.has(live) ? live : "answered" } : {}),
    ...(row.kind === "email" && row.request_parses ? { parsed: parsedOf(row.request_parses) } : {}),
  };
}

/**
 * The same page as listRequestsForEndpointByUser() for a caller that holds
 * some of it: every request on it by name, and in full only those whose id
 * endings `held` lacks (lib/recent-requests.ts). The dashboard reads this for
 * every live signal, so the bodies it already has are neither read from
 * Postgres nor sent again.
 */
export async function listRequestChangesForEndpointByUser(
  input: ListRequestsInput & { held: Set<string> }
): Promise<RequestChanges<RequestRecord> | null> {
  const scope = await requestScope(input.userId, input.slug);
  if (!scope) return null;
  const { endpoint, retention } = scope;

  const heads = await newestRequests<HeadRow>(
    endpoint,
    retention,
    input,
    HEAD_COLUMNS,
    Math.min(clampLimit(input.limit, 50), MAX_CHANGES_LIMIT)
  );

  const missing = heads.filter((row) => !input.held.has(heldIdKey(row.id))).map((row) => row.id);
  if (missing.length === 0) return { recent: heads.map(toRequestHead), requests: [] };

  const { data, error } = await createAdminClient()
    .from("requests")
    .select(listColumns(input.bodies))
    .eq("endpoint_id", endpoint.id)
    .in("id", missing)
    .returns<(SelectedRequestRow | RowWithoutBody)[]>();
  if (error) throw error;

  // One deleted between the two reads is gone from the page too.
  const read = new Set((data ?? []).map((row) => row.id));
  const gone = new Set(missing.filter((id) => !read.has(id)));
  return {
    recent: heads.filter((row) => !gone.has(row.id)).map(toRequestHead),
    requests: normalizeListed(data ?? [], input.bodies),
  };
}

/** The most of a local app's answer that is kept (the receiver's cap). */
const LIVE_ANSWER_BYTES = 64 * 1024;

/**
 * What an endpoint received, without contents: a held list's look
 * (lib/waits). From `from` (epoch microseconds) on and oldest first, or
 * without it the newest and newest first. `after`: of those received at
 * exactly `from`, only the ones past this id.
 */
export async function listArrivals(
  { endpoint, retention }: RequestScope,
  input: { from?: number; after?: string; kind?: RequestKind; limit: number }
): Promise<Arrival[]> {
  const oldestFirst = input.from !== undefined;
  const query = createAdminClient()
    .from("requests")
    .select(
      "id, received_at, size, kind, signature_verified, signing_provider, live_outcome:live_response->>outcome, request_parses(status)"
    )
    .eq("endpoint_id", endpoint.id);
  if (input.from !== undefined) {
    const from = fromMicros(input.from);
    query.gte("received_at", from);
    // Beside the bound above, which the index serves.
    if (input.after) query.or(`received_at.gt.${from},id.gt.${input.after}`);
  }
  query.or(retentionOrFilter(retention.cutoff));
  applyEndpointCutoff(query, endpoint.retentionDays);
  if (input.kind) query.eq("kind", input.kind);
  const { data, error, status } = await query
    .order("received_at", { ascending: oldestFirst })
    .order("id", { ascending: oldestFirst })
    .limit(input.limit)
    .returns<
      (Pick<
        RequestRow,
        "id" | "received_at" | "size" | "kind" | "signature_verified" | "signing_provider"
      > & {
        live_outcome: string | null;
        request_parses?: SelectedParse | SelectedParse[] | null;
      })[]
    >();
  if (error) throw withStatus(error, status);
  return (data ?? []).map((row) => {
    const parse = Array.isArray(row.request_parses) ? row.request_parses[0] : row.request_parses;
    const awaiting =
      row.kind === "email"
        ? parse?.status === "pending" && ("parse" as const)
        : // Every verdict names the provider, one that skipped the check too.
          endpoint.verifiesSignatures &&
          row.signature_verified === null &&
          row.signing_provider === null &&
          ("signature" as const);
    return {
      id: row.id,
      at: toMicros(row.received_at),
      size: row.size + (row.live_outcome ? LIVE_ANSWER_BYTES : 0),
      sizeWithoutBody: row.kind === "email" ? row.size : 0,
      ...(awaiting ? { awaiting } : {}),
    };
  });
}

/** Requests by id as a list shows them. The ids are in the order asked for: oldest first, or not. */
export async function readArrivals(
  { endpoint, retention }: RequestScope,
  { ids, newestFirst = false, bodies }: { ids: string[]; newestFirst?: boolean; bodies: boolean }
): Promise<RequestRecord[]> {
  const rows = await inChunks(ids, async (chunk) => {
    const query = createAdminClient()
      .from("requests")
      .select(listColumns(bodies))
      .eq("endpoint_id", endpoint.id)
      .in("id", chunk);
    query.or(retentionOrFilter(retention.cutoff));
    applyEndpointCutoff(query, endpoint.retentionDays);
    const { data, error, status } = await query
      .order("received_at", { ascending: !newestFirst })
      .order("id", { ascending: !newestFirst })
      .returns<(SelectedRequestRow | RowWithoutBody)[]>();
    return { data, error: error && withStatus(error, status) };
  });
  return normalizeListed(rows, bodies);
}

export async function listNewRequestsForEndpointByUser(input: {
  userId: string;
  slug: string;
  after: number;
  limit?: number;
}): Promise<RequestRecord[] | null> {
  const page = await listRequestsAfterCursorForEndpointByUser(input);
  return page && page.records;
}

/** Position of a request in (received_at, id) order, at full database precision. */
export interface RequestCursor {
  receivedAt: string;
  id: string;
}

/**
 * Requests after `cursor` in (received_at, id) order, or after the `after`
 * millisecond timestamp when there is no cursor yet. `receivedAt` on the
 * records is truncated to milliseconds, so paging by it alone would skip rows
 * that share a millisecond; the returned cursor keeps the database value.
 */
export async function listRequestsAfterCursorForEndpointByUser(input: {
  userId: string;
  slug: string;
  after: number;
  cursor?: RequestCursor | null;
  limit?: number;
}): Promise<{ records: RequestRecord[]; cursor: RequestCursor | null } | null> {
  const admin = createAdminClient();
  const endpoint = await getAccessibleEndpoint(input.userId, input.slug);
  if (!endpoint) {
    return null;
  }

  const retention = await getUserRetention(endpoint.ownerId);

  const query = admin
    .from("requests")
    .select(
      "id, endpoint_id, method, path, headers, body, body_raw, query_params, content_type, ip, size, received_at, team_id, signature_verified, signature_error, signing_provider, response_status, response_rule, live_response, kind, email, request_parses(status, summary)"
    )
    .eq("endpoint_id", endpoint.id);

  if (input.cursor) {
    const at = `"${input.cursor.receivedAt}"`;
    query.or(`received_at.gt.${at},and(received_at.eq.${at},id.gt.${input.cursor.id})`);
    // Implied by the filter above, but a plain range is what lets Postgres
    // start the index scan at the cursor rather than filter its way there.
    query.gte("received_at", input.cursor.receivedAt);
  } else {
    query.gt("received_at", new Date(input.after).toISOString());
  }

  if (retention.exemptTeamBilled) {
    query.or(retentionOrFilter(retention.cutoff));
  } else {
    query.gte("received_at", new Date(retention.cutoff).toISOString());
  }
  applyEndpointCutoff(query, endpoint.retentionDays);

  const { data, error } = await query
    .order("received_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(clampLimit(input.limit, 100))
    .returns<SelectedRequestRow[]>();

  if (error) {
    throw error;
  }

  const rows = data ?? [];
  const last = rows[rows.length - 1];
  return {
    records: rows.map(normalizeRequest),
    cursor: last ? { receivedAt: last.received_at, id: last.id } : (input.cursor ?? null),
  };
}

export async function listPaginatedRequestsForEndpointByUser(input: {
  userId: string;
  slug: string;
  limit?: number;
  cursor?: string;
  /** Only HTTP requests or only emails; pass the same value for every page. */
  kind?: RequestKind;
  /** false leaves the bodies out (see normalizeWithoutBody). */
  bodies?: boolean;
}): Promise<PaginatedRequestPage | null> {
  const admin = createAdminClient();
  const endpoint = await getAccessibleEndpoint(input.userId, input.slug);
  if (!endpoint) {
    return null;
  }

  const decoded = decodeCursor(input.cursor);
  if (input.cursor && !decoded) {
    throw new Error("invalid_cursor");
  }

  const limit = clampLimit(input.limit, 50);
  const retention = await getUserRetention(endpoint.ownerId);
  // The cursor pins the cutoff so pages stay stable as the window slides
  // while someone pages through, but by a day at most: a cursor is the
  // client's to forge, and an earlier cutoff would show rows past retention.
  const cutoff = Math.max(decoded?.cutoff ?? retention.cutoff, retention.cutoff - CURSOR_PIN_MS);
  const offset = decoded?.offset ?? 0;

  const query = admin
    .from("requests")
    .select(listColumns(input.bodies))
    .eq("endpoint_id", endpoint.id);

  if (retention.exemptTeamBilled) {
    query.or(retentionOrFilter(cutoff));
  } else {
    query.gte("received_at", new Date(cutoff).toISOString());
  }
  applyEndpointCutoff(query, endpoint.retentionDays);
  if (input.kind) {
    query.eq("kind", input.kind);
  }
  if (decoded?.at !== undefined) {
    const at = `"${decoded.at}"`;
    query.or(`received_at.lt.${at},and(received_at.eq.${at},id.lt.${decoded.id})`);
    // Implied by the filter above; a plain range lets the index scan start
    // at the cursor, so a deep page costs what the first one does.
    query.lte("received_at", decoded.at);
  }

  // One row more than the page says whether another page follows.
  const { data, error } = await query
    .order("received_at", { ascending: false })
    .order("id", { ascending: false })
    .range(offset, offset + limit)
    .returns<(SelectedRequestRow | RowWithoutBody)[]>();

  if (error) {
    throw error;
  }

  const rows = data ?? [];
  const page = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  const last = page[page.length - 1];

  return {
    items: normalizeListed(page, input.bodies),
    cursor: hasMore && last ? encodeCursor(last.received_at, last.id, cutoff) : undefined,
    hasMore,
  };
}

export async function clearRequestsForEndpointByUser(input: {
  userId: string;
  slug: string;
  before?: number;
}): Promise<ClearRequestsResult | null> {
  const admin = createAdminClient();
  const endpoint = await getOwnedEndpoint(input.userId, input.slug);
  if (!endpoint) {
    return null;
  }

  const countQuery = admin
    .from("requests")
    .select("id", { count: "exact", head: true })
    .eq("endpoint_id", endpoint.id);

  if (input.before !== undefined) {
    countQuery.lt("received_at", new Date(input.before).toISOString());
  }

  const { count, error: countError } = await countQuery;
  if (countError) {
    throw countError;
  }

  const deleteQuery = admin.from("requests").delete().eq("endpoint_id", endpoint.id);
  if (input.before !== undefined) {
    deleteQuery.lt("received_at", new Date(input.before).toISOString());
  }

  const { error: deleteError } = await deleteQuery;
  if (deleteError) {
    throw deleteError;
  }

  return {
    deleted: count ?? 0,
    complete: true,
  };
}

/**
 * Requests captured by an agent sandbox endpoint, newest first. The caller
 * has already matched the endpoint to the bearer's registration. Sandbox
 * requests live as long as the endpoint (at most a day), so no retention
 * cutoff applies.
 */
export async function listRequestsForSandboxEndpoint(
  endpointId: string,
  input: { since?: number; limit?: number; maxLimit: number }
): Promise<RequestRecord[]> {
  const admin = createAdminClient();
  const query = admin
    .from("requests")
    .select(
      "id, endpoint_id, method, path, headers, body, body_raw, query_params, content_type, ip, size, received_at, team_id, signature_verified, signature_error, signing_provider, response_status, response_rule, live_response, kind, email, request_parses(status, summary)"
    )
    .eq("endpoint_id", endpointId);
  if (input.since !== undefined) {
    query.gte("received_at", new Date(input.since).toISOString());
  }
  const { data, error } = await query
    .order("received_at", { ascending: false })
    .limit(Math.min(clampLimit(input.limit, input.maxLimit), input.maxLimit))
    .returns<SelectedRequestRow[]>();
  if (error) throw error;
  return (data ?? []).map(normalizeRequest);
}

/** One request, only when one of the registration's sandbox endpoints captured it. */
export async function getSandboxRequest(
  registrationId: string,
  requestId: string
): Promise<RequestRecord | null> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("requests")
    .select(
      "id, endpoint_id, method, path, headers, body, body_raw, query_params, content_type, ip, size, received_at, team_id, signature_verified, signature_error, signing_provider, response_status, response_rule, live_response, kind, email, request_parses(status, result)"
    )
    .eq("id", requestId)
    .returns<SelectedRequestRow>()
    .maybeSingle();
  if (error) throw error;
  const row = data as SelectedRequestRow | null;
  if (!row) return null;

  const { data: endpoint, error: endpointError } = await admin
    .from("endpoints")
    .select("id, slug")
    .eq("id", row.endpoint_id)
    .eq("agent_registration_id", registrationId)
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();
  if (endpointError) throw endpointError;
  return endpoint ? { ...normalizeRequest(row), endpointSlug: endpoint.slug } : null;
}
