import { beforeEach, describe, expect, it, vi } from "vitest";

const reportError = vi.fn();
vi.mock("@/lib/observability", () => ({
  reportError: (...args: unknown[]) => reportError(...args),
  describe: (value: { message?: string }) => value?.message ?? String(value),
}));

const { createFailureStreak, reportLoopFailure } = await import("./failure-streak");
const { withStatus } = await import("./transient-errors");

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const passing = () => withStatus({ message: "upstream connect error" }, 503);

describe("createFailureStreak", () => {
  it("takes a lone failure as passing", () => {
    expect(createFailureStreak().failed(0)).toBe(false);
  });

  it("reports failures that keep coming for a minute", () => {
    const streak = createFailureStreak();
    expect(streak.failed(0)).toBe(false);
    expect(streak.failed(30 * SECOND)).toBe(false);
    expect(streak.failed(MINUTE)).toBe(true);
    expect(streak.failed(MINUTE + SECOND)).toBe(true);
  });

  it("keeps a blip that fails every tick of a busy loop passing", () => {
    const streak = createFailureStreak();
    for (let t = 0; t < 10 * SECOND; t += 200) expect(streak.failed(t)).toBe(false);
    expect(streak.failed(MINUTE)).toBe(true);
  });

  it("takes two failures as passing however far apart", () => {
    const streak = createFailureStreak();
    expect(streak.failed(0)).toBe(false);
    expect(streak.failed(10 * MINUTE)).toBe(false);
  });

  it("starts again after a success or a quiet spell", () => {
    const streak = createFailureStreak();
    streak.failed(0);
    streak.failed(5 * MINUTE);
    streak.succeeded();
    expect(streak.failed(6 * MINUTE)).toBe(false);
    expect(streak.failed(7 * MINUTE)).toBe(false);
    expect(streak.failed(7 * MINUTE + 15 * MINUTE + 1)).toBe(false);
  });

  it("keeps failures ten minutes apart, as the email pollers tick, in one streak", () => {
    const streak = createFailureStreak();
    expect(streak.failed(0)).toBe(false);
    expect(streak.failed(10 * MINUTE)).toBe(false);
    expect(streak.failed(20 * MINUTE)).toBe(true);
  });
});

describe("createFailureStreak spread", () => {
  it("reports failures in five separate minutes within 15 minutes, whatever succeeded between", () => {
    const streak = createFailureStreak();
    for (let i = 0; i < 4; i++) {
      expect(streak.failed(i * 2 * MINUTE)).toBe(false);
      streak.succeeded();
    }
    expect(streak.failed(8 * MINUTE)).toBe(true);
  });

  it("forgets minutes older than 15 minutes", () => {
    const streak = createFailureStreak();
    for (let i = 0; i < 4; i++) {
      streak.failed(i * 4 * MINUTE);
      streak.succeeded();
    }
    expect(streak.failed(16 * MINUTE + SECOND)).toBe(false);
  });
});

describe("reportLoopFailure", () => {
  beforeEach(() => {
    reportError.mockReset();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("logs a passing failure as a warning", () => {
    reportLoopFailure("[x] claim failed", passing(), createFailureStreak(), 0);
    expect(reportError).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(
      "[x] claim failed (passing, trying again): upstream connect error"
    );
  });

  it("reports passing failures once they keep coming", () => {
    const streak = createFailureStreak();
    reportLoopFailure("[x] claim failed", passing(), streak, 0);
    reportLoopFailure("[x] claim failed", passing(), streak, 30 * SECOND);
    expect(reportError).not.toHaveBeenCalled();
    reportLoopFailure("[x] claim failed", passing(), streak, MINUTE);
    expect(reportError).toHaveBeenCalledTimes(1);
  });

  it("reports a lasting failure at once", () => {
    const error = { code: "42883", message: "function does not exist" };
    reportLoopFailure("[x] claim failed", error, createFailureStreak(), 0);
    expect(reportError).toHaveBeenCalledWith("[x] claim failed", error);
  });
});
