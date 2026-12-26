import { decryptSigningSecret } from "@/lib/crypto";
import { createHmac } from "node:crypto";
import {
  buildEmailJson,
  inboundEmailPayloadBytes,
  isInboundEmailFormat,
  type EmailField,
} from "@webhooks-cc/sdk/email";
import { emailFieldValues, storedEmailFields } from "@/lib/email-fields";
import { createAdminClient } from "@/lib/supabase/admin";
import { withDeadline, withSupabaseCallTimeout } from "@/lib/supabase/call-timeout";
import type { Database } from "@/lib/supabase/database";
import { getRequestsByIds, getRequestsInPieces, type RequestRecord } from "@/lib/supabase/requests";
import {
  jsonByteLength,
  renderJsonTemplateSteps,
  renderTemplate,
  TemplateTooLargeError,
  templateWork,
  type Condition,
} from "@webhooks-cc/sdk";
import { templateContextFor, ruleSubjectFor } from "@/lib/request-context";
import { conditionsHold } from "@/lib/rules";
import { forAccount, ThreadEndedError } from "@/lib/thread";
import { inTurns, rest } from "@/lib/turns";
import type { Json } from "@/lib/supabase/database";
import {
  chatPayload,
  customChatPayload,
  CHAT_MESSAGE_CHARS,
  CHAT_PREVIEW_CHARS,
  isDiscordUrl,
  isSlackUrl,
  truncatePreview,
} from "./chat";
import { retryDelaySeconds } from "./schedule";
import { sendOptions } from "./config";
import { resolveFormat, type ForwardFormat } from "./format";
import { Places } from "./places";
import { inQueueOrder } from "./queue-order";
import { decryptOwnerHeaders } from "./owner-headers";
import { buildRelay, isoMillis, requestBodyBytes, type Outgoing } from "./relay";
import { buildRequestJson } from "./request-json";
import { isDelivered, jsonForward, sendForward, type SendResult } from "./send";
import { forwardHeaders, FORWARD_USER_AGENT } from "./sign";
import { isSmallSend, SMALL_BODY_BYTES } from "./small-send";
import { senderTimestamp, type SenderTime } from "./timing";
import { createFailureStreak, reportLoopFailure } from "@/lib/failure-streak";
import { reportError } from "@/lib/observability";
import { isTransientDbError, withStatus } from "@/lib/transient-errors";
import { serverEnv } from "@/lib/env";
import { startHeartbeat } from "@/lib/status/heartbeat";
import { withAttachmentPayloads } from "./attachments";
import {
  RowsTooLargeError,
  rowsFor,
  storedSheetsConfig,
  type BuiltRows,
} from "@/lib/integrations/sheets";
import {
  accessToken as googleAccessToken,
  appendBody,
  appendRows,
  GoogleError,
  googleConfig,
} from "@/lib/integrations/google";
import { googleRefreshTokenById } from "@/lib/supabase/google-connections";
import { dropUrl, storedFileDropConfig, type FileDropConfig } from "@/lib/drops/config";
import { DropError, dropsOffered } from "@/lib/drops/connect";
import {
  dropCellBytes,
  dropFile,
  dropFileBytes,
  dropFileName,
  dropPart,
  type DropFile,
  type DropPart,
} from "@/lib/drops/files";
import { openDropTarget, type DropTarget } from "@/lib/drops/target";
import { dropForDestination, trustDropHostKey } from "@/lib/supabase/destinations";

/**
 * Sends forwarded requests. capture_webhook() queues a delivery for every
 * captured request to every destination that takes its kind (migrations
 * 00050, 00058 and 00063); this loop claims due deliveries with a lease,
 * skips those the destination's filter turns down, sends each one in its
 * format (format.ts: an HTTP request as received, an email as signed JSON,
 * the owner's JSON template, either as a chat message to Slack or Discord)
 * and records the outcome, which schedules the next try (schedule.ts) within
 * the destination's retry window or settles the delivery.
 *
 * One loop per process, started from instrumentation.ts. Several processes
 * may run it: the claim never hands one delivery to two of them, and a
 * process that stops mid-send leaves a lease that runs out, so the delivery
 * is tried again later.
 */

/** How often to look for what became due; half of this is the usual wait of a new delivery. */
const POLL_MS = 200;
/**
 * Deliveries in flight at once, per process. A destination that never answers
 * holds PER_ENDPOINT of them for up to FORWARD_TIMEOUT_MS, so the claim gives
 * one account no more of them than it leaves free (migration 00129, which
 * holds this number too: change them together).
 */
export const CONCURRENCY = 32;
/**
 * How many of those may be other than small (small-send.ts), and how many of
 * them one tick may start: each can take tens of megabytes and block the
 * process while it is worked out. A claim cannot tell before it has loaded a
 * request, so it never takes more than may still be large, and every send
 * counts as large until its body is built and turned out small.
 */
const LARGE_CONCURRENCY = 8;
/**
 * What keeps a thread or a place among the large ones for long has places of
 * its own, which accounts share (places.ts): deliveries whose searches (their
 * filter and email fields) go to a thread, by how many ms those may take in
 * all, so quick ones never wait for slow ones; Sheets and file drop batches,
 * which leave two large places to the others; and every large send, batches
 * too. One that finds no place waits with its lease and nothing else: no slot,
 * and its request is read again. The claim counts its lease, so an account
 * that waits is given little more.
 */
const searches = [
  { upTo: 300, places: new Places(8) },
  { upTo: 1000, places: new Places(4) },
  { upTo: Infinity, places: new Places(4) },
];
const sheetsBatches = new Places(4);
const drops = new Places(2);
const largeSends = new Places(LARGE_CONCURRENCY);
/** How many wait like that; what is over goes back to the queue for a while. */
const MAX_WAITING = 100;
const OVER_WAIT_MS = 30_000;
/**
 * After a claim that found nothing while sends are under way, how long the
 * tick only looks for what came due since. An account at its share of the
 * slots, or a destination with two sends under way, can have thousands
 * waiting, and a claim reads through all of them.
 */
const FULL_LOOK_MS = 1000;
/** How far before that claim it looks, for a capture that was still being saved then. */
const LOOK_BACK_MS = 1000;
/**
 * How long a claim may take, its requests included, before the loop claims
 * again without it. Longer than PostgREST's statement timeout (8 s), so a
 * claim the database is still working on is not started a second time.
 */
const CLAIM_TIMEOUT_MS = 20_000;
/**
 * How often the loop says it is alive, with what it claimed since. A log
 * alert on this line going missing tells us the process stopped; a loop
 * whose claims stopped completing (a query that never returns) is an error.
 */
const HEARTBEAT_MS = 5 * 60_000;
/**
 * Deliveries in flight at once to one destination, over every process (the
 * claim counts leases). /docs/forwarding promises it to the people whose
 * servers these are, so a queue drains faster by refilling a slot at once,
 * not by raising this.
 */
const PER_ENDPOINT = 2;
/** Longer than a send can take (FORWARD_TIMEOUT_MS plus the proxy's margin). */
const LEASE_SECONDS = 60;
/**
 * A delivery that takes this long to make has its lease renewed as often, for
 * up to the time given, which starts when its searches are done: those wait for
 * their account's turn on the thread (lib/thread.ts), where every job ends. One
 * that hangs is left to another claim in the end.
 */
const RENEW_LEASE_MS = 20_000;
const KEEP_LEASE_MS = 5 * 60_000;
/**
 * From when its claim was asked for, how late a delivery may still start to
 * be sent, and how late it may still be handed back. Past the first, a send
 * could outlive the lease; past the second, handing back could reach the
 * database after another claim took the delivery.
 */
const SEND_WITHIN_MS = 35_000;
const HAND_BACK_WITHIN_MS = 50_000;
/**
 * After a stop signal, how long the process may stay, and only while there is
 * a send that has been out for less than this: most are answered within a
 * second, and one out for longer probably hangs. The site is down meanwhile,
 * because Next takes no more requests and a deploy starts the new server when
 * this one is gone.
 */
const STOP_WITHIN_MS = 3_000;
/** A Sheets batch is up to 50 rows in one append; its lease covers the token refresh and retries of the call. */
const SHEETS_LEASE_SECONDS = 180;
/** Rows are made for this long at most; deliveries still waiting then go in the next append. */
const SHEETS_BUILD_MS = 75_000;
/** The append starts with this much of the lease left at least: the calls to Google take up to 45 s. */
const SHEETS_SEND_MS = 60_000;
/** A file drop's lease, for the whole batch: connecting, logging in and writing up to 50 files or one batch file. */
const DROP_LEASE_SECONDS = 300;
/** The largest file a batch drop writes; what does not fit goes in the next one. */
const MAX_DROP_FILE_BYTES = 50 * 1024 * 1024;
/** The most text one Sheets append carries; rows that do not fit go in the next one. */
const MAX_SHEETS_APPEND_CHARS = 10 * 1024 * 1024;
/** The same as JSON: room for that much text in any language (three bytes a character). */
const MAX_SHEETS_APPEND_BYTES = 32 * 1024 * 1024;
/** The notify proxy's cap (infra/notify-proxy); a larger body could never be delivered. */
const MAX_FORWARD_BYTES = 10 * 1024 * 1024;
/**
 * Chat webhooks take about one message a second (Slack) or a few every two
 * seconds per channel (Discord) and answer 429 above that, so messages to one
 * of them leave at most this often from this process.
 */
const SLACK_SPACING_MS = 1000;
const DISCORD_SPACING_MS = 2000;
/**
 * Deliveries waiting for one chat webhook's next slot in this process, and
 * the longest wait; past either, a delivery goes back to the queue instead
 * of holding a worker slot (one endpoint never has more in flight than
 * PER_ENDPOINT, so this only bites when several endpoints share a URL or
 * the URL asked us to back off).
 */
const MAX_CHAT_WAITERS = PER_ENDPOINT;
const MAX_CHAT_WAIT_MS = 10_000;
/** The longest Retry-After honoured. */
const MAX_RETRY_AFTER_SECONDS = 3600;

