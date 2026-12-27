/**
 * What a provider answered, in the words the tool pages show. `ok` means the
 * message was posted (or the URL works); `failed` that the provider refused
 * it; `unreadable` that the browser got no answer it could read, so nothing
 * is known either way.
 */
export type AnswerOutcome = "ok" | "failed" | "unreadable";

export interface AnswerExplanation {
  outcome: AnswerOutcome;
  /** One line: what happened. */
  title: string;
  /** What it means and what to do about it. */
  detail: string;
  /** Something to know besides the verdict, shown under it. */
  warning?: string;
}

/** The provider's answer as the browser read it. */
export interface ProviderAnswer {
  status: number;
  body: string;
}

/** Pretty-printed when the body is JSON, as it came otherwise. */
export function formatAnswerBody(body: string): string {
  const trimmed = body.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return body;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return body;
  }
}

/** The body as a JSON object, or null when it is anything else. */
export function parseJsonObject(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Pasted JSON as an object, or what is wrong with it; `example` is one the tool would take. */
export function parsePastedObject(
  json: string,
  example: string
): { ok: true; object: Record<string, unknown> } | { ok: false; problem: string } {
  if (!json.trim()) return { ok: false, problem: "Paste the JSON to send." };
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "it could not be read";
    return { ok: false, problem: `This is not valid JSON: ${reason}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, problem: `The JSON should be an object, such as ${example}.` };
  }
  return { ok: true, object: parsed as Record<string, unknown> };
}

/** The number of characters as code points, the way length limits are counted here. */
export function characterCount(text: string): number {
  return Array.from(text).length;
}

/** "1 second", "12 seconds": rounded up, at least one. */
export function seconds(value: number): string {
  const rounded = Math.max(1, Math.ceil(value));
  return rounded === 1 ? "1 second" : `${rounded} seconds`;
}
