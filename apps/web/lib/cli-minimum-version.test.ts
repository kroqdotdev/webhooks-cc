import { describe, expect, it } from "vitest";
import { CLI_VERSION } from "./changelog";
import { CLI_MINIMUM_VERSION } from "./cli-minimum-version";

function parts(version: string): number[] {
  return version.split(".").map(Number);
}

describe("CLI_MINIMUM_VERSION", () => {
  it("is a plain version", () => {
    expect(CLI_MINIMUM_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("is never above the latest CLI release", () => {
    const [a, b] = [parts(CLI_MINIMUM_VERSION), parts(CLI_VERSION)];
    const cmp = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    expect(cmp).toBeLessThanOrEqual(0);
  });
});
