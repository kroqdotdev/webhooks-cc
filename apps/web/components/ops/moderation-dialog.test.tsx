import { describe, expect, it } from "vitest";
import { endLabel, untilOf, type DialogValues } from "./moderation-dialog";
import { timeLeft } from "./moderation";

const base: DialogValues = {
  category: "spam",
  reason: "",
  until: "7d",
  customUntil: "",
  email: true,
  keepEvidence: false,
  deleteAccount: false,
  confirmEmail: "",
};

describe("untilOf", () => {
  const now = Date.parse("2026-12-04T12:00:00Z");

  it("counts presets from now", () => {
    expect(untilOf({ ...base, until: "24h" }, now)!.toISOString()).toBe("2026-12-05T12:00:00.000Z");
    expect(untilOf({ ...base, until: "7d" }, now)!.toISOString()).toBe("2026-12-11T12:00:00.000Z");
    expect(untilOf({ ...base, until: "30d" }, now)!.toISOString()).toBe("2027-01-03T12:00:00.000Z");
  });

  it("reads a custom date, and nothing for until lifted or an empty date", () => {
    expect(untilOf({ ...base, until: "custom", customUntil: "2026-12-24T09:30" }, now)).toEqual(
      new Date("2026-12-24T09:30")
    );
    expect(untilOf({ ...base, until: "custom" }, now)).toBeNull();
    expect(untilOf({ ...base, until: "none" }, now)).toBeNull();
  });
});

describe("labels", () => {
  it("name an end in local time with UTC beside it", () => {
    expect(endLabel(new Date("2026-12-10T08:30:00Z"))).toMatch(/\(08:30 UTC\)$/);
  });

  it("say how long is left", () => {
    const now = Date.parse("2026-12-04T12:00:00Z");
    expect(timeLeft("2026-12-04T12:20:00Z", now)).toBe("20 minutes left");
    expect(timeLeft("2026-12-04T17:00:00Z", now)).toBe("5 hours left");
    expect(timeLeft("2026-12-11T12:00:00Z", now)).toBe("7 days left");
    expect(timeLeft("2026-12-04T11:00:00Z", now)).toBe("ending now");
  });
});
