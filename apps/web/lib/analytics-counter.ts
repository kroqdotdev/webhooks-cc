import { reportError } from "@/lib/observability";

const FLUSH_MS = 60_000;
/** Distinct keys held between flushes; past it new keys are dropped. */
const MAX_KEYS = 20_000;

interface CounterState {
  counts: Map<string, number>;
  /** The note last seen under each key, when one was given. */
  notes: Map<string, string>;
  /** Keys taken by a flush still running; they come back if it fails. */
  inFlight: number;
  timer: NodeJS.Timeout | null;
  flushing: boolean;
}

/**
 * Counts per key in memory, written to the database once a minute per
 * process (lib/analytics-reads.ts and lib/analytics-counts.ts).
 */
export function memoryCounter<Row>(options: {
  /** Its name on globalThis: one state per process, however often the module is bundled. */
  slot: string;
  toRow: (key: string, count: number, note: string | null) => Row;
  store: (rows: Row[]) => PromiseLike<{ error: { message: string } | null }>;
  /** The error report's text when a write fails, which groups the reports. */
  failed: string;
}) {
  const shared = globalThis as unknown as Record<string, CounterState | undefined>;
  const state = (): CounterState =>
    (shared[options.slot] ??= {
      counts: new Map(),
      notes: new Map(),
      inFlight: 0,
      timer: null,
      flushing: false,
    });

  function add(key: string, note?: string | null): void {
    const s = state();
    const current = s.counts.get(key);
    // Keys a running flush holds count too, so a failed write can put them all back.
    if (current === undefined && s.counts.size + s.inFlight >= MAX_KEYS) return;
    s.counts.set(key, (current ?? 0) + 1);
    if (note) s.notes.set(key, note);
    if (!s.timer) {
      s.timer = setInterval(() => void flush(), FLUSH_MS);
      s.timer.unref();
    }
  }

  /** Takes what has been counted so far, leaving the counter empty. */
  function take(): Row[] {
    const s = state();
    const rows = [...s.counts].map(([key, count]) =>
      options.toRow(key, count, s.notes.get(key) ?? null)
    );
    s.counts.clear();
    s.notes.clear();
    return rows;
  }

  /** Adds the counts to the database; never throws. */
  async function flush(): Promise<void> {
    const s = state();
    if (s.flushing || s.counts.size === 0) return;
    s.flushing = true;
    const counts = [...s.counts];
    const notes = [...s.notes];
    const rows = take();
    s.inFlight = rows.length;
    try {
      const { error } = await options.store(rows);
      if (error) throw new Error(error.message);
    } catch (error) {
      // Put back, so the next flush tries them again. No limit here: new
      // keys were held back while these were in flight.
      for (const [key, count] of counts) s.counts.set(key, (s.counts.get(key) ?? 0) + count);
      // A note seen since the failed write is newer and stays.
      for (const [key, note] of notes) if (!s.notes.has(key)) s.notes.set(key, note);
      reportError(options.failed, error);
    } finally {
      s.inFlight = 0;
      s.flushing = false;
    }
  }

  return { add, take, flush };
}
