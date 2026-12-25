import {
  advance,
  encodeWaitCursor,
  idPrefix,
  type Arrival,
  type WaitCursor,
} from "@/lib/waits/cursor";
import type { WaitSignal, WaitSubscription } from "@/lib/waits/signals";

/**
 * One held call: answers with the captures its caller has not been given as
 * soon as there are any, or with none when its time is up.
 *
 * It reads, never trusts a signal to say what arrived. A look lists what the
 * cursor covers (ids and times only) and happens
 *
 * - at the start, for what came between two calls,
 * - on every signal and every (re)join of the Realtime channel,
 * - every LOOK_MS without one, or DEAF_LOOK_MS while the channel is down,
 * - and once more at the end, so a capture whose signal was lost is not left
 *   to a call the client may never make.
 *
 * Captures go out oldest first, at most PAGE at a time: a burst larger than
 * a page is read in full over the next calls instead of losing its oldest.
 *
 * Under a steady stream of captures the caller does not want, a held call
 * would answer each one, many times the calls polling makes. So when answers
 * follow each other within QUIET_MS the next one waits, from 50 ms up to
 * MAX_GAP_MS (the interval SDKs poll at) and carries what gathered. The
 * same goes for looks that find nothing, such as an email wait on an
 * endpoint busy with HTTP requests.
 */

export const PAGE = 100;
const LOOK_MS = 10_000;
const DEAF_LOOK_MS = 1_000;
const QUIET_MS = 1_000;
const MIN_GAP_MS = 50;
const MAX_GAP_MS = 500;
/** The caller's access is read again beside an answer, and this often while nothing arrives. */
const RECHECK_MS = 5_000;
/** An answer this soon after a check stands on it. */
const FRESH_MS = 250;
/**
 * The receiver writes the signature's verdict, and the parse worker an
 * email's parse, just after the capture. A polling client saw most of them,
 * reading up to an interval later; answering within milliseconds would show
 * a matcher the capture without them, once. So a capture that is due one is
 * given this long to get it.
 */
const SETTLE_MS = { signature: 500, parse: 1_500 } as const;

const nextGap = (gap: number) => Math.min(MAX_GAP_MS, Math.max(MIN_GAP_MS, gap * 2));

export interface HoldDeps<T extends { id: string }> {
  /** Everything received from `from` (epoch microseconds) on, oldest first. */
  list(from: number): Promise<Arrival[]>;
  read(ids: string[]): Promise<T[]>;
  /** Rejects when the caller may no longer read the endpoint. */
  recheck(): Promise<void>;
  subscribe(listener: (signal: WaitSignal) => void): WaitSubscription;
}

export interface HoldInput {
  cursor: WaitCursor;
  waitMs: number;
  /** The most captures in one answer (at most PAGE). */
  limit: number;
  /** The client went away. */
  gone: AbortSignal;
  /** The process is stopping: answer now. */
  stopping: AbortSignal;
}

export interface HoldAnswer<T> {
  records: T[];
  cursor: string;
}

