import { createHash } from "node:crypto";
import { RE2JS } from "re2js";
import {
  emailFieldIssues,
  extractEmailFields,
  MAX_EMAIL_FIELD_PATTERN_CHARS,
  type EmailField,
} from "@webhooks-cc/sdk/email";
import { compileRegex, findMs, regexFind } from "@/lib/regex";
import { apart, waitsFor } from "@/lib/thread";
import { rest } from "@/lib/turns";
import type { RequestRecord } from "@/lib/supabase/requests";

/**
 * An endpoint's named email fields as the web app runs them: the SDK's
 * field list (packages/sdk/src/email/fields.ts) with patterns run by RE2.
 * RE2 takes time linear in the text times the compiled pattern's size, so
 * both are bounded: a field reads at most 64 KB of its part (the SDK), a
 * pattern compiles to at most MAX_FIELD_PROGRAM instructions and a list to
 * MAX_FIELDS_PROGRAM, which keeps one email's fields well under a second
 * whatever the email or the pattern. The dashboard, the request routes'
 * extracts, forwarding and filters all read them through here.
 */

/** Compiled instructions one pattern may have; ordinary patterns have 10 to 80. */
export const MAX_FIELD_PROGRAM = 200;
/** Compiled instructions a whole field list may have. */
export const MAX_FIELDS_PROGRAM = 600;

/**
 * The first group of the first match (or the whole match without a group), or
 * null. A long search does not hold the event loop (lib/regex.ts).
 */
export async function re2Find(pattern: string, text: string): Promise<string | null> {
  if (pattern.length > MAX_EMAIL_FIELD_PATTERN_CHARS) return null;
  const regex = compileRegex(pattern);
  return regex && regex.programSize() <= MAX_FIELD_PROGRAM ? regexFind(regex, text) : null;
}

/**
 * The fields' values in an email. The SDK asks for its searches while it
 * reads the fields, so it is asked once for the texts, and once more with
 * what was found in them. `onSearches` hears how long the thread needs for
 * them at most.
 */
export async function findEmailFields(
  source: Parameters<typeof extractEmailFields>[0],
  fields: readonly EmailField[],
  onSearches?: (ms: number) => void
): Promise<Record<string, string | null>> {
  const searches: { pattern: string; text: string }[] = [];
  extractEmailFields(source, fields, (pattern, text) => {
    searches.push({ pattern, text });
    return null;
  });
  onSearches?.(
    searches.reduce((sum, { pattern, text }) => {
      const regex = compileRegex(pattern);
      return sum + (regex ? findMs(regex, text) : 0);
    }, 0)
  );
  const answers: (string | null)[] = [];
  for (const { pattern, text } of searches) {
    await rest();
    answers.push(await re2Find(pattern, text));
  }
  await rest();
  let asked = 0;
  return extractEmailFields(source, fields, () => answers[asked++] ?? null);
}

/** The compiled size of a pattern RE2 accepts, or null. */
function programSize(pattern: string): number | null {
  try {
    return RE2JS.compile(pattern).programSize();
  } catch {
    return null;
  }
}

/** Why a pattern cannot be a field's, or null; the usual JavaScript habits are named. */
export function fieldPatternProblem(pattern: string): string | null {
  const size = programSize(pattern);
  if (size !== null) {
    return size > MAX_FIELD_PROGRAM
      ? `too large to run quickly on every email (it compiles to ${size} steps, at most ${MAX_FIELD_PROGRAM}): use smaller repeat counts`
      : null;
  }
  if (/\(\?<?[=!]/.test(pattern)) {
    return "lookahead and lookbehind are not supported (RE2): match the text around the value and put the value in a group";
  }
  if (/\\[1-9]/.test(pattern)) return "backreferences are not supported (RE2)";
  try {
    RE2JS.compile(pattern);
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return message.replace(/^error parsing regexp: /, "");
  }
}

/** What is wrong with a field list, RE2 syntax and size included; empty when it is valid. */
export function emailFieldsProblems(fields: unknown): string[] {
  const problems = emailFieldIssues(fields, fieldPatternProblem);
  if (problems.length > 0 || !Array.isArray(fields)) return problems;
  const total = fields.reduce(
    (sum: number, field: EmailField) => sum + (programSize(field.pattern) ?? 0),
    0
  );
  return total > MAX_FIELDS_PROGRAM
    ? [
        `the patterns together compile to ${total} steps, at most ${MAX_FIELDS_PROGRAM}: use fewer or smaller patterns`,
      ]
    : [];
}

function isFieldShape(field: unknown): field is EmailField {
  return (
    !!field &&
    typeof field === "object" &&
    typeof (field as EmailField).name === "string" &&
    typeof (field as EmailField).from === "string" &&
    typeof (field as EmailField).pattern === "string"
  );
}

/** One field with only its own keys, so nothing else a client sent is stored. */
function normalize(field: EmailField): EmailField {
  return {
    name: field.name,
    from: field.from,
    ...(field.from === "header" && typeof field.header === "string"
      ? { header: field.header }
      : {}),
    pattern: field.pattern,
  };
}

/** A field list as stored: each field with only its own keys. Validate it first. */
export function normalizedEmailFields(fields: readonly EmailField[]): EmailField[] {
  return fields.map(normalize);
}

/** A stored list as fields; anything malformed is left out. */
export function storedEmailFields(value: unknown): EmailField[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isFieldShape).map(normalize);
}

/**
 * Values already found, by request id and field list. A stored email never
 * changes, and SDKs poll lists with extracts, so each email is searched once
 * per field list rather than on every read, or for every destination it goes
 * to at the same time. The values are copied out of the email's text, which a
 * cached substring would otherwise keep alive.
 */
const found = new Map<string, Found>();
interface Found {
  values: Promise<Record<string, string | null>>;
  /** How long the thread needs for it at most; 0 once it is done. */
  ms: Promise<number>;
}
const MAX_FOUND = 5000;

function cacheKey(requestId: string, fields: readonly EmailField[]): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(fields.map(normalize)))
    .digest("base64url");
  return `${requestId}:${digest}`;
}

function detached(values: Record<string, string | null>): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(values)) {
    out[name] = value === null ? null : Buffer.from(value, "utf8").toString("utf8");
  }
  return out;
}

/**
 * The fields' values for one captured email, or null for an HTTP request or
 * an endpoint with none. `cache: false` for unsaved lists (the preview), so
 * drafts do not fill the cache.
 */
export async function emailFieldValues(
  request: Pick<RequestRecord, "id" | "kind" | "email" | "headers">,
  fields: readonly EmailField[],
  options: { cache?: boolean } = {}
): Promise<Record<string, string | null> | null> {
  if (request.kind !== "email" || !request.email || fields.length === 0) return null;
  const find = async (onSearches?: (ms: number) => void) =>
    detached(
      await findEmailFields(
        { email: request.email!, headers: request.headers ?? {} },
        fields,
        onSearches
      )
    );
  if (options.cache === false) return find();
  const key = cacheKey(request.id, fields);
  let search = found.get(key);
  if (!search) {
    if (found.size >= MAX_FOUND) found.clear();
    // Whoever asks meanwhile waits for this search. It belongs to none of
    // them, so one that gives up does not end it for the others.
    const ms = Promise.withResolvers<number>();
    const values = apart(() => find(ms.resolve));
    search = { values, ms: ms.promise };
    found.set(key, search);
    values.then(
      () => (search!.ms = Promise.resolve(0)),
      () => {
        found.delete(key);
        ms.resolve(0);
      }
    );
  }
  waitsFor(await search.ms);
  return { ...(await search.values) };
}
