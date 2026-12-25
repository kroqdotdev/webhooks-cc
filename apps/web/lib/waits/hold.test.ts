import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeWaitCursor, startCursor, type Arrival, type WaitCursor } from "./cursor";
import { hold, PAGE } from "./hold";
import type { WaitSignal } from "./signals";

interface Row {
  id: string;
  at: number;
}

/** An endpoint in memory: captures commit into `rows`; signals are sent by hand. */
function endpoint() {
  const rows: (Row & { awaiting?: Arrival["awaiting"] })[] = [];
  const listeners = new Set<(signal: WaitSignal) => void>();
  const calls = { list: 0, read: 0, recheck: 0 };
  const state = { live: true, denied: null as Error | null, down: false, deletedBeforeRead: false };
  const deps = {
    list: async (from: number) => {
      calls.list += 1;
      if (state.down) throw new Error("database away");
      return rows
        .filter((row) => row.at >= from)
        .sort((a, b) => a.at - b.at)
        .slice(0, 1000)
        .map((row) => ({ ...row }));
    },
    read: async (ids: string[]) => {
      calls.read += 1;
      if (state.deletedBeforeRead) rows.length = 0;
      return rows.filter((row) => ids.includes(row.id));
    },
    recheck: async () => {
      calls.recheck += 1;
      if (state.denied) throw state.denied;
    },
    subscribe: (listener: (signal: WaitSignal) => void) => {
      listeners.add(listener);
      return { live: () => state.live, close: () => void listeners.delete(listener) };
    },
  };
  const signal = (kind: WaitSignal = "look") => listeners.forEach((listener) => listener(kind));
  const capture = (
    options: { at?: number; quiet?: boolean; awaiting?: Arrival["awaiting"] } = {}
  ) => {
    const row = {
      id: randomUUID(),
      at: options.at ?? Date.now() * 1000,
      awaiting: options.awaiting,
    };
    rows.push(row);
    if (!options.quiet) signal();
    return row;
  };
  const gone = new AbortController();
  const stopping = new AbortController();
  const wait = (cursor: WaitCursor, waitMs = 20_000, limit = PAGE) =>
    hold<Row>(deps, { cursor, waitMs, limit, gone: gone.signal, stopping: stopping.signal });
  return { rows, listeners, calls, state, capture, signal, wait, gone, stopping };
}

/** A promise's outcome and when it came, read without waiting for it. */
function track<T>(promise: Promise<T>) {
  const start = Date.now();
  const seen: { value?: T; error?: unknown; after?: number } = {};
  promise.then(
    (value) => Object.assign(seen, { value, after: Date.now() - start }),
    (error) => Object.assign(seen, { error, after: Date.now() - start })
  );
  return seen;
}

