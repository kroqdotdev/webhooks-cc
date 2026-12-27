import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createReadQueue,
  decodeHeld,
  encodeHeld,
  heldIdKey,
  mergeRequestChanges,
  readRecentRequests,
  requestsPushedOff,
  type RequestChanges,
  type RequestHead,
} from "./recent-requests";
import type { Request } from "@/types/request";

const PAGE = 50;

function uuid(ending: string): string {
  return `0b1f7c1e-5d3a-4c1e-9b7a-0000${ending}`;
}

function request(ending: string, overrides: Partial<Request> = {}): Request {
  const receivedAt = overrides.receivedAt ?? 1_767_225_600_000;
  return {
    _id: uuid(ending),
    _creationTime: receivedAt,
    endpointId: "e1",
    method: "POST",
    path: `/${ending}`,
    headers: { "content-type": "application/json" },
    body: `{"n":"${ending}"}`,
    queryParams: {},
    ip: "192.0.2.1",
    size: 10,
    receivedAt,
    signatureVerified: null,
    signatureError: null,
    signingProvider: null,
    responseStatus: 200,
    responseRule: null,
    kind: "http",
    ...overrides,
  };
}

/** What the server says of a stored request (toRequestHead in lib/supabase/requests.ts). */
function headOf(row: Request): RequestHead {
  return {
    id: row._id,
    receivedAt: row.receivedAt,
    ...(row.signatureVerified != null ? { signatureVerified: row.signatureVerified } : {}),
    ...(row.signatureError != null ? { signatureError: row.signatureError } : {}),
    ...(row.signingProvider != null ? { signingProvider: row.signingProvider } : {}),
    ...(row.responseStatus != null ? { responseStatus: row.responseStatus } : {}),
    ...(row.responseRule != null ? { responseRule: row.responseRule } : {}),
    ...(row.liveResponse ? { liveOutcome: row.liveResponse.outcome } : {}),
    ...(row.parsed !== undefined ? { parsed: structuredClone(row.parsed) } : {}),
  };
}

/** A server over `rows`, answering like the list route. */
function serverOver(rows: Map<string, Request>) {
  const sent: { have: string | null; full: number }[] = [];
  const page = () =>
    [...rows.values()]
      .sort((a, b) => b.receivedAt - a.receivedAt || (a._id < b._id ? 1 : -1))
      .slice(0, PAGE)
      .map((row) => structuredClone(row));
  return {
    sent,
    page,
    async read(have: string | null): Promise<Request[] | RequestChanges<Request>> {
      const full = page();
      if (have === null) {
        sent.push({ have, full: full.length });
        return full;
      }
      const held = decodeHeld(have)!;
      const requests = full.filter((row) => !held.has(heldIdKey(row._id)));
      sent.push({ have, full: requests.length });
      return { recent: full.map(headOf), requests };
    },
  };
}

describe("the held requests in the address", () => {
  test("survive the round trip and fit in it", () => {
    const ids = Array.from({ length: PAGE }, () => crypto.randomUUID());
    const have = encodeHeld(ids);
    expect(have).toHaveLength(400);
    expect(decodeHeld(have)).toEqual(new Set(ids.map(heldIdKey)));
    expect(decodeHeld("")).toEqual(new Set());
  });

  test("anything else is refused", () => {
    for (const bad of ["abc", "zzzzzzzz", "ABCDEF12", "a".repeat(808), "0123456,"]) {
      expect(decodeHeld(bad)).toBeNull();
    }
  });
});

