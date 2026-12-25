import { fetchDashboardRecentRequests } from "@/lib/dashboard-api";
import type { ReadProgress } from "@/lib/recent-requests";
import type { Request } from "@/types/request";

/**
 * The dashboard's first page of requests, asked for beside its list of
 * endpoints instead of after it. Which endpoint the page will open is only
 * known once the list is there, so this reads the one the address names, or
 * the one this account opened last in this browser, and the page takes the
 * answer only when the list says that is the endpoint it opens. Otherwise
 * the answer is dropped unseen and the page reads as it always did.
 *
 * With neither an address nor a memory nothing is asked for early.
 */

/** One entry, for the account that used the dashboard here last: `[user id, slug]`. */
const REMEMBERED_KEY = "dashboard_endpoint";
/** The newest page of requests, as the live list holds it. */
export const RECENT_REQUESTS_LIMIT = 50;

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

interface EarlyRead {
  accessToken: string;
  slug: string;
  controller: AbortController;
  page: Promise<Request[] | null>;
  receiving: boolean;
  onProgress?: ReadProgress;
}

let early: EarlyRead | null = null;

/** Reads the requests of the endpoint the page will probably open. */
export function startEarlyRequests(accessToken: string, userId: string): void {
  const slug =
    new URLSearchParams(window.location.search).get("endpoint") || rememberedEndpoint(userId);
  if (early && early.accessToken === accessToken && early.slug === slug) return;
  early?.controller.abort();
  early = null;
  if (!slug) return;
  const read: Omit<EarlyRead, "page"> = {
    accessToken,
    slug,
    controller: new AbortController(),
    receiving: false,
  };
  const page = fetchDashboardRecentRequests(
    accessToken,
    slug,
    RECENT_REQUESTS_LIMIT,
    null,
    read.controller.signal,
    (receiving) => {
      read.receiving = receiving;
      read.onProgress?.(receiving);
    }
  ).then(
    (answer) => (Array.isArray(answer) ? answer : answer.requests),
    (error) => {
      // Not this account's when it was asked for: the page asks once more.
      if (error instanceof Error && error.message === "not_found") return null;
      throw error;
    }
  );
  // Nobody may ever take it.
  page.catch(() => {});
  early = Object.assign(read, { page });
}

/**
 * The early read of `slug`, once, if there is one made with this session:
 * the page's own read from here on, which `signal` ends and `onProgress`
 * follows. It resolves to null when the page has to read for itself. A read
 * of any other endpoint is given up.
 */
export function takeEarlyRequests(
  accessToken: string,
  slug: string
): ((signal: AbortSignal, onProgress: ReadProgress) => Promise<Request[] | null>) | null {
  const read = early;
  early = null;
  if (!read) return null;
  if (read.accessToken !== accessToken || read.slug !== slug) {
    read.controller.abort();
    return null;
  }
  return (signal, onProgress) => {
    signal.addEventListener("abort", () => read.controller.abort(), { once: true });
    read.onProgress = onProgress;
    if (read.receiving) onProgress(true);
    return read.page;
  };
}
