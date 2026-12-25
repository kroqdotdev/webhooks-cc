import { jsonByteLength } from "@webhooks-cc/sdk";
import { describe, expect, it } from "vitest";
import type { RequestRecord } from "@/lib/supabase/requests";
import { RowsTooLargeError, rowsBytes, rowsFor } from "./sheets";

const request = (text: string, items: number): RequestRecord =>
  ({
    id: "6b3f2c1e-0000-4000-8000-000000000003",
    endpointId: "e1",
    method: "EMAIL",
    path: "acme-orders@mailhooks.cc",
    headers: { subject: "Order 1001" },
    body: text,
    queryParams: {},
    ip: "203.0.113.9",
    size: text.length,
    receivedAt: Date.parse("2026-10-10T15:25:09.312Z"),
    kind: "email",
    email: {
      subject: "Order 1001",
      from: [{ name: "Acme Store", address: "orders@acme.example" }],
      to: [{ name: null, address: "acme-orders@mailhooks.cc" }],
      cc: [],
      replyTo: [],
      sender: [],
      date: null,
      messageId: null,
      inReplyTo: [],
      tag: null,
      text,
      html: null,
      textFromHtml: false,
      attachments: [],
      auth: null,
      smtp: null,
      parseError: false,
      truncated: {
        raw: false,
        text: false,
        html: false,
        headers: false,
        addresses: false,
        attachments: false,
      },
    },
    parsed: {
      status: "matched",
      layout: { id: "l1", name: "Acme orders" },
      fields: {},
      lineItems: Array.from({ length: items }, (_, i) => ({ sku: `A-${i}` })),
      lineItemColumns: ["sku"],
      attachments: [],
      pages: 0,
    },
  }) as unknown as RequestRecord;

const endpoint = { slug: "acme-orders", name: "Orders" };

describe("rowsFor limits", () => {
  it("cuts a long value to a cell's size while filling it in", () => {
    const [[cell]] = rowsFor(
      request("x".repeat(200_000), 0),
      { rows: "email", columns: [{ header: "Text", value: "{{ text }}" }] },
      endpoint,
      { includeExtracts: false, fields: null }
    );
    expect(cell).toHaveLength(50_000);
  });

  it("refuses rows past the size they may take, before building them all", () => {
    const columns = [
      { header: "SKU", value: "{{ item.sku }}" },
      { header: "Text", value: "{{ text }}" },
    ];
    // 1,000 line items, each repeating 10,000 characters of text.
    expect(() =>
      rowsFor(request("y".repeat(10_000), 1000), { rows: "line_items", columns }, endpoint, {
        includeExtracts: false,
        fields: null,
        maxChars: 1_000_000,
      })
    ).toThrow(RowsTooLargeError);
    expect(
      rowsFor(request("y".repeat(10), 3), { rows: "line_items", columns }, endpoint, {
        includeExtracts: false,
        fields: null,
        maxChars: 1_000_000,
      })
    ).toHaveLength(3);
  });

  it("stops a large email's rows within seconds, not minutes", () => {
    const columns = [
      { header: "SKU", value: "{{ item.sku }}" },
      { header: "Text", value: "{{ text }}" },
    ];
    const started = performance.now();
    // 300 KB of text repeated on each of 1,000 line items: past the budget.
    expect(() =>
      rowsFor(request("z".repeat(300_000), 1000), { rows: "line_items", columns }, endpoint, {
        includeExtracts: false,
        fields: null,
        maxChars: 10 * 1024 * 1024,
      })
    ).toThrow(RowsTooLargeError);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("stops when the filters of all cells together read too much", () => {
    const filters = " | lower | upper".repeat(20);
    const columns = Array.from({ length: 50 }, (_, i) => ({
      header: `Column ${i}`,
      value: `{{ text${filters} | truncate: 50 }}`,
    }));
    const started = performance.now();
    expect(() =>
      rowsFor(request("z".repeat(300_000), 1000), { rows: "line_items", columns }, endpoint, {
        includeExtracts: false,
        fields: null,
      })
    ).toThrow(expect.objectContaining({ name: "RowsTooLargeError", filters: true }));
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("counts cells as they are written when asked to", () => {
    const columns = [{ header: "Text", value: "{{ text }}" }];
    const text = 'say "hi"\u0001'.repeat(10);
    const rows = (max: number) =>
      rowsFor(request(text, 0), { rows: "email", columns }, endpoint, {
        includeExtracts: false,
        fields: null,
        written: { cellBytes: jsonByteLength, max },
      });
    const size = JSON.stringify(text).length;
    expect(rowsBytes(rows(size), jsonByteLength)).toBe(size);
    expect(() => rows(size - 1)).toThrow(
      expect.objectContaining({ name: "RowsTooLargeError", filters: false })
    );
  });
});
