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
    let have = first.map((request) => request._id);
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

/** A read given up as dead, so that the next one can start. */
const READ_DEADLINE_MS = 2 * 60 * 1000;
/** Coming back to the page starts over a read older than this. */
const READ_STALE_MS = 10 * 1000;
/** A failed read is tried again after this, doubling up to a minute. */
const RETRY_MIN_MS = 5 * 1000;
const RETRY_MAX_MS = 60 * 1000;

/**
 * Runs one read at a time. A signal during a read asks for one more after it
 * and never replaces it: on a slow connection every read would otherwise be
 * overtaken by the next, and nothing would show until the traffic stopped.
 * A read that rejects is tried again by itself, since the signal that asked
 * for it is not sent again; a signal meanwhile reads at once.
 */
export function createReadQueue(
  read: (signal: AbortSignal, isCurrent: () => boolean) => Promise<void>,
  { deadlineMs = READ_DEADLINE_MS, staleMs = READ_STALE_MS, now = () => Date.now() } = {}
) {
  type Run = { controller: AbortController; startedAt: number };
  let running: Run | null = null;
  let queued = false;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function start() {
    clearTimeout(retry);
    const run: Run = { controller: new AbortController(), startedAt: now() };
    running = run;
    queued = false;
    const deadline = setTimeout(() => run.controller.abort(), deadlineMs);
    const finish = (failed: boolean) => {
      clearTimeout(deadline);
      if (running !== run) return;
      running = null;
      failures = failed ? failures + 1 : 0;
      if (queued) start();
      else if (failed) {
        retry = setTimeout(start, Math.min(RETRY_MIN_MS * 2 ** (failures - 1), RETRY_MAX_MS));
      }
    };
    void read(run.controller.signal, () => running === run).then(
      () => finish(false),
      () => finish(true)
    );
  }

  function stop() {
    clearTimeout(retry);
    const run = running;
    running = null;
    queued = false;
    run?.controller.abort();
  }

  return {
    /** Something changed: read now, or once more after the read that is running. */
    request() {
      if (running) queued = true;
      else start();
    },
    /**
     * Back after signals may have been missed (sleep, a dropped connection):
     * like request(), but a read that has run for long may hang on a
     * connection that died meanwhile, so it is started over.
     */
    catchUp() {
      if (running && now() - running.startedAt >= staleMs) stop();
      this.request();
    },
    stop,
  };
}