describe("mergeRequestChanges", () => {
  const a = request("aaaaaaaa", { receivedAt: 3 });
  const b = request("bbbbbbbb", { receivedAt: 2 });
  const c = request("cccccccc", { receivedAt: 1 });

  test("returns the list itself when nothing changed", () => {
    const held = [a, b];
    const merged = mergeRequestChanges(held, { recent: held.map(headOf), requests: [] });
    expect(merged.requests).toBe(held);
    expect(merged.unknown).toEqual([]);
  });

  test("a signature result touches only its own request, and keeps its body", () => {
    const signed = { ...b, signatureVerified: false, signatureError: '{"code":"x"}' };
    const { requests } = mergeRequestChanges([a, b], {
      recent: [headOf(a), headOf(signed)],
      requests: [],
    });
    expect(requests[0]).toBe(a);
    expect(requests[1]).toEqual(signed);
  });

  test("a request that committed late takes its place by time", () => {
    const { requests } = mergeRequestChanges([a, c], {
      recent: [headOf(a), headOf(b), headOf(c)],
      requests: [b],
    });
    expect(requests).toEqual([a, b, c]);
  });

  test("deleted requests and a cleared list go", () => {
    expect(
      mergeRequestChanges([a, b, c], { recent: [headOf(a), headOf(c)], requests: [] }).requests
    ).toEqual([a, c]);
    expect(mergeRequestChanges([a, b], { recent: [], requests: [] }).requests).toEqual([]);
  });

  test("a parse result lands on the email, and the same one again changes nothing", () => {
    const pending = request("dddddddd", { kind: "email", parsed: null });
    const parsed = {
      status: "matched" as const,
      layout: { id: "l1", name: "Orders" },
      fields: { total: "12.00" },
      lineItems: [],
      lineItemColumns: [],
      attachments: [],
      pages: 0,
      partial: true as const,
    } as unknown as NonNullable<Request["parsed"]>;
    const done = { ...pending, parsed };
    const first = mergeRequestChanges([pending], { recent: [headOf(done)], requests: [] }).requests;
    expect(first).toEqual([done]);
    const again = mergeRequestChanges(first, { recent: [headOf(done)], requests: [] }).requests;
    expect(again).toBe(first);
  });
});

