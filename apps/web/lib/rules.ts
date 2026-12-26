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
} from "@webhooks-cc/sdk";

/**
 * Conditions as the web app evaluates them: the SDK's rule language
 * (packages/sdk/src/rules.ts, the same vectors as the receiver) with
 * regular expressions run by RE2. JavaScript's RegExp backtracks, and these
 * patterns run against whatever anyone sends to an endpoint; RE2 takes time
 * linear in the input, as the receiver's `regex` crate does.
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
  if (pattern.length > MAX_PATTERN_CHARS) return `longer than ${MAX_PATTERN_CHARS} characters`;
  return sourceProblem(pattern, "use smaller repeat counts");
}

/** Why a glob cannot run as the regex it expands to, or null when it can. */
export function globProblem(glob: string): string | null {
  return sourceProblem(`(?s)${globToRegexSource(glob)}`, "use a shorter glob");
}

function sourceProblem(source: string, hint: string): string | null {
  if (source.length > MAX_SOURCE_CHARS) return `longer than ${MAX_PATTERN_CHARS} characters`;
  try {
    const size = RE2JS.compile(source).programSize();
    return size > MAX_REGEX_PROGRAM
      ? `too large to run quickly on every request (it compiles to ${size} steps, at most ${MAX_REGEX_PROGRAM}): ${hint}`
      : null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return message.replace(/^error parsing regexp: /, "");
  }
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

/** Problems with conditions for `use`, with RE2 checking regular expressions. */
export function conditionProblems(
  conditions: unknown,
  use: "response" | "filter",
  prefix = "conditions"
): string[] {
  return conditionsIssues(
    conditions,
    { use, checkRegex: regexProblem, checkGlob: globProblem },
    prefix
  );
}
