import {
  isHydrationMismatch,
  isNoise,
  type ReportedException,
} from "./observability-browser-filter";
import { redactEvent } from "./observability-redact";
import { pageWasTranslated } from "./translated-page";

/**
 * Browser errors to PostHog: uncaught errors, unhandled rejections and what
 * the error boundaries catch. `instrumentation-client.ts` starts listening
 * before hydration, and the PostHog provider takes over what was kept once
 * posthog-js has loaded (`sendBrowserErrorsWith`), so an error while the page
 * starts is not lost. On when NEXT_PUBLIC_POSTHOG_KEY was set at build time.
 *
 * We listen ourselves instead of turning on posthog-js's own capture: that
 * one loads another script first and misses the errors before it.
 *
 * Errors go out as the visitor's other events do: cookieless until they
 * accept in the cookie banner, never from /ops, with URLs, email addresses
 * and tokens removed (`prepareBrowserException`, called in before_send).
 */

type Send = (error: unknown, properties: Record<string, unknown>) => void;
interface Report {
  error: unknown;
  properties: Record<string, unknown>;
}

const MAX_KEPT = 20;
const WINDOW_MS = 60_000;
/** How long an error waits for the page's own start of posthog-js before starting it itself. */
const START_GRACE_MS = 5_000;
/** A page that fails in a loop: one report a minute per error, and this many in all. */
const MAX_PER_WINDOW = 10;

let send: Send | null = null;
let kept: Report[] = [];
let recent = new Map<string, number>();

function keyOf(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (error instanceof Event) return error.type;
  return String(error);
}

/** Whether this error may go out now; one repeated within a minute may not. */
export function admitBrowserError(error: unknown, now: number): boolean {
  for (const [key, at] of recent) if (now - at >= WINDOW_MS) recent.delete(key);
  let key: string;
  try {
    key = keyOf(error).slice(0, 300);
  } catch {
    key = "unreadable";
  }
  if (recent.has(key) || recent.size >= MAX_PER_WINDOW) return false;
  recent.set(key, now);
  return true;
}

/** What the filter needs of an error, before posthog-js has read it. */
function asException(error: unknown): ReportedException {
  if (error instanceof Error) {
    // Only the lines of frames ("at run (https://…" or "run@https://…"): in
    // Chrome the message comes first, and it may quote a URL of its own.
    const files = (error.stack ?? "")
      .replace(error.message, "")
      .split("\n")
      .filter((line) => /^\s*at |^[^@]*@[a-z-]+:\/\//.test(line))
      .flatMap((line) => line.match(/[a-z-]+:\/\/[^\s()]+/g) ?? []);
    return {
      type: error.name,
      value: error.message,
      stacktrace: { frames: files.map((filename) => ({ filename })) },
    };
  }
  const message = (error as { message?: unknown } | null)?.message;
  return { value: typeof message === "string" ? message : String(error) };
}

/** Errors that are not ours, or not a fault of the page. */
function isUnwanted(exceptions: ReportedException[]): boolean {
  if (isNoise(exceptions)) return true;
  // The translator changed the HTML before React read it; see translated-page.ts.
  return isHydrationMismatch(exceptions) && pageWasTranslated();
}

/** `isUnwanted` for a thrown value, so an extension failing in a loop leaves the limit to ours. */
function isUnwantedError(error: unknown): boolean {
  try {
    return isUnwanted([asException(error)]);
  } catch {
    return false;
  }
}

export function captureBrowserError(error: unknown, properties: Record<string, unknown>): void {
  if (!process.env.NEXT_PUBLIC_POSTHOG_KEY || isUnwantedError(error)) return;
  if (!admitBrowserError(error, Date.now())) return;
  const report = {
    error,
    properties: {
      ...properties,
      service: "webhooks-browser",
      release: process.env.NEXT_PUBLIC_RELEASE,
    },
  };
  if (!send) {
    if (kept.length < MAX_KEPT) kept.push(report);
    // A page that crashed while hydrating never runs the provider's effect.
    if (kept.length === 1) setTimeout(sendKeptErrors, START_GRACE_MS);
    return;
  }
  try {
    send(report.error, report.properties);
  } catch {
    // Reporting must never add an error of its own.
  }
}

/** Starts posthog-js for errors still waiting for it: the page may be about to go. */
export function sendKeptErrors(): void {
  if (send || kept.length === 0) return;
  import("./posthog-init").then(
    ({ initPostHog }) => initPostHog(),
    () => {
      // Offline or a stale tab: nothing to send with.
    }
  );
}

/** Hands over posthog-js once it has loaded: what was kept goes out, and the rest as it comes. */
export function sendBrowserErrorsWith(sender: Send): void {
  send = sender;
  const waiting = kept;
  kept = [];
  for (const { error, properties } of waiting) {
    try {
      sender(error, properties);
    } catch {
      // As above.
    }
  }
}

export function startBrowserErrorCapture(): boolean {
  if (!process.env.NEXT_PUBLIC_POSTHOG_KEY) return false;
  // Without an Error (a cross-origin script), the event itself says what there is.
  window.addEventListener("error", (event) =>
    captureBrowserError(event.error ?? event, { source: "uncaught" })
  );
  window.addEventListener("unhandledrejection", (event) =>
    captureBrowserError(event.reason ?? event, { source: "unhandledrejection" })
  );
  return true;
}

/**
 * before_send for `$exception` events, after `analyticsBeforeSend`: null for
 * an error that is not ours, else the event with the same redaction as every
 * other error report. Any other event passes through as it is.
 */
export function prepareBrowserException<T extends { event: string; properties: object } | null>(
  event: T
): T | null {
  if (!event || event.event !== "$exception") return event;
  const list = (event.properties as { $exception_list?: unknown }).$exception_list;
  const exceptions = Array.isArray(list) ? (list as ReportedException[]) : [];
  if (isUnwanted(exceptions)) return null;
  return { ...event, properties: redactEvent(event.properties) };
}

/** For tests. */
export function resetBrowserErrors(): void {
  send = null;
  kept = [];
  recent = new Map();
}
