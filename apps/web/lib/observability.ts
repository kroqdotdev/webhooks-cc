import * as StatOSS from "@statoss/sdk";
import { capturePostHogError } from "@/lib/observability-posthog";
import { isRouterStateHeaderError } from "@/lib/router-state-header";

/**
 * Errors to PostHog and StatOSS, server side. `instrumentation.ts` starts the
 * clients (`observability-start.ts`): PostHog's when POSTHOG_KEY is set,
 * StatOSS's when STATOSS_DSN is. Without either every call here only logs.
 * Both keep their state on `globalThis`, so route bundles reach the ones
 * instrumentation started. StatOSS goes once PostHog has proven itself.
 *
 * Report what is our fault and needs someone: a failed query, a billing call
 * that broke, a worker that cannot do its job. Not a 4xx, a rate limit, or a
 * customer's own URL failing; those stay log lines at most.
 *
 * One failure can repeat for every request (the database gone fails each
 * route the same way), so each site sends at most one event a minute; the
 * rest are counted onto the next one as `suppressed`. Console lines still go
 * out every time and are sent as log lines.
 */

const WINDOW_MS = 60_000;
/** Sites are fixed strings; this only bounds the map if one is not. */
const MAX_SITES = 500;

const sites = new Map<string, { start: number; suppressed: number }>();

/** Whether `key` may send an event at `now`, and how many it held back since the last. */
export function admit(key: string, now: number): { send: boolean; suppressed: number } {
  const site = sites.get(key);
  if (site && now - site.start < WINDOW_MS) {
    site.suppressed++;
    return { send: false, suppressed: 0 };
  }
  if (!site && sites.size >= MAX_SITES) sites.clear();
  sites.set(key, { start: now, suppressed: 0 });
  return { send: true, suppressed: site?.suppressed ?? 0 };
}

/** For tests. */
export function resetThrottle(): void {
  sites.clear();
}

/** A short text for a value that is not an Error: a query error, a sanitized Polar error. */
export function describe(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 500);
  if (value && typeof value === "object") {
    const { message, code } = value as { message?: unknown; code?: unknown };
    if (typeof message === "string") {
      return typeof code === "string" && code ? `${message} (${code})` : message.slice(0, 500);
    }
    try {
      return JSON.stringify(value).slice(0, 500);
    } catch {
      // A cycle; fall through.
    }
  }
  return String(value).slice(0, 500);
}

/**
 * Logs `where: error` and reports it as an issue grouped by `where`. `where`
 * is a fixed string naming the site ("Failed to list endpoints"), never one
 * built from request data.
 */
export function reportError(where: string, error?: unknown, extra?: Record<string, unknown>): void {
  const line: unknown[] = [error === undefined ? where : `${where}:`];
  if (error !== undefined) line.push(error);
  if (extra) line.push(extra);
  console.error(...line);

  const { send, suppressed } = admit(where, Date.now());
  if (!send) return;
  const context = {
    level: "error" as const,
    fingerprint: [where],
    tags: { where },
    extra: { ...extra, ...(suppressed > 0 ? { suppressed } : {}) },
  };
  if (error instanceof Error) {
    StatOSS.captureException(error, context);
    capturePostHogError(error, {
      fingerprint: where,
      properties: { ...context.extra, where },
    });
  } else {
    const message = error === undefined ? where : `${where}: ${describe(error)}`;
    const withDetail = { ...context.extra, ...(error === undefined ? {} : { detail: error }) };
    StatOSS.captureMessage(message, { ...context, extra: withDetail });
    // PostHog's error tracking takes errors only; this one's stack leads to the caller.
    capturePostHogError(new Error(message), {
      fingerprint: where,
      properties: { ...withDetail, where },
    });
  }
}

/**
 * An error a route or page threw, from `onRequestError`. Next has logged it
 * already. Tagged with the route's pattern (`/api/stream/[slug]`), not the
 * path, so slugs and query strings stay out. Throttled by route and error
 * type, not message, since a message can carry a value from the request;
 * the issue is grouped by type and stack frames.
 */
export function reportRequestError(
  error: unknown,
  request: { method: string },
  context: { routePath: string; routeType: string }
): void {
  // A bad router state header is the sender's fault; a next.config.ts rewrite
  // refuses most of them, and Next refuses the rest (lib/router-state-header.ts).
  if (isRouterStateHeaderError(error)) return;
  const type = error instanceof Error ? error.name : typeof error;
  const { send, suppressed } = admit(`${context.routePath} ${type}`, Date.now());
  if (!send) return;
  const digest =
    error instanceof Error && "digest" in error && typeof error.digest === "string"
      ? error.digest
      : undefined;
  const tags = {
    route: context.routePath,
    routeType: context.routeType,
    method: request.method,
    ...(digest ? { digest } : {}),
  };
  const extra = suppressed > 0 ? { suppressed } : {};
  StatOSS.captureException(error, { tags, extra });
  capturePostHogError(error instanceof Error ? error : new Error(describe(error)), {
    properties: { ...extra, ...tags },
  });
}
