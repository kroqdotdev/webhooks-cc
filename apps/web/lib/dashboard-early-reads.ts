import {
  fetchDashboardEndpoints,
  fetchDashboardRecentRequests,
  type DashboardEndpointsResponse,
} from "@/lib/dashboard-api";
import { isValidSlug, rememberedDefaultEndpoint } from "@/lib/default-endpoint";
import type { ReadProgress } from "@/lib/recent-requests";
import { createClient } from "@/lib/supabase/client";
import type { Request } from "@/types/request";

/**
 * The dashboard's first two reads, its list of endpoints and the newest
 * requests of the one it opens, asked for before the page is ready to ask:
 * instrumentation-client.ts calls startEarlyReads before React starts, so
 * they are under way while the page finds out who is signed in.
 *
 * Which endpoint the page will open is only known once the list is there, so
 * the requests read are those of the endpoint the address names, or the one
 * the last visit opened by itself (default-endpoint.ts). With neither only
 * the list is asked for.
 *
 * The page takes an answer once, and only for the session it holds itself and
 * the endpoint it opens. An early read that failed, or that is no use any
 * more, is dropped unseen, and the page reads as it would have without it.
 */

/** The newest page of requests, as the live list holds it. */
export const RECENT_REQUESTS_LIMIT = 50;
/** An answer the page did not take within this is too old to show. */
const STALE_MS = 10 * 1000;
/**
 * An early read silent for this long after it started gets the page's own
 * beside it. Once an answer has shown that the server is slow the wait goes
 * by that, so that it is not asked for everything twice.
 */
const PATIENCE_MIN_MS = 2 * 1000;
const PATIENCE_FACTOR = 3;
const PATIENCE_MAX_MS = 10 * 1000;
/**
 * The end of the wait, and at least this much of it: short timers one after
 * the other. An answer may be there that a busy page has not got to, and a
 * page starting on a slow phone is busy for longer than any one timer.
 */
const GRACE_TURNS = 10;
const GRACE_TURN_MS = 10;
/** What a silent early read still gets once the page's own has failed. */
const LAST_CHANCE_MS = 1000;

interface EarlyRead<T> {
  accessToken: string;
  controller: AbortController;
  /** Null when it failed: the page reads for itself, and deals with a failure of that. */
  answer: Promise<T | null>;
  startedAt: number;
  answeredAt?: number;
  receiving: boolean;
  onProgress?: ReadProgress;
}

type Read<T> = (signal: AbortSignal, onProgress: ReadProgress) => Promise<T>;

/** The longest an answer has taken on this page. */
let slowestMs = 0;

async function timed<T>(asked: Promise<T>): Promise<T> {
  const startedAt = Date.now();
  const answer = await asked;
  slowestMs = Math.max(slowestMs, Date.now() - startedAt);
  return answer;
}

function begin<T>(accessToken: string, ask: Read<T>): EarlyRead<T> {
  const controller = new AbortController();
  const read: Omit<EarlyRead<T>, "answer"> = {
    accessToken,
    controller,
    startedAt: Date.now(),
    receiving: false,
  };
  const answer = timed(
    ask(controller.signal, (receiving) => {
      read.receiving = receiving;
      read.onProgress?.(receiving);
    })
  ).then(
    (data) => {
      read.answeredAt = Date.now();
      return data;
    },
    () => null
  );
  return Object.assign(read, { answer });
}

function isUsable(read: EarlyRead<unknown>, accessToken: string): boolean {
  return (
    read.accessToken === accessToken &&
    (read.answeredAt === undefined || Date.now() - read.answeredAt < STALE_MS)
  );
}

/** How long an early read may be silent, from its start, before the page asks beside it. */
function patience(): number {
  return Math.min(Math.max(PATIENCE_MIN_MS, PATIENCE_FACTOR * slowestMs), PATIENCE_MAX_MS);
}

const after = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

/** Resolves once `read` has been silent for as long as it may. */
async function silence(read: EarlyRead<unknown>): Promise<"silent"> {
  await after(read.startedAt + patience() - Date.now() - GRACE_TURNS * GRACE_TURN_MS, null);
  for (let turn = 0; turn < GRACE_TURNS; turn++) await after(GRACE_TURN_MS, null);
  return read.receiving ? new Promise(() => {}) : "silent";
}

/**
 * The early read's answer, or `own`'s when it has none. A read that stays
 * silent may be a dead connection's, so `own` then runs beside it and the
 * first of the two to answer counts. When `own` fails, a silent early read
 * gets a moment more, and then the failure is the page's to deal with.
 */
