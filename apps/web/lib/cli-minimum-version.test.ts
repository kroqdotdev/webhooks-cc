import { describe, expect, it } from "vitest";
import { compareVersions } from "../scripts/release.mjs";
import { CLI_VERSION } from "./changelog";
import { CLI_MINIMUM_VERSION } from "./cli-minimum-version";

describe("CLI_MINIMUM_VERSION", () => {
  it("is a plain version", () => {
    expect(CLI_MINIMUM_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("is never above the latest CLI release", () => {
    expect(compareVersions(CLI_MINIMUM_VERSION, CLI_VERSION)).toBeLessThanOrEqual(0);
  });
});
