import {
  fetchDashboardEndpoints,
  fetchDashboardRecentRequests,
  type DashboardEndpointsResponse,
} from "@/lib/dashboard-api";
import type { ReadProgress } from "@/lib/recent-requests";
import { createClient } from "@/lib/supabase/client";
import type { Request } from "@/types/request";

/**
 * The dashboard's first two reads, its list of endpoints and the newest
 * requests of the one it opens, asked for before the page is ready to ask:
 * as soon as its code runs (startEarlyReads), so they are under way while
 * React starts and the page finds out who is signed in.
 *
 * Which endpoint the page will open is only known once the list is there, so
 * the requests read are those of the endpoint the address names, or the one
 * this account opened last in this browser. With neither only the list is
 * asked for.
 *
 * The page takes an answer once, and only for the session it holds itself and
 * the endpoint it opens. An early read that failed, or that is no use any
 * more, is dropped unseen, and the page reads as it would have without it.
 */

/** One entry, for the account that used the dashboard here last: `[user id, slug]`. */
const REMEMBERED_KEY = "dashboard_endpoint";
/** The newest page of requests, as the live list holds it. */
export const RECENT_REQUESTS_LIMIT = 50;
/** An answer the page did not take within this is too old to show. */
const STALE_MS = 10 * 1000;
/** The page waits this long on a silent early read before it asks beside it. */
const PATIENCE_MS = 2 * 1000;

/** Keeps which endpoint /dashboard opens for this account; none forgets it. */
export function rememberEndpoint(userId: string, slug: string | undefined): void {
  try {
    if (slug) localStorage.setItem(REMEMBERED_KEY, JSON.stringify([userId, slug]));
    else localStorage.removeItem(REMEMBERED_KEY);
  } catch {
    // No storage: the next load reads the two one after the other.
  }
}

function rememberedEndpoint(userId: string): string | null {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(REMEMBERED_KEY) ?? "null");
    return Array.isArray(kept) && kept[0] === userId && typeof kept[1] === "string"
      ? kept[1]
      : null;
  } catch {
    return null;
  }
}

interface EarlyRead<T> {
  accessToken: string;
  controller: AbortController;
  /** Null when it failed: the page reads for itself, and deals with a failure of that. */
  answer: Promise<T | null>;
  answeredAt?: number;
  receiving: boolean;
  onProgress?: ReadProgress;
}

type Read<T> = (signal: AbortSignal, onProgress: ReadProgress) => Promise<T>;

function begin<T>(accessToken: string, ask: Read<T>): EarlyRead<T> {
  const controller = new AbortController();
  const read: Omit<EarlyRead<T>, "answer"> = { accessToken, controller, receiving: false };
  const answer = ask(controller.signal, (receiving) => {
    read.receiving = receiving;
    read.onProgress?.(receiving);
  }).then(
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

/**
 * The early read's answer, or `own`'s when it has none. A read that stays
 * silent may be a dead connection's, so `own` then runs beside it and the
 * first of the two to answer counts.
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silent = new Promise<"silent">((resolve) => {
    timer = setTimeout(() => !read.receiving && resolve("silent"), PATIENCE_MS);
  });
  const first = await Promise.race([read.answer, silent]);
  clearTimeout(timer);
  if (first !== "silent") return first ?? own(signal, onProgress);

  const beside = new AbortController();
  signal.addEventListener("abort", () => beside.abort(), { once: true });
  const mine = own(beside.signal, onProgress);
  const answer = await Promise.race([
    read.answer.then((early) => early ?? mine),
    mine.catch(async (error) => {
      const early = await read.answer;
      if (early === null) throw error;
      return early;
    }),
  ]);
  // Whichever of them is still going.
  read.controller.abort();
  beside.abort();
  return answer;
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
    if (window.location.pathname !== "/dashboard") return;
    if (localStorage.getItem("demo_endpoint")) return;
    const { auth } = createClient();
    const { session } = (await auth.getSession()).data;
    if (!session) return;
    const { data: level } = await auth.mfa.getAuthenticatorAssuranceLevel();
    if (!level || (level.nextLevel === "aal2" && level.currentLevel !== "aal2")) return;
    if (pageAsked) return;
    endpoints = begin(session.access_token, readEndpoints(session.access_token));
    startEarlyRequests(session.access_token, session.user.id);
  } catch {
    // No storage or no session to be had: the page finds out for itself.
  }
}

/** Reads the requests of the endpoint the page will probably open. */
export function startEarlyRequests(accessToken: string, userId: string): void {
  const slug =
    new URLSearchParams(window.location.search).get("endpoint") || rememberedEndpoint(userId);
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
