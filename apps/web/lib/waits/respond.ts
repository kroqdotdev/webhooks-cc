import { authenticateRequestRequireUser, validateBearerTokenWithPlan } from "@/lib/api-auth";
import { reportError } from "@/lib/observability";
import { validateApiKeyWithMetadata } from "@/lib/supabase/api-keys";
import { withSupabaseCallTimeout } from "@/lib/supabase/call-timeout";
import {
  listArrivals,
  listRequestsInScope,
  readArrivals,
  requestScope,
  withEmailExtracts,
  type RequestRecord,
  type RequestScope,
} from "@/lib/supabase/requests";
import type { RequestKind } from "@/lib/supabase/search";
import { isTransientDbError } from "@/lib/transient-errors";
import { advance, decodeWaitCursor, encodeWaitCursor, startCursor } from "@/lib/waits/cursor";
import { hold, PAGE, type HoldAnswer } from "@/lib/waits/hold";
import { subscribeToArrivals } from "@/lib/waits/signals";
import { isStopping, takeWaitSlot } from "@/lib/waits/slots";

/**
 * GET /api/endpoints/{slug}/requests with `wait=<seconds>`: the same list,
 * held open until it has something to say.
 *
 * Without a cursor, requests received from `since` on are answered at once,
 * as without `wait`. Otherwise the call is held (lib/waits/hold.ts) and
 * answers only what the cursor says its caller has not been given. The
 * answer keeps its array body; `X-Wait-Cursor` goes into the next call as
 * `cursor`, and also tells a client that this server holds calls, since
 * older ones ignore `wait` and answer at once.
 */

export const WAIT_CURSOR_HEADER = "X-Wait-Cursor";
/** Under the 30 s many proxies and HTTP clients give a silent connection, and Cloudflare's 100. */
export const MAX_WAIT_MS = 25_000;
/** A hung database call must not outlive the client's patience by much. */
const CALL_TIMEOUT_MS = 10_000;

/** `wait` in milliseconds, null without one, NaN when it is no number of seconds. */
export function parseWaitParam(value: string | null): number | null {
  if (value === null) return null;
  const seconds = value.trim() === "" ? Number.NaN : Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return Number.NaN;
  return Math.min(MAX_WAIT_MS, Math.round(seconds * 1000));
}

export interface WaitRequest {
  request: Request;
  userId: string;
  slug: string;
  since: number | undefined;
  limit: number | undefined;
  kind: RequestKind | undefined;
  extracts: boolean;
  waitMs: number;
  cursor: string | null;
}

/** Thrown out of a held call whose caller may no longer read the endpoint. */
class AccessLost extends Error {
  constructor(readonly response: Response) {
    super("The caller may no longer read this endpoint");
  }
}

const inFlight = new Map<string, Promise<unknown>>();

/**
 * One read for everyone asking the same at the same moment: a capture wakes
 * every call held on its endpoint at once.
 */
function shared<T>(key: string, read: () => Promise<T>): Promise<T> {
  const running = inFlight.get(key) as Promise<T> | undefined;
  if (running) return running;
  const started = read().finally(() => inFlight.delete(key));
  inFlight.set(key, started);
  return started;
}

/**
 * Who the call's token acts for now. Throws when the database could not say
 * for an API key; null when a session is no good or could not be checked,
 * and then the ordinary authentication has the last word.
 */
async function checkBearer(token: string): Promise<string | null> {
  const bearer = token.startsWith("whcc_")
    ? await validateApiKeyWithMetadata(token, { recordUse: false })
    : await validateBearerTokenWithPlan(token).catch(() => null);
  return bearer?.userId ?? null;
}

function notFound(): Response {
  return Response.json({ error: "not_found", message: "Endpoint not found" }, { status: 404 });
}

export async function answerWait(input: WaitRequest): Promise<Response> {
  const response = await withSupabaseCallTimeout(CALL_TIMEOUT_MS, () => respond(input));
  if (isStopping()) response.headers.set("Connection", "close");
  return response;
}

async function respond(input: WaitRequest): Promise<Response> {
  const { request, slug, userId, kind } = input;
  try {
    const answer = await wait(input);
    if (!answer) return new Response(null, { status: 499 });
    const records = input.extracts ? await withEmailExtracts(answer.records) : answer.records;
    return Response.json(records, {
      headers: { [WAIT_CURSOR_HEADER]: answer.cursor, "Cache-Control": "no-store" },
    });
  } catch (error) {
    if (error instanceof AccessLost) return error.response;
    if (request.signal.aborted) return new Response(null, { status: 499 });
    if (isTransientDbError(error)) {
      // The client asks again with the cursor it has, so nothing is lost.
      console.warn(`[waits] list failed for now (${kind ?? "any"})`);
      return Response.json(
        { error: "unavailable", message: "Try again shortly" },
        { status: 503, headers: { "Retry-After": "1" } }
      );
    }
    reportError("Failed to wait for requests", error);
    return Response.json({ error: "Failed to list requests" }, { status: 500 });
  }

  async function wait(options: WaitRequest): Promise<HoldAnswer<RequestRecord> | null> {
    const first = await requestScope(userId, slug);
    if (!first) throw new AccessLost(notFound());
    let scope: RequestScope = first;

    let cursor = decodeWaitCursor(options.cursor);
    if (!cursor) {
      const since = options.since ?? 0;
      const records = await listRequestsInScope(scope, options);
      const given = records.map((record) => ({ id: record.id, at: record.receivedAt * 1000 }));
      cursor = startCursor(since);
      if (given.length > 0) {
        given.reverse();
        cursor = { ...cursor, ...advance(cursor, given, given), answeredAt: Date.now() };
        return { records, cursor: encodeWaitCursor(cursor) };
      }
    }

    // Over a cap the call answers at once and its client polls, as before.
    const slot = options.waitMs > 0 ? takeWaitSlot(userId) : null;
    const token = request.headers.get("authorization")?.slice("Bearer ".length) ?? "";
    try {
      return await hold<RequestRecord>(
        {
          list: (from) => listArrivals(scope, { from, kind }),
          read: (ids) =>
            shared(`read ${scope.endpoint.id} ${ids.join()}`, () => readArrivals(scope, ids)),
          recheck: async () => {
            const [bearerId, access] = await shared(`check ${slug} ${token}`, () =>
              Promise.all([checkBearer(token), requestScope(userId, slug)])
            );
            if (bearerId !== userId) {
              const auth = await authenticateRequestRequireUser(request);
              if (!auth.success) throw new AccessLost(auth.response);
            }
            if (!access) throw new AccessLost(notFound());
            scope = access;
          },
          subscribe: (listener) =>
            slot
              ? subscribeToArrivals(scope.endpoint.id, listener)
              : { live: () => false, close: () => {} },
        },
        {
          cursor,
          waitMs: slot ? options.waitMs : 0,
          limit: options.limit ?? PAGE,
          gone: request.signal,
          stopping: slot?.stopping ?? new AbortController().signal,
        }
      );
    } finally {
      slot?.release();
    }
  }
}
