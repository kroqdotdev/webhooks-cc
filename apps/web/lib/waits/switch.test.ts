import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdingSwitch, resetHoldingSwitch } from "./switch";

const db = vi.hoisted(() => ({ answer: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => ({
      select: () => ({
        eq: (_: string, name: string) => ({ maybeSingle: () => db.answer(table, name) }),
      }),
    }),
  }),
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  resetHoldingSwitch();
  db.answer.mockReset().mockResolvedValue({ data: { off: false }, error: null });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("holdingSwitch", () => {
  it("reads the row once for all who ask within a few seconds", async () => {
    expect(await Promise.all([holdingSwitch(), holdingSwitch()])).toEqual(["on", "on"]);
    expect(await holdingSwitch()).toBe("on");
    expect(db.answer).toHaveBeenCalledExactlyOnceWith("ops_switches", "held_waits");
    db.answer.mockResolvedValue({ data: { off: true }, error: null });
    vi.advanceTimersByTime(3_001);
    expect(await holdingSwitch()).toBe("off");
  });

  it("is on without a row, before the migration that adds it", async () => {
    db.answer.mockResolvedValue({ data: null, error: null });
    expect(await holdingSwitch()).toBe("on");
  });

  it("is unknown when it cannot be read, and asks again soon", async () => {
    db.answer.mockResolvedValueOnce({ data: null, error: { message: "away" } });
    expect(await holdingSwitch()).toBe("unknown");
    vi.advanceTimersByTime(3_001);
    db.answer.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await holdingSwitch()).toBe("unknown");
    vi.advanceTimersByTime(3_001);
    expect(await holdingSwitch()).toBe("on");
  });
});
