import type { SenderMethod } from "./sender";

/**
 * What the Zapier webhook tester sends: JSON or form fields, the two shapes
 * Zapier's help center shows a catch hook reading (it takes XML too). A GET
 * carries its fields in the query string, which Zapier reads as fields too.
 */

export type ZapierPayloadMode = "json" | "fields";

export interface ZapierPayloadInput {
  url: string;
  method: SenderMethod;
  mode: ZapierPayloadMode;
  json: string;
  /** One name=value per line. */
  fields: string;
}

export type ZapierPayload =
  | { ok: true; url: string; headers: [string, string][]; body: string | null }
  | { ok: false; problem: string };

/** name=value lines as pairs; a line without "=" is a name with an empty value. */
export function parseFieldLines(text: string): [string, string][] {
  const pairs: [string, string][] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const equals = line.indexOf("=");
    pairs.push(
      equals < 0 ? [line, ""] : [line.slice(0, equals).trim(), line.slice(equals + 1).trim()]
    );
  }
  return pairs;
}

export function buildZapierPayload(input: ZapierPayloadInput): ZapierPayload {
  if (input.mode === "json") {
    if (input.method === "GET") {
      return {
        ok: false,
        problem: "A GET request has no body: send JSON with POST, or switch to form fields.",
      };
    }
    const text = input.json.trim();
    if (!text) {
      // Zapier ignores a completely empty request.
      return { ok: false, problem: "Write the JSON to send. Zapier ignores an empty request." };
    }
    try {
      JSON.parse(text);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      return { ok: false, problem: `Not valid JSON${message ? `: ${message}` : ""}.` };
    }
    return {
      ok: true,
      url: input.url,
      headers: [["Content-Type", "application/json"]],
      body: input.json,
    };
  }

  const pairs = parseFieldLines(input.fields);
  if (pairs.length === 0) {
    return { ok: false, problem: "Add a field, one name=value per line." };
  }
  if (pairs.some(([name]) => !name)) {
    return { ok: false, problem: "Every field needs a name before the =." };
  }
  const encoded = new URLSearchParams(pairs).toString();
  if (input.method === "GET") {
    const url = new URL(input.url);
    for (const [name, value] of pairs) url.searchParams.append(name, value);
    return { ok: true, url: url.toString(), headers: [], body: null };
  }
  return {
    ok: true,
    url: input.url,
    headers: [["Content-Type", "application/x-www-form-urlencoded"]],
    body: encoded,
  };
}
