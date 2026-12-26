import type { Request } from "@webhooks-cc/sdk";

/** Tool output past this many characters is cut (see fitJson). */
export const MAX_OUTPUT = 32_768;

/** An email's text part is cut to this many characters in tool and resource output. */
export const MAX_EMAIL_TEXT = 8_000;

/** At most this many codes and links are listed for one email once it has to shrink. */
const MAX_EXTRACTS = 10;
/** Longest link text and URL kept in a list of links once an email has to shrink. */
const MAX_LINK_TEXT = 200;
export const MAX_LINK_URL = 2_000;
/** Addresses and attachments kept per list once an email has to shrink. */
const MAX_LIST_ITEMS = 5;

/** The address and attachment lists of an email that can be shortened. */
const EMAIL_LISTS = ["from", "to", "cc", "replyTo", "sender", "inReplyTo", "attachments"];

/**
 * Text kept while other fields can still go: the text is cut to this many
 * characters before an email drops to its essentials, and only below it once
 * the essentials alone are too big.
 */
export const TEXT_FLOOR = 2_000;

type JsonObject = Record<string, unknown>;

/** The length of `value` as tool output prints it. */
export function jsonSize(value: unknown): number {
  return JSON.stringify(value, null, 2).length;
}

/** The largest number above `low`, up to `high`, that `fits`, or `low` when none does. */
export function largestThatFits(
  low: number,
  high: number,
  fits: (candidate: number) => boolean
): number {
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** The first `end` UTF-16 units of `text`, one fewer if that would split a surrogate pair. */
export function sliceText(text: string, end: number): string {
  if (end <= 0) return "";
  if (end >= text.length) return text;
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

/** A text part cut to `MAX_EMAIL_TEXT`, and whether it was cut. */
export function cutEmailText(text: string | null): { text: string | null; cut: boolean } {
  if (text === null || text.length <= MAX_EMAIL_TEXT) return { text, cut: false };
  return { text: sliceText(text, MAX_EMAIL_TEXT), cut: true };
}

/**
 * Runs `steps` in order, each only while `root` is still over `budget`, so
 * the cheapest loss comes first. The last step must always bring it under.
 */
export function shrinkToFit(root: unknown, budget: number, steps: (() => void)[]): void {
  for (const step of steps) {
    if (jsonSize(root) <= budget) return;
    step();
  }
}

/** Replaces `holder.headers` with an empty object and a note saying how many were left out. */
export function omitHeaders(holder: JsonObject): void {
  const headers = holder.headers;
  if (headers === null || typeof headers !== "object") return;
  const count = Object.keys(headers).length;
  if (count === 0) return;
  holder.headers = {};
  holder.headersOmitted = `${count} headers left out to fit the output`;
}

/**
 * Keeps the verdicts of an email's sender checks, without what the sender's
 * DNS said about its setup and the Authentication-Results header.
 */
export function trimAuth(holder: JsonObject): void {
  const auth = holder.auth;
  if (auth && typeof auth === "object" && !Array.isArray(auth)) {
    const verdicts: JsonObject = { ...(auth as JsonObject) };
    delete verdicts.setup;
    delete verdicts.authenticationResults;
    holder.auth = verdicts;
  }
}

/** Keeps rspamd's score, threshold and action (or why there is none), without the rules. */
export function trimSpam(holder: JsonObject): void {
  const spam = holder.spam;
  if (spam && typeof spam === "object" && !Array.isArray(spam)) {
    const { score, required, action, error } = spam as JsonObject;
    holder.spam = { score, required, action, error };
  }
}

/** Keeps the first codes and links of an email and shortens long link texts and URLs. */
export function capExtracts(holder: JsonObject): void {
  if (Array.isArray(holder.codes) && holder.codes.length > MAX_EXTRACTS) {
    holder.codes = holder.codes.slice(0, MAX_EXTRACTS);
    holder.codesTruncated = true;
  }
  if (Array.isArray(holder.links)) {
    if (holder.links.length > MAX_EXTRACTS) {
      holder.links = holder.links.slice(0, MAX_EXTRACTS);
      holder.linksTruncated = true;
    }
    holder.links = (holder.links as JsonObject[]).map((link) => ({
      ...link,
      ...(typeof link.url === "string" ? { url: sliceText(link.url, MAX_LINK_URL) } : {}),
      ...(typeof link.text === "string" ? { text: sliceText(link.text, MAX_LINK_TEXT) } : {}),
    }));
  }
}

/** Keeps the first entries of each address and attachment list, with the full count beside it. */
export function capLists(holder: JsonObject): void {
  for (const key of EMAIL_LISTS) {
    const list = holder[key];
    if (Array.isArray(list) && list.length > MAX_LIST_ITEMS) {
      holder[key] = list.slice(0, MAX_LIST_ITEMS);
      holder[`${key}Total`] = list.length;
    }
  }
}

/** Line items kept of a parsed email once it has to shrink. */
const MAX_PARSED_ITEMS = 20;
/** Longest field or line item value kept once it has to shrink. */
const MAX_PARSED_VALUE = 200;
/** Sheets listed per attachment once it has to shrink. */
const MAX_PARSED_SHEETS = 10;

/**
 * Shrinks `holder.parsed` (what the endpoint's layouts found): the first line
 * items with the full count beside them, and each parsed attachment without
 * its rows and text (their counts stay); get_email with a smaller endpoint
 * or the API returns the rest.
 */
export function trimParsed(holder: JsonObject): void {
  const parsed = holder.parsed;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const next: JsonObject = { ...(parsed as JsonObject) };
  if (Array.isArray(next.lineItems)) {
    if (next.lineItems.length > MAX_PARSED_ITEMS) {
      next.lineItemsTotal = next.lineItems.length;
    }
    // Values cut too: 20 rows of 30 long columns would still be too big.
    next.lineItems = (next.lineItems.slice(0, MAX_PARSED_ITEMS) as JsonObject[]).map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key,
          typeof value === "string" ? sliceText(value, MAX_PARSED_VALUE) : value,
        ])
      )
    );
  }
  if (next.fields && typeof next.fields === "object") {
    next.fields = Object.fromEntries(
      Object.entries(next.fields as JsonObject).map(([key, value]) => [
        key,
        typeof value === "string" ? sliceText(value, MAX_PARSED_VALUE) : value,
      ])
    );
  }
  if (Array.isArray(next.attachments)) {
    next.attachments = (next.attachments as JsonObject[]).map((attachment) => {
      const { sheets, text, ...rest } = attachment;
      return {
        ...rest,
        ...(Array.isArray(sheets)
          ? {
              sheets: (sheets as JsonObject[]).slice(0, MAX_PARSED_SHEETS).map((sheet) => ({
                name: sheet.name,
                rowCount: sheet.rowCount,
              })),
              ...((sheets as unknown[]).length > MAX_PARSED_SHEETS
                ? { sheetsTotal: (sheets as unknown[]).length }
                : {}),
            }
          : {}),
        ...(typeof text === "string" ? { textLength: text.length } : {}),
      };
    });
  }
  next.trimmed = "Line items, sheet rows and attachment text were cut to fit the output.";
  holder.parsed = next;
}

