import { describe, expect, test, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));

import { CompGrantError, parseGrant } from "./comp-grants";

const NOW = Date.parse("2026-12-04T10:00:00Z");
const day = 86_400_000;

describe("parseGrant", () => {
  test("takes blocks of requests or pages with a reason", () => {
    expect(
      parseGrant({ kind: "requests", units: 2, reason: "  outage  " }, "account", NOW)
    ).toEqual({ kind: "requests", units: 2, reason: "outage" });
    expect(parseGrant({ kind: "pages", units: 1000, reason: "trial" }, "team", NOW)).toMatchObject({
      kind: "pages",
      units: 1000,
    });
  });

  test.each([
    [{ kind: "requests", units: 0, reason: "outage" }, "1 to 1000 blocks"],
    [{ kind: "requests", units: 1.5, reason: "outage" }, "1 to 1000 blocks"],
    [{ kind: "requests", units: 1001, reason: "outage" }, "1 to 1000 blocks"],
    [{ kind: "requests", units: 1, reason: "no" }, "3 to 1,000 characters"],
    [{ kind: "requests", units: 1, reason: "x".repeat(1001) }, "3 to 1,000 characters"],
    // Two characters to Postgres, four UTF-16 units to JavaScript.
    [{ kind: "requests", units: 1, reason: "\u{1F600}\u{1F600}" }, "3 to 1,000 characters"],
    [{ kind: "gift", reason: "outage" }, "Unknown grant"],
  ])("refuses %o", (body, message) => {
    expect(() => parseGrant(body, "account", NOW)).toThrow(CompGrantError);
    expect(() => parseGrant(body, "account", NOW)).toThrow(message);
  });

  test("counts a reason in characters as Postgres does, not UTF-16 units", () => {
    const reason = "\u{1F600}".repeat(1000);
    expect(parseGrant({ kind: "requests", units: 1, reason }, "account", NOW)).toMatchObject({
      reason,
    });
  });

  test("a plan for an account: Pro or Business, from an hour to three years ahead", () => {
    const until = new Date(NOW + 30 * day).toISOString();
    expect(
      parseGrant({ kind: "plan", plan: "business", until, reason: "partner" }, "account", NOW)
    ).toEqual({ kind: "plan", plan: "business", until, reason: "partner" });
    for (const plan of ["team", "free", "enterprise"]) {
      expect(() =>
        parseGrant({ kind: "plan", plan, until, reason: "partner" }, "account", NOW)
      ).toThrow("Pick Pro or Business.");
    }
    expect(() =>
      parseGrant(
        {
          kind: "plan",
          plan: "pro",
          until: new Date(NOW + 30 * 60_000).toISOString(),
          reason: "soon",
        },
        "account",
        NOW
      )
    ).toThrow("at least an hour");
    expect(() =>
      parseGrant(
        {
          kind: "plan",
          plan: "pro",
          until: new Date(NOW + 1100 * day).toISOString(),
          reason: "long",
        },
        "account",
        NOW
      )
    ).toThrow("three years");
    expect(() =>
      parseGrant({ kind: "plan", plan: "pro", until: "tomorrow", reason: "bad" }, "account", NOW)
    ).toThrow("at least an hour");
  });

  test("a plan for a team needs a team plan and seats", () => {
    const until = new Date(NOW + 30 * day).toISOString();
    expect(
      parseGrant(
        { kind: "plan", plan: "team_business", seats: 4, until, reason: "pilot" },
        "team",
        NOW
      )
    ).toEqual({ kind: "plan", plan: "team_business", seats: 4, until, reason: "pilot" });
    expect(() =>
      parseGrant({ kind: "plan", plan: "business", seats: 4, until, reason: "pilot" }, "team", NOW)
    ).toThrow("Pick Teams or Team Business.");
    for (const seats of [0, 2.5, 1001, "4", undefined]) {
      expect(() =>
        parseGrant({ kind: "plan", plan: "team", seats, until, reason: "pilot" }, "team", NOW)
      ).toThrow("1 to 1,000 seats");
    }
  });
});
