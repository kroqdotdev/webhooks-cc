import { RE2JS } from "re2js";
import { layoutIssues } from "@webhooks-cc/sdk";
import {
  htmlToText,
  MAX_LINE_ITEMS,
  type Layout,
  type LineItemsSpec,
} from "@webhooks-cc/sdk/email";
import { conditionsHold, globProblem, regexProblem } from "@/lib/rules";
import { fieldPatternProblem, findEmailFields, MAX_FIELD_PROGRAM } from "@/lib/email-fields";
import { compileRegex, findMs, testMs } from "@/lib/regex";
import { ruleSubjectFor } from "@/lib/request-context";
import type { RequestRecord } from "@/lib/supabase/requests";
import { runOnThread, SHORT_MS } from "@/lib/thread";
import type { RowsJob } from "@/lib/thread-jobs";
import { clipText, MAX_CELL_CHARS } from "./fit";
import type { LineItems } from "./sheet-items";

/**
 * Layouts as the server runs them: which one an email matches (the rule
 * language), its fields (RE2, as email fields) and its line items (an RE2
 * pattern with named groups found again and again, or a sheet's rows with a
 * column mapping). Every pattern is RE2 with a bounded program, and every
 * text read is bounded, so a layout cannot stall the parse worker however
 * hostile the email.
 */

/** Text a line-item pattern reads at most (RE2 in JavaScript runs about 1 ms per KB for a long pattern). */
const MAX_LINE_ITEM_TEXT = 64 * 1024;
/** A layout list's patterns together (fields, line items, match regexes), in compiled steps. */
const MAX_LAYOUTS_PROGRAM = 20_000;

function programSize(pattern: string): number {
  try {
    return RE2JS.compile(pattern).programSize();
  } catch {
    return 0;
  }
}

/**
 * What is wrong with a layout list, RE2 syntax and size included; empty when
 * valid. A list may be longer than the plan's cap: layouts past it are kept
 * but not matched (chooseLayout), so a downgrade never blocks editing.
 */
export function layoutsProblems(layouts: unknown): string[] {
  const problems = layoutIssues(layouts, fieldPatternProblem, {
    checkRegex: regexProblem,
    checkGlob: globProblem,
  });
  if (problems.length > 0 || !Array.isArray(layouts)) return problems;
  let total = 0;
  for (const layout of layouts as Layout[]) {
    for (const condition of layout.match?.conditions ?? []) {
      if (condition.op === "regex" && typeof condition.value === "string") {
        total += programSize(condition.value);
      }
    }
    for (const field of layout.fields ?? []) total += programSize(field.pattern);
    const spec = layout.lineItems;
    if (spec && spec.from !== "attachment") {
      for (const pattern of [spec.pattern, spec.start, spec.end]) {
        if (pattern) total += programSize(pattern);
      }
    }
  }
  return total > MAX_LAYOUTS_PROGRAM
    ? [`the patterns together are too large (${total} steps, at most ${MAX_LAYOUTS_PROGRAM})`]
    : [];
}

export { storedLayouts } from "./stored";
export { attachmentMatcher, lineItemsFromSheets, type LineItems } from "./sheet-items";

/**
 * The first enabled layout among the first `cap` (layouts past the plan's
 * cap are kept but not used) whose match holds, or null; null too once
 * `outOfTime` says so.
 */
export async function chooseLayout(
  layouts: readonly Layout[],
  cap: number,
  request: RequestRecord,
  emailFields: Record<string, string | null> | null = null,
  outOfTime: () => boolean = () => false
): Promise<Layout | null> {
  const subject = ruleSubjectFor(request, emailFields);
  for (const layout of layouts.slice(0, Math.max(cap, 0))) {
    // Out of time: no layout rather than a stalled worker.
    if (outOfTime()) return null;
    if (layout.enabled === false) continue;
    const conditions = layout.match?.conditions ?? [];
    if (
      conditions.length === 0 ||
      (await conditionsHold(
        { logic: layout.match?.logic === "or" ? "or" : "and", conditions },
        subject
      ))
    ) {
      return layout;
    }
  }
  return null;
}

export async function layoutFieldValues(
  request: RequestRecord,
  layout: Layout
): Promise<Record<string, string | null>> {
  if (!request.email || !layout.fields?.length) return {};
  return findEmailFields({ email: request.email, headers: request.headers ?? {} }, layout.fields);
}

/** A line-item pattern, when it compiles within its size limit. */
function compile(pattern: string | undefined): RE2JS | null {
  const regex = pattern ? compileRegex(pattern) : null;
  return regex && regex.programSize() <= MAX_FIELD_PROGRAM * 5 ? regex : null;
}

function clip(value: string | null): string | null {
  return value === null ? null : clipText(value, MAX_CELL_CHARS);
}

/** Line items read from text stop after this long. */
export const LINE_ITEMS_BUDGET_MS = 2_000;
/** Finds of a line-item pattern per email, empty ones included. */
const MAX_FINDS = MAX_LINE_ITEMS * 4;

/**
 * Rows from a pattern with named groups found again and again in the email's
 * text or HTML, on a thread (lib/thread.ts). Bounded in time (`budgetMs`,
 * from when the scan starts) and in finds; a scan cut short says so
 * (`truncated`).
 *
 * How long a scan takes depends on its matches, not only on the text's length.
 * It first gets half of what a short job may take, the other half being for its
 * last find, which cannot be stopped; one that needs more is run as a long job.
 */
export async function lineItemsFromText(
  request: RequestRecord,
  spec: LineItemsSpec,
  budgetMs = LINE_ITEMS_BUDGET_MS
): Promise<LineItems> {
  const email = request.email;
  const regex = compile(spec.pattern);
  if (!email || !regex) return { rows: [], columns: [] };
  const source = spec.from === "html" ? htmlToText(email.html ?? "") : (email.text ?? "");
  // Cut on a code point: a capture running to the cut must not end in half an emoji.
  const text = clipText(source, MAX_LINE_ITEM_TEXT);
  const start = compile(spec.start);
  const end = compile(spec.end);
  const oneFindMs = [start, end].reduce(
    (sum, marker) => sum + (marker ? testMs(marker, text) : 0),
    findMs(regex, text)
  );
  const job: RowsJob = {
    kind: "rows",
    pattern: regex.pattern(),
    text,
    start: start?.pattern() ?? null,
    end: end?.pattern() ?? null,
    maxRows: MAX_LINE_ITEMS,
    maxFinds: MAX_FINDS,
    budgetMs,
  };
  const half = SHORT_MS / 2;
  let found =
    oneFindMs <= half
      ? await runOnThread({ ...job, budgetMs: Math.min(half, budgetMs) }, oneFindMs + half)
      : null;
  if (!found || (found.truncated && budgetMs > half)) {
    found = await runOnThread(job, Math.max(oneFindMs + budgetMs, SHORT_MS + 1));
  }
  const columns = found.names.length === 0 ? ["value"] : found.names;
  return {
    // Entries, not assignment: a group named __proto__ stays a column.
    rows: found.rows.map((row) =>
      Object.fromEntries(columns.map((name, i) => [name, clip(row[i] ?? null)]))
    ),
    columns,
    ...(found.truncated ? { truncated: true } : {}),
  };
}