type Claim = Database["public"]["Functions"]["claim_email_deliveries"]["Returns"][number] & {
  /** When its claim, or its last renewal, was asked for: its lease runs from then at the earliest. */
  claimedAt: number;
  /** When its claim was asked for: its destination is as it was then at the latest. */
  takenAt: number;
  /** The account it belongs to: its endpoint's owner. */
  account: string;
  /** While it is searched, or waits for a place. */
  waiting?: boolean;
  /** What its searches found, once they are done, and how long the thread needed for them at most. */
  found?: Found;
  searchMs?: number;
  /** While its request is out: since when. */
  sendingSince?: number;
  /** While it has its destination's throttle slot (takeSlot()): until when that lasts. */
  slotUntil?: number;
};

/** A delivery's email fields, and what its filter says. */
interface Found {
  fields: Record<string, string | null> | null;
  verdict: FilterVerdict;
}

/** The forwarded body and its signed headers for one email (the signed JSON format). */
export function forwardRequest(
  request: RequestRecord,
  endpoint: { slug: string; name: string | null },
  secret: string,
  includeExtracts: boolean,
  fields: Record<string, string | null> | null = null
): { body: string; headers: Record<string, string> } | null {
  if (request.kind !== "email" || !request.email) return null;
  const body = JSON.stringify(
    buildEmailJson({ ...request, email: request.email }, endpoint, {
      includeExtracts,
      fields,
      parsed: request.parsed ?? null,
    })
  );
  return { body, headers: forwardHeaders(secret, request.id, body) };
}

/** A captured HTTP request as signed JSON (request-json.ts). */
export function forwardRequestJson(
  request: RequestRecord,
  endpoint: { slug: string; name: string | null },
  secret: string
): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify(buildRequestJson(request, endpoint));
  return { body, headers: forwardHeaders(secret, request.id, body) };
}

/** Postgres text cannot hold NUL; a response that has one must still be recorded. */
function storable(text: string | null): string | null {
  return text === null ? null : text.replaceAll("\u0000", "");
}

/**
 * Seconds until the next try, or null when the endpoint's retry window
 * (counted from when the delivery was queued) would be over by then.
 */
export function nextRetry(
  attempt: number,
  queuedAt: string,
  windowSeconds: number,
  now: number = Date.now(),
  retryAfterSeconds: number | null = null
): number | null {
  const scheduled = retryDelaySeconds(attempt);
  if (scheduled === null || windowSeconds <= 0) return null;
  // A throttled destination may ask for longer than the schedule (up to an hour), never shorter.
  const delay =
    retryAfterSeconds === null
      ? scheduled
      : Math.max(scheduled, Math.min(retryAfterSeconds, MAX_RETRY_AFTER_SECONDS));
  const queued = Date.parse(queuedAt);
  if (!Number.isFinite(queued)) return delay;
  return now + delay * 1000 <= queued + windowSeconds * 1000 ? delay : null;
}

/** How and where a delivery went, and the sender's own time, recorded with each try. */
export interface DeliveryFacts {
  format: ForwardFormat | null;
  /** The destination's host and path (host only for chat webhooks, whose path is the secret). */
  target: string | null;
  sent: SenderTime | null;
}

const NO_FACTS: DeliveryFacts = { format: null, target: null, sent: null };

/** Host and path of where a delivery goes, never the query or credentials. */
export function deliveryTarget(url: string, format: ForwardFormat): string | null {
  try {
    const parsed = new URL(url);
    if (format === "chat" || isSlackUrl(url) || isDiscordUrl(url)) return parsed.host;
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return null;
  }
}

/**
 * An outcome that is not recorded leaves its delivery leased for a minute and
 * then sent again, so a passing failure is tried again, unless only the
 * answer was lost: recorded twice, one try would be listed twice in the log.
 */
const RECORD_TRIES = 3;
const RECORD_TIMEOUT_MS = 10_000;

/** Whether the delivery no longer waits for the outcome of this claim. Unknown is no. */
async function isRecorded(claim: Claim): Promise<boolean> {
  const { data, error } = await withSupabaseCallTimeout(RECORD_TIMEOUT_MS, async () =>
    createAdminClient()
      .from("email_deliveries")
      .select("status, attempts, locked_until")
      .eq("id", claim.delivery_id)
      .maybeSingle()
  );
  if (error) return false;
  return data?.status !== "pending" || data.attempts !== claim.attempt || !data.locked_until;
}

async function record(
  claim: Claim,
  result: SendResult,
  retry: boolean,
  facts: DeliveryFacts = NO_FACTS
): Promise<void> {
  const delivered = isDelivered(result);
  const error = storable(
    result.error ?? (delivered ? null : `The URL answered ${result.status ?? "nothing"}.`)
  );
  const outcome = {
    p_delivery_id: claim.delivery_id,
    p_attempt: claim.attempt,
    p_succeeded: delivered,
    p_status: result.status,
    p_duration_ms: result.durationMs,
    p_error: error,
    p_response_excerpt: storable(result.excerpt),
    p_retry_in_seconds:
      delivered || !retry
        ? null
        : nextRetry(
            claim.attempt,
            claim.queued_at,
            claim.forward_retry_seconds,
            Date.now(),
            result.status === 429 ? (result.retryAfterSeconds ?? null) : null
          ),
    p_format: facts.format,
    p_target: facts.target,
    p_sender_at: facts.sent ? new Date(facts.sent.at).toISOString() : null,
    p_sender_source: facts.sent?.source ?? null,
  };
  for (let tries = 1; ; tries++) {
    const { error: rpcError, status } = await withSupabaseCallTimeout(RECORD_TIMEOUT_MS, async () =>
      createAdminClient().rpc("record_email_delivery_attempt", outcome)
    );
    if (!rpcError) return;
    const failure = withStatus(rpcError, status);
    if (tries === RECORD_TRIES || !isTransientDbError(failure)) throw failure;
    await new Promise((resolve) => setTimeout(resolve, tries * 500));
    if (await isRecorded(claim)) return;
  }
}

/** A chat message for one captured request (format.ts picks this for Slack and Discord). */
export function chatForward(
  request: RequestRecord,
  slug: string,
  url: string,
  sent: SenderTime | null = null
): Outgoing {
  const isEmail = request.kind === "email" && request.email;
  const text = isEmail
    ? [request.email?.subject, request.email?.text].filter(Boolean).join("\n")
    : (requestBodyBytes(request)?.toString("utf8") ?? "");
  const payload = chatPayload({
    slug,
    method: isEmail ? "EMAIL" : request.method,
    path: request.path,
    ip: request.ip,
    receivedAt: isoMillis(request.receivedAt),
    preview: truncatePreview(text, CHAT_PREVIEW_CHARS),
    body: truncatePreview(text, CHAT_MESSAGE_CHARS),
    targetUrl: url,
    sent,
    receivedAtMs: request.receivedAt,
  });
  return jsonForward(
    url,
    { "content-type": "application/json", "user-agent": FORWARD_USER_AGENT },
    JSON.stringify(payload)
  );
}

export interface OutgoingSettings {
  url: string;
  /** endpoints.forward_format: null picks from the URL. */
  format: string | null;
  appendPath: boolean;
  slug: string;
  name: string | null;
  showEmailExtracts: boolean;
  ownerHeaders: [string, string][];
  attempt: number;
  secret: string;
  /** endpoints.forward_sent_field: the body field with the sender's time. */
  sentField?: string | null;
  /** The destination's JSON body template (format "template"). */
  bodyTemplate?: Json | null;
  /** The destination's chat message template; null keeps the standard message. */
  messageTemplate?: string | null;
  /** The endpoint's named email fields, for templates, filters and the JSON. */
  emailFields?: readonly EmailField[];
  /** Their values, when they were worked out already. */
  fieldValues?: Awaited<ReturnType<typeof emailFieldValues>>;
  /** The owner's Mailgun signing key, for format "mailgun". */
  mailgunSigningKey?: string | null;
}

const hmacSha256Hex = (key: string, message: string) =>
  createHmac("sha256", key).update(message).digest("hex");

/** The most a template may produce; the notify proxy refuses larger bodies. */
const MAX_TEMPLATE_BYTES = 10 * 1024 * 1024;

/** A template whose filters read as much as they may (`templateWork()`). */
function logTemplateStopped(format: string) {
  console.warn(`[forwarding] a template stopped at its work limit format=${format}`);
}

/** The sender's own time for a request, as the dashboard reads it too (timing.ts). */
export function requestSenderTime(
  request: RequestRecord,
  sentField: string | null | undefined
): SenderTime | null {
  return senderTimestamp(
    {
      kind: request.kind,
      headers: request.headers,
      body: request.bodyRaw ? null : (request.body ?? null),
      emailDate: request.email?.date ?? null,
    },
    sentField
  );
}

/**
 * The outgoing request for one captured request with an endpoint's
 * forwarding settings, or why it cannot be sent at all, with the facts the
 * log records. Used by the worker and by the test delivery, so a test sends
 * what a real delivery would.
 */
