import { describe, it, expect } from "vitest";
import { parseDuration } from "../utils";

describe("parseDuration", () => {
  describe("number input", () => {
    it("throws on negative numbers", () => {
      expect(() => parseDuration(-100)).toThrow("must be a finite non-negative number");
    });

    it("throws on Infinity", () => {
      expect(() => parseDuration(Infinity)).toThrow("must be a finite non-negative number");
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

  describe("invalid input", () => {
    it("throws on invalid string", () => {
      expect(() => parseDuration("abc")).toThrow('Invalid duration: "abc"');
    });

    it("throws on negative duration string", () => {
      expect(() => parseDuration("-5s")).toThrow('Invalid duration: "-5s"');
    });
  });
});
