import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  advance,
  decodeWaitCursor,
  encodeWaitCursor,
  fromMicros,
  idPrefix,
  startCursor,
  toMicros,
  type Arrival,
  type WaitCursor,
} from "./cursor";

const T0 = Date.parse("2026-12-01T00:00:00Z") * 1000;
const arrival = (at: number): Arrival => ({ id: randomUUID(), at, size: 1, sizeWithoutBody: 0 });

const order = (a: Arrival, b: Arrival) => a.at - b.at || (a.id < b.id ? -1 : 1);
const inOrder = (arrivals: Arrival[]) => [...arrivals].sort(order);
/** What a look lists, as the database does. */
const covered = (
  rows: Arrival[],
  { from, after }: Pick<WaitCursor, "from" | "after">,
  limit: number
) => rows.filter((a) => a.at > from || (a.at === from && a.id > (after ?? ""))).slice(0, limit);

describe("timestamps", () => {
  it("keeps the microseconds Postgres stores", () => {
    for (const [text, micros] of [
      ["2026-12-01T00:00:00+00:00", T0],
      ["2026-12-01T00:00:00.1+00:00", T0 + 100_000],
      ["2026-12-01T00:00:00.123456+00:00", T0 + 123_456],
      ["2026-12-01T00:00:00.000007Z", T0 + 7],
    ] as const) {
      expect(toMicros(text)).toBe(micros);
      expect(toMicros(fromMicros(micros))).toBe(micros);
    }
    expect(fromMicros(T0 + 7)).toBe("2026-12-01T00:00:00.000007Z");
  });
});

describe("the cursor", () => {
  it("survives the trip through a header and an address", () => {
    const given = [arrival(T0), arrival(T0 + 5)];
    const cursor = { ...startCursor(T0 / 1000), answeredAt: 1_796_000_000_000, gapMs: 200 };
    const next = { ...cursor, ...advance(cursor, given, given, false) };
    const text = encodeWaitCursor(next);
    expect(text).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(decodeWaitCursor(text)).toEqual(next);
    expect(decodeWaitCursor(encodeWaitCursor(cursor))).toEqual(cursor);
  });

  it("reads anything else as no cursor", () => {
    for (const value of [
      null,
      "",
      "2.a.b.1.",
      "1.zzzzzzzzzzz..1.0.",
      "1.a.b",
      "%00",
      "1.a..b.1.!",
    ]) {
      expect(decodeWaitCursor(value)).toBeNull();
    }
  });

  it("takes a since beyond any date", () => {
    expect(() => fromMicros(startCursor(1e18).from)).not.toThrow();
  });

  it("starts 30 seconds behind the newest capture given", () => {
    const old = arrival(T0);
    const recent = arrival(T0 + 60_000_000);
    const next = advance(startCursor(0), [old, recent], [old, recent], false);
    expect(next.from).toBe(T0 + 30_000_000);
    expect(next.seen).toEqual(new Set([idPrefix(recent.id)]));
  });

  it("never moves past a capture still to be given", () => {
    const late = arrival(T0);
    const newer = arrival(T0 + 60_000_000);
    const next = advance(startCursor(0), [late, newer], [newer], false);
    expect(next.from).toBe(T0);
    expect(next.seen.has(idPrefix(late.id))).toBe(false);
  });

  it("stays under 4 KB in a flood, moving its start up between two times", () => {
    // Four captures share every microsecond.
    const flood = inOrder(Array.from({ length: 1000 }, (_, i) => arrival(T0 + Math.floor(i / 4))));
    const cursor = startCursor(T0 / 1000);
    const next = { ...cursor, ...advance(cursor, flood, flood, false) };
    expect(encodeWaitCursor(next).length).toBeLessThan(4096);
    // Every capture from the new start on is known, so none comes twice.
    const from = covered(flood, next, 1000);
    expect(from).toHaveLength(480);
    expect(from.every((a) => next.seen.has(idPrefix(a.id)))).toBe(true);
  });

  /** Follows the cursor as a held list does, new captures committing as it goes. */
  function follow(captures: { arrival: Arrival; commit: number }[], startMs: number, page = 100) {
    const all = [...captures].sort((a, b) => order(a.arrival, b.arrival));
    const given = new Map<string, number>();
    let cursor = startCursor(startMs);
    let longest = 0;
    let idle = 0;
    for (let now = startMs; idle < 700; now += 100) {
      idle += 1;
      const there = all.filter(({ commit }) => commit <= now).map(({ arrival: a }) => a);
      const limit = cursor.seen.size + page;
      const listed = covered(there, cursor, limit);
      const batch = listed.filter((a) => !cursor.seen.has(idPrefix(a.id))).slice(0, page);
      if (batch.length === 0) continue;
      idle = 0;
      for (const { id } of batch) given.set(id, (given.get(id) ?? 0) + 1);
      const next = { ...cursor, ...advance(cursor, listed, batch, listed.length >= limit) };
      const text = encodeWaitCursor(next);
      longest = Math.max(longest, text.length);
      cursor = decodeWaitCursor(text)!;
    }
    const times = [...given.values()];
    return { missed: all.length - times.length, twice: times.filter((n) => n > 1).length, longest };
  }

  it.each([
    ["a burst larger than a look", { count: 1500, overMs: 5_000, lateMs: 0, tie: 1 }],
    ["2,000 with one time", { count: 2000, overMs: 1, lateMs: 0, tie: 1_000_000 }],
    ["1,200 a second, up to 0.2 s late", { count: 3600, overMs: 3_000, lateMs: 200, tie: 1 }],
    ["commits up to 25 s late", { count: 300, overMs: 60_000, lateMs: 25_000, tie: 1 }],
    ["50 a second, up to 2 s late", { count: 1500, overMs: 30_000, lateMs: 2_000, tie: 1_000 }],
  ])("gives each capture once: %s", (_name, { count, overMs, lateMs, tie }) => {
    const captures = Array.from({ length: count }, (_, i) => {
      const at = T0 + Math.floor((i / count) * overMs * 1000);
      return {
        arrival: arrival(at - (at % tie)),
        commit: at / 1000 + ((i * 7919) % 1000) * (lateMs / 1000),
      };
    });
    const result = follow(captures, T0 / 1000);
    expect(result).toMatchObject({ missed: 0, twice: 0 });
    expect(result.longest).toBeLessThan(4096);
  });

  it("remembers what it gave beyond where a look ends", () => {
    const old = inOrder(Array.from({ length: 200 }, (_, i) => arrival(T0 + i)));
    const recent = arrival(T0 + 1_000_000);
    const cursor = { ...startCursor(T0 / 1000), seen: new Set([idPrefix(recent.id)]) };
    const next = advance(cursor, old.slice(0, 101), old.slice(0, 100), true);
    expect(next.seen.has(idPrefix(recent.id))).toBe(true);
  });
});