export async function outgoingFor(
  request: RequestRecord,
  settings: OutgoingSettings
): Promise<({ outgoing: Outgoing } | { reason: string }) & { facts: DeliveryFacts }> {
  const format = resolveFormat(request.kind, settings.format, settings.url);
  const facts: DeliveryFacts = {
    format,
    target: deliveryTarget(settings.url, format),
    sent: requestSenderTime(request, settings.sentField),
  };
  const endpoint = { slug: settings.slug, name: settings.name };
  const fields =
    settings.fieldValues === undefined
      ? await emailFieldValues(request, settings.emailFields ?? [])
      : settings.fieldValues;
  if (isInboundEmailFormat(format)) {
    if (request.kind !== "email" || !request.email) {
      return { reason: "The email could not be read.", facts };
    }
    // As bytes, so the SendGrid and Mailgun forms carry binary files (a PDF,
    // an image) as the providers post them; the JSON shapes are their UTF-8.
    const payload = inboundEmailPayloadBytes(
      format,
      { ...request, email: request.email },
      {
        raw: request.bodyRaw ? null : (request.body ?? null),
        mailgunSigningKey: settings.mailgunSigningKey ?? null,
        hmacSha256Hex,
      }
    );
    const body = Buffer.from(payload.body.buffer, payload.body.byteOffset, payload.body.byteLength);
    // Signed like the JSON format too (over the exact bytes), so a handler
    // can check it came from here.
    const headers: Record<string, string> = {
      ...forwardHeaders(settings.secret, request.id, body),
      "content-type": payload.contentType,
    };
    for (const [name, value] of settings.ownerHeaders) headers[name] = value;
    return {
      outgoing: jsonForward(settings.url, headers, body, {
        ownerHeaders: settings.ownerHeaders.length > 0,
      }),
      facts,
    };
  }
  if (format === "chat") {
    if (settings.messageTemplate) {
      const context = templateContextFor(request, endpoint, {
        includeExtracts: settings.showEmailExtracts,
        withSignature: true,
        fields,
      });
      const maxBytes = CHAT_MESSAGE_CHARS * 4;
      const work = templateWork(maxBytes);
      const text = renderTemplate(settings.messageTemplate, context, { maxBytes, work });
      const stopped = work.left < 0;
      if (stopped) logTemplateStopped(format);
      if (!text.trim()) {
        const reason = stopped
          ? "The message template reached its size limit before it made any text, so no message was sent."
          : "The message template came out empty.";
        return { reason, facts };
      }
      return {
        outgoing: jsonForward(
          settings.url,
          { "content-type": "application/json", "user-agent": FORWARD_USER_AGENT },
          JSON.stringify(customChatPayload(truncatePreview(text, CHAT_MESSAGE_CHARS), settings.url))
        ),
        facts,
      };
    }
    return { outgoing: chatForward(request, settings.slug, settings.url, facts.sent), facts };
  }
  const hasOwnerHeaders = settings.ownerHeaders.length > 0;
  if (format === "template") {
    if (settings.bodyTemplate === undefined || settings.bodyTemplate === null) {
      return { reason: "The destination has no template.", facts };
    }
    let body: string;
    const work = templateWork(MAX_TEMPLATE_BYTES);
    try {
      const context = templateContextFor(request, endpoint, {
        includeExtracts: settings.showEmailExtracts,
        withSignature: true,
        fields,
      });
      const filled = await inTurns(
        renderJsonTemplateSteps(settings.bodyTemplate, context, {
          maxBytes: MAX_TEMPLATE_BYTES,
          work,
        })
      );
      body = JSON.stringify(filled);
      await rest();
    } catch (error) {
      if (work.left < 0) logTemplateStopped(format);
      if (error instanceof TemplateTooLargeError) {
        return {
          reason:
            "The filled-in JSON template is over 10 MB or its filters reached their size limit, so nothing was sent.",
          facts,
        };
      }
      return {
        reason: error instanceof Error ? error.message : "The template could not be filled in.",
        facts,
      };
    }
    const headers = { ...forwardHeaders(settings.secret, request.id, body) };
    for (const [name, value] of settings.ownerHeaders) headers[name] = value;
    return {
      outgoing: jsonForward(settings.url, headers, body, { ownerHeaders: hasOwnerHeaders }),
      facts,
    };
  }
  if (format === "json") {
    const prepared =
      request.kind === "email"
        ? forwardRequest(request, endpoint, settings.secret, settings.showEmailExtracts, fields)
        : forwardRequestJson(request, endpoint, settings.secret);
    if (!prepared) return { reason: "The email could not be read.", facts };
    const headers = { ...prepared.headers };
    // After the signed headers; the owner's never touch webhook-*.
    for (const [name, value] of settings.ownerHeaders) headers[name] = value;
    return {
      outgoing: jsonForward(settings.url, headers, prepared.body, {
        ownerHeaders: hasOwnerHeaders,
      }),
      facts,
    };
  }
  try {
    const outgoing = buildRelay(request, {
      forwardUrl: settings.url,
      appendPath: settings.appendPath,
      slug: settings.slug,
      attempt: settings.attempt,
      secret: settings.secret,
      ownerHeaders: settings.ownerHeaders,
    });
    return {
      outgoing,
      facts: { ...facts, target: deliveryTarget(outgoing.url, format) },
    };
  } catch (error) {
    // A captured path that would leave the owner's path (relay.ts): never sent.
    return {
      reason: error instanceof Error ? error.message : "The request cannot be forwarded.",
      facts,
    };
  }
}

function prepare(
  claim: Claim,
  request: RequestRecord,
  secret: string,
  fieldValues: OutgoingSettings["fieldValues"]
) {
  return outgoingFor(request, {
    url: claim.forward_url!,
    format: claim.forward_format,
    appendPath: claim.forward_append_path,
    slug: claim.endpoint_slug,
    name: claim.endpoint_name,
    showEmailExtracts: claim.show_email_extracts,
    ownerHeaders: claim.forward_headers_encrypted
      ? decryptOwnerHeaders(Buffer.from(claim.forward_headers_encrypted, "base64"))
      : [],
    attempt: claim.attempt,
    secret,
    sentField: claim.forward_sent_field,
    bodyTemplate: claim.body_template,
    messageTemplate: claim.message_template,
    fieldValues,
    mailgunSigningKey: claim.mailgun_key_encrypted
      ? decryptSigningSecret(Buffer.from(claim.mailgun_key_encrypted, "base64"))
      : null,
  });
}

/** When this process may next send to each chat webhook, and how many deliveries wait for it. */
const chatNextSendAt = new Map<string, number>();
const chatWaiters = new Map<string, number>();

function chatSpacing(url: string): number {
  return isSlackUrl(url) ? SLACK_SPACING_MS : isDiscordUrl(url) ? DISCORD_SPACING_MS : 0;
}

/**
 * Reserves the next slot for a message to a chat webhook: `wait` is how long
 * to wait before sending (0 for other destinations), or `retryInMs` when
 * enough deliveries already wait for this URL, or the wait is long (after a
 * 429), so the delivery should go back to the queue for that long instead.
 */
export function reserveChatSlot(
  url: string,
  now: number = Date.now()
): { wait: number } | { retryInMs: number } {
  const spacing = chatSpacing(url);
  if (spacing === 0) return { wait: 0 };
  const next = chatNextSendAt.get(url) ?? 0;
  const wait = Math.max(next - now, 0);
  if (wait > 0 && ((chatWaiters.get(url) ?? 0) >= MAX_CHAT_WAITERS || wait > MAX_CHAT_WAIT_MS)) {
    return { retryInMs: wait };
  }
  chatNextSendAt.set(url, Math.max(now, next) + spacing);
  if (chatNextSendAt.size > 1000) {
    for (const [key, value] of chatNextSendAt) {
      if (value < now && !chatWaiters.has(key)) chatNextSendAt.delete(key);
    }
  }
  return { wait };
}

/** After a 429, nothing goes to that chat webhook from this process until it said. */
export function holdChat(url: string, seconds: number, now: number = Date.now()): void {
  if (chatSpacing(url) === 0) return;
  const until = now + Math.min(seconds, MAX_RETRY_AFTER_SECONDS) * 1000;
  chatNextSendAt.set(url, Math.max(chatNextSendAt.get(url) ?? 0, until));
}

async function waitForChatSlot(url: string, wait: number): Promise<void> {
  if (wait <= 0) return;
  chatWaiters.set(url, (chatWaiters.get(url) ?? 0) + 1);
  try {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stop.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, wait);
      stop.signal.addEventListener("abort", done);
    });
  } finally {
    const left = (chatWaiters.get(url) ?? 1) - 1;
    if (left > 0) chatWaiters.set(url, left);
    else chatWaiters.delete(url);
  }
}

/** Aborted by SIGTERM: from then on nothing more is claimed or sent, only finished. */
let stop = new AbortController();

/**
 * Puts back a delivery that was claimed but not sent, its try returned.
 * Left to its lease when that ends soon: by the time the call arrives,
 * another claim may have the delivery, under the same try.
 */
async function handBack(claim: Claim, delayMs = 0): Promise<void> {
  if (Date.now() > claim.claimedAt + HAND_BACK_WITHIN_MS) return;
  await withSupabaseCallTimeout(5000, () => release(claim, delayMs));
}

/**
 * Puts a claimed delivery back without counting a try, due again in `delayMs`.
 * Its throttle's slot goes back first: the next claim would find it used.
 */
async function release(
  claim: Pick<Claim, "delivery_id" | "attempt"> & Partial<Claim>,
  delayMs: number
): Promise<void> {
  await returnSlot(claim);
  const { error } = await createAdminClient().rpc("release_email_delivery", {
    p_delivery_id: claim.delivery_id,
    p_attempt: claim.attempt,
    p_delay_ms: Math.ceil(delayMs),
  });
  if (error) throw error;
}

/**
 * Holds a claimed delivery for this long from now; false when its lease ran
 * out and another claim took it meanwhile (each claim counts a try).
 */
async function holdLease(claim: Claim, seconds: number): Promise<boolean> {
  const askedAt = Date.now();
  const { data, error } = await createAdminClient()
    .from("email_deliveries")
    .update({ locked_until: new Date(askedAt + seconds * 1000).toISOString() })
    .eq("id", claim.delivery_id)
    .eq("attempts", claim.attempt)
    // Not one that was settled or handed back meanwhile.
    .eq("status", "pending")
    .not("locked_until", "is", null)
    .select("id");
  if (error) throw error;
  if (data.length === 0) return false;
  claim.claimedAt = askedAt;
  return true;
}

/** Whether a delivery is still ours, with enough of its lease left for a send. */
async function stillHeld(claim: Claim): Promise<boolean> {
  if (Date.now() < claim.claimedAt + RENEW_LEASE_MS) return true;
  return holdLease(claim, LEASE_SECONDS);
}

/** Runs `work` for a delivery, whose lease is renewed while that takes long. */
async function keepingLease<T>(claim: Claim, work: () => Promise<T>): Promise<T> {
  let until = Date.now() + KEEP_LEASE_MS;
  const timer = setInterval(() => {
    if (claim.waiting) until = Date.now() + KEEP_LEASE_MS;
    if (Date.now() > until) return clearInterval(timer);
    // One that fails is asked for again, by the timer or before the send.
    void stillHeld(claim).catch(() => undefined);
  }, RENEW_LEASE_MS);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

/**
 * The throttle of a destination with a filter, taken once the filter let a
 * delivery through (one without a filter is throttled when queued).
 */
async function takeSlot(claim: Claim): Promise<boolean> {
  const until = Date.now() + claim.throttle_seconds * 1000;
  const { data, error } = await createAdminClient().rpc("take_destination_slot", {
    p_destination_id: claim.destination_id,
  });
  if (error) throw error;
  if (data !== true) return false;
  claim.slotUntil = until;
  return true;
}

/**
 * Frees the slot takeSlot() took, if it did, for a delivery that goes out from
 * another claim: it would find its own slot used and be skipped. Once the
 * throttle's time has passed the slot is free again by itself.
 */
async function returnSlot(claim: Partial<Claim>): Promise<void> {
  if (claim.slotUntil === undefined || Date.now() >= claim.slotUntil) return;
  const { error } = await createAdminClient()
    .from("endpoint_destinations")
    .update({ last_queued_at: null })
    .eq("id", claim.destination_id!);
  if (error) throw error;
  claim.slotUntil = undefined;
}

function hasConditions(filter: Json | null): boolean {
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) return false;
  const conditions = (filter as { conditions?: unknown }).conditions;
  return Array.isArray(conditions) && conditions.length > 0;
}

