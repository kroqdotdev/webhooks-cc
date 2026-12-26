import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { RE2JS } from "re2js";
import { describe, expect, it, vi } from "vitest";
import type { ConditionGroup, RuleSubject } from "@webhooks-cc/sdk";
import * as sdk from "@webhooks-cc/sdk";
import { validateResponseRules } from "./request-validation";
import {
  conditionProblems,
  conditionsHold,
  regexMatches,
  regexProblem,
  responsePatternChecks,
} from "./rules";

vi.mock("@webhooks-cc/sdk", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@webhooks-cc/sdk")>();
  return { ...sdk, evaluateCondition: vi.fn(sdk.evaluateCondition) };
});
vi.mock("@/lib/thread", () => ({
  runOnThread: () => Promise.reject(new Error("The work could not be done on a thread.")),
}));

const sentTo = (to: string[]) =>
  ({
    method: "POST",
    path: "/",
    headers: {},
    query: {},
    body: "",
    kind: "email",
    email: { to },
  }) as unknown as RuleSubject;

interface Vectors {
  requests: Record<string, Omit<RuleSubject, "kind">>;
  vectors: { name: string; request: string; group: ConditionGroup; expected: boolean }[];
}

const vectors = JSON.parse(
  readFileSync(resolve(__dirname, "../../../packages/sdk/conformance/rules.json"), "utf8")
) as Vectors;

