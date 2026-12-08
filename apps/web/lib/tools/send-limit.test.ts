import { describe, expect, it } from "vitest";
import {
  DEFAULT_SEND_RULES,
  describeWait,
  holdFor,
  recordSend,
  waitBeforeSend,
  type SendLimitState,
} from "./send-limit";

const empty: SendLimitState = { sent: [], heldUntil: 0 };

function sendMany(times: number[]): SendLimitState {
  return times.reduce((state, at) => recordSend(state, at), empty);
}

describe("waitBeforeSend", () => {
  it("lets a person testing send freely", () => {
    const state = sendMany([0, 5_000, 20_000, 40_000]);
    expect(waitBeforeSend(state, 50_000)).toBe(0);
  });

  it("holds a burst until the oldest send leaves the window", () => {
    const state = sendMany([0, 1_000, 2_000, 3_000, 4_000]);
    expect(waitBeforeSend(state, 5_000)).toBe(5_000);
    expect(waitBeforeSend(state, 10_000)).toBe(0);
  });

  it("caps a steady stream at the minute and quarter-hour rules", () => {
    const perMinute = sendMany(Array.from({ length: 10 }, (_, i) => i * 3_000));
    expect(waitBeforeSend(perMinute, 30_000)).toBe(30_000);

    const quarter = sendMany(Array.from({ length: 30 }, (_, i) => i * 25_000));
    const now = 30 * 25_000;
    expect(waitBeforeSend(quarter, now)).toBeGreaterThan(0);
    expect(waitBeforeSend(quarter, 15 * 60_000 + 1)).toBe(0);
  });

  it("honours a provider's hold and never shortens it", () => {
    let state = holdFor(empty, 1_000, 30_000);
    state = holdFor(state, 2_000, 5_000);
    expect(waitBeforeSend(state, 1_000)).toBe(30_000);
    expect(waitBeforeSend(state, 31_000)).toBe(0);
  });

  it("caps a provider's hold at a day", () => {
    const state = holdFor(empty, 0, 10 * 24 * 60 * 60_000);
    expect(waitBeforeSend(state, 0)).toBe(24 * 60 * 60_000);
  });
});

describe("recordSend", () => {
  it("forgets sends older than the longest window", () => {
    const longest = Math.max(...DEFAULT_SEND_RULES.map((rule) => rule.windowMs));
    const state = recordSend(recordSend(empty, 0), longest + 1);
    expect(state.sent).toEqual([longest + 1]);
  });
});

describe("describeWait", () => {
  it("says the wait in words", () => {
    expect(describeWait(1_000)).toBe("1 second");
    expect(describeWait(12_400)).toBe("13 seconds");
    expect(describeWait(5 * 60_000)).toBe("5 minutes");
    expect(describeWait(3 * 60 * 60_000)).toBe("3 hours");
  });
});
