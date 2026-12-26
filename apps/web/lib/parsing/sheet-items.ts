import { RE2JS } from "re2js";
import { globToRegexSource } from "@webhooks-cc/sdk";
import { MAX_LINE_ITEM_COLUMNS, MAX_LINE_ITEMS, type LineItemsSpec } from "@webhooks-cc/sdk/email";
import { clipText, MAX_CELL_CHARS, uniqueNames } from "./fit.ts";
import type { ParserSheet } from "./parser.ts";

/**
 * Line items from a parsed spreadsheet or CSV. Runs on the thread that reads
 * the parser's output (lib/thread-jobs.ts).
 */

/** Line items and their columns in order (stored JSON objects do not keep key order). */
export interface LineItems {
  rows: Record<string, string | null>[];
  columns: string[];
  /** The scan stopped at its time or find limit. */
  truncated?: boolean;
}

/** A sheet's columns kept without a mapping, and a column name's length. */
const MAX_SHEET_COLUMNS = MAX_LINE_ITEM_COLUMNS;
const MAX_COLUMN_NAME = 100;

/** A file-name wildcard as RE2 (never RegExp: file names come from senders). */
function globToRegex(glob: string): { test: (name: string) => boolean } {
  try {
    const regex = RE2JS.compile(`(?i)${globToRegexSource(glob.slice(0, 200))}`);
    return { test: (name: string) => regex.matcher(name.slice(0, 1000)).find() };
  } catch {
    return { test: () => false };
  }
}

/** Whether a file name matches a line-item spec's `attachment` wildcard (any file when it has none). */
export function attachmentMatcher(glob: string | undefined): (name: string) => boolean {
  if (!glob) return () => true;
  const regex = globToRegex(glob);
  return (name) => regex.test(name);
}

/** A row's value in a column, cut to a cell's length; null without one. */
function cellOf(row: readonly string[], index: number | null): string | null {
  const value = index === null ? undefined : row[index];
  return value === undefined || value === null ? null : clipText(value, MAX_CELL_CHARS);
}

/** Column letters (A, B, ..., AA) as a zero-based index, or null. */
function columnLetterIndex(column: string): number | null {
  if (!/^[A-Za-z]{1,3}$/.test(column)) return null;
  let index = 0;
  for (const ch of column.toUpperCase()) index = index * 26 + (ch.charCodeAt(0) - 64);
  return index - 1;
}

/**
 * Rows from one parsed spreadsheet or CSV: the first row is the header; each
 * further row becomes an item with the mapped columns (or every column by
 * its header).
 */
export function lineItemsFromSheets(
  spec: LineItemsSpec,
  sheets: readonly ParserSheet[]
): LineItems {
  const sheet = spec.sheet
    ? sheets.find((s) => (s.name ?? "").toLowerCase() === spec.sheet!.toLowerCase())
    : sheets[0];
  if (!sheet || sheet.rows.length === 0) return { rows: [], columns: [] };
  const header = sheet.rows[0].map((cell) => cell.trim());
  const columns =
    spec.columns && spec.columns.length > 0
      ? spec.columns.map((column) => {
          const byHeader = header.findIndex(
            (cell) => cell.toLowerCase() === column.column.trim().toLowerCase()
          );
          return {
            name: column.name,
            index: byHeader >= 0 ? byHeader : columnLetterIndex(column.column),
          };
        })
      : // Every column by its header, as many as a mapping may have, with
        // short and distinct names: the header is the sender's.
        uniqueNames(
          header.slice(0, MAX_SHEET_COLUMNS).map((cell, index) => cell || `column${index + 1}`),
          MAX_COLUMN_NAME
        ).map((name, index) => ({ name, index }));
  // Entries, not assignment: a header named __proto__ stays a column.
  const rows = sheet.rows
    .slice(1, MAX_LINE_ITEMS + 1)
    .map((row) =>
      Object.fromEntries(columns.map((column) => [column.name, cellOf(row, column.index)]))
    );
  return { rows, columns: [...new Set(columns.map((column) => column.name))] };
}
