import { describe, reportError } from "@/lib/observability";
import { isTransientDbError } from "@/lib/transient-errors";

/**
 * Tells a passing failure from one that keeps happening, for the background
 * loops (the forwarding and parse workers' claims, the email pollers).
 *
 * The database or its gateway is away for a moment now and then, and a loop
 * simply tries again on its next tick. One such failure needs nobody, so it
 * is a warning; an error goes to StatOSS only once failures keep coming: a
 * streak of `MIN_FAILURES` or more with no success between them, each within
 * `MAX_GAP_MS` of the one before and the streak at least `MIN_SPAN_MS` long.
 * A success ends the streak, and so does a quiet `MAX_GAP_MS`. Failures in
 * `SPREAD_MINUTES` separate minutes within `SPREAD_WINDOW_MS` are an error
 * too, whatever succeeded between them: a gateway that drops one call in five
 * for hours, which a blip of a few seconds that fails every tick is not. A
 * failure that is not a passing one (a missing function, a refused key) is
 * an error at once. The receiver follows the same rule (`apps/receiver-rs/src/failure_streak.rs`).
 */

const MIN_FAILURES = 3;
const MIN_SPAN_MS = 60_000;
const MAX_GAP_MS = 15 * 60_000;
const SPREAD_MINUTES = 5;
const SPREAD_WINDOW_MS = 15 * 60_000;

export interface FailureStreak {
  /** Counts a failure at `now`; true once failures keep coming. */
  failed(now: number): boolean;
  /** Ends the streak: the call went through again. */
  succeeded(): void;
}

export function createFailureStreak(): FailureStreak {
  let streak: { first: number; last: number; failures: number } | null = null;
  // When each recent minute with a failure began (a minute starts at a
  // failure a minute or more after the last one began), kept through successes.
  let minutes: number[] = [];
  return {
    failed(now) {
      if (minutes.length === 0 || now - minutes[minutes.length - 1] >= 60_000) minutes.push(now);
      minutes = minutes.filter((at) => now - at < SPREAD_WINDOW_MS);
      if (streak && now - streak.last <= MAX_GAP_MS) {
        streak.last = now;
        streak.failures++;
      } else {
        streak = { first: now, last: now, failures: 1 };
      }
      return (
        (streak.failures >= MIN_FAILURES && now - streak.first >= MIN_SPAN_MS) ||
        minutes.length >= SPREAD_MINUTES
      );
    },
    succeeded() {
      streak = null;
    },
  };
}

/**
 * Reports a loop's failure as an error, or logs it as a warning while it is a
 * passing one. `where` is the fixed string `reportError` groups by.
 */
export function reportLoopFailure(
  where: string,
  error: unknown,
  streak: FailureStreak,
  // Monotonic, so a clock stepped back never holds an outage at a warning.
  now: number = performance.now()
): void {
  const sustained = streak.failed(now);
  if (!sustained && isTransientDbError(error)) {
    console.warn(`${where} (passing, trying again): ${describe(error)}`);
    return;
  }
  reportError(where, error);
}
