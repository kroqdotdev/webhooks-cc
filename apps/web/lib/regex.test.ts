import { describe, expect, it } from "vitest";
import { compileRegex, findMs, regexFind, regexTest, testMs } from "./regex";
import { JobError, runOnThread } from "./thread";
import { runJob } from "./thread-jobs";

const long = `${"Lorem ipsum. ".repeat(20_000)}Order: B-1001 for Acme`;

describe("regex searches", () => {
  it("answer the same for a short text and for one long enough for the thread", async () => {
    const cases: [string, string | null][] = [
      ["Order: (\\S+)", "B-1001"],
      ["Order: \\S+", "Order: B-1001"],
      ["(?:Order: (X-\\d+))?Acme$", null],
      ["Invoice (\\d+)", null],
    ];
    for (const [pattern, expected] of cases) {
      const regex = compileRegex(pattern)!;
      for (const text of [long, long.slice(-40)]) {
        expect(await regexFind(regex, text), pattern).toBe(expected);
        expect(await regexTest(regex, text), pattern).toBe(!pattern.startsWith("Invoice"));
      }
    }
  });

  it("take longer the more groups they read", () => {
    const [none, many] = ["(?:[a-z]?){60}", "([a-z]?)".repeat(60)].map((it) => compileRegex(it)!);
    expect(findMs(none!, long)).toBe(testMs(none!, long));
    expect(findMs(many!, long)).toBeCloseTo(7 * testMs(many!, long));
  });

  it("do not compile what RE2 cannot", () => {
    expect(compileRegex("(")).toBeNull();
    expect(compileRegex("(")).toBeNull();
  });
});

describe("runOnThread", () => {
  it("does what the job does here, many at a time", async () => {
    const jobs = Array.from({ length: 20 }, (_, i) => ({
      kind: "rows" as const,
      pattern: "(?P<name>[a-z]+)=(?P<value>\\d*)",
      text: "a=1 b= c=3 ".repeat(i),
      start: null,
      end: null,
      maxRows: 10,
      maxFinds: 40,
      budgetMs: 2000,
    }));
    expect(await Promise.all(jobs.map((job) => runOnThread(job, 1)))).toEqual(jobs.map(runJob));
  });

  it("passes on a job's own failure and goes on", async () => {
    const bad = { kind: "find" as const, pattern: "(", text: "a" };
    await expect(runOnThread(bad, 1)).rejects.toBeInstanceOf(JobError);
    expect(await runOnThread({ ...bad, pattern: "a" }, 1)).toBe("a");
  });
});