/** Removes every field of `holder` except `keep`, and says so in `holder.trimmed`. */
export function keepOnly(holder: JsonObject, keep: readonly string[]): void {
  for (const key of Object.keys(holder)) {
    if (!keep.includes(key)) delete holder[key];
  }
  holder.trimmed = "The email was too big for the output, so only these fields are shown.";
}

/**
 * Cuts the string `holder[key]` to the longest start that keeps `root`
 * within `budget`, but never below `floor` characters (the root may then
 * still be over budget, for a later step), and sets `holder[flag]` when it
 * cut anything.
 */
export function cutStringToFit(
  root: unknown,
  holder: JsonObject,
  key: string,
  flag: string,
  budget: number,
  floor = 0
): void {
  const value = holder[key];
  if (typeof value !== "string" || value.length <= floor) return;
  const flagged = holder[flag] === true;
  holder[key] = "";
  holder[flag] = true;
  // The serialized slice takes the place of the two characters of "".
  const room = budget - jsonSize(root) + 2;
  const longest = largestThatFits(
    0,
    Math.min(value.length, room),
    (length) => JSON.stringify(sliceText(value, length)).length <= room
  );
  const kept = sliceText(value, Math.max(longest, floor));
  holder[key] = kept;
  if (kept.length === value.length && !flagged) delete holder[flag];
}

