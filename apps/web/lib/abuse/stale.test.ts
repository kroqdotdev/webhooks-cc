import { describe, expect, it } from "vitest";
import { buildStaleDigest, type StaleReport } from "./stale";

const now = new Date("2026-12-02T08:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();

describe("buildStaleDigest", () => {
  it("is null without reports", () => {
    expect(buildStaleDigest([], now, "https://webhooks.cc")).toBeNull();
  });

  it("lists reports oldest first with their age, links and no contents", () => {
    const reports: StaleReport[] = [
      { id: "b", target: "preview", kind: "phishing", created_at: daysAgo(8), evidence: false },
      { id: "a", target: "endpoint", kind: "csam", created_at: daysAgo(40), evidence: true },
    ];
    const digest = buildStaleDigest(reports, now, "https://webhooks.cc")!;
    expect(digest.subject).toBe("2 reports have waited more than 7 days");
    const lines = digest.text.split("\n").filter((line) => line.startsWith("- "));
    expect(lines).toEqual([
      "- endpoint, URGENT, may be child sexual abuse: open 40 days, keeps evidence, so it waits for a decision: https://webhooks.cc/ops/reports?report=a",
      "- preview, open 8 days, closes in 82: https://webhooks.cc/ops/sharing",
    ]);
  });

  it("counts what it does not list", () => {
    const reports: StaleReport[] = Array.from({ length: 32 }, (_, i) => ({
      id: String(i),
      target: "endpoint" as const,
      kind: "spam" as const,
      created_at: daysAgo(10),
      evidence: false,
    }));
    const digest = buildStaleDigest(reports.slice(0, 30), now, "https://webhooks.cc", 32)!;
    expect(digest.subject).toBe("32 reports have waited more than 7 days");
    expect(digest.text).toContain("...and 2 more.");
    expect(digest.text.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(30);
  });
});