/**
 * A heads-up (a throttled destination that never retries) this late is not
 * sent: after an outage, or while chat spacing holds it, a burst of stale
 * heads-ups says nothing the first did not.
 */
export const HEADS_UP_MAX_LATE_MS = 60_000;

export function isStaleHeadsUp(
  claim: Pick<Claim, "throttle_seconds" | "forward_retry_seconds" | "queued_at" | "bypass_filter">,
  now: number = Date.now()
): boolean {
  return (
    claim.throttle_seconds > 0 &&
    claim.forward_retry_seconds === 0 &&
    !claim.bypass_filter &&
    now - Date.parse(claim.queued_at) > HEADS_UP_MAX_LATE_MS
  );
}

/** Puts a claimed delivery down as skipped: the destination's filter turned it down. */
async function skip(claim: Claim, reason: string): Promise<void> {
  const { error, status } = await createAdminClient().rpc("skip_email_delivery", {
    p_delivery_id: claim.delivery_id,
    p_attempt: claim.attempt,
    p_reason: reason,
  });
  if (error) throw withStatus(error, status);
}

/** How long a filter on the signature waits for the receiver's check, which runs after the capture. */
const SIGNATURE_WAIT_MS = 30_000;

export type FilterVerdict = "send" | "skip" | { waitMs: number };

/**
 * Whether a destination's filter lets a request through. A filter that reads
 * the signature waits (up to 30 s after the capture) while the receiver's
 * check of a configured signature has not reported yet.
 */
export async function filterVerdict(
  filter: Json | null,
  request: RequestRecord,
  signingProvider: string | null,
  now: number = Date.now(),
  fields: Record<string, string | null> | null = null
): Promise<FilterVerdict> {
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) return "send";
  const group = filter as { logic?: unknown; conditions?: unknown };
  if (!Array.isArray(group.conditions) || group.conditions.length === 0) return "send";
  const conditions = group.conditions as unknown as Condition[];
  const readsSignature = conditions.some((condition) => condition.field === "signature");
  if (
    readsSignature &&
    signingProvider &&
    (request.signatureVerified === null || request.signatureVerified === undefined) &&
    !request.signatureError &&
    now - request.receivedAt < SIGNATURE_WAIT_MS
  ) {
    return { waitMs: 2000 };
  }
  const held = await conditionsHold(
    { logic: group.logic === "or" ? "or" : "and", conditions },
    ruleSubjectFor(request, fields)
  );
  return held ? "send" : "skip";
}

/** Searches a delivery: its email fields, and its filter. */
async function find(claim: Claim, request: RequestRecord): Promise<Found> {
  const fields = await emailFieldValues(request, storedEmailFields(claim.email_fields));
  const { destination_filter: filter, signing_provider: provider } = claim;
  const verdict = claim.bypass_filter
    ? "send"
    : await filterVerdict(filter, request, provider, Date.now(), fields);
  return { fields, verdict };
}

/** How often a delivery is claimed whose searches got no answer before that counts as a failure. */
const SEARCH_TRIES = 4;

/** Whether a delivery is left to its lease, to be claimed again: its filter gave no verdict yet. */
function claimedAgain(claim: Claim, error: unknown): boolean {
  return error instanceof ThreadEndedError && claim.attempt < SEARCH_TRIES;
}

/** Searches a claimed delivery, and settles it when it does not go out; null then. */
async function admitted(claim: Claim, request: RequestRecord, place: Place): Promise<Found | null> {
  if (!claim.found) {
    claim.waiting = true;
    try {
      claim.found = await place.search(() => find(claim, request));
    } catch (error) {
      if (error instanceof PutOff) {
        if (error.places) throw error;
        await handBack(claim);
        return null;
      }
      reportError("[forwarding] a delivery's searches failed", error, {
        delivery: claim.delivery_id,
      });
      if (claimedAgain(claim, error)) return null;
      const result = { status: null, durationMs: 0, excerpt: null, error: "The delivery failed." };
      await record(claim, result, true);
      return null;
    } finally {
      claim.waiting = false;
    }
  }
  const { verdict } = claim.found;
  // Another claim has it by now: that one sends it, and takes the throttle's slot.
  if (!(await stillHeld(claim))) return null;
  if (verdict === "send") return claim.found;
  if (verdict === "skip") await skip(claim, "Not sent: the destination's filter did not match.");
  else await release(claim, verdict.waitMs);
  return null;
}

/**
 * How long the searches of what a batch takes along may take on the thread. A
 * batch asks for as many as fit in that when each takes as long as its first.
 */
const BATCH_SEARCH_MS = 10_000;
const alongWith = (claim: Claim, most: number): number =>
  Math.min(most, Math.ceil(BATCH_SEARCH_MS / (claim.searchMs || 1)));

/** A claimed delivery of a batch, with its request and named email fields. */
type BatchItem = {
  claim: Claim;
  request: RequestRecord;
  fields: Record<string, string | null> | null;
};

/** The Sheets rows of one delivery. */
type SheetsBatchItem = { claim: Claim; rows: string[][] };

/**
 * The deliveries of a batch that go out: the claimed one and the rows
 * claimed with it, each through its own filter and throttle (skipped,
 * released or failed here as a single delivery would be). Each admitted
 * delivery is handed to `onItem` as its request loads, so a large batch never
 * holds every request at once. Once `isFull` says so (the batch is full, or
 * out of time), the others' searches take long or the process stops, the rest
 * goes back to the queue unread.
 */
async function admitBatch(
  claim: Claim,
  request: RequestRecord,
  more: Database["public"]["Functions"]["claim_destination_deliveries"]["Returns"],
  fail: (target: Claim, error: string, retry: boolean) => Promise<void>,
  isFull: () => boolean,
  onItem: (item: BatchItem) => Promise<void>
): Promise<void> {
  const extra = inQueueOrder(more.filter((row) => row.delivery_id !== claim.delivery_id));
  let searchedLong = false;
  const isOver = () => searchedLong || stop.signal.aborted || isFull();
  const settle = async (itemClaim: Claim, settling: (target: Claim) => Promise<void>) => {
    try {
      await settling(itemClaim);
    } catch (error) {
      if (error instanceof PutOff) return release(itemClaim, 0);
      // Settled here, so it is not left claimed (and the rest still go) until its lease runs out.
      reportError("[forwarding] a delivery of a batch failed", error);
      if (claimedAgain(itemClaim, error)) return;
      await fail(itemClaim, "The delivery failed.", true);
    }
  };
  const admit = (itemClaim: Claim, itemRequest: RequestRecord | undefined) =>
    settle(itemClaim, (target) => admitOne(target, itemRequest));
  const admitOne = async (itemClaim: Claim, itemRequest: RequestRecord | undefined) => {
    if (!itemRequest) {
      await fail(itemClaim, "The request is no longer stored.", false);
      return;
    }
    if (isOver()) return release(itemClaim, 0);
    await rest();
    const { fields, verdict } = itemClaim.found ?? (await find(itemClaim, itemRequest));
    if (!itemClaim.bypass_filter) {
      if (verdict === "skip") {
        await skip(itemClaim, "Not sent: the destination's filter did not match.");
        return;
      }
      if (verdict !== "send") {
        await release(itemClaim, verdict.waitMs);
        return;
      }
      // The filter may have taken long; the claimed one still goes, so that
      // every batch gets something done.
      if (itemClaim.delivery_id !== claim.delivery_id && isOver()) {
        return release(itemClaim, 0);
      }
      // A destination without a filter took its slot when queueing.
      if (
        itemClaim.throttle_seconds > 0 &&
        hasConditions(itemClaim.destination_filter) &&
        !(await takeSlot(itemClaim))
      ) {
        await skip(
          itemClaim,
          `Not sent: at most one every ${itemClaim.throttle_seconds} s, and one went out less than that before.`
        );
        return;
      }
    }
    await onItem({ claim: itemClaim, request: itemRequest, fields });
  };

  await admit(claim, request);
  const asClaim = (row: (typeof extra)[number]): Claim => ({
    ...claim,
    delivery_id: row.delivery_id,
    request_id: row.request_id,
    attempt: row.attempt,
    kind: row.kind,
    queued_at: row.queued_at,
    bypass_filter: row.bypass_filter,
    found: undefined,
    searchMs: undefined,
    slotUntil: undefined,
  });
  const waiting = Map.groupBy(extra, (row) => row.request_id);
  const admitOthers = async () => {
    for await (const piece of getRequestsInPieces([...waiting.keys()])) {
      const loaded = new Map(piece.requests.map((r) => [r.id, r]));
      for (const id of piece.ids) {
        for (const row of waiting.get(id) ?? []) await admit(asClaim(row), loaded.get(id));
        waiting.delete(id);
      }
      if (isOver()) break;
    }
  };
  if (!isOver()) {
    await forAccount(claim.account, admitOthers, {
      onJob: (ms) => {
        if (ms <= BATCH_SEARCH_MS) return;
        searchedLong = true;
        throw new PutOff();
      },
    });
  }
  for (const rows of waiting.values()) {
    for (const row of rows) await settle(asClaim(row), (target) => release(target, 0));
  }
}

/**
 * A Google Sheets destination: this delivery and up to 49 more of the same
 * destination that are due go out as one append (the Sheets API counts
 * calls, not rows), and each is recorded with the one outcome.
 */
