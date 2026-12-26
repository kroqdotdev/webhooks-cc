import type { ParsedEmail } from "@webhooks-cc/sdk/email";
import type { LiveResponse } from "@/lib/live-response";
import type { Request } from "@/types/request";

/**
 * Keeping the dashboard's newest page of requests current without reading its
 * bodies again.
 *
 * The page asks for changes and says which requests it holds (`have`). The
 * answer names every request on the newest page, in order, with the fields
 * that can change after the insert, and carries in full only the requests not
 * held. What the merge gives is therefore exactly the page a full read would
 * give: a request that committed late, a deletion, a cleared list and a burst
 * longer than a page all show in the names, whichever signals were missed.
 */

/** A request on the newest page: its place, and what may change once it is stored. */
export interface RequestHead {
  id: string;
  receivedAt: number;
  // Left out when null, which is most of them.
  signatureVerified?: boolean;
  signatureError?: string;
  signingProvider?: string;
  responseStatus?: number;
  responseRule?: string;
  /** Set once the answer to a live capture is stored; the answer itself is up to 64 KB. */
  liveOutcome?: LiveResponse["outcome"];
  /** As on a listed request: missing without a parse, null while it is pending. */
  parsed?: ParsedEmail | null;
}

export interface RequestChanges<T> {
  /** Every request on the newest page, newest first. */
  recent: RequestHead[];
  /** The ones the caller does not hold, in full. */
  requests: T[];
}

/**
 * Requests are named by the last characters of their id, which are random in
 * every UUID version in use, so a page's worth fits in the address. Two that
 * share an ending are told apart by the full ids in the answer (see
 * mergeRequestChanges).
 */
const HELD_ID_LENGTH = 8;
/** Most apps behind a live tunnel have answered by then. */
const LIVE_ANSWER_MS = 5 * 1000;
/** The largest page changes are read for. */
export const MAX_CHANGES_LIMIT = 100;

export function heldIdKey(id: string): string {
  return id.slice(-HELD_ID_LENGTH).toLowerCase();
}

/** The `have` parameter: the requests held, as one string of id endings. */
export function encodeHeld(ids: Iterable<string>): string {
  return Array.from(ids, heldIdKey).join("");
}

/** Reads a `have` parameter; null when it is not one. */
export function decodeHeld(value: string): Set<string> | null {
  if (value.length > HELD_ID_LENGTH * MAX_CHANGES_LIMIT) return null;
  if (value.length % HELD_ID_LENGTH !== 0 || !/^[0-9a-f]*$/.test(value)) return null;
  return new Set(value.match(/.{8}/g) ?? []);
}

/** `held` with what its head says now; the same object when nothing changed. */
function withHead(held: Request, head: RequestHead): Request {
  const now = {
    signatureVerified: head.signatureVerified ?? null,
    signatureError: head.signatureError ?? null,
    signingProvider: head.signingProvider ?? null,
    responseStatus: head.responseStatus ?? null,
    responseRule: head.responseRule ?? null,
  };
  const keys = Object.keys(now) as (keyof typeof now)[];
  const same =
    keys.every((key) => (held[key] ?? null) === now[key]) &&
    // A parse is a small summary here, and a new object in every answer.
    JSON.stringify(held.parsed) === JSON.stringify(head.parsed);
  return same ? held : { ...held, ...now, parsed: head.parsed };
}

/**
 * The newest page after `changes`, reusing what `held` has. A request that
 * did not change keeps its object, and the list itself is returned when
 * nothing did, so React has nothing to render. `unknown` names the requests
 * still to be read in full: one whose live answer was stored since, or one
 * the server took for a held one with the same ending.
 */
export function mergeRequestChanges(
  held: Request[],
  changes: RequestChanges<Request>
): { requests: Request[]; unknown: string[] } {
  const heldById = new Map(held.map((request) => [request._id, request]));
  const readById = new Map(changes.requests.map((request) => [request._id, request]));
  const requests: Request[] = [];
  const unknown: string[] = [];
  for (const head of changes.recent) {
    const read = readById.get(head.id);
    if (read) {
      requests.push(read);
      continue;
    }
    const known = heldById.get(head.id);
    if (!known) {
      unknown.push(head.id);
      continue;
    }
    if ((known.liveResponse?.outcome ?? undefined) !== head.liveOutcome) unknown.push(head.id);
    requests.push(withHead(known, head));
  }
  const same =
    requests.length === held.length && requests.every((request, index) => request === held[index]);
  return { requests: same ? held : requests, unknown };
}