/** Strings are cut no shorter than this before fitJson leaves entries out. */
const MIN_TEXT = 200;

/** The most characters of a string, items of a list and entries of an object that are printed. */
interface PrintLimits {
  text: number;
  items: number;
  entries: number;
}

/** The keys of the objects read so far: listing those of a large one costs more than printing it. */
type KeyCache = Map<object, string[]>;

const NO_LIMITS: PrintLimits = { text: Infinity, items: Infinity, entries: Infinity };

/**
 * `value` as JSON cut to `limits`, or null when that is longer than `budget`.
 * It reads no further than the budget goes, so its cost follows the output
 * and never the size of `value`: the hosted server runs it on data that
 * anyone sent, in the process that serves the site.
 */
function printWithin(
  value: unknown,
  limits: PrintLimits,
  budget: number,
  keys: KeyCache = new Map()
): string | null {
  let room = budget;
  let missing = false;
  // Counts less than what is printed, so what it gives up on never fits.
  const copy = (given: unknown, depth: number): unknown => {
    const { toJSON } = (given ?? {}) as { toJSON?: unknown };
    const data: unknown = typeof toJSON === "function" ? toJSON.call(given) : given;
    if (typeof data === "string") {
      room -= Math.min(data.length, limits.text);
      return room < 0 ? "" : sliceText(data, limits.text);
    }
    if (data === null || typeof data !== "object") return data;
    // A line of its own, indented, for each item and entry.
    const line = 2 * depth + 2;
    if (Array.isArray(data)) {
      const items: unknown[] = [];
      for (const item of data) {
        if (items.length === limits.items) break;
        if ((room -= line) < 0) return null;
        if (typeof item === "string" && item.length > limits.text) missing = true;
        items.push(copy(item, depth + 1));
      }
      if (items.length < data.length) missing = true;
      return items;
    }
    const entries: [string, unknown][] = [];
    const flags: [string, unknown][] = [];
    if (!keys.has(data)) keys.set(data, Object.keys(data));
    for (const key of keys.get(data)!) {
      const child = (data as JsonObject)[key];
      if (child === undefined) continue;
      if (entries.length === limits.entries) {
        missing = true;
        break;
      }
      if ((room -= line + key.length) < 0) return null;
      if (typeof child === "string" && child.length > limits.text) {
        flags.push([`${key}Truncated`, true]);
      } else if (Array.isArray(child) && child.length > limits.items) {
        flags.push([`${key}Total`, child.length]);
      }
      entries.push([key, copy(child, depth + 1)]);
    }
    return Object.fromEntries([...entries, ...flags]);
  };
  const data = copy(value, 1);
  if (room < 0) return null;
  const whole = data !== null && typeof data === "object" && !Array.isArray(data);
  const text = JSON.stringify(missing && whole ? { ...data, truncated: true } : data, null, 2);
  return text.length <= budget ? text : null;
}

/** Whether `value` as tool output prints it takes at most `budget` characters. */
export function fits(value: unknown, budget: number): boolean {
  return printWithin(value, NO_LIMITS, budget) !== null;
}

/**
 * `value` as JSON of at most `budget` characters, whatever it holds. When it
 * is longer, its longest strings are cut to one length, the largest that
 * fits, each with `<key>Truncated: true` in the same object. When that is not
 * enough, every list keeps only its first items, with the full count in
 * `<key>Total`, and at last every object only its first entries.
 * `truncated: true` on the whole says that items or entries, or the text of a
 * list's items, are missing.
 */
