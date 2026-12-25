import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeWaitCursor, startCursor, type Arrival, type WaitCursor } from "./cursor";
import { hold, PAGE } from "./hold";
import type { WaitSignal } from "./signals";

interface Row {
  id: string;
  at: number;
}

interface Body {
  records: Row[];
  count: number;
  covered: number;
  drop: () => void;
}

/** An endpoint in memory: captures commit into `rows`; signals are sent by hand. */
function endpoint() {
  const rows: (Row & { awaiting?: Arrival["awaiting"] })[] = [];
  const listeners = new Set<(signal: WaitSignal) => void>();
  const calls = { list: 0, read: 0, recheck: 0 };
  const state = {
    live: true,
    denied: null as Error | null,
    down: false,
    deletedBeforeRead: false,
    /** Captures an answer has room for. */
    fits: PAGE,
    /** And how many once they are read. */
    holds: PAGE,
    /** Set: the answer waits for room, as long as the caller lets it. */
    noRoom: false,
    /** How long an answer takes to be read, waiting for room included. */
    readMs: 0,
    /** Set: the database does not answer. */
    hangs: false,
    dropped: 0,
  };
  const deps = {
    list: async ({ from, after }: Pick<WaitCursor, "from" | "after">, limit: number) => {
      calls.list += 1;
      if (state.hangs) await new Promise(() => {});
      if (state.down) throw new Error("database away");
      return rows
        .filter((row) => row.at > from || (row.at === from && row.id > (after ?? "")))
        .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
        .slice(0, limit)
        .map((row) => ({ ...row, size: 1, sizeWithoutBody: 0 }));
    },
    fit: (ready: readonly Arrival[], page: number) => Math.min(ready.length, page, state.fits),
    read: async (batch: Arrival[], until: number): Promise<Body | null> => {
      calls.read += 1;
      if (state.noRoom) {
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, until - Date.now())));
        return null;
      }
      if (state.readMs) await new Promise((resolve) => setTimeout(resolve, state.readMs));
      if (state.deletedBeforeRead) rows.length = 0;
      const covered = Math.min(batch.length, state.holds);
      const records = batch.slice(0, covered).filter(({ id }) => rows.some((row) => row.id === id));
      return { records, count: records.length, covered, drop: () => void (state.dropped += 1) };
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
  const off = new AbortController();
  const wait = async (cursor: WaitCursor, waitMs = 20_000, limit = PAGE) => {
    const answer = await hold<Body>(deps, {
      cursor,
      waitMs,
      limit,
      gone: gone.signal,
      stopping: stopping.signal,
      off: off.signal,
    });
    return answer && { records: answer.body?.records ?? [], cursor: answer.cursor! };
  };
  return { rows, listeners, calls, state, capture, signal, wait, gone, stopping, off };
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

  it("finds a capture whose signal was lost: in about 10 s, in 1 s while deaf, and at the end", async () => {
    const e = endpoint();
    const live = track(e.wait(now()));
    e.capture({ quiet: true });
    await vi.advanceTimersByTimeAsync(11_001);
    expect(live.value?.records).toHaveLength(1);

    e.state.live = false;
    const deaf = track(e.wait(now()));
    await vi.advanceTimersByTimeAsync(10);
    e.capture({ quiet: true });
    await vi.advanceTimersByTimeAsync(1_100);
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
    expect(e.calls.list).toBeGreaterThanOrEqual(3);
    expect(e.calls.list).toBeLessThanOrEqual(4);
    expect(e.calls.read).toBe(0);
    expect(e.calls.recheck).toBeLessThanOrEqual(2);
  });

  it("asks less than polling does while Realtime is down", async () => {
    const e = endpoint();
    e.state.live = false;
    track(e.wait(now(), 25_000));
    await vi.advanceTimersByTimeAsync(25_000);
    // A client that polls lists 50 times in this time, with its access checked each time.
    expect(e.calls.list).toBeLessThan(13);
    expect(e.calls.recheck).toBeLessThan(6);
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

  it.each(["fits", "holds"] as const)(
    "gives what one answer has no room for in the next, at once (%s)",
    async (room) => {
      const e = endpoint();
      e.state[room] = 4;
      let cursor = now();
      const base = Date.now() * 1000;
      const all = Array.from({ length: 10 }, (_, i) => e.capture({ at: base + i, quiet: true }).id);
      const answers: string[][] = [];
      for (let i = 0; i < 3; i++) {
        const answer = track(e.wait(cursor));
        await vi.advanceTimersByTimeAsync(i < 2 || room === "holds" ? 1 : 500);
        answers.push(ids(answer.value?.records)!);
        cursor = decodeWaitCursor(answer.value!.cursor)!;
      }
      expect(answers.map((given) => given.length)).toEqual([4, 4, 2]);
      expect(answers.flat()).toEqual(all);
    }
  );

  it("answers empty when there is no room in time, and loses nothing by it", async () => {
    const e = endpoint();
    e.state.noRoom = true;
    const cursor = now();
    const row = e.capture({ quiet: true });
    const full = track(e.wait(cursor, 5_000));
    await vi.advanceTimersByTimeAsync(5_001);
    expect(full.value?.records).toEqual([]);
    e.state.noRoom = false;
    const next = track(e.wait(decodeWaitCursor(full.value!.cursor)!));
    await vi.advanceTimersByTimeAsync(1);
    expect(ids(next.value?.records)).toEqual([row.id]);
  });

  it("checks access again for an answer that waited long for room, and gives its room back", async () => {
    const e = endpoint();
    e.state.readMs = 6_000;
    e.capture({ quiet: true });
    const answer = track(e.wait(startCursor(Date.now() - 1_000)));
    await vi.advanceTimersByTimeAsync(5_900);
    e.state.denied = new Error("withdrawn meanwhile");
    await vi.advanceTimersByTimeAsync(200);
    expect(answer.error).toBe(e.state.denied);
    expect(e.state.dropped).toBe(1);
  });

  it("gives back an answer that came after the call had ended", async () => {
    const e = endpoint();
    e.state.readMs = 10_000;
    e.capture({ quiet: true });
    const answer = track(e.wait(startCursor(Date.now() - 1_000), 5_000));
    await vi.advanceTimersByTimeAsync(7_001);
    expect(answer.value?.records).toEqual([]);
    expect(e.state.dropped).toBe(0);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(e.state.dropped).toBe(1);
  });

  it("answers in time when the database does not, with the cursor it came with", async () => {
    const e = endpoint();
    e.state.hangs = true;
    const cursor = now();
    const answer = track(e.wait(cursor, 5_000));
    await vi.advanceTimersByTimeAsync(7_001);
    expect(answer.value?.records).toEqual([]);
    expect(decodeWaitCursor(answer.value!.cursor)).toEqual(cursor);
    expect(e.listeners.size).toBe(0);
  });

  it("gives back an answer nobody takes any more", async () => {
    const e = endpoint();
    const answer = track(e.wait(now()));
    await vi.advanceTimersByTimeAsync(1_000);
    e.state.denied = new Error("no longer yours");
    e.capture();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer.error).toBe(e.state.denied);
    expect(e.state.dropped).toBe(1);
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
    await vi.advanceTimersByTimeAsync(11_001);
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

    const off = endpoint();
    const cursor = now();
    const offAnswer = track(off.wait(cursor));
    await vi.advanceTimersByTimeAsync(1_000);
    const looks = off.calls.list;
    off.off.abort();
    await vi.advanceTimersByTimeAsync(1);
    // No cursor: the client polls from here.
    expect(offAnswer.value).toEqual({ records: [], cursor: null });
    expect(off.calls.list).toBe(looks);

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
