import { authenticateRequestRequireUser, validateBearerTokenWithPlan } from "@/lib/api-auth";
import { reportError } from "@/lib/observability";
import { validateApiKeyWithMetadata } from "@/lib/supabase/api-keys";
import { withSupabaseCallTimeout } from "@/lib/supabase/call-timeout";
import {
  listArrivals,
  readArrivals,
  requestScope,
  withEmailExtracts,
  type RequestRecord,
  type RequestScope,
} from "@/lib/supabase/requests";
import type { RequestKind } from "@/lib/supabase/search";
import { isTransientDbError } from "@/lib/transient-errors";
import { answerLength, makeAnswer, type AnswerBody } from "@/lib/waits/answers";
import {
  advance,
  decodeWaitCursor,
  encodeWaitCursor,
  MAX_SEEN,
  startCursor,
  type Arrival,
} from "@/lib/waits/cursor";
import { hold, PAGE, type HoldAnswer } from "@/lib/waits/hold";
import { subscribeToArrivals } from "@/lib/waits/signals";
import { isStopping, takeWaitSlot } from "@/lib/waits/slots";
import { inTurn, shareKey, together } from "@/lib/waits/together";

/**
 * GET /api/endpoints/{slug}/requests with `wait=<seconds>`: the same list,
 * held open until it has something to say (lib/waits/hold.ts).
 *
 * With `since`, or the `cursor` of an answer before, the call gives what its
 * caller has not been given, oldest first, and is held while there is
 * nothing. With neither it answers the newest requests at once, as without
 * `wait`, and its cursor goes on from there: first with those of the newest
 * that one answer had no room for, then with what comes. The answer keeps its array
 * body; `X-Wait-Cursor` goes into the next call as `cursor`, and also tells
 * a client that this server holds calls, since older ones ignore `wait` and
 * answer at once.
 */

export const WAIT_CURSOR_HEADER = "X-Wait-Cursor";
/** Under the 30 s many proxies and HTTP clients give a silent connection, and Cloudflare's 100. */
export const MAX_WAIT_MS = 25_000;
/** A hung database call must not outlive the client's patience by much. */
const CALL_TIMEOUT_MS = 10_000;
/** As a list without `wait`. */
const NEWEST = 50;
const MOST_NEWEST = 1_000;
/** How long the newest requests wait for room to be answered in. */
const ROOM_MS = 5_000;
/** An endpoint with nothing yet is watched from a little before now. */
const START_BEHIND_MS = 5 * 60_000;

/** `wait` in milliseconds, null without one, NaN when it is no number of seconds. */
export function parseWaitParam(value: string | null): number | null {
  if (value === null) return null;
  const seconds = value.trim() === "" ? Number.NaN : Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return Number.NaN;
  return Math.min(MAX_WAIT_MS, Math.round(seconds * 1000));
}

/**
 * How the caller wants the requests it is given: every parameter of the route
 * that changes what one looks like. Calls that differ in any of them never
 * share an answer.
 */
export interface AnswerView {
  bodies: boolean;
  extracts: boolean;
}

/** What of a capture's size an answer carries, as far as a look knows it. */
function sizeIn(view: AnswerView, arrival: Arrival): number {
  return view.bodies ? arrival.size : arrival.sizeWithoutBody;
}

/** Only from `asked`, which the answer is shared by. */
async function readAnswer(
  scope: RequestScope,
  asked: AnswerView & { ids: string[]; newestFirst: boolean }
): Promise<RequestRecord[]> {
  const records = await readArrivals(scope, asked);
  return asked.extracts ? withEmailExtracts(records) : records;
}

export interface WaitRequest {
  request: Request;
  userId: string;
  slug: string;
  since: number | undefined;
  limit: number | undefined;
  kind: RequestKind | undefined;
  view: AnswerView;
  waitMs: number;
  cursor: string | null;
}

/** Thrown out of a held call whose caller may no longer read the endpoint. */
class AccessLost extends Error {
  constructor(readonly response: Response) {
    super("The caller may no longer read this endpoint");
  }
}