/** Null when the client went away. */
export async function hold<T extends { id: string }>(
  deps: HoldDeps<T>,
  input: HoldInput
): Promise<HoldAnswer<T> | null> {
  const { gone, stopping } = input;
  const page = Math.min(PAGE, Math.max(1, input.limit));
  const start = Date.now();
  const deadline = start + input.waitMs;
  let cursor = input.cursor;
  // A clock that went back must not hold an answer.
  const paced = cursor.answeredAt > start ? 0 : cursor.answeredAt + cursor.gapMs;

  let lookAt = start;
  let lookedAt = Number.NEGATIVE_INFINITY;
  // No signal asks for a look before this; how far it is set grows with
  // looks that find nothing to give.
  let quietUntil = 0;
  let missGap = 0;
  let settleLooks = 0;
  let checkedAt = start;
  const awaitedSince = new Map<string, number>();
  let wake: () => void = () => {};

  const onSignal = (signal: WaitSignal) => {
    if (signal === "gone") checkedAt = Number.NEGATIVE_INFINITY;
    lookAt = Math.min(lookAt, Math.max(Date.now(), quietUntil));
    wake();
  };
  const onEnd = () => wake();
  const subscription = deps.subscribe(onSignal);
  gone.addEventListener("abort", onEnd);
  stopping.addEventListener("abort", onEnd);

  const recheck = async () => {
    const at = Date.now();
    await deps.recheck();
    checkedAt = at;
  };

  try {
    while (!gone.aborted) {
      let now = Date.now();
      let ending = stopping.aborted || now >= deadline;
      if (!ending && now < lookAt) {
        const until = Math.min(lookAt, deadline);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, until - now);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        wake = () => {};
        continue;
      }

      // Signals from here on ask for another look.
      const sinceLast = now - lookedAt;
      lookedAt = now;
      lookAt = Number.POSITIVE_INFINITY;
      const [listed] = await Promise.all([
        deps.list(cursor.from),
        // An answer without captures shows nothing, and the next call checks.
        !ending && now - checkedAt >= RECHECK_MS ? recheck() : undefined,
      ]);
      if (gone.aborted) return null;

      const found = listed.filter((arrival) => !cursor.seen.has(idPrefix(arrival.id)));
      now = Date.now();
      ending = stopping.aborted || now >= deadline;

      // Up to the first capture still due its verdict or parse, in order.
      let ready = found;
      let settlesAt = Number.POSITIVE_INFINITY;
      if (!ending) {
        const first = found.findIndex((arrival) => {
          if (!arrival.awaiting) return false;
          const since = awaitedSince.get(arrival.id) ?? now;
          awaitedSince.set(arrival.id, since);
          const until = since + SETTLE_MS[arrival.awaiting];
          // One captured longer ago is not getting it: do not wait for it.
          if (now >= until || now - arrival.at / 1000 >= SETTLE_MS[arrival.awaiting]) return false;
          settlesAt = until;
          return true;
        });
        if (first >= 0) ready = found.slice(0, first);
      }

      const batch = ready.slice(0, page);
      if (batch.length > 0 && (ending || now >= paced || batch.length === page)) {
        const [records] = await Promise.all([
          deps.read(batch.map((arrival) => arrival.id)),
          now - checkedAt >= FRESH_MS ? recheck() : undefined,
        ]);
        if (gone.aborted) return null;
        cursor = { ...cursor, ...advance(cursor, listed, batch) };
        if (records.length > 0) {
          const answeredAt = Date.now();
          const soon = answeredAt - input.cursor.answeredAt < QUIET_MS;
          const gapMs = soon ? nextGap(input.cursor.gapMs) : 0;
          return { records, cursor: encodeWaitCursor({ ...cursor, answeredAt, gapMs }) };
        }
        // All deleted since the look: look on past them.
        lookAt = Math.min(lookAt, Date.now());
        if (!ending) continue;
      }
      if (ending) return { records: [], cursor: encodeWaitCursor(cursor) };

      let next: number;
      if (batch.length > 0) {
        // An answer waiting its turn: signals until then change nothing.
        quietUntil = next = paced;
      } else if (found.length > 0) {
        // Its verdict comes with a signal, or time runs out.
        quietUntil = lookedAt + Math.min(200, 5 * 2 ** settleLooks);
        settleLooks += 1;
        next = settlesAt;
      } else {
        missGap = sinceLast < QUIET_MS ? nextGap(missGap) : 0;
        quietUntil = lookedAt + missGap;
        settleLooks = 0;
        next = now + (subscription.live() ? LOOK_MS : DEAF_LOOK_MS);
      }
      lookAt = Math.min(Math.max(lookAt, quietUntil), next);
    }
    return null;
  } finally {
    subscription.close();
    gone.removeEventListener("abort", onEnd);
    stopping.removeEventListener("abort", onEnd);
  }
}