async function deliverSheets(claim: Claim, request: RequestRecord): Promise<void> {
  const config = storedSheetsConfig(claim.destination_config);
  const google = googleConfig();
  const fail = (target: Claim, error: string, retry: boolean) =>
    record(target, { status: null, durationMs: 0, excerpt: null, error }, retry, {
      ...NO_FACTS,
      format: "sheets",
      target: "Google Sheets",
    });
  if (!config)
    return fail(claim, "The destination has no spreadsheet. Open it and choose one.", false);
  if (!google) return fail(claim, "Google Sheets is not set up on this server.", true);

  // One lease for the whole batch, the delivery that started it included.
  const started = performance.now();
  if (!(await holdLease(claim, SHEETS_LEASE_SECONDS))) return;
  const { data: more, error } = await createAdminClient().rpc("claim_destination_deliveries", {
    p_destination_id: claim.destination_id!,
    p_limit: alongWith(claim, 49),
    p_lease_seconds: SHEETS_LEASE_SECONDS,
  });
  if (error) throw error;
  const endpoint = { slug: claim.endpoint_slug, name: claim.endpoint_name };
  let batch: SheetsBatchItem[] = [];
  let chars = 0;
  let bytes = 0;
  let full = false;
  // What does not fit in this append, or in its time, goes in the next one.
  const isOver = () => full || performance.now() - started > SHEETS_BUILD_MS;
  await admitBatch(claim, request, more ?? [], fail, isOver, async (item) => {
    let built: BuiltRows;
    try {
      built = await rowsFor(item.request, config, endpoint, {
        includeExtracts: item.claim.show_email_extracts,
        fields: item.fields,
        maxChars: MAX_SHEETS_APPEND_CHARS,
        written: { cellBytes: jsonByteLength, max: MAX_SHEETS_APPEND_BYTES },
      });
    } catch (rowsError) {
      if (!(rowsError instanceof RowsTooLargeError)) throw rowsError;
      if (rowsError.filters) {
        logTemplateStopped("sheets");
        return fail(
          item.claim,
          "The column templates reached their size limit, so no rows were added.",
          false
        );
      }
      return fail(item.claim, "This request makes more rows than one append can hold.", false);
    }
    if (
      chars + built.chars > MAX_SHEETS_APPEND_CHARS ||
      bytes + built.bytes > MAX_SHEETS_APPEND_BYTES
    ) {
      full = true;
      return release(item.claim, 0);
    }
    chars += built.chars;
    bytes += built.bytes;
    batch.push({ claim: item.claim, rows: built.rows });
  });
  if (batch.length === 0) return;
  if (performance.now() - started > SHEETS_LEASE_SECONDS * 1000 - SHEETS_SEND_MS) {
    // The searches waited long for their turn. Rows another claim has by now are left to it.
    const held = await Promise.all(
      batch.map(async (item) => {
        const ours = await holdLease(item.claim, SHEETS_LEASE_SECONDS).catch((leaseError) => {
          reportError("[forwarding] could not renew a lease", leaseError);
          return false;
        });
        if (!ours) await returnSlot(item.claim);
        return ours;
      })
    );
    batch = batch.filter((_, i) => held[i]);
    if (batch.length === 0) return;
  }

  const sendStarted = performance.now();
  const facts: DeliveryFacts = { ...NO_FACTS, format: "sheets", target: "Google Sheets" };
  let status: number | null = 200;
  let problem: string | null = null;
  try {
    const { data: owner, error: ownerError } = await createAdminClient()
      .from("endpoints")
      .select("user_id")
      .eq("id", claim.endpoint_id)
      .maybeSingle<{ user_id: string | null }>();
    if (ownerError) throw ownerError;
    // Only the endpoint owner's own Google account writes its rows.
    const refreshToken = owner?.user_id
      ? await googleRefreshTokenById(config.connectionId, owner.user_id)
      : null;
    if (refreshToken) {
      const token = await googleAccessToken(google, refreshToken);
      const rows = batch.flatMap((item) => item.rows);
      const body = rows.length > 0 ? await appendBody(rows) : null;
      // An append that the process does not live to record would be made again.
      if (stop.signal.aborted) {
        await Promise.all(batch.map((item) => release(item.claim, 0)));
        return;
      }
      if (body) await appendRows(token, config.spreadsheetId, config.sheet, body);
    } else {
      status = null;
      problem = "The Google account was disconnected. Connect it again.";
    }
  } catch (sendError) {
    problem =
      sendError instanceof GoogleError
        ? sendError.reconnect
          ? "Google no longer accepts this connection. Connect the account again."
          : `Google Sheets: ${sendError.message}`
        : "Google Sheets could not be reached.";
    status = sendError instanceof GoogleError ? sendError.status : null;
  }
  // Outside the try, and each on its own: an outcome that cannot be recorded
  // must not turn rows that were added into failures, which adds them again.
  // One after the other: a failure's next try counts from when it is recorded,
  // and the rows must come due in the order they were captured.
  const durationMs = Math.round(performance.now() - sendStarted);
  let lost: unknown;
  for (const { claim: target, rows } of batch) {
    const added = `${rows.length} row${rows.length === 1 ? "" : "s"} added`;
    const result = { status, durationMs, excerpt: problem ? null : added, error: problem };
    await record(target, result, true, facts).catch((error) => (lost ??= error));
  }
  if (lost) throw lost;
}

/** What one delivery adds to a drop's file: its rows (CSV, XML) or its document (JSON). */
async function dropContent(
  item: BatchItem,
  config: FileDropConfig,
  endpoint: { slug: string; name: string | null },
  headers: string[]
): Promise<DropPart> {
  const options = { includeExtracts: item.claim.show_email_extracts, fields: item.fields };
  if (config.file !== "json") {
    const { file } = config;
    const { rows } = await rowsFor(item.request, config, endpoint, {
      ...options,
      maxChars: MAX_DROP_FILE_BYTES,
      written: { cellBytes: (value) => dropCellBytes(file, value), max: MAX_DROP_FILE_BYTES },
    });
    return dropPart(file, headers, { rows }, config.batch);
  }
  // The JSON forwarding sends, with attachments as the destination carries them.
  const request = await withAttachmentPayloads(item.request, item.claim.attachments);
  const document =
    request.kind === "email" && request.email
      ? buildEmailJson({ ...request, email: request.email }, endpoint, {
          ...options,
          parsed: request.parsed ?? null,
        })
      : buildRequestJson(request, endpoint);
  await rest();
  return dropPart(config.file, headers, { document }, config.batch);
}

/** Every connection of one drop ends by then, well inside its lease. */
const DROP_DEADLINE_MS = 240_000;
/** When files in a row fail and that takes this long together, the rest waits for the next claim. */
const DROP_LOST_MS = 15_000;
/** A batch's file is made for this long at most, which leaves time to write it. */
const DROP_BUILD_MS = 120_000;

/**
 * A file drop: this delivery and the others of the destination go out over
 * one connection, a file each (written as each is built), or (batch) one
 * file for everything that arrived while the batch collected. Each delivery
 * is recorded with the outcome of the file that holds it; a file is written
 * under a stable name, so a retry replaces it rather than adding another.
 */