const now = () => startCursor(Date.now());
const ids = (rows: { id: string }[] | undefined) => rows?.map((row) => row.id);

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-01T00:00:00Z") });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("hold", () => {
  it("answers a capture the moment it is signalled, checking access beside the read", async () => {
    const e = endpoint();
    const answer = track(e.wait(now()));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(answer.after).toBeUndefined();
    const row = e.capture();
    await vi.advanceTimersByTimeAsync(1);
    expect(ids(answer.value?.records)).toEqual([row.id]);
    expect(e.calls).toEqual({ list: 2, read: 1, recheck: 1 });
    expect(e.listeners.size).toBe(0);
  });

  it("answers what came between two calls at once, and nothing twice", async () => {
    const e = endpoint();
    const first = track(e.wait(now()));
    await vi.advanceTimersByTimeAsync(10);
    e.capture();
    await vi.advanceTimersByTimeAsync(5_000);
    const between = e.capture();
    const second = track(e.wait(decodeWaitCursor(first.value!.cursor)!));
    await vi.advanceTimersByTimeAsync(1);
    expect(ids(second.value?.records)).toEqual([between.id]);
    const third = track(e.wait(decodeWaitCursor(second.value!.cursor)!));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(third.value?.records).toEqual([]);
  });

  it("gives an answer that was lost on the way again", async () => {
    const e = endpoint();
    const cursor = now();
    const lost = track(e.wait(cursor));
    const row = e.capture();
    await vi.advanceTimersByTimeAsync(1);
    expect(ids(lost.value?.records)).toEqual([row.id]);
    const again = track(e.wait(cursor));
    await vi.advanceTimersByTimeAsync(1);
    expect(ids(again.value?.records)).toEqual([row.id]);
  });

  it("finds a capture stamped before one already given, and one with the same time", async () => {
    const e = endpoint();
    const cursor = startCursor(Date.now() - 20_000);
    const at = Date.now() * 1000;
    const newest = e.capture({ at });
    const first = track(e.wait(cursor));
    await vi.advanceTimersByTimeAsync(1);
    expect(ids(first.value?.records)).toEqual([newest.id]);
    const late = e.capture({ at: at - 10_000_000 });
    const same = e.capture({ at });
    const second = track(e.wait(decodeWaitCursor(first.value!.cursor)!));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ids(second.value?.records)?.sort()).toEqual([late.id, same.id].sort());
  });

  it("finds a capture whose signal was lost: in 10 s, in 1 s while deaf, and at the end", async () => {
    const e = endpoint();
    const live = track(e.wait(now()));
    e.capture({ quiet: true });
    await vi.advanceTimersByTimeAsync(10_001);
    expect(live.after).toBeLessThanOrEqual(10_001);

    e.state.live = false;
    const deaf = track(e.wait(now()));
    await vi.advanceTimersByTimeAsync(10);
    e.capture({ quiet: true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deaf.value?.records).toHaveLength(1);

    e.state.live = true;
    const short = track(e.wait(now(), 3_000));
    await vi.advanceTimersByTimeAsync(10);
    e.capture({ quiet: true });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(short.value?.records).toHaveLength(1);
  });

  it("is cheap while nothing arrives", async () => {
    const e = endpoint();
    const answer = track(e.wait(now()));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(answer.value?.records).toEqual([]);
    expect(answer.after).toBe(20_000);
    expect(e.calls).toEqual({ list: 3, read: 0, recheck: 1 });
  });

  it("answers a burst in full, oldest first, a page at a time", async () => {
    const e = endpoint();
    let cursor = now();
    const base = Date.now() * 1000;
    const all = Array.from({ length: 350 }, (_, i) => e.capture({ at: base + i, quiet: true }).id);
    const got: string[] = [];
    for (let i = 0; i < 4; i++) {
      const answer = track(e.wait(cursor));
      await vi.advanceTimersByTimeAsync(500);
      got.push(...ids(answer.value?.records)!);
      cursor = decodeWaitCursor(answer.value!.cursor)!;
    }
    expect(got).toEqual(all);
  });

  it("answers a steady stream no more often than polling asks, losing none", async () => {
    const e = endpoint();
    const got: string[] = [];
    let answers = 0;
    let running = true;
    const client = (async () => {
      let cursor = now();
      while (running) {
        const answer = await e.wait(cursor);
        got.push(...ids(answer!.records)!);
        cursor = decodeWaitCursor(answer!.cursor)!;
        answers += 1;
      }
    })();
    const sent: string[] = [];
    for (let i = 0; i < 500; i++) {
      sent.push(e.capture().id);
      await vi.advanceTimersByTimeAsync(20);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(got).toEqual(sent);
    // 10 seconds at 50 a second: about two answers a second, not fifty.
    expect(answers).toBeLessThan(30);
    expect(e.calls.list).toBeLessThan(80);
    running = false;
    e.capture();
    await vi.advanceTimersByTimeAsync(1_000);
    await client;
  });

  it("looks less often while signals bring nothing it wants", async () => {
    const e = endpoint();
    const answer = track(e.wait(now()));
    for (let i = 0; i < 1000; i++) {
      e.signal();
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(answer.after).toBeUndefined();
    expect(e.calls.list).toBeLessThan(35);
    const row = e.capture();
    await vi.advanceTimersByTimeAsync(500);
    expect(ids(answer.value?.records)).toEqual([row.id]);
  });

  it("gives a signature's verdict and a parse a moment to land", async () => {
    const e = endpoint();
    const answer = track(e.wait(now()));
    await vi.advanceTimersByTimeAsync(100);
    const row = e.capture({ awaiting: "signature" });
    await vi.advanceTimersByTimeAsync(20);
    expect(answer.after).toBeUndefined();
    e.rows[0].awaiting = undefined;
    e.signal();
    await vi.advanceTimersByTimeAsync(20);
    expect(ids(answer.value?.records)).toEqual([row.id]);

    // One that never comes holds it half a second, and only while it is new.
    const next = track(e.wait(decodeWaitCursor(answer.value!.cursor)!));
    await vi.advanceTimersByTimeAsync(2_000);
    e.capture({ awaiting: "signature" });
    await vi.advanceTimersByTimeAsync(499);
    expect(next.after).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2);
    expect(next.value?.records).toHaveLength(1);
    const old = track(e.wait(startCursor(0)));
    await vi.advanceTimersByTimeAsync(1);
    expect(old.value?.records).toHaveLength(2);
  });

  it("refuses instead of answering once access is lost, and notices while idle", async () => {
    const e = endpoint();
    const answer = track(e.wait(now()));
    await vi.advanceTimersByTimeAsync(1_000);
    e.state.denied = new Error("no longer yours");
    e.capture();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer.error).toBe(e.state.denied);

    const idle = track(endpointWithDenial());
    await vi.advanceTimersByTimeAsync(10_001);
    expect(idle.error).toBeInstanceOf(Error);

    const deleted = endpoint();
    const gone = track(deleted.wait(now()));
    await vi.advanceTimersByTimeAsync(1_000);
    deleted.state.denied = new Error("deleted");
    deleted.signal("gone");
    await vi.advanceTimersByTimeAsync(1);
    expect(gone.error).toBe(deleted.state.denied);

    function endpointWithDenial() {
      const other = endpoint();
      other.state.denied = new Error("revoked");
      return other.wait(now());
    }
  });

  it("lets go at once when the client leaves, the process stops or the database fails", async () => {
    const left = endpoint();
    const leftAnswer = track(left.wait(now()));
    await vi.advanceTimersByTimeAsync(1_000);
    left.gone.abort();
    await vi.advanceTimersByTimeAsync(1);
    expect(leftAnswer.value).toBeNull();
    expect(left.listeners.size).toBe(0);

    const stopped = endpoint();
    const stoppedAnswer = track(stopped.wait(now()));
    await vi.advanceTimersByTimeAsync(1_000);
    stopped.stopping.abort();
    await vi.advanceTimersByTimeAsync(1);
    expect(stoppedAnswer.value?.records).toEqual([]);
    expect(stopped.listeners.size).toBe(0);

    const failed = endpoint();
    const failedAnswer = track(failed.wait(now()));
    await vi.advanceTimersByTimeAsync(1_000);
    failed.state.down = true;
    failed.signal();
    await vi.advanceTimersByTimeAsync(1);
    expect(failedAnswer.error).toBeInstanceOf(Error);
    expect(failed.listeners.size).toBe(0);
  });

  it("goes on past captures deleted before they were read", async () => {
    const e = endpoint();
    const answer = track(e.wait(now(), 5_000));
    await vi.advanceTimersByTimeAsync(10);
    e.state.deletedBeforeRead = true;
    e.capture();
    await vi.advanceTimersByTimeAsync(10);
    expect(answer.after).toBeUndefined();
    e.state.deletedBeforeRead = false;
    const row = e.capture();
    await vi.advanceTimersByTimeAsync(100);
    expect(ids(answer.value?.records)).toEqual([row.id]);
  });
});
