import * as StatOSS from "@statoss/sdk";
import type { Breadcrumb, Event } from "@statoss/sdk";
import { isHydrationMismatch, isNoise } from "./observability-browser-filter";
import { captureBrowserError } from "./observability-browser-posthog";
import { redactEvent } from "./observability-redact";
import { pageWasTranslated } from "./translated-page";

/**
 * Browser errors to StatOSS: uncaught errors, unhandled rejections and what
 * the error boundaries catch (`reportBoundaryError`). Started from
 * `instrumentation-client.ts` when NEXT_PUBLIC_STATOSS_DSN is set at build
 * time. The DSN is public by design; its StatOSS key only accepts webhooks.cc
 * pages, has a low rate, and its app may use only part of the team's monthly
 * errors, so a flood cannot starve the server apps.
 *
 * What is sent loses query strings and fragments (a guest endpoint's slug or
 * a token can ride in one) and email addresses. Errors that are not ours
 * (browser extensions, cross-origin scripts, a link scanner's browser, a
 * dropped connection, a stale tab after a deploy, a translator rewriting the
 * page before it hydrated) are dropped (`observability-browser-filter.ts`).
 * `observability-browser-posthog.ts` sends the same errors to PostHog.
 */

/**
 * A lazy component whose module had no such export. With one build in the tab
 * that cannot happen (the build would have failed), so it means two builds
 * are mixed: Turbopack keeps the first factory it sees for a module id, and
 * an older build's copy of the module came first.
 */
const LAZY_RESOLVED_TO_NOTHING =
  /Minified React error #306\b|Lazy element type must resolve to a class or function/;

/** How long a #306 reload waits so the error report can be sent first. */
const REPORT_GRACE_MS = 2000;

/**
 * True if an error says the tab holds code from more than one build, or could
 * not load a chunk: a tab left open across a deploy, or a previous build's
 * payload from the browser's HTTP cache whose chunks loaded before this
 * build's. Trying again cannot help, since the module registry and a lazy
 * component both keep what they got; a reload does.
 */
export function isChunkLoadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: string; message?: string };
  const message = err.message ?? "";
  return (
    err.name === "ChunkLoadError" ||
    /Loading (CSS )?chunk [\w-]+ failed/.test(message) ||
    /the module factory is not available/.test(message) ||
    LAZY_RESOLVED_TO_NOTHING.test(message)
  );
}

/**
 * Attempts a one-time hard reload to fetch fresh assets if the error is a
 * chunk/module load failure or a sign of mixed builds. Throttled to avoid
 * reload loops.
 */
export function tryReloadOnChunkError(error: unknown): boolean {
  if (!isChunkLoadError(error) || typeof window === "undefined") return false;
  try {
    const key = "webhooks_chunk_reload";
    const last = window.sessionStorage?.getItem(key);
    const lastTs = last ? parseInt(last, 10) : NaN;
    const now = Date.now();
    if (Number.isNaN(lastTs) || now - lastTs > 15_000) {
      window.sessionStorage?.setItem(key, String(now));
      // #306 can also be a real bug within one build, so give its report a
      // moment to leave before the page goes; a failed chunk reloads at once.
      const message = (error as { message?: string }).message ?? "";
      if (LAZY_RESOLVED_TO_NOTHING.test(message)) {
        window.setTimeout(() => window.location.reload(), REPORT_GRACE_MS);
      } else {
        window.location.reload();
      }
      return true;
    }
  } catch {
    // sessionStorage blocked or unavailable
  }
  return false;
}

/** A URL without its query string and fragment. */
export function withoutQuery(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  if (!breadcrumb.data) return breadcrumb;
  const data = { ...breadcrumb.data };
  for (const key of ["url", "from", "to"]) {
    if (typeof data[key] === "string") data[key] = withoutQuery(data[key]);
  }
  return { ...breadcrumb, data };
}

/** The event as it may leave the browser, or null to drop it. */
export function prepareBrowserEvent(event: Event): Event | null {
  const exceptions = event.exception?.values ?? [];
  if (isNoise(exceptions)) return null;
  // The translator changed the HTML before React read it; see translated-page.ts.
  if (isHydrationMismatch(exceptions) && pageWasTranslated()) return null;
  const scrubbed: Event = { ...event };
  if (scrubbed.request) {
    const request = { ...scrubbed.request };
    delete request.query_string;
    if (request.url) request.url = withoutQuery(request.url);
    scrubbed.request = request;
  }
  if (scrubbed.breadcrumbs) {
    scrubbed.breadcrumbs = { values: scrubbed.breadcrumbs.values.map(scrubBreadcrumb) };
  }
  return redactEvent(scrubbed);
}

export function startBrowserObservability(): boolean {
  const dsn = process.env.NEXT_PUBLIC_STATOSS_DSN?.trim();
  if (!dsn) return false;
  StatOSS.init({
    dsn,
    environment: process.env.NEXT_PUBLIC_STATOSS_ENVIRONMENT?.trim() || process.env.NODE_ENV,
    release: process.env.NEXT_PUBLIC_RELEASE,
    beforeSend: (event) => prepareBrowserEvent(event),
  });
  return true;
}

/**
 * An error a React error boundary caught; those never reach the browser's
 * global handler. `boundary` names which one.
 */
export function reportBoundaryError(error: Error & { digest?: string }, boundary: string): void {
  const tags = { boundary, ...(error.digest ? { digest: error.digest } : {}) };
  StatOSS.captureException(error, { tags });
  captureBrowserError(error, { source: "boundary", ...tags });
}
