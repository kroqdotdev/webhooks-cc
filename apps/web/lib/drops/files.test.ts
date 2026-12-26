import { describe, expect, it } from "vitest";
import {
  cleanPrefix,
  dropCellBytes,
  dropFile,
  dropFileBytes,
  dropFileName,
  dropPart,
  xmlName,
  type DropFileFormat,
  type DropPart,
} from "./files";

/** A file of one part per delivery, checked against the size announced for it. */
async function build(
  format: DropFileFormat,
  headers: string[],
  deliveries: Parameters<typeof dropPart>[2][],
  batch = true
): Promise<string> {
  const parts: DropPart[] = [];
  for (const delivery of deliveries) parts.push(await dropPart(format, headers, delivery, batch));
  const { data } = await dropFile(format, "file", headers, parts, batch);
  const bytes = parts.reduce((sum, part) => sum + part.bytes, 0);
  expect(dropFileBytes(format, headers, { count: parts.length, bytes }, batch)).toBe(
    data.byteLength
  );
  return data.toString("utf8");
}

describe("file drop files", () => {
  it("names a file after the request, stably, with a clean prefix", () => {
    const first = {
      id: "3f2a9c1e-0000-4000-8000-000000000000",
      receivedAt: "2026-10-29T17:33:26.123Z",
    };
    expect(dropFileName("orders/", first, "csv", false)).toBe(
      "orders-20261029-173326-3f2a9c1e.csv"
    );
    expect(dropFileName(null, first, "json", true)).toBe("20261029-173326-3f2a9c1e-batch.json");
    expect(cleanPrefix("../../etc/passwd")).toBe("etc-passwd");
    expect(cleanPrefix("a".repeat(100))).toHaveLength(60);
  });

  it("writes CSV with quoting and formula cells kept as text", async () => {
    const csv = await build(
      "csv",
      ["Subject", "Total", "Note"],
      [
        { rows: [['Order "42", paid', "-12.50", '=HYPERLINK("x")']] },
        { rows: [["Line\nbreak", "+45 1234", "-1+cmd|' /C calc'!A0"]] },
      ]
    );
    expect(csv).toBe(
      'Subject,Total,Note\r\n"Order ""42"", paid",-12.50,"\'=HYPERLINK(""x"")"\r\n"Line\nbreak",\'+45 1234,\'-1+cmd|\' /C calc\'!A0\r\n'
    );
  });

  it("quotes semicolons and tabs, which some locales split cells on", async () => {
    expect(await build("csv", ["a"], [{ rows: [['x;=HYPERLINK("y")'], ["tab\there"]] }])).toBe(
      'a\r\n"x;=HYPERLINK(""y"")"\r\n"tab\there"\r\n'
    );
  });

  it("knows a cell's size before the file is written", async () => {
    const cells = [
      "",
      "plain",
      'a "b" c',
      "<a & b>",
      "æ… 😀",
      "a\u0001\ufffe\ud83d b\r\n",
      "\ude00x",
    ];
    const size = async (format: "csv" | "xml", cell: string) =>
      (await dropPart(format, ["c"], { rows: [[cell]] }, false)).bytes;
    for (const cell of cells) {
      const xml = (await size("xml", cell)) - (await size("xml", ""));
      expect(dropCellBytes("xml", cell)).toBe(xml);
      const csv = (await size("csv", cell)) - (await size("csv", ""));
      const quotes = /[",;\t\r\n]/.test(cell) ? 2 : 0;
      expect(dropCellBytes("csv", cell) + quotes).toBe(csv);
    }
  });

  it("writes XML with safe element names and escaped values", async () => {
    const xml = await build(
      "xml",
      ["Order #", "2nd line", "xmlish"],
      [{ rows: [["<b>&</b>\u0001", "a", "b"]] }]
    );
    expect(xml).toContain("<Order>&lt;b&gt;&amp;&lt;/b&gt;</Order>");
    expect(xml).toContain("<_2nd_line>a</_2nd_line>");
    expect(xml).toContain("<_xmlish>b</_xmlish>");
    expect(xmlName("")).toBe("field");
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
  });

  it("writes XML rows one after another", async () => {
    const start = '<?xml version="1.0" encoding="UTF-8"?>\n<rows>\n';
    const row = (a: string, b: string) => `  <row>\n    <a>${a}</a>\n    <b>${b}</b>\n  </row>\n`;
    expect(await build("xml", ["a", "b"], [])).toBe(`${start}</rows>\n`);
    const deliveries = [
      {
        rows: [
          ["1", "x"],
          ["1", "y"],
        ],
      },
      { rows: [["1", ""]] },
    ];
    expect(await build("xml", ["a", "b"], deliveries)).toBe(
      `${start}${row("1", "x")}${row("1", "y")}${row("1", "")}</rows>\n`
    );
  });

  it("writes one JSON document, or an array for a batch", async () => {
    const documents = [{ a: 1, b: ["x\n  y", {}] }, { a: [] }, {}];
    const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
    for (const count of [0, 1, 2, 3]) {
      const some = documents.slice(0, count);
      expect(
        await build(
          "json",
          [],
          some.map((document) => ({ document }))
        )
      ).toBe(json(some));
    }
    for (const document of documents) {
      expect(await build("json", [], [{ document }], false)).toBe(json(document));
    }
  });
});
