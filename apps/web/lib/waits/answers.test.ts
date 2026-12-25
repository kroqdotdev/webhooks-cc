import { afterEach, describe, expect, it, vi } from "vitest";
import { ANSWER_BYTES, answerLength, answerStats, makeAnswer, type Asked } from "./answers";

const MB = 1024 * 1024;
const never = new AbortController().signal;
const free = { used: 0, waiting: 0, bodies: 0 };
const later = () => Date.now() + 10_000;
const big = (id: string) => ({ id, body: "x".repeat(MB) });
const one = (size: number, id = "a"): Asked[] => [{ id, size }];

afterEach(() => {
  vi.useRealTimers();
});

describe("answerLength", () => {
  it("stops at the bytes one answer carries, after one request at least", () => {
    const quarter = ANSWER_BYTES / 4;
    const quarters = Array.from({ length: 9 }, () => quarter);
    expect(answerLength(quarters, 100)).toBe(4);
    expect(answerLength(quarters, 3)).toBe(3);
    expect(answerLength([ANSWER_BYTES * 3, 10], 100)).toBe(1);
    expect(answerLength([], 100)).toBe(0);
  });
});

describe("makeAnswer", () => {
  it("reads once for all who ask, and sends each the JSON a list has", async () => {
    const records = [{ id: "a", body: 'é "quoted"\n' }, big("b"), { id: "c", none: undefined }];
    const read = vi.fn(async () => [...records]);
    const asked = [...one(10), ...one(MB, "b"), ...one(10, "c")];
    const bodies = await Promise.all(
      Array.from({ length: 5 }, () => makeAnswer("k1", "one", asked, later(), read))
    );
    expect(read).toHaveBeenCalledOnce();
    expect(answerStats().bodies).toBe(1);
    const texts = await Promise.all(
      bodies.map((body) => body!.send({ "X-Test": "1" }, never).text())
    );
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).toBe(JSON.stringify(records));
    expect(answerStats()).toEqual(free);
  });

  it("sends a small answer whole, and an empty one as an empty array", async () => {
    const small = await makeAnswer("k2", "one", one(10), later(), async () => [{ id: "a" }]);
    const response = small!.send({ "X-Wait-Cursor": "c" }, never);
    expect(answerStats()).toEqual(free);
    expect(await response.json()).toEqual([{ id: "a" }]);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("x-wait-cursor")).toBe("c");
    const none = await makeAnswer("k3", "one", one(10), later(), async () => []);
    expect(none!.count).toBe(0);
    expect(await none!.send({}, never).json()).toEqual([]);
  });

  it("holds the bytes until the last reader is done or gone", async () => {
    const ask = () => makeAnswer("k4", "one", one(MB), later(), async () => [big("a")]);
    const [read, left, dropped] = await Promise.all([ask(), ask(), ask()]);
    const client = new AbortController();
    left!.send({}, client.signal);
    const reading = read!.send({}, never).text();
    dropped!.drop();
    await reading;
    expect(answerStats().used).toBeGreaterThan(MB);
    // Its real size by now, not what making it may have taken.
    expect(answerStats().used).toBeLessThan(2 * MB);
    client.abort();
    expect(answerStats()).toEqual(free);
  });

  it("cuts off a client that stops reading", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const body = await makeAnswer("k5", "one", one(MB), later(), async () => [big("a")]);
    const reader = body!.send({}, never).body!.getReader();
    await reader.read();
    await vi.advanceTimersByTimeAsync(14_000);
    await reader.read();
    await vi.advanceTimersByTimeAsync(14_000);
    expect(answerStats().bodies).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    // Next takes this name for a client that left, and does not report it.
    await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
    expect(answerStats()).toEqual(free);
  });

  it("cuts off one that reads too slowly over all", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const body = await makeAnswer("k6", "one", one(MB), later(), async () => [big("a")]);
    const reader = body!.send({}, never).body!.getReader();
    let pieces = 0;
    const trickle = async () => {
      for (;;) {
        await reader.read();
        pieces += 1;
        await vi.advanceTimersByTimeAsync(10_000);
      }
    };
    await expect(trickle()).rejects.toMatchObject({ name: "AbortError" });
    expect(pieces).toBeLessThan(12);
    expect(answerStats()).toEqual(free);
  });

  it("has no answer when there is no room, and leaves small ones theirs", async () => {
    const taken = await Promise.all(
      ["a", "b"].map((account) =>
        makeAnswer(`k7 ${account}`, account, one(20 * MB), later(), async () => [
          { id: account, body: "x".repeat(64 * MB) },
        ])
      )
    );
    const read = vi.fn(async () => [big("c")]);
    expect(await makeAnswer("k8", "c", one(MB), Date.now(), read)).toBeNull();
    expect(read).not.toHaveBeenCalled();
    const small = await makeAnswer("k9", "c", one(10), Date.now(), async () => [{ id: "a" }]);
    expect(small!.count).toBe(1);
    for (const body of [...taken, small]) body!.drop();
    expect(answerStats()).toEqual(free);
  });

  it("ends an answer where its room does, by what the requests turn out to take", async () => {
    // Nothing but the body's size is known before the read, and headers are not in it.
    const ids = Array.from({ length: 100 }, (_, i) => `r${i}`);
    const read = vi.fn(async (some: string[]) =>
      some.map((id) => ({ id, headers: '"'.repeat(113 * 1024) }))
    );
    const asked = ids.map((id) => ({ id, size: 1 }));
    const bodies = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        makeAnswer(`k12 ${i}`, "one", asked, Date.now() + 200, read)
      )
    );
    // Six would be 130 MB in full. An account has 8, and the others their room.
    expect(answerStats().used).toBeLessThanOrEqual(8 * MB);
    const other = await makeAnswer("k13", "other", one(1), Date.now(), async () => [{ id: "a" }]);
    expect(other!.count).toBe(1);
    other!.drop();
    const [first, ...rest] = bodies.filter((body) => body !== null);
    expect(rest.length).toBeGreaterThan(0);
    for (const body of rest) body.drop();
    // Read a part at a time, not all hundred to give a few.
    for (const [some] of read.mock.calls) expect(some.length).toBeLessThanOrEqual(20);
    const given = (await first!.send({}, never).json()) as { id: string }[];
    expect(given.length).toBeGreaterThan(10);
    expect(given.map(({ id }) => id)).toEqual(ids.slice(0, first!.covered));
    expect(answerStats()).toEqual(free);
  });

  it("reads the rest at once when it fits, and counts those deleted since as answered", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `r${i}`);
    const read = vi.fn(async (some: string[]) =>
      some.filter((id) => id !== "r3" && id !== "r99").map((id) => ({ id }))
    );
    const asked = ids.map((id) => ({ id, size: 1 }));
    const body = await makeAnswer("k14", "one", asked, later(), read);
    expect(read).toHaveBeenCalledTimes(2);
    expect(body).toMatchObject({ count: 98, covered: 100 });
    body!.drop();

    // One that does not fit leaves the rest, deleted ones before it behind it.
    const heavy = vi.fn(async (some: string[]) =>
      some.filter((id) => id !== "r1").map((id) => ({ id, headers: "x".repeat(MB) }))
    );
    const cut = await makeAnswer("k15", "one", asked.slice(0, 5), later(), heavy);
    expect(cut).toMatchObject({ count: 1, covered: 2 });
    cut!.drop();
    expect(answerStats()).toEqual(free);
  });

  it("does not wait for the share of another account", async () => {
    const read = async () => [{ id: "a" }];
    const full = await makeAnswer("k16", "slow", one(10), later(), async () => [
      { id: "a", body: "x".repeat(8 * MB) },
    ]);
    const until = Date.now() + 300;
    const slow = makeAnswer("k17", "slow", one(10), until, read);
    const mate = await makeAnswer("k17", "mate", one(10), until, read);
    expect(Date.now()).toBeLessThan(until);
    expect(mate!.count).toBe(1);
    // The slow one's own call still waits for its room.
    expect(await slow).toBeNull();
    for (const body of [full, mate]) body!.drop();
    expect(answerStats()).toEqual(free);
  });

  it("gives its room back when the read fails", async () => {
    const failing = () => makeAnswer("k10", "a", one(MB), later(), () => failed());
    const failed = async () => {
      throw new Error("database away");
    };
    await expect(Promise.all([failing(), failing()])).rejects.toThrow("database away");
    await expect(failing()).rejects.toThrow("database away");
    expect(answerStats()).toEqual(free);
  });

  it("is made anew a second later, when a verdict may have come", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const read = vi.fn(async () => [{ id: "a" }]);
    const ask = () => makeAnswer("k11", "one", one(10), later(), read);
    const first = await ask();
    const second = await ask();
    expect(read).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 1_500);
    const third = await ask();
    expect(read).toHaveBeenCalledTimes(2);
    for (const body of [first, second, third]) body!.drop();
    expect(answerStats()).toEqual(free);
  });
});
