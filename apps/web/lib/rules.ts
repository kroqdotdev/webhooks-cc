import { RE2JS } from "re2js";
import { compileRegex, regexTest } from "@/lib/regex";
import { rest } from "@/lib/turns";
import {
  conditionsIssues,
  evaluateCondition,
  globToRegexSource,
  MAX_PATTERN_CHARS,
  type Condition,
  type ConditionGroup,
  type RuleSubject,
  type ValidateOptions,
} from "@webhooks-cc/sdk";

/**
 * Conditions as the web app evaluates them: the SDK's rule language
 * (packages/sdk/src/rules.ts, the same vectors as the receiver) with
 * regular expressions run by RE2. JavaScript's RegExp backtracks, and these
 * patterns run against whatever anyone sends to an endpoint; RE2 takes time
 * linear in the input, as the receiver does (handlers/patterns.rs).
 */

/**
 * RE2 takes time linear in the text times the compiled pattern, and these
 * run against bodies of up to a megabyte: a pattern may compile to at most
 * this many instructions (ordinary ones have 10 to 80), and is only tried
 * on the first MAX_REGEX_TEXT_CHARS of a value.
 */
export const MAX_REGEX_PROGRAM = 200;
const MAX_REGEX_TEXT_CHARS = 262_144;

/**
 * The longest source compiled. Patterns are held to MAX_PATTERN_CHARS when
 * saved and evaluated, but a glob reaches the tester as the regex it
 * expands to (each `*` becomes `[^/]*`), up to five times as long.
 */
const MAX_SOURCE_CHARS = MAX_PATTERN_CHARS * 5 + 8;

/**
 * Searches `text` with an RE2 pattern; a pattern that does not compile never
 * matches. A long search does not hold the event loop (lib/regex.ts).
 */
export async function regexMatches(pattern: string, text: string): Promise<boolean> {
  if (pattern.length > MAX_SOURCE_CHARS) return false;
  const regex = compileRegex(pattern);
  if (!regex || regex.programSize() > MAX_REGEX_PROGRAM) return false;
  return regexTest(regex, text.slice(0, MAX_REGEX_TEXT_CHARS));
}

/** Why a pattern is not valid RE2, or null when it is. */
export function regexProblem(pattern: string): string | null {
  return pattern.length > MAX_PATTERN_CHARS
    ? `longer than ${MAX_PATTERN_CHARS} characters`
    : sourceProblem(compiled(pattern), "use smaller repeat counts");
}

/** Why a glob cannot run as the regex it expands to, or null when it can. */
export function globProblem(glob: string): string | null {
  return sourceProblem(compiled(globSource(glob)), "use a shorter glob");
}

const globSource = (glob: string) => `(?s)${globToRegexSource(glob)}`;

/** The compiled pattern, or why it does not compile. */
function compiled(source: string): RE2JS | string {
  if (source.length > MAX_SOURCE_CHARS) return `longer than ${MAX_PATTERN_CHARS} characters`;
  try {
    return RE2JS.compile(source);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return message.replace(/^error parsing regexp: /, "");
  }
}

function sourceProblem(regex: RE2JS | string, hint: string): string | null {
  if (typeof regex === "string") return regex;
  const size = regex.programSize();
  return size > MAX_REGEX_PROGRAM
    ? `too large to run quickly on every request (it compiles to ${size} steps, at most ${MAX_REGEX_PROGRAM}): ${hint}`
    : null;
}

/**
 * Checks the patterns of an endpoint's response rules, all with one of these.
 * The receiver reads them with Rust's regex-syntax, which knows a little less
 * than RE2 or gives it another meaning, and what is saved has to give the right
 * answer there every time (apps/receiver-rs/src/handlers/patterns.rs).
 * packages/sdk/conformance/patterns.json has cases for both.
 */