async function deliverFileDrop(claim: Claim, request: RequestRecord): Promise<void> {
  const fail = (target: Claim, error: string, retry: boolean, facts: DeliveryFacts = NO_FACTS) =>
    record(target, { status: null, durationMs: 0, excerpt: null, error }, retry, {
      ...facts,
      format: "file_drop",
    });
  if (!dropsOffered()) return fail(claim, "File drops are not set up on this server.", true);
  // The config and the secret from one read of the row: a secret is only
  // ever sent with the config it was saved for, whatever the claim carried.
  const row = await dropForDestination(claim.destination_id!);
  const config = row?.format === "file_drop" ? storedFileDropConfig(row.config) : null;
  if (!config) return fail(claim, "The drop has no settings. Open it and save them.", false);
  const facts: DeliveryFacts = { ...NO_FACTS, format: "file_drop", target: dropUrl(config) };
  const admin = createAdminClient();
  const { data: allowed, error: planError } = await admin.rpc("file_drops_allowed", {
    p_endpoint_id: claim.endpoint_id,
  });
  if (planError) throw planError;
  if (allowed !== true) {
    return skip(claim, "Not sent: file drops are part of Business, and paused on this plan.");
  }
  const secret = row!.secret;
  if (!secret) {
    return fail(claim, "The drop has no password or key. Open it and enter one.", false, facts);
  }

  // One lease for the whole batch, the delivery that started it included,
  // and one deadline inside it: what is not written by then waits for the
  // next try rather than outliving the lease (and being written twice).
  const deadlineAt = Date.now() + DROP_DEADLINE_MS;
  const pastDeadline = () => Date.now() >= deadlineAt;
  if (!(await holdLease(claim, DROP_LEASE_SECONDS))) return;
  const { data: more, error } = await admin.rpc(
    config.batch ? "claim_drop_batch" : "claim_destination_deliveries",
    {
      p_destination_id: claim.destination_id!,
      p_limit: alongWith(claim, config.batch ? 499 : 49),
      p_lease_seconds: DROP_LEASE_SECONDS,
    }
  );
  if (error) throw error;
  const endpoint = { slug: claim.endpoint_slug, name: claim.endpoint_name };
  const headers = config.columns.map((column) => column.header);
  const started = performance.now();
  const failed = async (claims: Claim[], dropError: unknown) => {
    const known = dropError instanceof DropError;
    if (!known) reportError("[drops] a drop failed unexpectedly", dropError);
    const message = known ? dropError.message : "The drop failed.";
    for (const target of claims) {
      await record(
        target,
        {
          status: null,
          durationMs: Math.round(performance.now() - started),
          excerpt: null,
          error: message,
        },
        known ? dropError.retry : true,
        facts
      );
    }
  };
  // Every delivery a file holds is settled at once: some settled and some
  // not would send the rest again in another batch, under another name.
  const succeeded = async (claims: Claim[], name: string) => {
    const { error: settleError } = await admin.rpc("record_drop_deliveries", {
      p_delivery_ids: claims.map((target) => target.delivery_id),
      p_attempts: claims.map((target) => target.attempt),
      p_duration_ms: Math.round(performance.now() - started),
      p_response_excerpt: `Wrote ${name}`,
      p_target: facts.target ?? null,
    });
    if (settleError) throw settleError;
  };

  // The connection opens with the first file to write, and again after a file
  // that failed; a failure to open fails every delivery that is left.
  let target: DropTarget | null = null;
  let openError: unknown = null;
  const connect = async (): Promise<DropTarget | null> => {
    if (target || openError) return target;
    let opened: DropTarget | null = null;
    try {
      opened = await openDropTarget(config, secret, Math.max(deadlineAt - Date.now(), 1000));
      // The first SFTP connection pins the server's key, and nothing is
      // written until it is: another key pinned meanwhile, or the drop moved
      // to another server, and this server is not the one to trust.
      if (config.protocol === "sftp" && !config.hostKey && opened.hostKey) {
        const trusted = await trustDropHostKey(
          claim.destination_id!,
          { host: config.host!, port: config.port!, username: config.username! },
          opened.hostKey
        );
        if (!trusted) {
          throw new DropError(
            "The drop's server or host key changed while it connected. Nothing was written."
          );
        }
      }
      target = opened;
    } catch (connectError) {
      if (opened) await opened.close().catch(() => undefined);
      openError = connectError;
    }
    return target;
  };
  let lostInRow = 0;
  let lostMs = 0;
  const write = async (file: DropFile, claims: Claim[]) => {
    const open = stop.signal.aborted ? null : await connect();
    if (stop.signal.aborted) {
      for (const stopped of claims) await release(stopped, 0);
      return;
    }
    if (!open) return failed(claims, openError);
    const from = performance.now();
    try {
      await open.put(file.name, file.data, file.contentType);
    } catch (putError) {
      // The server may have ended this connection.
      target = null;
      await open.close().catch(() => undefined);
      lostInRow++;
      lostMs += performance.now() - from;
      return failed(claims, putError);
    }
    lostInRow = lostMs = 0;
    await succeeded(claims, file.name);
  };
  const tooLarge = (claims: Claim[], filters = false) => {
    if (filters) logTemplateStopped("file_drop");
    const message = filters
      ? "The column templates reached their size limit, so no file was written."
      : "This email is too large for a file drop (at most 50 MB a file).";
    return failed(claims, new DropError(message, false));
  };

  try {
    if (config.batch) {
      const held: Claim[] = [];
      const parts: DropPart[] = [];
      let first: RequestRecord | null = null;
      let bytes = 0;
      let full = false;
      const sizeOf = (count: number, partBytes: number) =>
        dropFileBytes(config.file, headers, { count, bytes: partBytes }, true);
      // The next batch takes what does not fit in this one, or in its time.
      const isOver = () => full || Date.now() >= deadlineAt - DROP_DEADLINE_MS + DROP_BUILD_MS;
      await admitBatch(claim, request, more ?? [], fail, isOver, async (item) => {
        let part: DropPart;
        try {
          part = await dropContent(item, config, endpoint, headers);
        } catch (rowsError) {
          if (!(rowsError instanceof RowsTooLargeError)) throw rowsError;
          return tooLarge([item.claim], rowsError.filters);
        }
        // Too large even alone: released, it would be claimed again forever.
        if (sizeOf(1, part.bytes) > MAX_DROP_FILE_BYTES) return tooLarge([item.claim]);
        if (sizeOf(parts.length + 1, bytes + part.bytes) > MAX_DROP_FILE_BYTES) {
          full = true;
          return release(item.claim, 0);
        }
        bytes += part.bytes;
        parts.push(part);
        held.push(item.claim);
        first ??= item.request;
      });
      if (held.length === 0 || !first) return;
      const firstRequest = first as RequestRecord;
      const file = await dropFile(
        config.file,
        dropFileName(
          config.prefix,
          { id: firstRequest.id, receivedAt: new Date(firstRequest.receivedAt).toISOString() },
          config.file,
          true
        ),
        headers,
        parts,
        true
      );
      if (pastDeadline()) {
        for (const heldClaim of held) await release(heldClaim, 0);
        return;
      }
      await write(file, held);
    } else {
      // Past the deadline the rest waits for the next try (a failure to
      // connect fails them all, as it should), and so it does when the server
      // seems to be gone. One file that fails slowly does not say that.
      const serverGone = () => lostInRow > 1 && lostMs > DROP_LOST_MS;
      const isOver = () => (pastDeadline() || serverGone()) && !openError;
      await admitBatch(claim, request, more ?? [], fail, isOver, async (item) => {
        let part: DropPart;
        try {
          part = await dropContent(item, config, endpoint, headers);
        } catch (rowsError) {
          if (!(rowsError instanceof RowsTooLargeError)) throw rowsError;
          return tooLarge([item.claim], rowsError.filters);
        }
        const file = await dropFile(
          config.file,
          dropFileName(
            config.prefix,
            { id: item.request.id, receivedAt: new Date(item.request.receivedAt).toISOString() },
            config.file,
            false
          ),
          headers,
          [part],
          false
        );
        if (file.data.byteLength > MAX_DROP_FILE_BYTES) return tooLarge([item.claim]);
        await write(file, [item.claim]);
      });
    }
  } finally {
    const open = target as DropTarget | null;
    if (open) await open.close().catch(() => undefined);
  }
}

/** A delivery cannot go on now: it waits for one of these places, or goes back to the queue. */
class PutOff extends Error {
  constructor(readonly places?: Places) {
    super("The delivery cannot go on now.");
  }
}

/** A delivery's place among the large ones, as the loop keeps it. */
interface Place {
  /**
   * Runs its searches. While the thread does them the delivery holds no large
   * place, but one of those for searches.
   */
  search<T>(work: () => Promise<T>): Promise<T>;
  /** Takes one of these places until the delivery is done; throws PutOff without one. */
  enter(places: Places): void;
  /** Waits for a large place again, before the body is built, if it was given up. */
  takeBack(): Promise<void>;
  /**
   * Hears how large the body came out, before it is sent; Infinity when it did
   * not. A large one needs a place among the large sends, or throws PutOff.
   */
  built(bytes: number): void;
}

const NO_PLACE: Place = {
  search: (work) => work(),
  enter: () => undefined,
  takeBack: async () => undefined,
  built: () => undefined,
};

/** Sends one claimed delivery and records the outcome. */
async function deliver(
  claim: Claim,
  request: RequestRecord | undefined,
  place: Place
): Promise<void> {
  // Deliveries that cannot be sent at all fail at once: retrying will not help.
  const giveUp = (reason: string) =>
    record(claim, { status: null, durationMs: 0, excerpt: null, error: reason }, false);
  if (!request) return giveUp("The request is no longer stored.");
  if (!claim.forward_url) return giveUp("The destination has no URL.");
  const { forward_format: format } = claim;
  if (format !== "sheets" && format !== "file_drop") {
    return keepingLease(claim, () => deliverOne(claim, request, giveUp, place));
  }
  const goes = await keepingLease(claim, async () => {
    if (!(await admitted(claim, request, place))) return false;
    place.enter(format === "sheets" ? sheetsBatches : drops);
    place.enter(largeSends);
    await place.takeBack();
    return true;
  });
  if (!goes) return;
  if (stop.signal.aborted) return handBack(claim);
  return format === "sheets" ? deliverSheets(claim, request) : deliverFileDrop(claim, request);
}

async function deliverOne(
  claim: Claim,
  request: RequestRecord,
  giveUp: (reason: string) => Promise<void>,
  place: Place
): Promise<void> {
  const found = await admitted(claim, request, place);
  if (!found) return;
  if (isStaleHeadsUp(claim)) {
    return skip(claim, "Not sent: a heads-up that could not go out within a minute is dropped.");
  }
  const throttled =
    claim.throttle_seconds > 0 && !claim.bypass_filter && hasConditions(claim.destination_filter);
  if (throttled && !(await takeSlot(claim))) {
    return skip(
      claim,
      `Not sent: at most one every ${claim.throttle_seconds} s, and one went out less than that before.`
    );
  }

  const format = resolveFormat(request.kind, claim.forward_format, claim.forward_url!);
  // Chat messages are not signed; every other format needs the secret.
  if (format !== "chat" && !claim.forward_secret_encrypted) {
    return giveUp("The destination has no signing secret. Open it and save it again.");
  }
  await place.takeBack();
  if (stop.signal.aborted) {
    await returnSlot(claim);
    return handBack(claim);
  }
  let prepared: Awaited<ReturnType<typeof outgoingFor>>;
  try {
    const secret = claim.forward_secret_encrypted
      ? decryptSigningSecret(Buffer.from(claim.forward_secret_encrypted, "base64"))
      : "";
    // Links or inline contents for a stored email's attachments; a storage
    // outage throws here and the delivery is retried on the usual schedule.
    // A standard chat message shows only the subject and text; a template
    // (JSON or a chat message template) can name attachments.
    const usesAttachments = format !== "chat" || !!claim.message_template;
    const withAttachments = usesAttachments
      ? await withAttachmentPayloads(request, claim.attachments)
      : request;
    prepared = await prepare(claim, withAttachments, secret, found.fields);
  } catch (error) {
    // A server problem (SIGNING_SECRET_KEY missing or changed): retried on the
    // usual schedule, so deliveries resume once it is fixed.
    place.built(Infinity);
    reportError("[forwarding] could not prepare delivery", error, { delivery: claim.delivery_id });
    const result = {
      status: null,
      durationMs: 0,
      excerpt: null,
      error: "The delivery could not be signed on this server.",
    };
    return record(claim, result, true);
  }
  const { facts } = prepared;
  try {
    place.built("reason" in prepared ? Infinity : (prepared.outgoing.body?.byteLength ?? 0));
  } catch (putOff) {
    await returnSlot(claim);
    throw putOff;
  }
  const noResult = (reason: string) => ({
    status: null,
    durationMs: 0,
    excerpt: null,
    error: reason,
  });
  if ("reason" in prepared) return record(claim, noResult(prepared.reason), false, facts);
  if ((prepared.outgoing.body?.byteLength ?? 0) > MAX_FORWARD_BYTES) {
    return record(
      claim,
      noResult("The request is too large to forward (over 10 MB)."),
      false,
      facts
    );
  }
  const url = prepared.outgoing.url;
  const slot = facts.format === "chat" ? reserveChatSlot(url) : { wait: 0 };
  if ("wait" in slot) await waitForChatSlot(url, slot.wait);
  // Making it can take long, too: the send gets a lease of its own then. Without
  // one, the claim that has the delivery by now takes the throttle's slot itself,
  // and so does the next one when nobody could say.
  const held = await stillHeld(claim).catch(async (error: unknown) => {
    await returnSlot(claim);
    throw error;
  });
  if (!held) return returnSlot(claim);
  if ("retryInMs" in slot || stop.signal.aborted) {
    await returnSlot(claim);
    return handBack(claim, "retryInMs" in slot ? slot.retryInMs : 0);
  }
  claim.sendingSince = Date.now();
  const result = await sendForward(prepared.outgoing, sendOptions());
  claim.sendingSince = undefined;
  if (facts.format === "chat" && result.status === 429) {
    holdChat(url, result.retryAfterSeconds ?? 1);
  }
  // 410 Gone: the URL is gone for good (Zapier and Make answer it for the
  // hook of a Zap or scenario that was removed). Not retried, and the
  // destination is turned off rather than sent every email again.
  // Only for the destination's own URL: with the request's path appended,
  // a 410 says that one resource is gone, not the destination.
  if (result.status === 410 && claim.destination_id && samePath(url, claim.forward_url!)) {
    try {
      await record(
        claim,
        {
          ...result,
          error: result.error ?? "The URL answered 410 Gone: the destination was turned off.",
        },
        false,
        facts
      );
    } finally {
      // After the attempt is recorded (turning it off settles what is still
      // pending), and whether or not that worked: it must not stay on.
      await turnOffGoneDestination(claim.destination_id, claim.forward_url!);
    }
    return;
  }
  await record(claim, result, true, facts);
}

