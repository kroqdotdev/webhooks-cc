import { describe, expect, it } from "vitest";
import { compileRegex, findMs, regexFind, regexTest, testMs } from "./regex";
import { runOnThread } from "./thread";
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
    const file = {
      kind: "file" as const,
      index: 0,
      filename: "a.csv",
      maxRows: 1,
      maxText: 10,
      lineItems: { from: "attachment" as const },
      storeWith: 5,
    };
    await expect(runOnThread({ ...file, json: Buffer.from("{") }, 1)).rejects.toThrow(/JSON/);
    const parsed = {
      format: "csv",
      pages: 1,
      truncated: false,
      sheets: [{ name: null, rows: [["SKU"], ["A-1"]], rowCount: 2, truncated: false }],
      text: null,
      pageTexts: null,
      error: null,
    };
    const read = await runOnThread({ ...file, json: Buffer.from(JSON.stringify(parsed)) }, 1);
    expect(read.hasRows).toBe(true);
    expect(read.lineItems).toEqual({ rows: [{ SKU: "A-1" }], columns: ["SKU"], cut: false });
    expect(read.attachment.sheets).toEqual([
      { name: null, rows: [["SKU"]], rowCount: 2, truncated: true },
    ]);
    expect(JSON.parse(Buffer.from(read.stored!).toString())).toEqual({ ...parsed, maxPages: 5 });
  });
});