/**
 * What arrivals pushed off the newest page between two reads of it. A page
 * that is not full holds everything, so what it lacks was deleted. Null when
 * the two share nothing: more than a page arrived, with requests in between
 * that neither has.
 */
export function requestsPushedOff(
  held: Request[],
  page: Request[],
  pageSize: number
): Request[] | null {
  if (held.length === 0 || page.length < pageSize) return [];
  const ids = new Set(page.map((request) => request._id));
  const oldest = page[page.length - 1].receivedAt;
  const pushedOff = held.filter((request) => !ids.has(request._id) && request.receivedAt <= oldest);
  return pushedOff.length === held.length ? null : pushedOff;
}

/**
 * The requests whose live answer may have been stored since they were read:
 * the newest without one, on a list where others have theirs. Asking for them
 * in full at once saves a second read when the answer is there.
 */
function awaitingLiveAnswer(held: Request[]): Set<Request> {
  const live = held.some((request) => request.liveResponse);
  return new Set(
    held.filter(
      (request) =>
        live &&
        !request.liveResponse &&
        request.kind !== "email" &&
        held[0].receivedAt - request.receivedAt < LIVE_ANSWER_MS
    )
  );
}

/**
 * Reads the newest page: in full when nothing is held, else its changes.
 * `read` is given the `have` parameter, or null for a full read; a server
 * from before `have` answers with the full page, which is taken as it is.
 */
export async function readRecentRequests(
  read: (have: string | null) => Promise<Request[] | RequestChanges<Request>>,
  getHeld: () => Request[] | null
): Promise<Request[]> {
  const first = getHeld();
  if (first) {
    const awaiting = awaitingLiveAnswer(first);
    let have = first.filter((request) => !awaiting.has(request)).map((request) => request._id);
    // The second read asks for what the first left unknown, by not naming it.
    for (let attempt = 0; attempt < 2; attempt++) {
      const answer = await read(encodeHeld(have));
      if (Array.isArray(answer)) return answer;
      const merged = mergeRequestChanges(getHeld() ?? [], answer);
      if (merged.unknown.length === 0) return merged.requests;
      const endings = new Set(merged.unknown.map(heldIdKey));
      have = have.filter((id) => !endings.has(heldIdKey(id)));
    }
  }
  const page = await read(null);
  return Array.isArray(page) ? page : page.requests;
}

/** An answer that has begun and then brings nothing for this long is dead. */
const READ_IDLE_MS = 15 * 1000;
/**
 * Before its first byte a read is only waiting, and a busy server looks the
 * same as a dead connection. So it is not cut off, but once it has waited
 * several times longer than the reads before it, a signal may start another
 * beside it. Each next one waits four times as long again, so a server that
 * answers nobody is soon asked once a minute.
 */
const READ_PATIENCE_FACTOR = 4;
const READ_PATIENCE_MIN_MS = 1000;
const READ_PATIENCE_MAX_MS = 15 * 1000;
/** While no read has shown how fast the server answers. */
const READ_PATIENCE_FIRST_MS = 5 * 1000;
const READ_PATIENCE_LIMIT_MS = 60 * 1000;
/** How many of the last waits for a first byte the patience goes by. */
const READ_WAITS_KEPT = 5;
/** No answer begins later than this: the CDN gives up on the server before. */
const READ_SILENCE_MAX_MS = 150 * 1000;
/** Coming back to the page does not trust a read that was silent this long. */
const READ_STALE_MS = 10 * 1000;
/**
 * A failed read is tried again after about this, doubling up to a minute, and
 * give or take half of it, so that pages that failed together do not all come
 * back together.
 */
const RETRY_MIN_MS = 5 * 1000;
const RETRY_MAX_MS = 60 * 1000;

/**
 * Called as a read goes: with true when bytes of an answer arrive, with false
 * when an answer is complete (the read may ask for another).
 */
export type ReadProgress = (receiving: boolean) => void;

/**
 * Runs one read at a time. A signal during a read asks for one more after it
 * and never replaces it: on a slow connection every read would otherwise be
 * overtaken by the next, and nothing would show until the traffic stopped.
 * How long a read takes in all is never held against it, only silence: see
 * the limits above. Of two reads beside each other the first to answer is
 * shown, and an answer older than one shown is dropped.
 * A read that rejects is tried again by itself, since the signal that asked
 * for it is not sent again; a signal meanwhile reads at once.
 */
