import { describe, it, expect } from "vitest";
import { parseDuration } from "../utils";

describe("parseDuration", () => {
  it.each([
    [500, 500],
    ["500", 500],
    ["0", 0],
    ["500ms", 500],
    ["0ms", 0],
    ["1.5s", 1_500],
    ["30s", 30_000],
    [" 30s ", 30_000],
    ["5m", 300_000],
    ["0.5h", 1_800_000],
    ["2h", 7_200_000],
    ["7d", 604_800_000],
  ])("reads %j as %i ms", (input, ms) => {
    expect(parseDuration(input)).toBe(ms);
  });

  it.each([-100, Infinity, NaN])("refuses the number %s", (input) => {
    expect(() => parseDuration(input)).toThrow("must be a finite non-negative number");
  });

  it.each(["abc", "-5s", "", "5x"])("refuses the string %j", (input) => {
    expect(() => parseDuration(input)).toThrow(`Invalid duration: "${input}"`);
  });

  it("refuses a string that would be Infinity, so no wait runs forever", () => {
    for (const input of [
      "9".repeat(400),
      "1e400",
      `${"9".repeat(400)}ms`,
      `${"9".repeat(400)}s`,
      `1${"0".repeat(306)}d`,
    ]) {
      expect(() => parseDuration(input), input.slice(0, 12)).toThrow("Invalid duration");
    }
    // The largest values that stay finite are still taken.
    expect(parseDuration(`1${"0".repeat(300)}`)).toBe(1e300);
    expect(parseDuration(`1${"0".repeat(300)}d`)).toBe(1e300 * 86_400_000);
  });
});