export function responsePatternChecks(): Pick<ValidateOptions, "checkRegex" | "checkGlob"> {
  // What compiling all of them may take, here and in the receiver, is
  // limited, and judged before they are compiled.
  let left = MAX_COMPILE_COST;
  let count = 0;
  const problem = (source: string, cost: number, hint: string): string | null => {
    if (++count > MAX_RESPONSE_PATTERNS) return TOO_MANY;
    left -= PATTERN_COST + source.length / 2 + cost;
    if (left < 0) return TOO_COSTLY;
    const regex = compiled(source);
    if (typeof regex === "string") return regex;
    left -= regex.programSize() / 2;
    return sourceProblem(regex, hint) ?? receiverSizeProblem(regex);
  };
  return {
    checkRegex: (pattern) => {
      if (pattern.length > MAX_PATTERN_CHARS) return regexProblem(pattern);
      return (
        problem(pattern, classCost(pattern), "use smaller repeat counts") ??
        receiverSyntaxProblem(pattern)
      );
    },
    checkGlob: (glob) => problem(globSource(glob), 0, "use a shorter glob"),
  };
}

/** The receiver tries no more of an endpoint (MAX_PATTERNS in handlers/patterns.rs). */
export const MAX_RESPONSE_PATTERNS = 50;
const TOO_MANY = `an endpoint can have at most ${MAX_RESPONSE_PATTERNS} patterns and regular expressions in all its rules together, switched-off rules included`;
/** In microseconds, about. 50 ordinary patterns take a tenth of it. */
const MAX_COMPILE_COST = 45_000;
const TOO_COSTLY =
  "the patterns of all rules together are too large: use fewer of them, or fewer classes such as \\p{L} and wide ranges such as [一-龥] with (?i)";
const PATTERN_COST = 50;
/** Each [...], \D, \S and \W. */
const SET_COST = 10;
/** Each side of a |. */
const ALTERNATIVE_COST = 2;
/** Each \p{...}, alone and where it is joined with others or their other case. */
const CLASS_COST = 50;
const JOINED_CLASS_COST = 250;
/** Each character of a range, with (?i). */
const FOLDED_CHARACTER_COST = 0.025;

