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
} from "./cursor";

const T0 = Date.parse("2026-12-01T00:00:00Z") * 1000;
const arrival = (at: number): Arrival => ({ id: randomUUID(), at });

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
    const next = { ...cursor, ...advance(cursor, given, given) };
    const text = encodeWaitCursor(next);
    expect(text).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(decodeWaitCursor(text)).toEqual(next);
    expect(decodeWaitCursor(encodeWaitCursor(cursor))).toEqual(cursor);
  });

  it("reads anything else as no cursor", () => {
    for (const value of [null, "", "2.a.b.1.", "1.zzzzzzzzzzz.1.0.", "1.a.b", "%00", "1.a.b.1.!"]) {
      expect(decodeWaitCursor(value)).toBeNull();
    }
  });

  it("takes a since beyond any date", () => {
    expect(() => fromMicros(startCursor(1e18).from)).not.toThrow();
  });

  it("starts 30 seconds behind the newest capture given", () => {
    const old = arrival(T0);
    const recent = arrival(T0 + 60_000_000);
    const next = advance(startCursor(0), [old, recent], [old, recent]);
    expect(next.from).toBe(T0 + 30_000_000);
    expect(next.seen).toEqual(new Set([idPrefix(recent.id)]));
  });

  it("never moves past a capture still to be given", () => {
    const late = arrival(T0);
    const newer = arrival(T0 + 60_000_000);
    const next = advance(startCursor(0), [late, newer], [newer]);
    expect(next.from).toBe(T0);
    expect(next.seen.has(idPrefix(late.id))).toBe(false);
  });

  it("stays under 4 KB in a flood, moving its start up between two times", () => {
    // Four captures share every microsecond.
    const flood = Array.from({ length: 1000 }, (_, i) => arrival(T0 + Math.floor(i / 4)));
    const cursor = startCursor(T0 / 1000);
    const next = { ...cursor, ...advance(cursor, flood, flood) };
    expect(encodeWaitCursor(next).length).toBeLessThan(4096);
    // Every capture from the new start on is known, so none comes twice.
    const from = flood.filter((a) => a.at >= next.from);
    expect(from.length).toBeGreaterThanOrEqual(480);
    expect(from.every((a) => next.seen.has(idPrefix(a.id)))).toBe(true);
  });
});
