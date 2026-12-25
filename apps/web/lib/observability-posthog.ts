import { PostHog } from "posthog-node";
import { redactEvent, redactText } from "./observability-redact";

/**
 * Errors and log lines to PostHog, server side: PostHog's error tracking and
 * logs, in the same project as the product analytics. On when POSTHOG_KEY
 * (the project token, public by design) is set at runtime; without it every
 * call here does nothing. `lib/observability.ts` and the console bridge in
 * `observability-start.ts` call this; nothing else should.
 *
 * A client of its own, apart from `analytics-server.ts`: that one follows
 * ANALYTICS_SERVER, and a flood of errors must not push account events out of
 * its queue. The client lives on `globalThis`, so route bundles reach the one
 * instrumentation started. Capturing never throws and never waits.
 */

export const DEFAULT_POSTHOG_HOST = "https://eu.i.posthog.com";
const SERVICE = "webhooks-web";
const WINDOW_MS = 60_000;
/** Different kinds of uncaught error in a minute; past it they are dropped. */
const MAX_UNCAUGHT = 20;

const globalForErrors = globalThis as unknown as { __posthogErrors?: PostHog };

export interface ErrorContext {
  /** Groups the issue, in place of PostHog's own grouping by type and stack. */
  fingerprint?: string;
  properties?: Record<string, unknown>;
}

const uncaught = new Map<string, number>();

/**
 * Whether an event may go out. `lib/observability.ts` spaces out what it
 * reports, but an unhandled rejection comes straight from posthog-node, and
 * one that repeats for every request would send an event each time: one a
 * minute per type and place it was thrown.
 */
export function admitException(properties: Record<string, unknown>, now: number): boolean {
  const list = properties.$exception_list;
  const first = Array.isArray(list) ? list[0] : undefined;
  if (first?.mechanism?.handled !== false) return true;
  for (const [key, at] of uncaught) if (now - at >= WINDOW_MS) uncaught.delete(key);
  const frames = first.stacktrace?.frames;
  const thrownAt = Array.isArray(frames) ? frames[frames.length - 1] : undefined;
  const key = [first.type, thrownAt?.filename, thrownAt?.lineno, thrownAt?.colno].join(" ");
  if (uncaught.has(key) || uncaught.size >= MAX_UNCAUGHT) return false;
  uncaught.set(key, now);
  return true;
}

/** Starts the client, or returns false without POSTHOG_KEY. */
export function startPostHogErrors(options: { environment?: string; release: string }): boolean {
  const key = process.env.POSTHOG_KEY?.trim();
  if (!key) return false;
  const environment = options.environment ?? "production";
  globalForErrors.__posthogErrors = new PostHog(key, {
    host: process.env.POSTHOG_HOST?.trim() || DEFAULT_POSTHOG_HOST,
    flushAt: 20,
    flushInterval: 5_000,
    disableGeoip: true,
    // Uncaught exceptions too: Node prints them and exits, past the console bridge.
    enableExceptionAutocapture: true,
    beforeSend: (event) => {
      if (!event || !admitException(event.properties ?? {}, Date.now())) return null;
      return {
        ...event,
        properties: redactEvent({
          ...event.properties,
          service: SERVICE,
          environment,
          release: options.release,
          // No person is behind a server error.
          $process_person_profile: false,
        }),
      };
    },
    logs: {
      serviceName: SERVICE,
      serviceVersion: options.release,
      environment,
      beforeSend: (record) => (record ? { ...record, body: redactText(record.body) } : record),
    },
  });
  return true;
}

export function capturePostHogError(error: Error, context: ErrorContext = {}): void {
  try {
    globalForErrors.__posthogErrors?.captureException(error, {
      distinctId: SERVICE,
      level: "error",
      properties: {
        ...context.properties,
        ...(context.fingerprint ? { $exception_fingerprint: context.fingerprint } : {}),
      },
    });
  } catch {
    // Reporting must never throw into the caller.
  }
}

export function capturePostHogLog(level: "error" | "warn" | "info", body: string): void {
  try {
    globalForErrors.__posthogErrors?.captureLog({ body, level });
  } catch {
    // As above.
  }
}

/** For tests. */
export function resetPostHogErrors(): void {
  delete globalForErrors.__posthogErrors;
  uncaught.clear();
}