async function earlyOr<T>(
  read: EarlyRead<T>,
  own: Read<T>,
  signal: AbortSignal,
  onProgress: ReadProgress
): Promise<T> {
  signal.addEventListener("abort", () => read.controller.abort(), { once: true });
  read.onProgress = onProgress;
  if (read.receiving) onProgress(true);
  const first = await Promise.race([read.answer, silence(read)]);
  if (first !== "silent") return first ?? own(signal, onProgress);

  const beside = new AbortController();
  signal.addEventListener("abort", () => beside.abort(), { once: true });
  const mine = timed(own(beside.signal, onProgress)).catch(async (error) => {
    const early = await Promise.race([read.answer, after(LAST_CHANCE_MS, null)]);
    if (early === null) throw error;
    return early;
  });
  try {
    return await Promise.race([read.answer.then((early) => early ?? mine), mine]);
  } finally {
    // Whichever of them is still going.
    read.controller.abort();
    beside.abort();
  }
}

let endpoints: EarlyRead<DashboardEndpointsResponse> | null = null;
let requests: (EarlyRead<Request[]> & { slug: string }) | null = null;
/** The page has asked for its endpoints itself: too late to be early. */
let pageAsked = false;

const readEndpoints =
  (accessToken: string): Read<DashboardEndpointsResponse> =>
  (signal) =>
    // "no-store" for the reason given in fetchDashboardRecentRequests.
    fetchDashboardEndpoints(accessToken, { signal, cache: "no-store" });

const readFirstPage =
  (accessToken: string, slug: string): Read<Request[]> =>
  async (signal, onProgress) => {
    const answer = await fetchDashboardRecentRequests(
      accessToken,
      slug,
      RECENT_REQUESTS_LIMIT,
      null,
      signal,
      onProgress
    );
    return Array.isArray(answer) ? answer : answer.requests;
  };

/**
 * Asks for both as a page load of /dashboard begins. The session comes from
 * the page's own client, which refreshes an expired one once for everybody
 * who asks. Nothing is read for a session that may still owe its second
 * factor, which the API refuses, nor before a guest endpoint is claimed,
 * which changes the list.
 */
export async function startEarlyReads(): Promise<void> {
  try {
    if (localStorage.getItem("demo_endpoint")) return;
    const { auth } = createClient();
    const { session } = (await auth.getSession()).data;
    if (!session) return;
    const { data: level } = await auth.mfa.getAuthenticatorAssuranceLevel();
    if (!level || (level.nextLevel === "aal2" && level.currentLevel !== "aal2")) return;
    if (pageAsked) return;
    endpoints = begin(session.access_token, readEndpoints(session.access_token));
    startEarlyRequests(session.access_token);
  } catch {
    // No storage or no session to be had: the page finds out for itself.
  }
}

/** Reads the requests of the endpoint the page will probably open. */
export function startEarlyRequests(accessToken: string): void {
  // The address may hold anything, and this goes into another one.
  const named = new URLSearchParams(window.location.search).get("endpoint");
  const slug = named && isValidSlug(named) ? named : rememberedDefaultEndpoint();
  if (requests && requests.slug === slug && isUsable(requests, accessToken)) return;
  requests?.controller.abort();
  requests = slug
    ? Object.assign(begin(accessToken, readFirstPage(accessToken, slug)), { slug })
    : null;
}

/** The dashboard's endpoints: from the early read, once, or read now. */
export async function loadDashboardEndpoints(
  accessToken: string
): Promise<DashboardEndpointsResponse> {
  pageAsked = true;
  const read = endpoints;
  endpoints = null;
  if (read && isUsable(read, accessToken)) {
    return earlyOr(
      read,
      () => fetchDashboardEndpoints(accessToken),
      new AbortController().signal,
      () => {}
    );
  }
  read?.controller.abort();
  return fetchDashboardEndpoints(accessToken);
}

/**
 * The first page of `slug`, once, if it was asked for early with this
 * session: the page's own read from here on, which `signal` ends and
 * `onProgress` follows. An early read of any other endpoint is given up.
 */
export function takeEarlyRequests(accessToken: string, slug: string): Read<Request[]> | null {
  const read = requests;
  requests = null;
  if (!read) return null;
  if (read.slug !== slug || !isUsable(read, accessToken)) {
    read.controller.abort();
    return null;
  }
  return (signal, onProgress) =>
    earlyOr(read, readFirstPage(accessToken, slug), signal, onProgress);
}
