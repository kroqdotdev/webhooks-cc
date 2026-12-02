import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { POLICY_NOTICE, policyNoticeActive } from "./policy-notice";

describe("policyNoticeActive", () => {
  it("shows the notice until the end of 2026", () => {
    expect(policyNoticeActive(Date.parse("2026-12-02T12:00:00Z"))).toBe(true);
    expect(policyNoticeActive(Date.parse("2026-12-31T23:59:59Z"))).toBe(true);
  });

  it("hides it from 1 January 2027", () => {
    expect(policyNoticeActive(POLICY_NOTICE.until)).toBe(false);
    expect(policyNoticeActive(Date.parse("2027-03-01T00:00:00Z"))).toBe(false);
  });

  it("links to a section the privacy policy still has", () => {
    const [path, anchor] = POLICY_NOTICE.href.split("#");
    expect(path).toBe("/privacy");
    const page = readFileSync(join(__dirname, "../app/privacy/page.tsx"), "utf8");
    expect(page).toContain(`id="${anchor}"`);
  });
});