/** About what the classes of the pattern take to compile, by a look at it. */
function classCost(pattern: string): number {
  const folds = /\(\?[a-zA-Z]*i/.test(pattern);
  const classes = pattern.match(/\\p(?:\{\w+\})?/gi) ?? [];
  const sets = pattern.match(/\[|\\[DSW]/g) ?? [];
  const alternatives = pattern.split("|");
  const joined = folds || pattern.includes("[");
  const cost =
    SET_COST * sets.length +
    ALTERNATIVE_COST * alternatives.length +
    (joined ? JOINED_CLASS_COST : CLASS_COST) * classes.length;
  if (!folds) return cost;
  let characters = 0x10ffff * classes.filter((name) => /any/i.test(name)).length;
  // Each a-z, in brackets or not.
  const one = String.raw`(\\x\{[\da-f]+\}|\\x[\da-f]{2}|\\?.)`;
  for (const [, from, to] of pattern.matchAll(new RegExp(`${one}-(?=${one})`, "giu")))
    characters += Math.max(0, codeOf(to) - codeOf(from));
  return cost + FOLDED_CHARACTER_COST * characters;
}

const codeOf = (character: string): number =>
  /^\\x./i.test(character)
    ? parseInt(character.replace(/[^\da-f]/gi, ""), 16)
    : character.codePointAt(character.length > 1 && character[0] === "\\" ? 1 : 0)!;

/** Three quarters of what the receiver takes (PATTERN_BYTES in handlers/patterns.rs). */
const MAX_RECEIVER_BYTES = 96 * 1024;

/** Judged by an upper bound of what the pattern takes there, from the program RE2 makes of it. */
function receiverSizeProblem(regex: RE2JS): string | null {
  let bytes = 600;
  for (const { op, runes, arg } of regex.re2Input.prog.inst) {
    if (op < RUNE || op > RUNE_ANY_NOT_NL) bytes += 48;
    else if (op > RUNE1) bytes += 370;
    else if (runes.length === 1) bytes += arg & FOLD_CASE ? 200 : 48;
    else {
      bytes += 48 + 5 * runes.length;
      // Past ASCII it reads bytes of UTF-8: a step for each start of a
      // character that a range begins or ends in.
      const starts = new Set<string>();
      for (const rune of runes) {
        for (const shift of rune > 0xffff ? [6, 12, 18] : rune > 0x7ff ? [6, 12] : [6])
          if (rune > 0x7f) starts.add(`${shift}:${rune >> shift}`);
      }
      if (starts.size > 0) bytes += 225 + 36 * starts.size;
    }
    if (bytes > MAX_RECEIVER_BYTES) return TOO_LARGE;
  }
  return null;
}
const TOO_LARGE =
  "a class of many characters, such as \\p{L}, can appear only a few times in one pattern, and a count such as {5} counts each repeat: use + instead of a count, as in \\p{L}+, or use fewer such classes";
// The instructions of RE2JS that read a character, and their flag.
const [RUNE, RUNE1, RUNE_ANY_NOT_NL, FOLD_CASE] = [8, 9, 11, 1];

function receiverSyntaxProblem(pattern: string): string | null {
  const cannot = (what: string, instead: string) =>
    `${what} does not work in a response rule: ${instead}`;
  let inClass = false;
  for (let i = 0; i < pattern.length;) {
    const tail = pattern.slice(i);
    // An escape, or a class such as [:alpha:].
    const item =
      /^\\(?:[pPx]\{[^}]*\}|[pP]?.)/u.exec(tail)?.[0] ??
      (inClass ? /^\[:\^?\w+:\]/.exec(tail)?.[0] : undefined);
    if (item) {
      if (/^\\[QCE]/.test(item)) return cannot(item, "write the characters themselves");
      if (/^\\[0-7]/.test(item)) return cannot(item, "write the character as \\x and its code");
      if (/^\\[<>]/.test(item)) return cannot(item, `write ${item[1]}`);
      if (/^\\[pP]\{\^/.test(item)) return cannot(item, "write \\P{...} for what is not in it");
      i += item.length;
      const many = /^(?:\\[dswpP]|\[)/i.test(item);
      if (inClass && many && /^-[^\]]/.test(pattern.slice(i)))
        return cannot(`- after ${item} in brackets`, "write \\-");
    } else if (inClass) {
      const operator = /^(?:\[|&&|--|~~)/.exec(tail)?.[0];
      if (operator) return cannot(`${operator} in brackets`, `write \\${[...operator].join("\\")}`);
      if (tail[0] === "]") inClass = false;
      i++;
    } else if (tail[0] === "[") {
      if (/^\[\^?\]-[^\]]/.test(tail)) return cannot("- after ] in brackets", "write \\-");
      inClass = true;
      // A ] that comes first stands for itself.
      i += /^\[\^?\]?/.exec(tail)![0].length;
    } else {
      const flags = /^(\(\?[a-zA-Z-]+\))[*+?{]/.exec(tail)?.[1];
      if (flags) return cannot(`a repeat after ${flags}`, `put ${flags} after the repeat`);
      const repeat = /^\{\d+(?:,\d*)?\}/.exec(tail)?.[0];
      if (tail[0] === "{" && !repeat) return cannot("{", "write \\{");
      i += repeat?.length ?? 1;
    }
  }
  return null;
}

/**
 * Evaluates conditions with RE2, resting between them: each may read a body
 * of a megabyte.
 */
export async function conditionsHold(
  group: ConditionGroup,
  subject: RuleSubject
): Promise<boolean> {
  if (group.conditions.length === 0) return true;
  const any = group.logic === "or";
  for (const condition of group.conditions) {
    if ((await conditionHolds(condition, subject)) === any) return any;
    await rest();
  }
  return !any;
}

/**
 * One condition, as the SDK evaluates it. The SDK asks for its searches while
 * it evaluates, so those are noted first and run in their order. No condition
 * with a search is negated: it holds as soon as one text matches, and what
 * comes after that is not searched.
 */
async function conditionHolds(condition: Condition, subject: RuleSubject): Promise<boolean> {
  // One condition has one pattern.
  let pattern = "";
  const texts = new Set<string>();
  const unmatched = evaluateCondition(condition, subject, {
    regex: (source, text) => {
      pattern = source;
      texts.add(text);
      return false;
    },
  });
  for (const text of texts) {
    await rest();
    if (await regexMatches(pattern, text)) return true;
  }
  return unmatched;
}

/**
 * Problems with conditions for `use`, with RE2 checking regular expressions.
 * All rules of an endpoint are checked with the same `patterns`.
 */
export function conditionProblems(
  conditions: unknown,
  use: "response" | "filter",
  prefix = "conditions",
  patterns = use === "response"
    ? responsePatternChecks()
    : { checkRegex: regexProblem, checkGlob: globProblem }
): string[] {
  return conditionsIssues(conditions, { use, ...patterns }, prefix);
}
