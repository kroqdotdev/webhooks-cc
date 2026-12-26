import { parentPort, workerData } from "node:worker_threads";
import { RE2JS } from "re2js";
import type { LineItemsSpec, ParsedAttachment } from "@webhooks-cc/sdk/email";
import { clipText } from "./clip-text.ts";
import { fitAttachment, fitRows } from "./parsing/fit.ts";
import { lineItemsFromSheets, type LineItems } from "./parsing/sheet-items.ts";
import type { ParserOutput } from "./parsing/parser.ts";

/**
 * Work that takes long in one piece, and the thread it runs on (lib/thread.ts
 * starts it): a search with a large pattern through a large text, or reading
 * the output of the attachment parser. Neither can be interrupted.
 *
 * In the tests Node runs this file as it is, so what it imports, and what
 * that imports, is a package or a path with its extension.
 */

/** Whether a pattern matches anywhere in a text. */
export interface TestJob {
  kind: "test";
  pattern: string;
  text: string;
}

/** The first group of a pattern's first match (or the whole match without a group). */
export interface FindJob {
  kind: "find";
  pattern: string;
  text: string;
}

/** Every match's named groups (or the whole match without any), between two markers. */
export interface RowsJob {
  kind: "rows";
  pattern: string;
  text: string;
  start: string | null;
  end: string | null;
  maxRows: number;
  /** Matches tried, empty ones included. */
  maxFinds: number;
  budgetMs: number;
}

export interface FoundRows {
  /** The groups' names in order; empty when the pattern has none. */
  names: string[];
  /** A value per name, or the whole match alone. */
  rows: (string | null)[][];
  /** The scan stopped at its time or find limit. */
  truncated: boolean;
}

/** The parser's output for one file, cut to what an email's result keeps of it. */
export interface FileJob {
  kind: "file";
  /** The output as JSON: the parser's own, or as it was stored. */
  json: Uint8Array;
  index: number;
  filename: string | null;
  /** Rows of a sheet and characters of text kept. */
  maxRows: number;
  maxText: number;
  /** Read line items from its sheets, too. */
  lineItems: LineItemsSpec | null;
  /** The page limit it was parsed with, when the output is to be stored. */
  storeWith: number | null;
}

/** What a file's stored parse holds: the parser's output and the page cap it ran with. */
export type StoredParse = ParserOutput & { maxPages?: number };

export interface FileRead {
  output: Pick<StoredParse, "pages" | "truncated" | "error" | "maxPages">;
  attachment: ParsedAttachment;
  /** Whether a sheet has rows past its header. */
  hasRows: boolean;
  /** The line items read from its sheets; null when none were asked for, or it has no sheet. */
  lineItems: (LineItems & { cut: boolean }) | null;
  /** The parse to store, as JSON; null for a failure that says nothing about the file. */
  stored: Uint8Array | null;
}

export type Job = TestJob | FindJob | RowsJob | FileJob;

export interface JobResults {
  test: boolean;
  find: string | null;
  rows: FoundRows;
  file: FileRead;
}

/** The text between the markers, when there are any. */
function region(text: string, start: string | null, end: string | null): string {
  let out = text;
  if (start) {
    const matcher = RE2JS.compile(start).matcher(out);
    if (!matcher.find()) return "";
    out = out.slice(matcher.end());
  }
  if (end) {
    const matcher = RE2JS.compile(end).matcher(out);
    if (matcher.find()) out = out.slice(0, matcher.start());
  }
  return out;
}

function findRows(job: RowsJob): FoundRows {
  const deadline = Date.now() + job.budgetMs;
  const regex = RE2JS.compile(job.pattern);
  const groups = regex.namedGroups() as Record<string, number>;
  const names = Object.keys(groups).sort((a, b) => groups[a] - groups[b]);
  const rows: (string | null)[][] = [];
  const matcher = regex.matcher(region(job.text, job.start, job.end));
  let finds = 0;
  while (rows.length < job.maxRows) {
    if (finds++ >= job.maxFinds || Date.now() > deadline) return { names, rows, truncated: true };
    if (!matcher.find()) break;
    // An empty match is skipped; the matcher moves on past it.
    if (matcher.end() === matcher.start()) continue;
    rows.push(
      names.length === 0
        ? [matcher.group(0) ?? null]
        : names.map((name) => matcher.group(name) ?? null)
    );
  }
  return { names, rows, truncated: false };
}

/** The first group of the first match, or the whole match when the pattern has none. */
export function firstMatch(regex: RE2JS, text: string): string | null {
  const matcher = regex.matcher(text);
  if (!matcher.find()) return null;
  return (regex.groupCount() >= 1 ? matcher.group(1) : matcher.group(0)) ?? null;
}

function readFile(job: FileJob): FileRead {
  const parsed = JSON.parse(new TextDecoder().decode(job.json)) as StoredParse;
  const { sheets, text } = parsed;
  const attachment = fitAttachment({
    index: job.index,
    filename: job.filename,
    format: parsed.format,
    pages: 0,
    ...(sheets.length > 0
      ? {
          sheets: sheets.slice(0, 50).map((sheet) => ({
            name: sheet.name,
            rows: sheet.rows.slice(0, job.maxRows),
            rowCount: sheet.rowCount,
            truncated: sheet.truncated || sheet.rows.length > job.maxRows,
          })),
        }
      : {}),
    ...(text !== null ? { text: clipText(text, job.maxText) } : {}),
    truncated: parsed.truncated,
    error: parsed.error?.code ?? null,
  });
  const lineItems =
    job.lineItems && sheets.length > 0 ? lineItemsFromSheets(job.lineItems, sheets) : null;
  return {
    output: {
      pages: parsed.pages,
      truncated: parsed.truncated,
      error: parsed.error,
      maxPages: parsed.maxPages,
    },
    attachment,
    hasRows: sheets.some((sheet) => sheet.rows.length > 1),
    lineItems: lineItems && { ...lineItems, ...fitRows(lineItems.rows) },
    stored:
      job.storeWith === null || parsed.transient
        ? null
        : new TextEncoder().encode(JSON.stringify({ ...parsed, maxPages: job.storeWith })),
  };
}

/** Runs one job here and now. */
export function runJob<J extends Job>(job: J): JobResults[J["kind"]] {
  const run = (): JobResults[Job["kind"]] => {
    switch (job.kind) {
      case "file":
        return readFile(job);
      case "rows":
        return findRows(job);
      // Not RE2JS's test(): for some patterns it takes longer than find(),
      // and tens of megabytes. find() needs time by the text and the pattern's
      // size only, and both have their limits (lib/rules.ts, lib/email-fields.ts).
      case "test":
        return RE2JS.compile(job.pattern).matcher(job.text).find();
      case "find":
        return firstMatch(RE2JS.compile(job.pattern), job.text);
    }
  };
  return run() as JobResults[J["kind"]];
}

/** What lib/thread.ts starts the thread with (an object: the bundler adds to it); importing this file starts nothing. */
export const THREAD_DATA = { thread: "webhooks-cc-jobs" };

if (parentPort && workerData?.thread === THREAD_DATA.thread) {
  const port = parentPort;
  port.on("message", (job: Job) => {
    try {
      port.postMessage({ result: runJob(job) });
    } catch (error) {
      port.postMessage({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}
