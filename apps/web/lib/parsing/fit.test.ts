import { describe, expect, it } from "vitest";
import type { ParsedEmail } from "@webhooks-cc/sdk/email";
import { clipText, fitAttachment, fitParsed, fitRows, MAX_PARSED_BYTES } from "./fit";

const EMOJI = String.fromCodePoint(0x1f4e6);

function parsed(overrides: Partial<ParsedEmail> = {}): ParsedEmail {
  return {
    status: "matched",
    layout: { id: "orders", name: "Orders" },
    fields: {},
    lineItems: [],
    lineItemColumns: [],
    attachments: [],
    pages: 0,
    ...overrides,
  };
}

describe("clipText", () => {
  it("never ends in half a surrogate pair", () => {
    const text = "a".repeat(9) + EMOJI;
    expect(clipText(text, 10)).toBe("a".repeat(9));
    expect(clipText(text, 11)).toBe(text);
    expect(clipText("short", 10)).toBe("short");
  });
});

describe("fitAttachment", () => {
  it("cuts rows and text to the attachment's budget and says so", () => {
    const rows = Array.from({ length: 100 }, () => ["x".repeat(2000)]);
    const fitted = fitAttachment(
      {
        index: 0,
        filename: "big.csv",
        format: "csv",
        pages: 1,
        sheets: [{ name: null, rows, rowCount: 100, truncated: false }],
        text: "t".repeat(10_000),
      },
      50_000
    );
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThan(60_000);
    // Cells are cut to 1,000 characters.
    expect(fitted.sheets![0].rows[0][0]).toHaveLength(1000);
    expect(fitted.sheets![0].truncated).toBe(true);
    expect(fitted.sheets![0].rowCount).toBe(100);
    expect(fitted.truncated).toBe(true);
  });
});

describe("fitParsed", () => {
  it("keeps 30 line item columns with short names", async () => {
    const columns = Array.from({ length: 40 }, (_, i) => `${"k".repeat(200)}${i}`);
    const row = Object.fromEntries(columns.map((name) => [name, "v"]));
    const fitted = await fitParsed(parsed({ lineItems: [row], lineItemColumns: columns }));
    expect(fitted.lineItemColumns).toHaveLength(30);
    expect(Object.keys(fitted.lineItems[0])).toEqual(fitted.lineItemColumns);
    expect(fitted.lineItemColumns.every((name) => name.length <= 100)).toBe(true);
  });

  it("leaves a small result as it is", async () => {
    const small = parsed({ fields: { order: "1" }, lineItems: [{ sku: "A-1" }] });
    expect(await fitParsed(small)).toEqual(small);
  });

  it("keeps a result with many files and line items within the budget", async () => {
    const sheet = {
      name: null,
      rows: Array.from({ length: 1000 }, () => ["c".repeat(500)]),
      rowCount: 1000,
      truncated: false,
    };
    const big = parsed({
      lineItems: Array.from({ length: 1000 }, (_, i) => ({ sku: `S-${i}`, note: "n".repeat(900) })),
      attachments: Array.from({ length: 20 }, (_, index) => ({
        index,
        filename: `f${index}.csv`,
        format: "csv",
        pages: 1,
        sheets: [sheet],
      })),
    });
    const fitted = await fitParsed(big);
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(MAX_PARSED_BYTES);
    expect(fitted.truncated).toBe(true);
    expect(fitted.attachments).toHaveLength(20);
    expect(fitted.attachments[0].sheets![0].rowCount).toBe(1000);
    expect(fitted.lineItems.length).toBeGreaterThan(0);
    expect(fitted.lineItems[0].sku).toBe("S-0");
  });

  it("halves line items until they fit, and cuts them the same beforehand", async () => {
    const lineItems = Array.from({ length: 900 }, (_, i) => ({
      sku: `S-${i}`,
      note: "é".repeat(999),
    }));
    const sheets = [{ name: "a", rows: [["1"]], rowCount: 1, truncated: false }];
    const attachments = [{ index: 0, filename: "a.csv", format: "csv", pages: 1, sheets }];
    const whole = parsed({ lineItems, lineItemColumns: ["sku", "note"], attachments });
    const fitted = await fitParsed(whole);
    expect(fitted.lineItems).toHaveLength(450);
    const before = fitRows(lineItems);
    expect(before.cut).toBe(true);
    expect(await fitParsed({ ...whole, lineItems: before.rows }, { cut: true })).toEqual(fitted);
  });

  it("cuts at exactly the size allowed", async () => {
    const result = parsed({
      lineItems: [{ a: "1" }, { a: "2" }],
      attachments: [{ index: 0, filename: "a.txt", format: "text", pages: 1, text: "é" }],
    });
    const max = Buffer.byteLength(JSON.stringify(result));
    expect(await fitParsed(result, { max })).toEqual(result);
    expect((await fitParsed(result, { max: max - 1 })).truncated).toBe(true);
  });
});
