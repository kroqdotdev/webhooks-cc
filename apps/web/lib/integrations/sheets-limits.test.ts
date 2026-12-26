import { jsonByteLength, renderTemplate } from "@webhooks-cc/sdk";
import { describe, expect, it, vi } from "vitest";
import type { RequestRecord } from "@/lib/supabase/requests";
import { templateContextFor } from "@/lib/request-context";
import { MAX_CELL_CHARS, RowsTooLargeError, rowsFor } from "./sheets";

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

const plain = { includeExtracts: false, fields: null };
const column = (value: string, header = "Column") => ({ header, value });

describe("rowsFor", () => {
  it("fills each cell in as its whole template would be", async () => {
    const values = [
      "",
      "Order",
      "{{ subject | upper }}: {{ item.sku | lower }}",
      '{{ item.sku }}{{ item.missing | default: "-" }}{{ text | truncate: 5 }}',
      "{{ text }}{{ item.sku }}",
      "{{ item }}",
      "{{ unknown.key }} {{ item.sku | json }} {{ now | truncate: 1 }}",
      "{{ parsed.lineItems.1.sku }}",
      "{{ headers | json }}",
    ];
    const email = request("æ🙂 text ".repeat(20), 4);
    const context = templateContextFor(email, endpoint, plain);
    const items = email.parsed!.lineItems;
    for (const rows of ["line_items", "email"] as const) {
      const built = await rowsFor(
        email,
        { rows, columns: values.map((v) => column(v)) },
        endpoint,
        {
          ...plain,
          written: { cellBytes: jsonByteLength, max: 1_000_000 },
        }
      );
      const expected = (
        rows === "email" ? [context] : items.map((item) => ({ ...context, item }))
      ).map((values_) => values.map((value) => renderTemplate(value, values_, { mode: "text" })));
      expect(built.rows).toEqual(expected);
      expect(built.chars).toBe(expected.flat().join("").length);
      expect(built.bytes).toBe(expected.flat().reduce((n, v) => n + jsonByteLength(v), 0));
    }
  });

  it("gives each cell a uuid of its own", async () => {
    const columns = [column("{{ uuid }}"), column("{{ uuid }}")];
    const { rows } = await rowsFor(
      request("", 3),
      { rows: "line_items", columns },
      endpoint,
      plain
    );
    expect(new Set(rows.flat()).size).toBe(6);
  });

  it("cuts a long value to a cell's size", async () => {
    const columns = [column("{{ text }}")];
    const text = request("x".repeat(200_000), 0);
    const { rows } = await rowsFor(text, { rows: "email", columns }, endpoint, plain);
    expect(rows[0][0]).toHaveLength(MAX_CELL_CHARS);
  });

  it("refuses rows past the size they may take", async () => {
    const columns = [column("{{ item.sku }}"), column("{{ text }}")];
    const build = (text: string) =>
      rowsFor(request(text, 1000), { rows: "line_items", columns }, endpoint, {
        ...plain,
        maxChars: 1_000_000,
      });
    await expect(build("y".repeat(10_000))).rejects.toThrow(RowsTooLargeError);
    expect((await build("y".repeat(10))).rows).toHaveLength(1000);
  });

  it("counts cells as they are written when asked to", async () => {
    const columns = [column("{{ text }}")];
    const text = 'say "hi"\u0001'.repeat(10);
    const build = (max: number) =>
      rowsFor(request(text, 0), { rows: "email", columns }, endpoint, {
        ...plain,
        written: { cellBytes: jsonByteLength, max },
      });
    const size = JSON.stringify(text).length;
    expect((await build(size)).bytes).toBe(size);
    await expect(build(size - 1)).rejects.toMatchObject({ filters: false });
  });

  it("filters the email's own values once, however many rows repeat them", async () => {
    const columns = [column("{{ item.sku }}"), column("{{ text | lower }}")];
    const email = request("Z".repeat(300_000), 700);
    const built = await rowsFor(email, { rows: "line_items", columns }, endpoint, plain);
    expect(built.rows).toHaveLength(700);
    expect(built.rows[699]).toEqual(["A-699", "z".repeat(MAX_CELL_CHARS)]);
  });

  it("limits what the line items' filters read together", async () => {
    const columns = Array.from({ length: 50 }, () =>
      column(`{{ item | json${" | lower".repeat(5)} }}`)
    );
    const email = request("", 1000);
    for (const item of email.parsed!.lineItems) item.note = "n".repeat(1000);
    await expect(
      rowsFor(email, { rows: "line_items", columns }, endpoint, plain)
    ).rejects.toMatchObject({ name: "RowsTooLargeError", filters: true });
  });

  it("lets other work run in between", async () => {
    // Every look at the clock is a millisecond later, so the test does not
    // depend on how fast the machine is.
    let now = performance.now();
    const clock = vi.spyOn(performance, "now").mockImplementation(() => ++now);
    const columns = Array.from({ length: 50 }, () => column("{{ item.sku }}"));
    let turns = 0;
    let done = false;
    const count = () => {
      turns++;
      if (!done) setImmediate(count);
    };
    setImmediate(count);
    await rowsFor(request("", 100), { rows: "line_items", columns }, endpoint, plain);
    done = true;
    clock.mockRestore();
    // 5,000 cells, in turns of 10 ms.
    expect(turns).toBeGreaterThan(400);
  });
});