export function fitJson(value: unknown, budget: number): string {
  const keys: KeyCache = new Map();
  const print = (limits: Partial<PrintLimits>) =>
    printWithin(value, { ...NO_LIMITS, ...limits }, budget, keys);
  // Near enough the largest: it stops once the output is 98% full.
  const longest = (low: number, high: number, limits: (count: number) => Partial<PrintLimits>) => {
    let best = print(limits(low));
    while (best !== null && low < high && best.length < 0.98 * budget) {
      const count = Math.ceil((low + high) / 2);
      const text = print(limits(count));
      if (text === null) high = count - 1;
      else [low, best] = [count, text];
    }
    return best;
  };
  // The shortest item, a digit, takes 6 characters with its line.
  const most = Math.floor(budget / 6);
  return (
    print({}) ??
    longest(MIN_TEXT, budget, (text) => ({ text })) ??
    longest(1, most, (items) => ({ text: MIN_TEXT, items })) ??
    longest(0, most, (count) => ({ text: MIN_TEXT, items: count, entries: count })) ??
    "{}"
  );
}

/** Keeps only the first entry of the list `holder[key]`, with the full count in `${key}Total`. */
export function keepFirst(holder: JsonObject, key: string): void {
  const list = holder[key];
  if (!Array.isArray(list) || list.length <= 1) return;
  holder[`${key}Total`] = holder[`${key}Total`] ?? list.length;
  holder[key] = list.slice(0, 1);
}

type CompactableRequest = Pick<Request, "kind" | "body" | "bodyRaw" | "email">;

/** An email as `compactRequest` returns it: no raw message, no HTML part, the text cut. */
export interface CompactEmailRequest {
  kind: "email";
  rawMessageOmitted: string;
  [field: string]: unknown;
}

/** Fields of `email` kept when an email in a request has to shrink to its essentials. */
const ESSENTIAL_EMAIL_FIELDS = [
  "subject",
  "from",
  "fromTotal",
  "tag",
  "date",
  "text",
  "textTruncated",
  "textFromHtml",
  "htmlSize",
  "spam",
];

/**
 * A request as tools and resources return it. HTTP requests come back as
 * they are. An email's `body` is the raw MIME message (up to 1 MB) and its
 * HTML part can reach 256 KB, either of which would use up the output
 * budget: both are left out and the text part is cut. An email that is still
 * too big loses its headers, then the sender's DNS setup and the
 * Authentication-Results header (keeping the verdicts), then the rules of
 * its spam verdict (keeping the score), then the extra entries of its sender, address
 * and attachment lists, then text down to TEXT_FLOOR characters, then
 * everything but its subject, first sender, tag, date and as much text as
 * then fits, and at last part of its subject, so it always fits a list on
 * its own.
 * `size` keeps the message's size in bytes, and `get_email` returns the HTML.
 */
export function compactRequest<T extends CompactableRequest>(request: T): T | CompactEmailRequest {
  if (request.kind !== "email") return request;
  const compact: JsonObject = { ...request };
  delete compact.body;
  delete compact.bodyRaw;
  compact.rawMessageOmitted =
    "The raw message and the HTML part are left out; size is the message size in bytes. get_email returns the HTML.";
  if (!request.email) return compact as CompactEmailRequest;

  const { html, ...rest } = request.email;
  const { text, cut } = cutEmailText(rest.text);
  const restoreText = () => {
    email.text = text;
    if (cut) email.textTruncated = true;
    else delete email.textTruncated;
  };
  const email: JsonObject = {
    ...rest,
    text,
    ...(cut ? { textTruncated: true } : {}),
    htmlSize: html?.length ?? 0,
  };
  compact.email = email;
  // Measured as an item of a cut list, the deepest place tools print it.
  const root = { items: [compact], truncated: true, total: 1_000, returned: 1_000 };
  const budget = MAX_OUTPUT - 128;
  shrinkToFit(root, budget, [
    () => trimParsed(compact),
    () => omitHeaders(compact),
    () => trimAuth(email),
    () => trimSpam(email),
    () => capLists(email),
    () => cutStringToFit(root, email, "text", "textTruncated", budget, TEXT_FLOOR),
    // Down to the essentials there may be room for more of the text again.
    () => {
      keepOnly(email, ESSENTIAL_EMAIL_FIELDS);
      keepFirst(email, "from");
      restoreText();
      cutStringToFit(root, email, "text", "textTruncated", budget);
    },
    () => cutStringToFit(root, email, "subject", "subjectTruncated", budget),
  ]);
  return compact as CompactEmailRequest;
}