/** Whether a sent URL is the destination's own (no request path appended; the query aside). */
function samePath(sent: string, stored: string): boolean {
  try {
    const trim = (path: string) => path.replace(/\/+$/, "");
    return trim(new URL(sent).pathname) === trim(new URL(stored).pathname);
  } catch {
    return false;
  }
}

/** Turns a destination off, only while it still sends to the URL that answered 410. */
async function turnOffGoneDestination(destinationId: string, goneUrl: string): Promise<void> {
  const { error } = await createAdminClient()
    .from("endpoint_destinations")
    .update({ enabled: false })
    .eq("id", destinationId)
    .eq("enabled", true)
    // Changed meanwhile (the owner fixed the URL): the new one is not gone.
    .eq("url", goneUrl);
  if (error) reportError("[forwarding] could not turn off a gone destination", error);
}

interface Claimed {
  /** Deliveries the claim took, those put down since included. */
  taken: number;
  claims: Claim[];
  requests: Map<string, RequestRecord>;
}

/** Claims up to `limit` due deliveries, with the requests they forward. */
async function claimDeliveries(limit: number): Promise<Claimed> {
  const claimedAt = Date.now();
  const { data, error, status } = await createAdminClient().rpc("claim_email_deliveries", {
    p_limit: limit,
    p_per_endpoint: PER_ENDPOINT,
    p_lease_seconds: LEASE_SECONDS,
    p_all: true,
  });
  if (error) throw withStatus(error, status);
  if (!data || data.length === 0) return { taken: 0, claims: [], requests: new Map() };
  const claims: Claim[] = data.map((row) => ({
    ...row,
    claimedAt,
    takenAt: claimedAt,
    account: row.endpoint_id,
  }));
  try {
    const [endpoints, requests] = await Promise.all([
      endpointStates([...new Set(claims.map((claim) => claim.endpoint_id))]),
      getRequestsByIds([...new Set(claims.map((claim) => claim.request_id))]),
    ]);
    const live: Claim[] = [];
    for (const claim of claims) {
      const endpoint = endpoints.get(claim.endpoint_id);
      claim.account = endpoint?.user_id ?? claim.endpoint_id;
      if (endpoint?.disabled_at) await skip(claim, TURNED_OFF_REASON);
      else live.push(claim);
    }
    return {
      taken: claims.length,
      claims: live,
      requests: new Map(requests.map((request) => [request.id, request])),
    };
  } catch (loadError) {
    // Known but not loaded: none was sent, so none has used a try.
    await Promise.allSettled(claims.map((claim) => handBack(claim, LOAD_RETRY_MS)));
    throw loadError;
  }
}

/** When deliveries whose requests could not be loaded are claimed again. */
const LOAD_RETRY_MS = 10_000;

/**
 * claimDeliveries(), waited for no longer than CLAIM_TIMEOUT_MS, so a claim
 * that never answers does not stop forwarding for good. An answer that comes
 * later, while its lease runs, goes to `onLate`.
 */
async function claimInTime(limit: number, onLate: (claimed: Claimed) => void): Promise<Claimed> {
  const claim = withSupabaseCallTimeout(LEASE_SECONDS * 1000, () => claimDeliveries(limit));
  const claimed = await withDeadline<Claimed | null>(CLAIM_TIMEOUT_MS, claim, () => null);
  if (claimed) return claimed;
  // One that fails instead is a lost claim, as this one already counts.
  claim.then(onLate, () => undefined);
  // 504, as the gateway answers a call that takes too long: a passing failure.
  throw withStatus(new Error("The claim did not answer in time."), 504);
}

/** Leases ending this soon are waited for by returnLostTries(): longer than a claim usually takes. */
const LEASE_ENDS_SOON_MS = 5000;

/**
 * Returns the try of every delivery whose lease ran out with nothing
 * recorded. A claim counts a try, and after a claim whose answer was lost
 * nobody knows which deliveries it took: twelve of those, and one would fail
 * without ever being sent. Run before claims for a while after a lost one
 * only: a delivery whose sends keep stopping the process must still count up.
 * A lease about to end is waited for, or the claim that follows would take
 * the delivery first, its lost try still counted.
 */
async function returnLostTries(except: () => Set<string>): Promise<void> {
  for (;;) {
    const { data, error, status } = await createAdminClient()
      .from("email_deliveries")
      .select("id, attempts, locked_until")
      .eq("status", "pending")
      .lte("locked_until", new Date(Date.now() + LEASE_ENDS_SOON_MS).toISOString())
      .limit(200);
    if (error) throw withStatus(error, status);
    let returned = 0;
    let nextEnd = Infinity;
    const known = except();
    for (const row of data ?? []) {
      if (known.has(row.id)) continue;
      const end = Date.parse(row.locked_until!);
      if (end < Date.now()) {
        await release({ delivery_id: row.id, attempt: row.attempts }, 0);
        returned++;
      } else {
        nextEnd = Math.min(nextEnd, end);
      }
    }
    // Returning some took time, in which more may have come near their end.
    if (returned > 0) continue;
    if (nextEnd === Infinity) return;
    await new Promise((resolve) => setTimeout(resolve, nextEnd - Date.now() + 20));
  }
}

/** Why a delivery of a turned-off endpoint was put down (migration 00114). */
export const TURNED_OFF_REASON = "The endpoint was turned off.";

/**
 * Whose these endpoints are, and which of them staff turned off. Turning one
 * off settles what it had queued, but a redelivery, a replay or a parse
 * finishing later can queue more, and every one of them is claimed here, so
 * nothing leaves it.
 */
async function endpointStates(endpointIds: string[]) {
  const { data, error, status } = await createAdminClient()
    .from("endpoints")
    .select("id, user_id, disabled_at")
    .in("id", endpointIds);
  if (error) throw withStatus(error, status);
  return new Map((data ?? []).map((row) => [row.id, row]));
}

/** Whether the owner changed a delivery's destination after it was claimed. */
async function changedSince(claim: Claim): Promise<boolean> {
  const { data, error, status } = await createAdminClient()
    .from("endpoint_destinations")
    .select("updated_at")
    .eq("id", claim.destination_id!)
    .maybeSingle();
  if (error) throw withStatus(error, status);
  return !data || Date.parse(data.updated_at) > claim.takenAt;
}

/**
 * Destinations, other than `known`, with a delivery that came due after
 * `since`. Reads only those off the index, however many wait from before.
 */
async function newlyDue(since: number, known: Set<string>): Promise<string[]> {
  let query = createAdminClient()
    .from("email_deliveries")
    .select("destination_id")
    .eq("status", "pending")
    .is("locked_until", null)
    .gt("next_attempt_at", new Date(since).toISOString())
    .lte("next_attempt_at", new Date().toISOString());
  if (known.size > 0) query = query.not("destination_id", "in", `(${[...known].join(",")})`);
  const { data, error, status } = await query.limit(50);
  if (error) throw withStatus(error, status);
  return [...new Set((data ?? []).flatMap((row) => row.destination_id ?? []))];
}

function deliverLogged(
  claim: Claim,
  request: RequestRecord | undefined,
  place: Place = NO_PLACE
): Promise<void> {
  return forAccount(claim.account, () => deliver(claim, request, place)).catch((err) => {
    if (err instanceof PutOff) throw err;
    // The lease runs out and the delivery is claimed again.
    reportError("[forwarding] delivery failed to record", err, { delivery: claim.delivery_id });
  });
}

/** Claims up to `limit` due deliveries and sends them; resolves once all are recorded. */
export async function runForwardingBatch(limit: number = LARGE_CONCURRENCY): Promise<number> {
  const { claims, requests } = await claimDeliveries(limit);
  await Promise.all(claims.map((claim) => deliverLogged(claim, requests.get(claim.request_id))));
  return claims.length;
}

const globalForWorker = globalThis as unknown as { __emailForwardingWorker?: NodeJS.Timeout };

/**
 * Starts the loop once per process. It claims on a tick, for what became due,
 * and the moment a delivery finishes, so a queue of small ones drains as fast
 * as its destination answers; what else is claimed keeps to the tick. Each
 * claim is only for free slots and does not wait for the sends, so a slow URL
 * holds its slots, not the loop.
 */
