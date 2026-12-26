import { describe, expect, it } from "vitest";
import type { Layout } from "@webhooks-cc/sdk/email";
import type { RequestRecord } from "@/lib/supabase/requests";
import { forAccount, SHORT_MS } from "@/lib/thread";
import {
  attachmentMatcher,
  chooseLayout,
  layoutsProblems,
  lineItemsFromSheets,
  lineItemsFromText,
} from "./layouts";

function email(subject: string, text: string): RequestRecord {
  return {
    id: "r1",
    endpointId: "e1",
    method: "EMAIL",
    path: "acme@mailhooks.cc",
    headers: { subject },
    queryParams: {},
    ip: "192.0.2.1",
    size: 1,
    receivedAt: 0,
    kind: "email",
    email: {
      subject,
      text,
      html: null,
      from: [{ name: null, address: "orders@acme.example" }],
      to: [],
      cc: [],
      replyTo: [],
      sender: [],
      date: null,
      messageId: null,
      inReplyTo: [],
      tag: null,
      textFromHtml: false,
      attachments: [],
      auth: null,
      smtp: null,
      parseError: false,
      truncated: {},
    },
  } as unknown as RequestRecord;
}

const orders: Layout = {
  id: "orders",
  name: "Orders",
  match: { conditions: [{ field: "email", name: "subject", op: "contains", value: "Order" }] },
};
const fallback: Layout = { id: "all", name: "Everything else" };

describe("chooseLayout", () => {
  it("takes the first enabled layout whose conditions hold, within the plan's cap", async () => {
    const order = email("Order 1", "");
    expect((await chooseLayout([orders, fallback], 2, order))?.id).toBe("orders");
    expect((await chooseLayout([orders, fallback], 2, email("Hello", "")))?.id).toBe("all");
    expect((await chooseLayout([{ ...orders, enabled: false }, fallback], 2, order))?.id).toBe(
      "all"
    );
    // Past the cap a layout is kept but never matched.
    expect(await chooseLayout([orders, fallback], 1, email("Hello", ""))).toBeNull();
  });

  it("gives up once its time is spent", async () => {
    expect(await chooseLayout([orders], 2, email("Order 1", ""), null, () => true)).toBeNull();
  });
});

describe("lineItemsFromText", () => {
  it("reads rows between the markers, with the groups as columns in order", async () => {
    const items = await lineItemsFromText(
      email("Order", "Items:\nA-1 x2\nB-22 x10\nThanks\nZ-9 x1\n"),
      {
        from: "text",
        pattern: "(?P<sku>[A-Z]-\\d+) x(?P<qty>\\d+)",
        start: "Items:",
        end: "Thanks",
      }
    );
    expect(items.columns).toEqual(["sku", "qty"]);
    expect(items.rows).toEqual([
      { sku: "A-1", qty: "2" },
      { sku: "B-22", qty: "10" },
    ]);
  });

  it("skips empty matches instead of stopping", async () => {
    const items = await lineItemsFromText(email("Order", "x\nA-1 2\n\nB-2 3\n"), {
      from: "text",
      pattern: "(?P<sku>[A-Z]-\\d+)? ?(?P<qty>\\d*)",
    });
    expect(items.rows.filter((row) => row.sku)).toEqual([
      { sku: "A-1", qty: "2" },
      { sku: "B-2", qty: "3" },
    ]);
  });

  it("stops at its time limit and says so", async () => {
    const items = await lineItemsFromText(
      email("Order", "x".repeat(10_000)),
      { from: "text", pattern: "(?P<a>(?:b*c)?)" },
      -1
    );
    expect(items.rows).toEqual([]);
    expect(items.truncated).toBe(true);
  });

  it("counts its markers' searches in what it takes", async () => {
    // The first job of each scan: a slow machine follows it with a longer one.
    const heard: number[] = [];
    const request = email("Order", "x".repeat(40_000));
    const marker = "[a-z]{30}[0-9]";
    for (const markers of [{}, { start: marker }, { start: marker, end: marker }]) {
      const spec = { from: "text" as const, pattern: "[a-z]{50}[A-Z]", ...markers };
      const jobs: number[] = [];
      await forAccount("acme", () => lineItemsFromText(request, spec), {
        onJob: (ms) => jobs.push(Math.round(ms)),
      });
      heard.push(jobs[0]!);
    }
    const [plain, one, both] = heard as [number, number, number];
    expect(one - plain).toBeGreaterThanOrEqual(30);
    expect(both - one).toBe(one - plain);
  });

  it("goes on as a long job when its finds take longer than a short one may", async () => {
    const heard: number[] = [];
    const scan = (text: string) =>
      forAccount(
        "acme",
        () =>
          lineItemsFromText(
            email("Order", text),
            { from: "text", pattern: "a(?:[^b]*b)?" },
            60_000
          ),
        { onJob: (ms) => heard.push(ms) }
      );
    // Every find reads all of the text for its one letter.
    const long = await scan("a".repeat(30_000));
    expect(long).toEqual({ rows: Array(1000).fill({ value: "a" }), columns: ["value"] });
    expect(heard).toHaveLength(2);
    expect(heard[0]).toBeLessThanOrEqual(SHORT_MS);
    expect(heard[1]! - heard[0]!).toBeGreaterThan(SHORT_MS);
    await scan("ab".repeat(30));
    expect(heard).toHaveLength(3);
    expect(heard[2]).toBeLessThanOrEqual(SHORT_MS);
  });

  it("keeps a group named __proto__ as a column", async () => {
    const items = await lineItemsFromText(email("Order", "k=v"), {
      from: "text",
      pattern: "(?P<__proto__>\\w)=(?P<b>\\w)",
    });
    expect(Object.keys(items.rows[0])).toEqual(["__proto__", "b"]);
    expect(Object.getPrototypeOf(items.rows[0])).toBe(Object.prototype);
  });
});

