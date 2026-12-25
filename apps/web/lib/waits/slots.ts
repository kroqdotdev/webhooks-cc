/**
 * How many request lists may be held open (`wait=`), per account and for the
 * process. Counted per account, never per address: test runners and agent
 * platforms send many customers' calls from a few addresses. A call over
 * either cap is answered at once, exactly as without `wait`, so its client
 * polls: a cap costs latency, never a refusal.
 *
 * A held call keeps a connection and a few tens of kilobytes, no database
 * connection. The web app runs as one process; with several, the caps are
 * per process, which is what they protect.
 */

export const MAX_HELD_PER_ACCOUNT = 100;
export const MAX_HELD = 1000;

interface SlotState {
  held: number;
  perAccount: Map<string, number>;
  /** Aborted when the process is told to stop: every held call answers. */
  stopping: AbortController;
  watching: boolean;
}

const globalForSlots = globalThis as typeof globalThis & { __webhooksWaitSlots?: SlotState };

function state(): SlotState {
  globalForSlots.__webhooksWaitSlots ??= {
    held: 0,
    perAccount: new Map(),
    stopping: new AbortController(),
    watching: false,
  };
  return globalForSlots.__webhooksWaitSlots;
}

/**
 * Next stops accepting connections on SIGTERM and waits for the requests it
 * has, which a held call would keep until Docker kills the process and cuts
 * them all. Only added beside Next's own handler: alone it would take away
 * Node's default of exiting.
 */
function watchForStop(slots: SlotState): void {
  if (slots.watching || process.listenerCount("SIGTERM") === 0) return;
  slots.watching = true;
  process.once("SIGTERM", () => slots.stopping.abort());
}

export interface WaitSlot {
  /** Aborted when the process is stopping. */
  stopping: AbortSignal;
  release: () => void;
}

/** A place to hold one call for the account, or null when none is free. */
export function takeWaitSlot(accountId: string): WaitSlot | null {
  const slots = state();
  watchForStop(slots);
  const mine = slots.perAccount.get(accountId) ?? 0;
  if (slots.stopping.signal.aborted || slots.held >= MAX_HELD || mine >= MAX_HELD_PER_ACCOUNT) {
    return null;
  }
  slots.held += 1;
  slots.perAccount.set(accountId, mine + 1);
  let released = false;
  return {
    stopping: slots.stopping.signal,
    release: () => {
      if (released) return;
      released = true;
      slots.held -= 1;
      const left = (slots.perAccount.get(accountId) ?? 1) - 1;
      if (left > 0) slots.perAccount.set(accountId, left);
      else slots.perAccount.delete(accountId);
    },
  };
}

/**
 * Whether the process was told to stop. A held call's connection was in use
 * when Next closed the idle ones, and its client asks again right after the
 * answer, on the same connection: unless answers close it, the process never
 * runs out of requests to wait for.
 */
export function isStopping(): boolean {
  return state().stopping.signal.aborted;
}

/** For tests: how many calls are held now. */
export function heldWaits(): { held: number; accounts: number } {
  const slots = state();
  return { held: slots.held, accounts: slots.perAccount.size };
}