describe("readRecentRequests", () => {
  test("reads the full page once, then only what is new", async () => {
    const rows = new Map([request("aaaaaaaa")].map((row) => [row._id, row]));
    const server = serverOver(rows);
    let held = await readRecentRequests(server.read, () => null);
    expect(server.sent).toEqual([{ have: null, full: 1 }]);
    const next = request("bbbbbbbb", { receivedAt: held[0].receivedAt + 1 });
    rows.set(next._id, next);
    held = await readRecentRequests(server.read, () => held);
    expect(held).toEqual(server.page());
    expect(server.sent[1]).toEqual({ have: "aaaaaaaa", full: 1 });
  });

  test("takes the full page an older server answers with", async () => {
    const page = [request("aaaaaaaa")];
    await expect(
      readRecentRequests(
        async () => page,
        () => []
      )
    ).resolves.toBe(page);
  });

  test("reads a live answer with the request it belongs to, in one read", async () => {
    const answer = { status: 201, headers: {}, body: "ok", bodyTruncated: false };
    const liveResponse = { ...answer, bodyEncoding: "utf8", ms: 12, outcome: "answered" } as const;
    const before = request("aaaaaaaa", { receivedAt: 1_000, liveResponse });
    const old = request("bbbbbbbb", { receivedAt: 2_000 });
    const waiting = request("cccccccc", { receivedAt: 60_000 });
    const answered = { ...waiting, responseStatus: 201, liveResponse };
    const rows = new Map([before, old, answered].map((row) => [row._id, row]));
    const server = serverOver(rows);
    const held = [waiting, old, before];
    expect(await readRecentRequests(server.read, () => held)).toEqual(server.page());
    // Only the newest without an answer is asked for again.
    expect(server.sent).toEqual([{ have: "bbbbbbbbaaaaaaaa", full: 1 }]);
  });

  test("reads a live capture again once its answer is stored", async () => {
    const live = request("aaaaaaaa", { responseStatus: null });
    const other = request("bbbbbbbb", { receivedAt: 1 });
    const answered: Request = {
      ...live,
      responseStatus: 201,
      liveResponse: {
        status: 201,
        headers: {},
        body: "made",
        bodyTruncated: false,
        bodyEncoding: "utf8",
        ms: 12,
        outcome: "answered",
      },
    };
    const server = serverOver(new Map([answered, other].map((row) => [row._id, row])));
    const held = [live, other];
    await expect(readRecentRequests(server.read, () => held)).resolves.toEqual([answered, other]);
    expect(server.sent.map((call) => call.full)).toEqual([0, 1]);
  });

  test("tells two requests with the same ending apart", async () => {
    const one = request("aaaaaaaa", { receivedAt: 1 });
    const two = { ...request("aaaaaaaa", { receivedAt: 2 }), _id: `f${one._id.slice(1)}` };
    const server = serverOver(new Map([one, two].map((row) => [row._id, row])));
    await expect(readRecentRequests(server.read, () => [one])).resolves.toEqual([two, one]);
  });

  test("equals a full read after any run of arrivals, late commits, results and deletions", async () => {
    // A small generator with a fixed seed, so a failure repeats.
    let seed = 20261225;
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const rows = new Map<string, Request>();
    const server = serverOver(rows);
    let clock = 1_767_225_600_000;
    let made = 0;
    let held: Request[] | null = null;
    for (let step = 0; step < 400; step++) {
      const changes = Math.floor(random() * 4);
      for (let i = 0; i < changes; i++) {
        const kind = random();
        const ids = [...rows.keys()];
        const pick = ids[Math.floor(random() * ids.length)];
        if (kind < 0.5 || !pick) {
          const burst = random() < 0.05 ? 70 : 1;
          for (let n = 0; n < burst; n++) {
            clock += 5;
            const late = random() < 0.2 ? Math.floor(random() * 200) : 0;
            const ending = (made++).toString(16).padStart(8, "0");
            const row = request(ending, { receivedAt: clock - late });
            rows.set(row._id, row);
          }
        } else if (kind < 0.7) {
          rows.set(pick, {
            ...rows.get(pick)!,
            signatureVerified: random() < 0.5,
            signingProvider: "stripe",
          });
        } else if (kind < 0.8) {
          rows.set(pick, { ...rows.get(pick)!, responseStatus: 418, responseRule: "Teapot" });
        } else if (kind < 0.98) {
          rows.delete(pick);
        } else {
          rows.clear();
        }
      }
      held = await readRecentRequests(server.read, () => held);
      expect(held).toEqual(server.page());
    }
  });
});

