import { encodeInTurns, joinInTurns, writtenCells } from "@/lib/turns";

/**
 * What a file drop writes: CSV or XML rows from the destination's columns
 * (the same column model as the Google Sheets destination: a header and a
 * value written with placeholders, a row per request or per line item), or
 * JSON documents (the email JSON or request JSON forwarding sends). One
 * file per request, or one per batch.
 *
 * Names are stable: the same request, or a batch starting with the same
 * request, always gets the same name, so a retry after an upload that went
 * through replaces the file instead of adding a second one.
 */

export type DropFileFormat = "csv" | "json" | "xml";

export interface DropFile {
  name: string;
  data: Buffer;
  contentType: string;
}

const CONTENT_TYPES: Record<DropFileFormat, string> = {
  csv: "text/csv; charset=utf-8",
  json: "application/json",
  xml: "application/xml; charset=utf-8",
};

/** A file name prefix as typed, kept to safe characters. */
export function cleanPrefix(prefix: string | null | undefined): string {
  return (prefix ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 60);
}

function stamp(receivedAt: string): string {
  const date = new Date(receivedAt);
  const valid = Number.isFinite(date.getTime()) ? date : new Date(0);
  return valid
    .toISOString()
    .replace(/\.\d+Z$/, "")
    .replace(/[-:]/g, "")
    .replace("T", "-");
}

/** prefix + 20261029-173326 + the first 8 characters of the (first) request's id. */
export function dropFileName(
  prefix: string | null | undefined,
  first: { id: string; receivedAt: string },
  format: DropFileFormat,
  batch: boolean
): string {
  const id = first.id.replace(/[^0-9a-f]/gi, "").slice(0, 8);
  return `${cleanPrefix(prefix)}${stamp(first.receivedAt)}-${id}${batch ? "-batch" : ""}.${format}`;
}

/**
 * A cell a spreadsheet would read as a formula starts with a quote, so it
 * stays text. Only a plain number keeps a leading sign: "-1+cmd|..." is a
 * formula too, so anything else starting with = + - @ tab or CR is quoted.
 */
function csvSafe(value: string): string {
  if (/^[+-]?\d+(\.\d+)?$/.test(value)) return value;
  if (/^[=+\-@\t\r]/.test(value)) return `'${value}`;
  return value;
}

function csvCell(value: string): string {
  const safe = csvSafe(value);
  // A semicolon or tab is quoted too: spreadsheets in many locales split on
  // them, and the part after one would start a cell (and maybe a formula).
  return /[",;\t\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function* csvLines(rows: string[][]): Generator<string, void, void> {
  const last: { value: string; written: string }[] = [];
  for (const row of rows) {
    let separator = "";
    for (const cell of writtenCells(row, last, csvCell)) {
      yield separator + cell;
      separator = ",";
    }
    yield "\r\n";
  }
}

/** Characters XML 1.0 cannot hold at all are dropped. */
function xmlText(value: string): string {
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
  );
}

/** A column header as an element name: letters, digits, _ . -, never starting with a digit or "xml". */
export function xmlName(header: string): string {
  let name = header
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9_.-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!name) name = "field";
  if (/^[0-9.-]/.test(name) || /^xml/i.test(name)) name = `_${name}`;
  return name.slice(0, 64);
}

function* xmlRows(headers: string[], rows: string[][]): Generator<string, void, void> {
  const names = headers.map(xmlName);
  const last: { value: string; written: string }[] = [];
  for (const row of rows) {
    yield "  <row>\n";
    let i = 0;
    for (const cell of writtenCells(row, last, xmlText)) {
      yield `    <${names[i]}>${cell}</${names[i]}>\n`;
      i++;
    }
    yield "  </row>\n";
  }
}

/**
 * How many bytes a cell takes in a CSV or XML file, quotes, separators and
 * element names left out: rows that are too large by this are not written.
 */
export function dropCellBytes(format: "csv" | "xml", value: string): number {
  let bytes = Buffer.byteLength(value, "utf8");
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (format === "csv") {
      if (code === 0x22) bytes += 1;
    } else if (code === 0x26) bytes += 4;
    else if (code === 0x3c || code === 0x3e) bytes += 3;
    // What xmlText leaves out.
    else if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) bytes -= 1;
    else if (code >= 0xfffe) bytes -= 3;
    else if (code >= 0xd800 && code <= 0xdfff) {
      if (value.codePointAt(i)! > 0xffff) i++;
      else bytes -= 3;
    }
  }
  return bytes;
}

/** What one delivery adds to a file, as written there: its rows, or its document (JSON). */
export interface DropPart {
  chunks: Buffer[];
  bytes: number;
}

export async function dropPart(
  format: DropFileFormat,
  headers: string[],
  content: { rows: string[][] } | { document: unknown },
  batch: boolean
): Promise<DropPart> {
  let chunks: Buffer[];
  if ("rows" in content) {
    const { rows } = content;
    chunks = await encodeInTurns(format === "xml" ? xmlRows(headers, rows) : csvLines(rows));
  } else if (batch) {
    // As the one item of a list, without the lines of its brackets.
    chunks = [Buffer.from(JSON.stringify([content.document], null, 2).slice(2, -2))];
  } else {
    chunks = [Buffer.from(JSON.stringify(content.document, null, 2))];
  }
  return { chunks, bytes: chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0) };
}

/** What a file holds around and between its parts. */
function frame(
  format: DropFileFormat,
  headers: string[],
  batch: boolean,
  parts: number
): { start: string; between: string; end: string } {
  switch (format) {
    case "csv":
      return { start: [...csvLines([headers])].join(""), between: "", end: "" };
    case "xml":
      return {
        start: '<?xml version="1.0" encoding="UTF-8"?>\n<rows>\n',
        between: "",
        end: "</rows>\n",
      };
    case "json":
      if (!batch) return { start: "", between: "", end: "\n" };
      return parts === 0
        ? { start: "[]\n", between: "", end: "" }
        : { start: "[\n", between: ",\n", end: "\n]\n" };
  }
}

/** The size of the file these parts make. */
export function dropFileBytes(
  format: DropFileFormat,
  headers: string[],
  parts: { count: number; bytes: number },
  batch: boolean
): number {
  const { start, between, end } = frame(format, headers, batch, parts.count);
  return (
    Buffer.byteLength(start) +
    parts.bytes +
    Buffer.byteLength(between) * Math.max(parts.count - 1, 0) +
    Buffer.byteLength(end)
  );
}

export async function dropFile(
  format: DropFileFormat,
  name: string,
  headers: string[],
  parts: DropPart[],
  batch: boolean
): Promise<DropFile> {
  const { start, between, end } = frame(format, headers, batch, parts.length);
  const separator = Buffer.from(between);
  const data = await joinInTurns([
    Buffer.from(start),
    ...parts.flatMap(({ chunks }, i) => (i > 0 ? [separator, ...chunks] : chunks)),
    Buffer.from(end),
  ]);
  return { name, data, contentType: CONTENT_TYPES[format] };
}
