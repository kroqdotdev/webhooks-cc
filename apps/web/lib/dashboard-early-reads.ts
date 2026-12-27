import {
  fetchDashboardEndpoints,
  fetchDashboardRecentRequests,
  type DashboardEndpointsResponse,
} from "@/lib/dashboard-api";
import { rememberedDefaultEndpoint } from "@/lib/default-endpoint";
import { isValidSlug } from "@/lib/slug";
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
 * A list of endpoints silent for this long after it was asked for gets the
 * page's own beside it. The requests do not: the page's queue of reads
 * (recent-requests.ts) decides that for them, and two that did would ask a
 * slow server for the whole page once more each.
 */
const PATIENCE_MS = 2 * 1000;
/**
 * The end of the wait, and at least this much of it: short timers one after
 * the other. An answer may be there that a busy page has not got to, and a
 * page starting on a slow phone is busy for longer than any one timer.
 */
const GRACE_TURNS = 10;
const GRACE_TURN_MS = 10;
/** What a silent early list still gets once the page's own has failed. */
const LAST_CHANCE_MS = 1000;

interface EarlyRead<T> {
  accessToken: string;
  controller: AbortController;
  /**
   * Rejects when the server could not answer for now, which is what the page
   * would have been told and no reason to ask again at once. Null when it
   * failed in any other way: the page reads for itself.
   */
  answer: Promise<T | null>;
  startedAt: number;
  answeredAt?: number;
  failed?: boolean;
  receiving: boolean;
  onProgress?: ReadProgress;
}

type Read<T> = (signal: AbortSignal, onProgress: ReadProgress) => Promise<T>;

function isUnavailable(error: unknown): boolean {
  const status = error instanceof Error && "status" in error ? Number(error.status) : 0;
  return status >= 500 || status === 429;
}

function begin<T>(accessToken: string, ask: Read<T>): EarlyRead<T> {
  const controller = new AbortController();
  const read: Omit<EarlyRead<T>, "answer"> = {
    accessToken,
    controller,
    startedAt: Date.now(),
    receiving: false,
  };
  const answer = ask(controller.signal, (receiving) => {
    read.receiving = receiving;
    read.onProgress?.(receiving);
  }).then(
    (data) => {
      read.answeredAt = Date.now();
      return data;
    },
    (error) => {
      read.answeredAt = Date.now();
      read.failed = true;
      if (isUnavailable(error)) throw error;
      return null;
    }
  );
  // The page may never take it.
  answer.catch(() => {});
  return Object.assign(read, { answer });
}

function isUsable(read: EarlyRead<unknown>, accessToken: string): boolean {
  return (
    read.accessToken === accessToken &&
    (read.answeredAt === undefined || Date.now() - read.answeredAt < STALE_MS)
  );
}

const after = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

/** Resolves once the list has been silent for as long as it may. */
async function silence(startedAt: number): Promise<"silent"> {
  await after(startedAt + PATIENCE_MS - Date.now() - GRACE_TURNS * GRACE_TURN_MS, null);
  for (let turn = 0; turn < GRACE_TURNS; turn++) await after(GRACE_TURN_MS, null);
  return "silent";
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
  const same = requests?.slug === slug && !requests.failed;
  if (requests && same && isUsable(requests, accessToken)) return;
  requests?.controller.abort();
  requests = slug
    ? Object.assign(begin(accessToken, readFirstPage(accessToken, slug)), { slug })
    : null;
}

/**
 * The dashboard's endpoints: from the early read, once, or read now. An early
 * read that stays silent may be a dead connection's, so the page's own then
 * runs beside it and the first of the two to answer counts. When its own
 * fails, the early one gets a moment more, and then the failure shows.
 */
export async function loadDashboardEndpoints(
  accessToken: string
): Promise<DashboardEndpointsResponse> {
  pageAsked = true;
  const read = endpoints;
  endpoints = null;
  if (!read || !isUsable(read, accessToken)) {
    read?.controller.abort();
    return fetchDashboardEndpoints(accessToken);
  }
  const first = await Promise.race([read.answer, silence(read.startedAt)]);
  if (first !== "silent") return first ?? fetchDashboardEndpoints(accessToken);

  const early = read.answer.catch(() => null);
  const beside = new AbortController();
  const own = fetchDashboardEndpoints(accessToken, { signal: beside.signal }).then(
    (data) => {
      // So the connection was dead, and the requests were asked for over it.
      if (requests && !requests.receiving && !requests.answeredAt) {
        requests.controller.abort();
        requests = null;
      }
      return data;
    },
    async (error) => {
      const late = await Promise.race([early, after(LAST_CHANCE_MS, null)]);
      if (late === null) throw error;
      return late;
    }
  );
  try {
    return await Promise.race([early.then((data) => data ?? own), own]);
  } finally {
    // Whichever of them is still going.
    read.controller.abort();
    beside.abort();
  }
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
  return async (signal, onProgress) => {
    signal.addEventListener("abort", () => read.controller.abort(), { once: true });
    read.onProgress = onProgress;
    if (read.receiving) onProgress(true);
    return (await read.answer) ?? readFirstPage(accessToken, slug)(signal, onProgress);
  };
}