describe("createReadQueue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function slowReads() {
    const reads: {
      signal: AbortSignal;
      isCurrent: () => boolean;
      onProgress: (receiving: boolean) => void;
      finish: () => void;
      fail: () => void;
    }[] = [];
    const read: Parameters<typeof createReadQueue>[0] = (signal, isCurrent, onProgress) =>
      new Promise<void>((resolve, reject) => {
        const fail = () => reject(new Error("failed"));
        signal.addEventListener("abort", fail);
        reads.push({ signal, isCurrent, onProgress, finish: resolve, fail });
      });
    return { reads, read };
  }
  const SECOND = 1000;
  const wait = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * SECOND);
  const settle = () => vi.advanceTimersByTimeAsync(0);

  /** Retries after exactly 5, 10, 20... seconds. */
  const EVEN = { random: () => 0.5 };

  test("a failed read is tried again by itself, less and less often", async () => {
    let failing = true;
    const read = vi.fn(async () => {
      if (failing) throw new Error("503");
    });
    const queue = createReadQueue(read, EVEN);
    queue.request();
    for (const [i, wait] of [5, 10, 20, 40, 60, 60].entries()) {
      await vi.advanceTimersByTimeAsync(wait * 1000 - 1);
      expect(read).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(i + 2);
    }
    // A signal does not wait for the timer, and a read that works ends it.
    failing = false;
    queue.request();
    expect(read).toHaveBeenCalledTimes(8);
    await wait(600);
    expect(read).toHaveBeenCalledTimes(8);
    // The next failure starts from the short wait again.
    failing = true;
    queue.request();
    await wait(5);
    expect(read).toHaveBeenCalledTimes(10);
    queue.stop();
    await wait(600);
    expect(read).toHaveBeenCalledTimes(10);
  });

  test("an outage while requests arrive does not make the next try wait long", async () => {
    let failing = true;
    const read = vi.fn(async () => {
      if (failing) throw new Error("503");
    });
    const queue = createReadQueue(read, EVEN);
    for (let i = 0; i < 12; i++) {
      queue.request();
      await vi.advanceTimersByTimeAsync(500);
    }
    // The last signal came during the outage: the retry is all there is.
    failing = false;
    const before = read.mock.calls.length;
    await wait(5);
    expect(read).toHaveBeenCalledTimes(before + 1);
    queue.stop();
  });

  test("pages that failed together do not all come back together", async () => {
    const triedAt: number[] = [];
    const queues = Array.from({ length: 500 }, () => {
      let tries = 0;
      return createReadQueue(async () => {
        if (tries++ === 0) throw new Error("503");
        triedAt.push(Date.now());
      });
    });
    const start = Date.now();
    for (const queue of queues) queue.request();
    await wait(10);
    expect(triedAt).toHaveLength(500);
    const perSecond = new Map<number, number>();
    for (const at of triedAt) {
      const second = Math.floor((at - start) / SECOND);
      perSecond.set(second, (perSecond.get(second) ?? 0) + 1);
    }
    expect(Math.min(...triedAt) - start).toBeGreaterThanOrEqual(2.5 * SECOND);
    expect(Math.max(...perSecond.values())).toBeLessThan(150);
  });

  test("signals during a read become one read after it, and never cut it short", async () => {
    const { reads, read } = slowReads();
    const queue = createReadQueue(read);
    queue.request();
    queue.request();
    queue.request();
    expect(reads).toHaveLength(1);
    expect(reads[0].signal.aborted).toBe(false);
    reads[0].finish();
    await settle();
    expect(reads).toHaveLength(2);
    reads[1].finish();
    await settle();
    expect(reads).toHaveLength(2);
  });

  test("a read that hangs before its first byte does not hold up the next signal for long", async () => {
    const { reads, read } = slowReads();
    const queue = createReadQueue(read);
    queue.request();
    await wait(1);
    queue.request();
    await wait(3);
    expect(reads).toHaveLength(1);
    await wait(1);
    expect(reads).toHaveLength(2);
    // It may be a busy server: the first is not cut off.
    expect(reads[0].signal.aborted).toBe(false);
    reads[1].finish();
    await settle();
    expect(reads[0].signal.aborted).toBe(true);
    expect(reads[0].isCurrent()).toBe(false);
    // The list is current: nothing more to read until something changes.
    await wait(600);
    expect(reads).toHaveLength(2);
    queue.request();
    expect(reads).toHaveLength(3);
  });

  /** Reads that each took this long to begin, in seconds. */
  async function answered(
    { reads }: ReturnType<typeof slowReads>,
    queue: ReturnType<typeof createReadQueue>,
    seconds: number[]
  ) {
    for (const each of seconds) {
      queue.request();
      const run = reads.at(-1)!;
      await wait(each);
      run.onProgress(true);
      run.finish();
      await settle();
    }
  }

  test.each([
    ["a second when the server has been quick", [0.05, 0.1, 0.05], 1],
    ["four times the slowest of the last answers", [0.5, 2, 0.5], 8],
    ["never more than 15 seconds", [10], 15],
    ["by the last five answers only", [10, 0.1, 0.1, 0.1, 0.1, 0.1], 1],
  ])("another read waits beside a silent one for %s", async (_name, seconds, expected) => {
    const slow = slowReads();
    const { reads, read } = slow;
    const queue = createReadQueue(read);
    await answered(slow, queue, seconds);
    const before = reads.length;
    queue.request();
    queue.request();
    await vi.advanceTimersByTimeAsync(expected * SECOND - 1);
    expect(reads).toHaveLength(before + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toHaveLength(before + 2);
    queue.stop();
  });

  test("without a signal a silent read is left waiting, then started over", async () => {
    const { reads, read } = slowReads();
    const queue = createReadQueue(read, EVEN);
    queue.request();
    await wait(149);
    expect(reads).toHaveLength(1);
    expect(reads[0].signal.aborted).toBe(false);
    await wait(1);
    expect(reads[0].signal.aborted).toBe(true);
    await wait(5);
    expect(reads).toHaveLength(2);
    queue.stop();
  });

  test.each([
    ["on a first load", [], [0, 5, 25, 85, 145]],
    ["after quick answers", [0.1], [0, 1, 5, 21, 81, 141]],
  ])(
    "a server that answers nobody is asked less and less, by two reads at most: %s",
    async (_name, seconds, expected) => {
      const slow = slowReads();
      const { reads, read } = slow;
      const queue = createReadQueue(read);
      await answered(slow, queue, seconds);
      const before = reads.length;
      const startedAt: number[] = [];
      for (let second = 0; second <= 180; second++) {
        queue.request();
        while (startedAt.length < reads.length - before) startedAt.push(second);
        expect(reads.slice(before).filter((one) => !one.signal.aborted).length).toBeLessThan(3);
        await wait(1);
      }
      expect(startedAt).toEqual(expected);
      queue.stop();
    }
  );

  test("a third read replaces the silent one, never one that is arriving", async () => {
    const { reads, read } = slowReads();
    const queue = createReadQueue(read);
    queue.request();
    queue.request();
    await wait(5);
    expect(reads).toHaveLength(2);
    // The first begins to arrive, slowly, while the second stays silent.
    for (let second = 0; second < 120; second++) {
      reads[0].onProgress(true);
      queue.request();
      await wait(1);
      expect(reads[0].signal.aborted).toBe(false);
    }
    expect(reads.filter((one) => !one.signal.aborted)).toHaveLength(2);
    // At 5, 25 and 85 seconds: an answer that arrives does not hurry them.
    expect(reads).toHaveLength(4);
    reads[0].finish();
    await settle();
    expect(reads[3].isCurrent()).toBe(true);
    queue.stop();
  });

  test("a slow server's answer is shown though a newer read runs beside it", async () => {
    const { reads, read } = slowReads();
    const queue = createReadQueue(read);
    queue.request();
    queue.request();
    await wait(5);
    expect(reads).toHaveLength(2);
    expect(reads[0].isCurrent()).toBe(true);
    reads[0].finish();
    await settle();
    // The newer one goes on, and covers the signal that asked for it.
    expect(reads[1].signal.aborted).toBe(false);
    reads[1].finish();
    await settle();
    expect(reads).toHaveLength(2);
  });

  test("a read that hangs half way is given up, and the waiting one runs", async () => {
    const { reads, read } = slowReads();
    const queue = createReadQueue(read, EVEN);
    queue.request();
    await wait(1);
    reads[0].onProgress(true);
    queue.request();
    await wait(14);
    expect(reads[0].signal.aborted).toBe(false);
    await wait(1);
    expect(reads[0].signal.aborted).toBe(true);
    expect(reads).toHaveLength(2);
    // With no signal waiting it is tried again as any failed read is.
    reads[1].onProgress(true);
    await wait(15);
    expect(reads[1].signal.aborted).toBe(true);
    expect(reads).toHaveLength(2);
    await wait(10);
    expect(reads).toHaveLength(3);
    queue.stop();
  });

  test("a slow but steady read is never cut short, however long it takes", async () => {
    const { reads, read } = slowReads();
    const queue = createReadQueue(read);
    queue.request();
    for (let second = 0; second < 600; second += 10) {
      await wait(10);
      reads[0].onProgress(true);
      queue.request();
      queue.catchUp();
    }
    expect(reads).toHaveLength(1);
    expect(reads[0].signal.aborted).toBe(false);
    reads[0].finish();
    await settle();
    expect(reads).toHaveLength(2);
  });

  test("between the answers of one read it is waiting again, not idle", async () => {
    const { reads, read } = slowReads();
    const queue = createReadQueue(read);
    queue.request();
    reads[0].onProgress(true);
    reads[0].onProgress(false);
    await wait(100);
    expect(reads[0].signal.aborted).toBe(false);
  });

  test("coming back reads beside one that was silent, not beside a fresh one", async () => {
    const slow = slowReads();
    const { reads, read } = slow;
    const queue = createReadQueue(read);
    // Slow answers: a signal would wait 15 seconds.
    await answered(slow, queue, [8]);
    queue.request();
    await wait(9);
    queue.catchUp();
    expect(reads).toHaveLength(2);
    await wait(1);
    queue.catchUp();
    expect(reads).toHaveLength(3);
    // The silent one failing does not end the one beside it, nor ask for more.
    reads[1].fail();
    await settle();
    expect(reads[2].isCurrent()).toBe(true);
    reads[2].finish();
    await wait(60);
    expect(reads).toHaveLength(3);
  });

  test("stopped, it starts nothing more", async () => {
    const { reads, read } = slowReads();
    const queue = createReadQueue(read);
    queue.request();
    queue.request();
    queue.stop();
    await wait(600);
    expect(reads).toHaveLength(1);
    expect(reads[0].signal.aborted).toBe(true);
    // Nothing brings it back: not a late signal, nor a late answer.
    queue.request();
    queue.catchUp();
    reads[0].onProgress(true);
    await wait(600);
    expect(reads).toHaveLength(1);
  });

  test("stopped after two reads failed, newest first, it starts nothing more", async () => {
    const { reads, read } = slowReads();
    const queue = createReadQueue(read);
    queue.request();
    queue.request();
    await wait(5);
    expect(reads).toHaveLength(2);
    reads[1].fail();
    await settle();
    reads[0].fail();
    await settle();
    queue.stop();
    await wait(600);
    expect(reads).toHaveLength(2);
  });

  test("two reads that failed are tried again once", async () => {
    const { reads, read } = slowReads();
    const queue = createReadQueue(read, EVEN);
    queue.request();
    queue.request();
    await wait(5);
    reads[1].fail();
    await settle();
    reads[0].fail();
    await wait(20);
    expect(reads).toHaveLength(3);
    queue.stop();
  });
});

describe("requestsPushedOff", () => {
  // Newest first, one a second: at(4, 3) is the requests of seconds 4 and 3.
  const at = (...seconds: number[]) =>
    seconds.map((s) => request(String(s).padStart(8, "0"), { receivedAt: s * 1000 }));
  const endings = (rows: Request[] | null) => rows && rows.map((r) => r.receivedAt / 1000);

  test("names what arrivals pushed off a full page, and not what was deleted", () => {
    expect(endings(requestsPushedOff(at(4, 3, 2), at(6, 5, 4), 3))).toEqual([3, 2]);
    // 3 was deleted, and 1 took the place it left.
    expect(endings(requestsPushedOff(at(4, 3, 2), at(4, 2, 1), 3))).toEqual([]);
    // A page with room holds everything: the rest was deleted.
    expect(endings(requestsPushedOff(at(4, 3, 2), at(5), 3))).toEqual([]);
  });

  test("says when more than a page arrived", () => {
    expect(requestsPushedOff(at(4, 3, 2), at(9, 8, 7), 3)).toBeNull();
  });
});