export function startForwardingWorker(): void {
  if (globalForWorker.__emailForwardingWorker) return;
  stop = new AbortController();
  /** The deliveries being sent, and those of them that are not known to be small. */
  const sending = new Set<Claim>();
  const large = new Set<Claim>();
  /** Those of the last claim that may still turn out small: the next claim waits for them. */
  const unbuilt = new Set<Claim>();
  /** Those that wait for a place with nothing but their lease. */
  const waiting = new Set<Claim>();
  /** What ends the waits under way when the process stops. */
  const waits = new Set<() => void>();
  /** How many more large ones may start before the next tick. */
  let largeRoom = LARGE_CONCURRENCY;
  /** How many a claim that is out may bring. */
  let asked = 0;
  /** Deliveries whose searches are done and that wait for a place again. */
  const returning: (() => void)[] = [];
  /** Calls that settle a delivery without sending it, and claims still out. */
  const settling = new Set<Promise<unknown>>();
  let claiming = false;
  /** More may be due: a slot was freed, or a claim came back full, while none could be made. */
  let claimAgain = false;
  let claimedSinceHeartbeat = 0;
  let lastClaimDoneAt = Date.now();
  let lastDeliveryDoneAt = Date.now();
  /**
   * Set by a claim that found nothing while sends are under way: until when
   * the tick only looks for what came due `since`, and the destinations that
   * had something new and yet no room. Room comes from a send that ends,
   * which claims at once, or from a lease that ran out, which can wait.
   */
  let full: { since: number; until: number; known: Set<string> } | null = null;
  /** Until when leases that run out may be those of a claim whose answer was lost. */
  let lostClaimUntil = 0;
  const claimFailures = createFailureStreak();

  const settle = (work: Promise<unknown>): void => {
    settling.add(work);
    void work.finally(() => settling.delete(work));
  };

  /** Sends what a claim brought; what no slot is free for, or no time left, goes back. */
  const send = ({ claims, requests }: Claimed): void => {
    claimedSinceHeartbeat += claims.length;
    for (const claim of claims) {
      const request = requests.get(claim.request_id);
      // Only a claim whose answer came late can bring more than there is room for.
      const full = sending.size >= CONCURRENCY || large.size >= LARGE_CONCURRENCY;
      if (full || stop.signal.aborted || Date.now() > claim.claimedAt + SEND_WITHIN_MS) {
        settle(handBack(claim).catch(() => undefined));
        continue;
      }
      large.add(claim);
      largeRoom--;
      begin(claim, request);
    }
  };

  /** Waits for `work`, but not past a stop signal, which throws PutOff. */
  const untilStopped = <T>(work: Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      const end = () => reject(new PutOff());
      waits.add(end);
      work.then(resolve, reject).finally(() => waits.delete(end));
    });

  /** Sends a delivery, which holds `entered` when it waited for one of those places. */
  const begin = (claim: Claim, request: RequestRecord | undefined, entered?: Places): void => {
    sending.add(claim);
    let small = isSmallSend(claim, request);
    if (small && large.has(claim)) unbuilt.add(claim);
    const places = new Set(entered && [entered]);
    const leave = (some: Places) => places.delete(some) && some.leave(claim.account);
    const enter = (some: Places) => {
      if (places.has(some)) return;
      if (!some.take(claim.account)) throw new PutOff(some);
      places.add(some);
    };
    const makeRoom = () => {
      unbuilt.delete(claim);
      if (large.delete(claim)) largeRoom++;
      letReturn();
      if (claimAgain && unbuilt.size === 0) void claimDue();
    };
    const place: Place = {
      search: (work) =>
        untilStopped(
          forAccount(claim.account, work, {
            onJob: (ms) => {
              claim.searchMs = ms;
              // The places it has, or those for longer searches.
              const own = searches.findIndex((some) => places.has(some.places));
              const needed = Math.max(
                own,
                searches.findIndex(({ upTo }) => ms <= upTo)
              );
              if (needed > own && own >= 0) leave(searches[own]!.places);
              enter(searches[needed]!.places);
              makeRoom();
            },
          })
        ).finally(() => searches.forEach((some) => leave(some.places))),
      enter,
      takeBack: async () => {
        if (large.has(claim) || stop.signal.aborted) return;
        await new Promise<void>((resolve) => {
          returning.push(resolve);
          letReturn();
        });
        large.add(claim);
      },
      built: (bytes) => {
        small &&= bytes <= SMALL_BODY_BYTES;
        if (small) return makeRoom();
        unbuilt.delete(claim);
        if (bytes < Infinity) enter(largeSends);
      },
    };
    let waitsFor: Places | undefined;
    void deliverLogged(claim, request, place)
      .catch((putOff: PutOff) => (waitsFor = putOff.places))
      .finally(() => {
        sending.delete(claim);
        if (small || waitsFor) makeRoom();
        unbuilt.delete(claim);
        large.delete(claim);
        places.forEach(leave);
        lastDeliveryDoneAt = Date.now();
        if (waitsFor) settle(waitFor(claim, waitsFor));
        // Refill the slot now rather than on the next tick.
        void claimDue();
      });
  };

  /** Keeps a delivery's lease until there is a place for it, and sends it then. */
  const waitFor = async (claim: Claim, places: Places): Promise<void> => {
    if (waiting.size >= MAX_WAITING) return handBack(claim, OVER_WAIT_MS).catch(() => undefined);
    waiting.add(claim);
    claim.waiting = true;
    let entered = false;
    try {
      await keepingLease(claim, () => untilStopped(places.wait(claim)));
      claim.waiting = false;
      entered = true;
      // The lease covers the send that follows, unless another claim has it.
      if (await holdLease(claim, LEASE_SECONDS)) {
        const [changed, [request]] = await Promise.all([
          changedSince(claim),
          getRequestsByIds([claim.request_id]),
        ]);
        // One whose destination was changed meanwhile is claimed again, as it is now.
        if (changed || stop.signal.aborted) return await handBack(claim);
        entered = false;
        begin(claim, request, places);
      }
    } catch (error) {
      if (!(error instanceof PutOff)) {
        reportLoopFailure("[forwarding] could not go on with a delivery", error, claimFailures);
      }
      places.giveUp(claim);
      await handBack(claim, stop.signal.aborted ? 0 : LOAD_RETRY_MS).catch(() => undefined);
    } finally {
      waiting.delete(claim);
      if (entered) places.leave(claim.account);
    }
  };

  /** Gives room to the deliveries that wait for a place again, before a claim asks for more. */
  const letReturn = (): void => {
    while (returning.length > 0 && largeRoom > asked) {
      largeRoom--;
      returning.shift()!();
    }
  };

  /** Claims for the free slots; one claim runs at a time. A tick may only look first (`full`). */
  const claimDue = async (tick = false): Promise<void> => {
    if (stop.signal.aborted) return;
    letReturn();
    const limit = Math.min(CONCURRENCY - sending.size, largeRoom - asked);
    // While some of the last claim still hold their places, this one could only take part of them.
    if (claiming || limit <= 0 || (!tick && unbuilt.size > 0)) {
      claimAgain = true;
      return;
    }
    claimAgain = false;
    claiming = true;
    let askedAt = 0;
    try {
      let fresh: string[] = [];
      if (tick && full && Date.now() < full.until) {
        const { since, known } = full;
        fresh = await withSupabaseCallTimeout(CLAIM_TIMEOUT_MS, () => newlyDue(since, known));
        if (fresh.length === 0 || stop.signal.aborted) return;
      }
      if (Date.now() < lostClaimUntil) {
        const known = () => new Set([...sending, ...waiting].map((claim) => claim.delivery_id));
        await withSupabaseCallTimeout(CLAIM_TIMEOUT_MS, () => returnLostTries(known));
        if (stop.signal.aborted) return;
      }
      askedAt = Date.now();
      asked = limit;
      const claimed = await claimInTime(limit, send);
      asked = 0;
      claimFailures.succeeded();
      lastClaimDoneAt = Date.now();
      if (claimed.taken === limit) claimAgain = true;
      if (claimed.taken > 0 || sending.size + waiting.size === 0) {
        full = null;
      } else {
        const known = new Set([...(full?.known ?? []), ...fresh]);
        full = {
          since: askedAt - LOOK_BACK_MS,
          until: Date.now() + FULL_LOOK_MS,
          // As many as fit in a query's address.
          known: known.size > 100 ? new Set(fresh) : known,
        };
      }
      send(claimed);
    } catch (error) {
      // The claim may have been made all the same: its leases end within this time.
      if (askedAt > 0 || Date.now() < lostClaimUntil) {
        lostClaimUntil = Date.now() + 2 * LEASE_SECONDS * 1000;
      }
      reportLoopFailure("[forwarding] claim failed", error, claimFailures);
    } finally {
      asked = 0;
      claiming = false;
      if (claimAgain) void claimDue();
    }
  };

  /**
   * A stop signal: no more claims, what waits goes back to the queue, and the
   * process stays up to STOP_WITHIN_MS for the latest sends, which would
   * otherwise be sent again. Next exits as soon as its own requests are done
   * and offers no hook to wait for more, so its exit is held until then.
   */
  const onStopSignal = (): void => {
    const deadline = Date.now() + STOP_WITHIN_MS;
    stop.abort();
    // They are handed back, too, and so is what is searched or waits for a place.
    for (const resolve of returning.splice(0)) resolve();
    for (const end of waits) end();
    const exit = process.exit.bind(process);
    process.exit = ((code?: number) => {
      const exitWhenDone = () => {
        const now = Date.now();
        const hangs = (claim: Claim) => now >= (claim.sendingSince ?? now) + STOP_WITHIN_MS;
        const done = !claiming && settling.size === 0 && [...sending].every(hangs);
        if (done || now >= deadline) exit(code);
      };
      setInterval(exitWhenDone, 50);
      exitWhenDone();
    }) as typeof process.exit;
  };
  process.once("SIGTERM", onStopSignal);

  // The status page's Forwarding monitor: alive while claims complete, or,
  // with enough in flight that no claim may be tried, while deliveries still
  // finish; a file drop holds its slot up to about 4 minutes.
  startHeartbeat({
    url: serverEnv().STATUS_HEARTBEAT_FORWARDING_URL,
    label: "forwarding",
    alive: () => {
      const now = Date.now();
      if (sending.size >= LARGE_CONCURRENCY) {
        return now - Math.max(lastDeliveryDoneAt, lastClaimDoneAt) < 5 * 60_000;
      }
      return now - lastClaimDoneAt < 2 * 60_000;
    },
  });
  globalForWorker.__emailForwardingWorker = setInterval(() => {
    if (claiming) return;
    largeRoom = LARGE_CONCURRENCY - large.size;
    void claimDue(true);
  }, POLL_MS);
  globalForWorker.__emailForwardingWorker.unref();
  setInterval(() => {
    if (Date.now() - lastClaimDoneAt > HEARTBEAT_MS) {
      reportError("[forwarding] no claim has completed in 5 minutes", undefined, {
        inFlight: sending.size,
        claiming,
      });
    } else {
      console.info(`[forwarding] alive claimed=${claimedSinceHeartbeat} in_flight=${sending.size}`);
    }
    claimedSinceHeartbeat = 0;
  }, HEARTBEAT_MS).unref();
  void claimDue();
}