export function createReadQueue(
  read: (signal: AbortSignal, isCurrent: () => boolean, onProgress: ReadProgress) => Promise<void>,
  { now = () => Date.now(), random = Math.random } = {}
) {
  type Run = {
    controller: AbortController;
    /** When it started, or last heard from the server. */
    heardAt: number;
    receiving: boolean;
    patienceMs: number;
    timer?: ReturnType<typeof setTimeout>;
  };
  // Oldest first, and never more than two.
  let runs: Run[] = [];
  let queued = false;
  let failures = 0;
  /** Reads started beside a silent one since one was last answered. */
  let besides = 0;
  /** How long the last answers took to begin. */
  let waits: number[] = [];
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function patience(): number {
    const usual =
      waits.length === 0
        ? READ_PATIENCE_FIRST_MS
        : Math.min(
            Math.max(READ_PATIENCE_FACTOR * Math.max(...waits), READ_PATIENCE_MIN_MS),
            READ_PATIENCE_MAX_MS
          );
    return Math.min(usual * READ_PATIENCE_FACTOR ** besides, READ_PATIENCE_LIMIT_MS);
  }

  function drop(dropped: Run[]) {
    runs = runs.filter((run) => !dropped.includes(run));
    for (const run of dropped) {
      clearTimeout(run.timer);
      run.controller.abort();
    }
  }

  function listen(run: Run, receiving: boolean) {
    if (!runs.includes(run)) return;
    clearTimeout(run.timer);
    if (receiving && !run.receiving) {
      waits = [...waits, now() - run.heardAt].slice(-READ_WAITS_KEPT);
    }
    run.heardAt = now();
    run.receiving = receiving;
    const giveUp = () => run.controller.abort();
    if (receiving) {
      // An older one still arriving does not make the newest less silent.
      if (runs.at(-1) === run) besides = 0;
      run.timer = setTimeout(giveUp, READ_IDLE_MS);
      return;
    }
    run.timer = setTimeout(() => {
      run.timer = setTimeout(giveUp, READ_SILENCE_MAX_MS - run.patienceMs);
      if (queued && runs.at(-1) === run) start();
    }, run.patienceMs);
  }

  function start() {
    clearTimeout(retry);
    if (stopped) return;
    queued = false;
    if (runs.length > 0) besides++;
    // The newest is silent, or there would be no other: never drop an answer
    // that is on its way.
    if (runs.length > 1) drop([runs.find((run) => !run.receiving) ?? runs[0]]);
    const run: Run = {
      controller: new AbortController(),
      heardAt: now(),
      receiving: false,
      patienceMs: patience(),
    };
    runs.push(run);
    listen(run, false);
    void read(
      run.controller.signal,
      () => runs.includes(run),
      (receiving) => listen(run, receiving)
    ).then(
      () => finish(run, false),
      () => finish(run, true)
    );
  }

  function finish(run: Run, failed: boolean) {
    const at = runs.indexOf(run);
    if (at === -1) return;
    const newest = at === runs.length - 1;
    // What started before an answer that is shown is older than it.
    drop(failed ? [run] : runs.slice(0, at + 1));
    if (!failed) failures = besides = 0;
    // One that started later covers the signals up to its own start.
    if (!newest) return;
    if (failed) failures++;
    if (queued) start();
    else if (failed) {
      const wait = Math.min(RETRY_MIN_MS * 2 ** (failures - 1), RETRY_MAX_MS);
      clearTimeout(retry);
      retry = setTimeout(start, wait * (0.5 + random()));
    }
  }

  function requestAfter(silenceMs: (run: Run) => number) {
    // Only what fails with nobody asking is tried less and less often.
    failures = 0;
    const newest = runs.at(-1);
    if (newest && now() - newest.heardAt < silenceMs(newest)) queued = true;
    else start();
  }

  return {
    /** Something changed: read now, or once more after the read that is running. */
    request() {
      requestAfter((run) => (run.receiving ? READ_IDLE_MS : run.patienceMs));
    },
    /**
     * Back after signals may have been missed (sleep, a dropped connection):
     * like request(), but a silent read may hang on a connection that died
     * meanwhile, so another starts beside it sooner.
     */
    catchUp() {
      requestAfter((run) => Math.min(READ_STALE_MS, run.receiving ? READ_IDLE_MS : run.patienceMs));
    },
    stop() {
      stopped = true;
      clearTimeout(retry);
      queued = false;
      drop(runs);
    },
  };
}