describe("conditions with RE2", () => {
  it("agree with the shared vectors (the receiver runs them too)", async () => {
    expect(vectors.vectors.length).toBeGreaterThan(50);
    for (const vector of vectors.vectors) {
      const subject = { ...vectors.requests[vector.request], kind: "http" } as RuleSubject;
      expect(await conditionsHold(vector.group, subject), vector.name).toBe(vector.expected);
    }
  });

  it("runs patterns in linear time", async () => {
    // Catastrophic for a backtracking engine: (a+)+$ against a's followed by b.
    const started = performance.now();
    expect(await regexMatches("(a+)+$", `${"a".repeat(5000)}b`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("evaluates a condition once, however many recipients it searches", async () => {
    const to = Array.from({ length: 200 }, (_, i) => `person${i}@acme.example`);
    const holds = (value: string) =>
      conditionsHold(
        { conditions: [{ field: "email", name: "to", op: "matches", value }] },
        sentTo(to)
      );
    vi.mocked(sdk.evaluateCondition).mockClear();
    expect(await holds("*@billing.example")).toBe(false);
    expect(await holds("person199@*")).toBe(true);
    expect(sdk.evaluateCondition).toHaveBeenCalledTimes(2);
  });

  it("searches nothing after the text that matches", async () => {
    // Long enough for the thread, which fails here.
    const long = `${"a".repeat(200_000)}@acme.example`;
    const holds = (to: string[]) =>
      conditionsHold(
        { conditions: [{ field: "email", name: "to", op: "regex", value: "^sales@" }] },
        sentTo(to)
      );
    expect(await holds(["info@acme.example", "sales@acme.example", long])).toBe(true);
    await expect(holds(["info@acme.example", long, "sales@acme.example"])).rejects.toThrow();
  });

  it("explains a pattern RE2 cannot compile", () => {
    expect(regexProblem("(")).toMatch(/missing closing \)/);
    expect(regexProblem("(?<=a)b")).not.toBeNull();
    expect(regexProblem("^order\\.")).toBeNull();
    expect(regexProblem("a".repeat(501))).toMatch(/longer than 500/);
  });

  it("holds a glob to the size a regex may have, and says so when it is saved", async () => {
    expect(
      conditionProblems([{ field: "path", op: "matches", value: "-*".repeat(250) }], "filter")
    ).toEqual([expect.stringMatching(/glob: too large to run quickly .*use a shorter glob$/)]);
    const glob = "/api/v1/orders/*/items/**";
    expect(conditionProblems([{ field: "path", op: "matches", value: glob }], "filter")).toEqual(
      []
    );
    const subject = {
      method: "POST",
      path: "/api/v1/orders/42/items/a/b",
      headers: {},
      query: {},
      body: "",
      kind: "http",
    } as RuleSubject;
    expect(
      await conditionsHold({ conditions: [{ field: "path", op: "matches", value: glob }] }, subject)
    ).toBe(true);
  });

  it("saves for a response rule only what the receiver runs", async () => {
    const { vectors: patterns } = JSON.parse(
      readFileSync(resolve(__dirname, "../../../packages/sdk/conformance/patterns.json"), "utf8")
    ) as {
      vectors: { pattern: string; accepted: boolean; matches?: string[]; misses?: string[] }[];
    };
    for (const { pattern, accepted, matches = [], misses = [] } of patterns) {
      const problems = conditionProblems(
        [{ field: "path", op: "regex", value: pattern }],
        "response"
      );
      expect(problems, pattern).toHaveLength(accepted ? 0 : 1);
      if (!accepted) continue;
      for (const text of matches)
        expect(await regexMatches(pattern, text), `${pattern} on ${text}`).toBe(true);
      for (const text of misses)
        expect(await regexMatches(pattern, text), `${pattern} on ${text}`).toBe(false);
    }
  });

  it("says how to write what the receiver does not run, and leaves filters alone", () => {
    const problems = (op: string, value: string, use: "response" | "filter") =>
      conditionProblems([{ field: "path", op, value }], use).join();
    expect(problems("regex", "[\\w-.]", "response")).toContain(
      "- after \\w in brackets does not work"
    );
    expect(problems("regex", "[a&&b]", "response")).toContain("write \\&\\&");
    const many = "\\pL{20}";
    expect(problems("regex", many, "response")).toContain(
      "can appear only a few times in one pattern"
    );
    for (const pattern of ["[\\w-.]", "[a&&b]", "a{", many])
      expect(problems("regex", pattern, "filter")).toBe("");
  });

  it("limits what all patterns of an endpoint take, before it compiles them", () => {
    const accepted = (pattern: string, op = "regex") => {
      const patterns = responsePatternChecks();
      for (let i = 0; i < 100; i++) {
        const condition = { field: "path", op, value: pattern + i };
        const [problem] = conditionProblems([condition], "response", "", patterns);
        if (problem) expect(problem).toContain(i === 50 ? "at most 50" : "together are too large");
        if (problem) return i;
      }
      return 100;
    };
    for (const pattern of [
      "(?i)\\b(invoice|order).{0,40}(paid|overdue)\\b",
      "^[\\w.-]{1,64}$",
      "^\\p{Lu}\\p{L}+ \\p{Lu}\\p{L}+$",
      "(?i)[一-龥]{3}",
    ])
      expect(accepted(pattern), pattern).toBe(50);
    expect(accepted("/hooks/*/", "matches")).toBe(50);
    // These count for more.
    expect(accepted("(?i)[!-\uffff]")).toBeLessThan(40);
    expect(accepted("(?i)[!-\uffff\\-\\x{21}-\\x{ffff}]")).toBeLessThan(40);
    // Before anything is compiled.
    const compile = vi.spyOn(RE2JS, "compile");
    expect(accepted("(?i)" + "[!-\uffff]".repeat(95))).toBe(0);
    expect(accepted("(?i)" + "[ -\u{10ffff}]".repeat(80))).toBe(0);
    expect(compile).not.toHaveBeenCalled();
    compile.mockRestore();
  });

  it("counts the patterns of all rules together when they are saved", async () => {
    const rule = (i: number) => ({
      conditions: Array.from({ length: 10 }, (_, k) => ({
        field: "body",
        op: "regex",
        value: `order ${i} ${k}`,
      })),
      response: { status: 201, body: "", headers: {} },
    });
    const save = (rules: number) =>
      validateResponseRules(Array.from({ length: rules }, (_, i) => rule(i)));
    expect(save(5).valid).toBe(true);
    const refused = save(6);
    expect(refused.valid || (await refused.response.json()).error).toContain("at most 50");
  });

  it("keeps filter-only fields out of response rules", () => {
    expect(
      conditionProblems([{ field: "signature", op: "eq", value: "verified" }], "response")
    ).toHaveLength(1);
    expect(
      conditionProblems([{ field: "signature", op: "eq", value: "verified" }], "filter")
    ).toEqual([]);
  });
});
