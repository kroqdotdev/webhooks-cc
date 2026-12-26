import { reportError } from "@/lib/observability";
import { withDeadline } from "@/lib/supabase/call-timeout";

/**
 * A list staff keep in the database and every request is checked against
 * (network blocks, rate-limit overrides), held in memory by each process and
 * read again when it is `cacheMs` old. While reads fail, the list last read
 * keeps applying for up to STALE_MS from that read; past that, and before the
 * first read, `build([])` applies until a read succeeds.
 */

/** After a failed read, how long until the next try. */
const RETRY_MS = 5_000;
/** How long after the last good read its list still applies while reads fail. */
export const STALE_MS = 120_000;
/**
 * The most one whole read (every page) may take; past it the read has failed.
 * A check with no usable list waits on the read, so a stalled database must
 * end it soon.
 */
export const READ_DEADLINE_MS = 3_000;

export function createLiveList<Row, T>(options: {
  cacheMs: number;
  /** Every live row, or what went wrong. Ends itself at READ_DEADLINE_MS where it can. */
  readRows: () => Promise<{ rows: Row[]; error: unknown }>;
  build: (rows: Row[]) => T;
  timedOut: string;
  /** What a failed read is reported as. */
  failed: string;
}): { get: () => Promise<T>; forget: () => void } {
  /** `loadedAt`: when the list was read; `until`: when to read again. */
  let cached: { value: T; loadedAt: number; until: number } | null = null;
  let reading: Promise<T> | null = null;
  /** Moves on every change this process makes, so an older read never overwrites it. */
  let generation = 0;

  async function read(): Promise<T> {
    const started = generation;
    const { rows, error } = await withDeadline(
      READ_DEADLINE_MS,
      // A throw (no admin client) is a failed read too, with the same retry delay.
      options.readRows().catch((thrown: unknown) => ({
        rows: [],
        error: thrown ?? new Error("read failed"),
      })),
      () => ({ rows: [], error: new Error(options.timedOut) })
    );
    if (error) {
      reportError(options.failed, error);
      // The database is asked again shortly, not on every request.
      const now = Date.now();
      const last =
        cached && now - cached.loadedAt <= STALE_MS
          ? cached
          : { value: options.build([]), loadedAt: 0 };
      const until = last.loadedAt
        ? Math.min(now + RETRY_MS, last.loadedAt + STALE_MS)
        : now + RETRY_MS;
      if (generation === started) cached = { value: last.value, loadedAt: last.loadedAt, until };
      return last.value;
    }
    const value = options.build(rows);
    const now = Date.now();
    if (generation === started) cached = { value, loadedAt: now, until: now + options.cacheMs };
    return value;
  }

  return {
    async get() {
      const now = Date.now();
      if (cached && cached.until > now) return cached.value;
      if (!reading) {
        const current: Promise<T> = read().finally(() => {
          // A forget() meanwhile may have started a newer read: leave that one.
          if (reading === current) reading = null;
        });
        // Callers below may not wait on it; a failure is theirs to see only when they do.
        current.catch(() => {});
        reading = current;
      }
      // While the list last read is still young enough to apply (STALE_MS), it
      // answers at once and the read runs behind it, so no check waits on the
      // database; only a check with nothing usable waits.
      if (cached && cached.loadedAt > 0 && now - cached.loadedAt <= STALE_MS) return cached.value;
      return reading;
    },
    /** After a staff change in this process: the next check reads the table again. */
    forget() {
      generation += 1;
      cached = null;
      reading = null;
    },
  };
}
