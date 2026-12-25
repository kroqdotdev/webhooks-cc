import {
  advance,
  encodeWaitCursor,
  idPrefix,
  MAX_SEEN,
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
 * - every LOOK_MS without one, sooner while the channel is down (DEAF_LOOKS_MS),
 * - and once more at the end, so a capture whose signal was lost is not left
 *   to a call the client may never make.
 *
 * Captures go out oldest first, at most PAGE at a time and no more bytes than
 * one answer carries (lib/waits/answers.ts): a larger burst is read in full
 * over the next calls instead of losing any.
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
/**
 * Joining a channel takes well under a second. When Realtime is really down
 * the looks slow down, so that many held calls ask less of the database than
 * the polling they replace.
 */
const DEAF_LOOKS_MS = [1_000, 2_000, 3_000];
/** How long after its time a call waits for a look that is under way. */
const LATE_MS = 2_000;
const LATE = Symbol("late");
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

/** Up to a tenth sooner or later, so calls that began together drift apart. */
const spread = (ms: number) => ms * (0.9 + Math.random() * 0.2);

const nextGap = (gap: number) => Math.min(MAX_GAP_MS, Math.max(MIN_GAP_MS, gap * 2));

/** An answer's captures, ready to send. */
export interface HoldBody {
  /** Captures in it: none when all were deleted since the look. */
  count: number;
  /** How many of the batch it answers, from the first on: the rest did not fit. */
  covered: number;
  /** Called instead of sending it. */
  drop: () => void;
}

export interface HoldDeps<B extends HoldBody> {
  /** The first `limit` captures from the cursor's start on, oldest first. */
  list(cursor: Pick<WaitCursor, "from" | "after">, limit: number): Promise<Arrival[]>;
  /** How many of `ready`, at most `page`, go into one answer. */
  fit(ready: readonly Arrival[], page: number): number;
  /** Null when there was no room for the answer by `until` (epoch ms). */
  read(batch: Arrival[], until: number): Promise<B | null>;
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
  /** Staff turned holding off: let go, without a look. */
  off: AbortSignal;
}

export interface HoldAnswer<B> {
  /** Null without captures. */
  body: B | null;
  /** Null once holding is off: the client polls. */
  cursor: string | null;
}

/** Null when the client went away. */
export async function hold<B extends HoldBody>(
  deps: HoldDeps<B>,
  input: HoldInput
): Promise<HoldAnswer<B> | null> {
  const { gone, stopping, off } = input;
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
  let deafLooks = 0;
  let signalled = false;
  let checkedAt = start;
  let abandoned = false;
  const awaitedSince = new Map<string, number>();
  let wake: () => void = () => {};

  const onSignal = (signal: WaitSignal) => {
    if (signal === "gone") checkedAt = Number.NEGATIVE_INFINITY;
    signalled = true;
    lookAt = Math.min(lookAt, Math.max(Date.now(), quietUntil));
    wake();
  };
  // Ends the wait for a look under way, this many ms from now.
  let giveUpIn: (ms: number) => void = () => {};
  const onEnd = () => {
    giveUpIn(stopping.aborted && !gone.aborted && !off.aborted ? LATE_MS : 0);
    wake();
  };
  const ends = [gone, stopping, off];
  const subscription = deps.subscribe(onSignal);
  for (const end of ends) end.addEventListener("abort", onEnd);

  const recheck = async () => {
    const at = Date.now();
    await deps.recheck();
    checkedAt = at;
  };

  /** Lists what came, and gives it when there is something to give. */
  async function look(): Promise<HoldAnswer<B> | null> {
    let now = Date.now();
    let ending = stopping.aborted || now >= deadline;
    // Signals from here on ask for another look.
    const sinceLast = now - lookedAt;
    lookedAt = now;
    lookAt = Number.POSITIVE_INFINITY;
    // What a signal wakes a call for is most often its answer, which needs a
    // check: begun beside the look it costs no time of its own. An answer
    // without captures shows nothing, and the next call checks.
    const expects = signalled && missGap === 0 && settleLooks === 0;
    signalled = false;
    const check =
      !ending && (now - checkedAt >= RECHECK_MS || (expects && now - checkedAt >= FRESH_MS))
        ? recheck()
        : null;
    check?.catch(() => {});
    const limit = Math.min(MAX_SEEN + page, cursor.seen.size + page);
    const listed = await deps.list(cursor, limit);
    const more = listed.length >= limit;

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

    const batch = ready.slice(0, deps.fit(ready, page));
    const full = batch.length === page || batch.length < ready.length;
    if (batch.length > 0 && (ending || now >= paced || full)) {
      const [read, checked] = await Promise.allSettled([
        deps.read(batch, deadline),
        check ?? (now - checkedAt >= FRESH_MS ? recheck() : undefined),
      ]);
      if (read.status === "rejected") throw read.reason;
      const body = read.value;
      if (checked.status === "rejected") {
        body?.drop();
        throw checked.reason;
      }
      if (!body) {
        // No room for it in time.
        lookAt = Math.min(lookAt, Date.now());
        return Date.now() >= deadline ? { body: null, cursor: encodeWaitCursor(cursor) } : null;
      }
      const given = batch.slice(0, body.covered);
      const moved = { ...cursor, ...advance(cursor, listed, given, more) };
      if (body.count > 0) {
        // It may have waited long for room.
        if (Date.now() - checkedAt >= RECHECK_MS) {
          try {
            await recheck();
          } catch (error) {
            body.drop();
            throw error;
          }
        }
        const answeredAt = Date.now();
        // What did not fit comes with the next answer, at once.
        const soon =
          given.length === batch.length && answeredAt - input.cursor.answeredAt < QUIET_MS;
        const gapMs = soon ? nextGap(input.cursor.gapMs) : 0;
        return { body, cursor: encodeWaitCursor({ ...moved, answeredAt, gapMs }) };
      }
      body.drop();
      // All deleted since the look: look on past them.
      cursor = moved;
      lookAt = Math.min(lookAt, Date.now());
      if (!ending) return null;
    }
    await check;
    if (ending) return { body: null, cursor: encodeWaitCursor(cursor) };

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
      const live = subscription.live();
      const deaf = DEAF_LOOKS_MS[Math.min(deafLooks, DEAF_LOOKS_MS.length - 1)];
      deafLooks = live ? 0 : deafLooks + 1;
      next = now + spread(live ? LOOK_MS : deaf);
    }
    lookAt = Math.min(Math.max(lookAt, quietUntil), next);
    return null;
  }

  try {
    while (!gone.aborted && !off.aborted) {
      const now = Date.now();
      if (!stopping.aborted && now < deadline && now < lookAt) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.min(lookAt, deadline) - now);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        wake = () => {};
        continue;
      }
      // A look may have to queue for a busy database, and an answer for room.
      // What it finds after the call's time belongs to the next call, whose
      // cursor is this one's.
      const looking = look().then((answer) => {
        if (abandoned) answer?.body?.drop();
        return answer;
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const answer = await Promise.race([
        looking,
        new Promise<typeof LATE>((resolve) => {
          giveUpIn = (ms) => {
            clearTimeout(timer);
            timer = setTimeout(resolve, ms, LATE);
          };
          giveUpIn((stopping.aborted ? 0 : Math.max(0, deadline - now)) + LATE_MS);
        }),
      ]).finally(() => clearTimeout(timer));
      giveUpIn = () => {};
      if (answer === LATE) {
        abandoned = true;
        looking.catch(() => {});
        break;
      }
      if (answer) return answer;
    }
    if (gone.aborted) return null;
    return { body: null, cursor: off.aborted ? null : encodeWaitCursor(cursor) };
  } finally {
    subscription.close();
    for (const end of ends) end.removeEventListener("abort", onEnd);
  }
}
