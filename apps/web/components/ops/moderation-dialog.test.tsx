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
    expect(timeLeft("2026-12-04T12:01:00Z", now)).toBe("1 minute left");
    expect(timeLeft("2026-12-04T17:00:00Z", now)).toBe("5 hours left");
    expect(timeLeft("2026-12-11T12:00:00Z", now)).toBe("7 days left");
    expect(timeLeft("2026-12-04T11:00:00Z", now)).toBe("ending now");
  });
});

describe("statements held for child sexual abuse", () => {
  const noop = () => {};

  it("are not offered on an endpoint's dialogs while the hold stands", async () => {
    const { endpointSpecs } = await import("./moderation");
    const held = endpointSpecs({
      slug: "acme-test",
      hasOwner: true,
      token: null,
      childAbuseHeld: true,
      done: noop,
      fail: noop,
    });
    for (const spec of [held.turnOff, held.remove]) {
      expect(spec.email).toMatchObject({
        unavailable: expect.stringContaining("child sexual abuse"),
      });
    }
    const free = endpointSpecs({
      slug: "acme-test",
      hasOwner: true,
      token: null,
      childAbuseHeld: false,
      done: noop,
      fail: noop,
    });
    expect(free.turnOff.email).toMatchObject({ defaultOn: true });
    // Unknown (the read failed): offered, and the server still decides.
    const unknown = endpointSpecs({
      slug: "acme-test",
      hasOwner: true,
      token: null,
      childAbuseHeld: null,
      done: noop,
      fail: noop,
    });
    expect(unknown.remove.email).toMatchObject({ defaultOn: true });
  });

  it("are not offered on the account's suspend, timeout and ban dialogs", async () => {
    const { accountSpecs } = await import("./moderation");
    const specs = accountSpecs({
      userId: "00000000-0000-4000-8000-000000000000",
      email: "owner@example.com",
      token: null,
      childAbuseHeld: true,
      done: noop,
      fail: noop,
    });
    for (const spec of [specs.suspend, specs.timeout, specs.ban(null)]) {
      expect(spec.email).toMatchObject({
        unavailable: expect.stringContaining("child sexual abuse"),
      });
    }
  });
});
