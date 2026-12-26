import type { ParsedAttachment, ParsedEmail } from "@webhooks-cc/sdk/email";

/**
 * Keeps a parsed result small enough to travel with the email: it goes into
 * every delivery's JSON, the dashboard and the API, while the full parse of
 * each file stays in object storage. Senders control every byte of an
 * attachment, so the inline result is cut by bytes, not only by rows.
 */

/** The parsed result inline, as JSON, at most. */
export const MAX_PARSED_BYTES = 1024 * 1024;
/** One attachment's inline rows and text together, at most. */
export const MAX_ATTACHMENT_BYTES = 256 * 1024;
/** One cell or line item value, in characters. */
export const MAX_CELL_CHARS = 1000;
/** Line item columns kept, and a column name's length. */
const MAX_COLUMNS = 30;
const MAX_COLUMN_CHARS = 100;

/**
 * The first `max` UTF-16 units of `text`, one fewer when that would split a
 * surrogate pair: half an emoji is not valid JSON for Postgres.
 */
export function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/**
 * Column names cut to `max` characters and made distinct: a repeated name
 * gets _2, _3 after it, within the same length.
 */
export function uniqueNames(names: readonly string[], max = MAX_COLUMN_CHARS): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    let candidate = clipText(name, max);
    for (let n = 2; used.has(candidate); n++) {
      const suffix = `_${n}`;
      candidate = clipText(name, max - suffix.length) + suffix;
    }
    used.add(candidate);
    return candidate;
  });
}

function size(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** One attachment's sheets and text cut to its share of the budget. */
export function fitAttachment(
  attachment: ParsedAttachment,
  budget = MAX_ATTACHMENT_BYTES
): ParsedAttachment {
  let used = 0;
  let truncated = attachment.truncated ?? false;
  const sheets = attachment.sheets?.map((sheet) => {
    const rows: string[][] = [];
    for (const row of sheet.rows) {
      const cells = row.map((cell) => clipText(cell, MAX_CELL_CHARS));
      const bytes = size(cells);
      if (used + bytes > budget) {
        truncated = true;
        return { ...sheet, rows, truncated: true };
      }
      used += bytes;
      rows.push(cells);
    }
    return { ...sheet, rows };
  });
  let text = attachment.text;
  if (typeof text === "string") {
    const room = Math.max(budget - used, 0);
    if (Buffer.byteLength(text) > room) {
      // Characters can be up to 4 bytes; cut by characters, then check.
      text = clipText(text, room);
      while (Buffer.byteLength(text) > room) text = clipText(text, Math.floor(text.length * 0.9));
      truncated = true;
    }
  }
  return {
    ...attachment,
    ...(sheets ? { sheets } : {}),
    ...(attachment.text !== undefined ? { text } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

/** Line items that alone could never fit the result, halved as fitParsed() halves them. */
export function fitRows<T>(rows: T[]): { rows: T[]; cut: boolean } {
  let kept = rows;
  while (kept.length > 0 && size(kept) > MAX_PARSED_BYTES) {
    kept = kept.slice(0, Math.floor(kept.length / 2));
  }
  return { rows: kept, cut: kept.length < rows.length };
}

/**
 * The whole result, whose attachments are each within their own budget
 * (fitAttachment), within MAX_PARSED_BYTES: while it is too large, the
 * attachments' rows and text go (their counts stay), then line items from the
 * end. `truncated` says something was cut; the stored parse has all of it.
 * `cut` says that line items were cut before (fitRows).
 */
export function fitParsed(parsed: ParsedEmail, cut = false): ParsedEmail {
  // Columns: at most 30, with short names; a column name can be the
  // sender's (a sheet's header), so it is cut like a value.
  const names = parsed.lineItemColumns.length
    ? parsed.lineItemColumns
    : [...new Set(parsed.lineItems.flatMap((row) => Object.keys(row)))];
  const kept = names.slice(0, MAX_COLUMNS);
  const shortNames = uniqueNames(kept);
  const short = new Map(kept.map((name, i) => [name, shortNames[i]]));
  const lineItems = parsed.lineItems.map((row) =>
    Object.fromEntries(
      kept
        .filter((name) => Object.prototype.hasOwnProperty.call(row, name))
        .map((name) => {
          const value = row[name];
          return [short.get(name)!, value === null ? null : clipText(value, MAX_CELL_CHARS)];
        })
    )
  );
  let result: ParsedEmail = {
    ...parsed,
    lineItems,
    lineItemColumns: parsed.lineItemColumns.length ? kept.map((name) => short.get(name)!) : [],
  };
  if (!cut && size(result) <= MAX_PARSED_BYTES) return result;
  result = {
    ...result,
    truncated: true,
    attachments: result.attachments.map(({ sheets, text, ...rest }) => ({
      ...rest,
      ...(sheets
        ? {
            sheets: sheets.map((sheet) => ({
              name: sheet.name,
              rows: [],
              rowCount: sheet.rowCount,
              truncated: true,
            })),
          }
        : {}),
      ...(text !== undefined ? { text: null } : {}),
      truncated: true,
    })),
  };
  if (size(result) <= MAX_PARSED_BYTES) return result;
  // Line items last: halve until they fit.
  let keep = result.lineItems.length;
  while (
    keep > 0 &&
    size({ ...result, lineItems: result.lineItems.slice(0, keep) }) > MAX_PARSED_BYTES
  ) {
    keep = Math.floor(keep / 2);
  }
  return { ...result, lineItems: result.lineItems.slice(0, keep) };
}