/**
 * Who the call's token acts for now. Throws when the database could not say
 * for an API key; null when a session is no good or could not be checked,
 * and then the ordinary authentication has the last word.
 */
async function checkBearer(token: string): Promise<string | null> {
  const bearer = token.startsWith("whcc_")
    ? await validateApiKeyWithMetadata(token, { recordUse: false }).catch((cause) => {
        // Never a word against the key, whatever kept it from being looked up.
        throw Object.assign(new Error("The key could not be checked", { cause }), { status: 503 });
      })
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
  const { request, slug, userId, kind, view } = input;
  try {
    const answer = await wait(input);
    if (!answer) return new Response(null, { status: 499 });
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    if (answer.cursor !== null) headers[WAIT_CURSOR_HEADER] = answer.cursor;
    return answer.body ? answer.body.send(headers, request.signal) : Response.json([], { headers });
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

  async function wait(options: WaitRequest): Promise<HoldAnswer<AnswerBody> | null> {
    const first = await requestScope(userId, slug);
    if (!first) throw new AccessLost(notFound());
    let scope: RequestScope = first;

    const list = (query: Parameters<typeof listArrivals>[1]) =>
      together(shareKey("list", scope.endpoint.id, query), () => listArrivals(scope, query));
    const sizes = (batch: readonly Arrival[]) => batch.map((arrival) => sizeIn(view, arrival));
    const limit = options.limit === undefined ? undefined : Math.max(1, Math.floor(options.limit));
    /** The captures' answer, made once for all who are given the same ones. */
    const read = (batch: readonly Arrival[], until: number, newestFirst = false) => {
      const asked = { ...view, ids: batch.map((arrival) => arrival.id), newestFirst };
      const key = shareKey("answer", scope.endpoint.id, asked);
      const sized = batch.map((arrival) => ({ id: arrival.id, size: sizeIn(view, arrival) }));
      return makeAnswer(key, userId, sized, until, (ids) =>
        inTurn(() => readAnswer(scope, { ...asked, ids }), true)
      );
    };

    let cursor =
      decodeWaitCursor(options.cursor) ??
      (options.since === undefined ? null : startCursor(options.since));
    if (!cursor) {
      const most = Math.min(MOST_NEWEST, limit ?? NEWEST);
      const newest = await list({ kind, limit: most });
      cursor = startCursor(Date.now() - START_BEHIND_MS);
      if (newest.length > 0) {
        // The cursor names those given while older ones are left, and holds MAX_SEEN.
        const batch = newest.slice(0, answerLength(sizes(newest), MAX_SEEN));
        const body = await read(batch, Date.now() + ROOM_MS, true);
        if (!body) throw Object.assign(new Error("no room for the answer"), { status: 503 });
        const listed = newest.toReversed();
        const start = { ...cursor, from: newest.length === most ? listed[0].at : 0 };
        const given = batch.slice(0, body.covered);
        cursor = { ...start, ...advance(start, listed, given, false), answeredAt: Date.now() };
        return { body, cursor: encodeWaitCursor(cursor) };
      }
    }

    // Over a cap the call answers at once and its client polls, as before.
    const slot = options.waitMs > 0 ? takeWaitSlot(userId) : null;
    const token = request.headers.get("authorization")?.slice("Bearer ".length) ?? "";
    const never = new AbortController().signal;
    try {
      return await hold<AnswerBody>(
        {
          list: ({ from, after }, most) => list({ from, after, kind, limit: most }),
          fit: (ready, page) => answerLength(sizes(ready), page),
          read,
          recheck: async () => {
            const [bearerId, access] = await together(
              `check ${slug} ${token}`,
              () => Promise.all([checkBearer(token), requestScope(userId, slug)]),
              true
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
          limit: limit ?? PAGE,
          gone: request.signal,
          stopping: slot?.stopping ?? never,
          off: slot?.off ?? never,
        }
      );
    } finally {
      slot?.release();
    }
  }
}
