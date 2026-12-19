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
 * A success ends the streak, and so does a quiet `MAX_GAP_MS`. A failure that
 * is not a passing one (a missing function, a refused key) is an error at
 * once. The receiver follows the same rule (`apps/receiver-rs/src/failure_streak.rs`).
 */

const MIN_FAILURES = 3;
const MIN_SPAN_MS = 60_000;
const MAX_GAP_MS = 15 * 60_000;

export interface FailureStreak {
  /** Counts a failure at `now`; true once failures keep coming. */
  failed(now: number): boolean;
  /** Ends the streak: the call went through again. */
  succeeded(): void;
}

export function createFailureStreak(): FailureStreak {
  let streak: { first: number; last: number; failures: number } | null = null;
  return {
    failed(now) {
      if (streak && now - streak.last <= MAX_GAP_MS) {
        streak.last = now;
        streak.failures++;
      } else {
        streak = { first: now, last: now, failures: 1 };
      }
      return streak.failures >= MIN_FAILURES && now - streak.first >= MIN_SPAN_MS;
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
  now: number = Date.now()
): void {
  const sustained = streak.failed(now);
  if (!sustained && isTransientDbError(error)) {
    console.warn(`${where} (passing, trying again): ${describe(error)}`);
    return;
  }
  reportError(where, error);
}
