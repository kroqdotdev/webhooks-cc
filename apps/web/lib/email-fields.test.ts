import { describe, expect, it } from "vitest";
import { forAccount } from "./thread";
import {
  emailFieldValues,
  emailFieldsProblems,
  normalizedEmailFields,
  re2Find,
} from "./email-fields";

describe("re2Find", () => {
  it("returns the first group, or the whole match without one", async () => {
    expect(await re2Find("Invoice (INV-\\d+)", "Invoice INV-2041 for October")).toBe("INV-2041");
    expect(await re2Find("INV-\\d+", "Invoice INV-2041")).toBe("INV-2041");
    expect(await re2Find("PO-(\\d+)", "Invoice INV-2041")).toBeNull();
    expect(await re2Find("(?i)total: ([\\d.]+)", "TOTAL: 42.00")).toBe("42.00");
  });

  it("never matches a pattern RE2 refuses, and the problems say why", async () => {
    expect(await re2Find("(?<=x)y", "xy")).toBeNull();
    expect(emailFieldsProblems([{ name: "a", from: "text", pattern: "(?<=x)y" }])).toEqual([
      expect.stringMatching(/^field 1: pattern: /),
    ]);
    expect(emailFieldsProblems([{ name: "a", from: "text", pattern: "a+b" }])).toEqual([]);
  });

  it("takes linear time on a pattern that backtracks in JavaScript", async () => {
    const started = performance.now();
    expect(await re2Find("(a+)+$", `${"a".repeat(50_000)}!`)).toBeNull();
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("bounds", () => {
  it("refuses a pattern that compiles too large, alone or with the others", async () => {
    expect(emailFieldsProblems([{ name: "a", from: "text", pattern: "([ab]{250})c" }])).toEqual([
      expect.stringMatching(/^field 1: pattern: too large to run quickly/),
    ]);
    expect(await re2Find("([ab]{250})c", `${"ab".repeat(200)}c`)).toBeNull();
    const four = Array.from({ length: 4 }, (_, i) => ({
      name: `f${i}`,
      from: "text" as const,
      pattern: "([ab]{180})c",
    }));
    expect(emailFieldsProblems(four)).toEqual([
      expect.stringMatching(/^the patterns together compile to \d+ steps/),
    ]);
  });

  it("stores only a field's own keys", () => {
    expect(
      normalizedEmailFields([
        { name: "a", from: "subject", pattern: "x", header: "X", extra: "y" } as never,
        { name: "b", from: "header", header: "X-Mailer", pattern: ".+" },
      ])
    ).toEqual([
      { name: "a", from: "subject", pattern: "x" },
      { name: "b", from: "header", header: "X-Mailer", pattern: ".+" },
    ]);
  });

  it("finds a field once per email and field list", async () => {
    const email = {
      id: "r1",
      kind: "email" as const,
      headers: {},
      email: {
        subject: "Invoice INV-7",
        from: [],
        to: [],
        cc: [],
        text: null,
        html: null,
      },
    } as never;
    const fields = [{ name: "invoice", from: "subject" as const, pattern: "(INV-\\d+)" }];
    expect(await emailFieldValues(email, fields)).toEqual({ invoice: "INV-7" });
    const again = (await emailFieldValues(email, fields))!;
    again.invoice = "changed";
    expect(await emailFieldValues(email, fields)).toEqual({ invoice: "INV-7" });
  });

  it("goes on searching for the others when one of them gives up", async () => {
    const text = `${"Lorem ipsum. ".repeat(4500)}Invoice INV-7`;
    const email = {
      id: "r2",
      kind: "email" as const,
      headers: {},
      email: { subject: "", from: [], to: [], cc: [], text, html: null },
    } as never;
    const fields = [{ name: "invoice", from: "text" as const, pattern: "(INV-\\d{1,9})$" }];
    const refused = forAccount("acme", () => emailFieldValues(email, fields), {
      onJob: () => {
        throw new Error("no room");
      },
    });
    const others = [1, 2].map(() => forAccount("acme", () => emailFieldValues(email, fields)));
    await expect(refused).rejects.toThrow("no room");
    expect(await Promise.all(others)).toEqual([{ invoice: "INV-7" }, { invoice: "INV-7" }]);
    // Found by now, so nothing has to be waited for.
    const later = forAccount("acme", () => emailFieldValues(email, fields), {
      onJob: () => {
        throw new Error("no room");
      },
    });
    expect(await later).toEqual({ invoice: "INV-7" });
  });
});
