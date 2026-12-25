import { switchState } from "@/lib/ops/switches";
import { withSupabaseCallTimeout } from "@/lib/supabase/call-timeout";

/**
 * The staff switch that stops holding request lists open (`held_waits` on
 * /ops/switches). While it is off, or cannot be read, `wait` is ignored:
 * calls answer at once and without a cursor, as on a server that never held
 * any, and their clients poll.
 */

/** How long an answer stands, so the calls of a process share one read. */
const TRUST_MS = 3_000;
const READ_TIMEOUT_MS = 3_000;

type State = Awaited<ReturnType<typeof switchState>>;

let known: { state: State; until: number } | undefined;
let reading: Promise<State> | undefined;

export async function holdingSwitch(): Promise<State> {
  if (known && known.until > Date.now()) return known.state;
  reading ??= withSupabaseCallTimeout(READ_TIMEOUT_MS, () => switchState("held_waits"))
    .catch((): State => "unknown")
    .then((state) => {
      known = { state, until: Date.now() + TRUST_MS };
      return state;
    })
    .finally(() => {
      reading = undefined;
    });
  return reading;
}

/** For tests: forget what was read. */
export function resetHoldingSwitch(): void {
  known = undefined;
}
