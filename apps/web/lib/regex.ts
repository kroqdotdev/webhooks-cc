import { RE2JS } from "re2js";
import { runOnThread } from "@/lib/thread";
import { firstMatch } from "@/lib/thread-jobs";

/**
 * RE2 on the server. Patterns are their owners' and texts are whatever anyone
 * sends, and a search cannot be interrupted, so one that could take more than
 * a few milliseconds runs on a thread (lib/thread.ts). Short ones, nearly all
 * of them, run here.
 */

/** A pattern's compiled steps times the characters it reads, up to which a search is a short one. */
const MAX_INLINE_COST = 400_000;

function costMs(cost: number): number {
  return cost <= MAX_INLINE_COST ? 0 : cost / (MAX_INLINE_COST / 10);
}

/** How long a test takes on the thread at most, in ms; 0 for a short one, which runs here. */
export function testMs(regex: RE2JS, text: string): number {
  return costMs(regex.programSize() * text.length);
}

/** The same for a find that reads its groups: RE2 carries them all along with every step. */
export function findMs(regex: RE2JS, text: string): number {
  return costMs(regex.programSize() * text.length * (1 + regex.groupCount() / 10));
}

/** Compiled patterns by source; emptied when full. */
const compiled = new Map<string, RE2JS | null>();
const MAX_COMPILED = 512;

/** The compiled pattern, or null when it is not valid RE2. */
export function compileRegex(pattern: string): RE2JS | null {
  const cached = compiled.get(pattern);
  if (cached !== undefined) return cached;
  let regex: RE2JS | null = null;
  try {
    regex = RE2JS.compile(pattern);
  } catch {
    regex = null;
  }
  if (compiled.size >= MAX_COMPILED) compiled.clear();
  compiled.set(pattern, regex);
  return regex;
}

/** Whether the pattern matches anywhere in the text. */
export async function regexTest(regex: RE2JS, text: string): Promise<boolean> {
  const ms = testMs(regex, text);
  if (ms === 0) return regex.matcher(text).find();
  return runOnThread({ kind: "test", pattern: regex.pattern(), text }, ms);
}

/** The first group of the first match (or the whole match without a group), or null. */
export async function regexFind(regex: RE2JS, text: string): Promise<string | null> {
  const ms = findMs(regex, text);
  if (ms === 0) return firstMatch(regex, text);
  return runOnThread({ kind: "find", pattern: regex.pattern(), text }, ms);
}
