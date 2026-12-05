import { describe, expect, it } from "vitest";
import { formatNetwork } from "./cidr";
import { parseBlockInput, parseEnd } from "./ops";

const NOW = Date.parse("2026-12-04T12:00:00Z");

describe("parseEnd", () => {
  it("takes none, or a future time within two years", () => {
    expect(parseEnd(null, NOW)).toBeNull();
    expect(parseEnd(undefined, NOW)).toBeNull();
    expect(parseEnd("2026-12-05T12:00:00Z", NOW)).toBe("2026-12-05T12:00:00.000Z");
    expect(parseEnd("2026-12-04T11:00:00Z", NOW)).toEqual({
      problem: "The end must be in the future.",
    });
    expect(parseEnd("2029-12-04T12:00:00Z", NOW)).toHaveProperty("problem");
    expect(parseEnd("soon", NOW)).toHaveProperty("problem");
    expect(parseEnd(42, NOW)).toHaveProperty("problem");
  });
});

describe("parseBlockInput", () => {
  it("normalizes the range and defaults to every surface but sign-ups", () => {
    const input = parseBlockInput({ network: " 192.0.2.77/24 " }, NOW);
    if ("problem" in input) throw new Error(input.problem);
    expect(formatNetwork(input.network)).toBe("192.0.2.0/24");
    expect(input.surfaces).toHaveLength(5);
    expect(input.surfaces).not.toContain("signups");
    expect(input.expiresAt).toBeNull();
  });

  it("keeps the chosen surfaces once each", () => {
    const input = parseBlockInput(
      { network: "2001:db8::/48", surfaces: ["reports", "reports", "guest_captures"] },
      NOW
    );
    if ("problem" in input) throw new Error(input.problem);
    expect(input.surfaces).toEqual(["reports", "guest_captures"]);
  });

  it("takes sign-ups when chosen", () => {
    const input = parseBlockInput({ network: "192.0.2.1", surfaces: ["signups"] }, NOW);
    if ("problem" in input) throw new Error(input.problem);
    expect(input.surfaces).toEqual(["signups"]);
  });

  it("says what is wrong", () => {
    expect(parseBlockInput({}, NOW)).toEqual({ problem: "Give an address or a range." });
    expect(parseBlockInput({ network: "10.0.0.0/4" }, NOW)).toHaveProperty("problem");
    expect(parseBlockInput({ network: "nope" }, NOW)).toHaveProperty("problem");
    expect(parseBlockInput({ network: "192.0.2.1", surfaces: [] }, NOW)).toEqual({
      problem: "Choose what the block refuses.",
    });
    expect(parseBlockInput({ network: "192.0.2.1", surfaces: ["logins"] }, NOW)).toHaveProperty(
      "problem"
    );
    expect(
      parseBlockInput({ network: "192.0.2.1", expiresAt: "2020-01-01T00:00:00Z" }, NOW)
    ).toHaveProperty("problem");
  });
});