describe("lineItemsFromSheets", () => {
  const sheet = {
    name: "Orders",
    rows: [
      ["SKU", "Qty", "__proto__"],
      ["A-1", "2", "x"],
    ],
    rowCount: 2,
    truncated: false,
  };
  it("maps columns by header or letter, in the order given", () => {
    const items = lineItemsFromSheets(
      {
        from: "attachment",
        columns: [
          { name: "qty", column: "qty" },
          { name: "sku", column: "A" },
        ],
      },
      [sheet]
    );
    expect(items.columns).toEqual(["qty", "sku"]);
    expect(items.rows).toEqual([{ qty: "2", sku: "A-1" }]);
  });

  it("keeps every column by its header, __proto__ included", () => {
    const items = lineItemsFromSheets({ from: "attachment" }, [sheet]);
    expect(items.columns).toEqual(["SKU", "Qty", "__proto__"]);
    expect(Object.keys(items.rows[0])).toEqual(["SKU", "Qty", "__proto__"]);
  });

  it("keeps at most 30 columns with short, distinct names", () => {
    const header = Array.from({ length: 40 }, (_, i) => (i < 2 ? "Same" : "n".repeat(500) + i));
    const items = lineItemsFromSheets({ from: "attachment" }, [
      { name: null, rows: [header, header], rowCount: 2, truncated: false },
    ]);
    expect(items.columns).toHaveLength(30);
    expect(items.columns.slice(0, 2)).toEqual(["Same", "Same_2"]);
    expect(Math.max(...items.columns.map((name) => name.length))).toBeLessThanOrEqual(100);
  });

  it("reads the sheet asked for, or nothing without it", () => {
    const other = { ...sheet, name: "Notes", rows: [["Note"], ["hi"]] };
    const read = (name: string) =>
      lineItemsFromSheets({ from: "attachment", sheet: name }, [sheet, other]);
    expect(read("notes").rows).toEqual([{ Note: "hi" }]);
    expect(read("missing")).toEqual({ rows: [], columns: [] });
  });

  it("matches files by the wildcard, in any case", () => {
    expect(attachmentMatcher("*.CSV")("order.csv")).toBe(true);
    expect(attachmentMatcher("orders-*.csv")("Orders-2026.csv")).toBe(true);
    expect(attachmentMatcher("orders-*.csv")("terms.pdf")).toBe(false);
    expect(attachmentMatcher(undefined)("anything")).toBe(true);
  });
});

describe("layoutsProblems", () => {
  it("checks match regexes with RE2", () => {
    const problems = layoutsProblems([
      {
        ...orders,
        match: {
          conditions: [{ field: "email", name: "subject", op: "regex", value: "(?<=x)y" }],
        },
      },
    ]);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems[0]).toMatch(/^layout 1: match\.conditions/);
  });
});
