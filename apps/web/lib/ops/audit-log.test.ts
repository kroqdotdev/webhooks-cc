import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  actionLabel,
  decodeCursor,
  encodeCursor,
  knownActions,
  validateFilters,
} from "./audit-log";

describe("audit log cursors", () => {
  it("round-trip the database's own timestamp and id", () => {
    const at = "2026-12-04 09:01:02.123456+00";
    expect(decodeCursor(encodeCursor(at, 42))).toEqual({ occurredAt: at, id: 42 });
    const iso = "2026-12-04T09:01:02.123Z";
    expect(decodeCursor(encodeCursor(iso, 7))).toEqual({ occurredAt: iso, id: 7 });
  });
  it("refuses anything else", () => {
    expect(decodeCursor("not a cursor")).toBeNull();
    expect(decodeCursor(Buffer.from("2026-12-04|x").toString("base64url"))).toBeNull();
    expect(decodeCursor(Buffer.from("x),id.gt.0|1").toString("base64url"))).toBeNull();
  });
});

describe("validateFilters", () => {
  it("accepts empty and well-formed filters", () => {
    expect(validateFilters({})).toBeNull();
    expect(
      validateFilters({
        staff: "6f1c1a52-5f43-4d0c-9a4b-1f2e3d4c5b6a",
        action: "ops.exception_handled",
        account: "someone@example.com",
        from: "2026-12-01",
        to: "2026-12-04",
        cursor: encodeCursor("2026-12-04T09:00:00Z", 3),
      })
    ).toBeNull();
  });
  it("names the first bad filter", () => {
    expect(validateFilters({ staff: "nobody" })).toBe("Choose a staff member from the list.");
    expect(validateFilters({ action: "billing.plan_adopted" })).toBe("Unknown action.");
    expect(validateFilters({ from: "Dec 1" })).toBe("From must be a date.");
    expect(validateFilters({ to: "2026-13-01" })).toBe("To must be a date.");
    expect(validateFilters({ from: "2026-02-30" })).toBe("From must be a date.");
    expect(validateFilters({ to: "2028-02-29" })).toBeNull();
    expect(validateFilters({ from: "2026-12-05", to: "2026-12-04" })).toBe("From is after To.");
    expect(validateFilters({ cursor: "garbage" })).toBe("That page link is no longer valid.");
    expect(validateFilters({ account: "a".repeat(321) })).toBe("Account is too long.");
  });
});

describe("actionLabel", () => {
  it("reads known actions and makes words of the rest", () => {
    expect(actionLabel("ops.exception_handled")).toBe("Marked a billing exception handled");
    expect(actionLabel("ops.something_new")).toBe("Something new");
    expect(actionLabel("ops.api_tokens_expired")).toBe("API tokens expired");
  });
  it("offers every known action, labelled and sorted", () => {
    const actions = knownActions();
    expect(actions.length).toBeGreaterThan(10);
    expect(actions.every((a) => a.action.startsWith("ops."))).toBe(true);
    const labels = actions.map((a) => a.label);
    expect(labels).toEqual([...labels].sort((a, b) => a.localeCompare(b)));
  });
});

describe("labels", () => {
  it("name every ops action the audit helper accepts", () => {
    const source = readFileSync(new URL("../audit.ts", import.meta.url), "utf8");
    const actions = [...source.matchAll(/"(ops\.[a-z_]+)"/g)].map((match) => match[1]);
    expect(actions.length).toBeGreaterThan(0);
    const known = new Set(knownActions().map((entry) => entry.action));
    expect(actions.filter((action) => !known.has(action))).toEqual([]);
  });
});
