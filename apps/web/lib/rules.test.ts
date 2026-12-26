import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ConditionGroup, RuleSubject } from "@webhooks-cc/sdk";
import * as sdk from "@webhooks-cc/sdk";
import { conditionProblems, conditionsHold, regexMatches, regexProblem } from "./rules";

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

  it("keeps filter-only fields out of response rules", () => {
    expect(
      conditionProblems([{ field: "signature", op: "eq", value: "verified" }], "response")
    ).toHaveLength(1);
    expect(
      conditionProblems([{ field: "signature", op: "eq", value: "verified" }], "filter")
    ).toEqual([]);
  });
});
