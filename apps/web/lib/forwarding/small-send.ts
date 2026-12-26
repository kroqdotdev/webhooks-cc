import { parseTemplate, type TemplateFilter } from "@webhooks-cc/sdk";
import type { Database } from "@/lib/supabase/database";
import type { RequestRecord } from "@/lib/supabase/requests";

type Claim = Database["public"]["Functions"]["claim_email_deliveries"]["Returns"][number];

/**
 * What a small send may read, in all: its request, once for everything that
 * reads it. Escaping can write one character as several, so what is sent can
 * be larger; SMALL_BODY_BYTES bounds that.
 */
export const SMALL_BYTES = 64 * 1024;

/** The largest body of a small send, checked once it is built. */
export const SMALL_BODY_BYTES = 256 * 1024;

/**
 * The filters whose output is at most a few times their input, however often
 * they are used. `json` is too, but only once: it escapes what it is given.
 */
const BOUNDED_FILTERS = new Set<TemplateFilter["name"]>(["default", "lower", "upper", "truncate"]);

/**
 * Whether a claimed delivery can be expected to stay small, so that many can
 * go out at once without filling the process's memory or holding up the
 * pages it serves. Every placeholder of a template can repeat the whole
 * request, and every condition and email field searches it, so the request
 * counts once for each; a placeholder with filters not known to keep its
 * value small makes the send a large one. Asked before anything is worked
 * out, and answered without reading more of a large request than
 * SMALL_BYTES. The worker checks the body once it is built.
 */
export function isSmallSend(
  claim: Pick<
    Claim,
    | "forward_format"
    | "attachments"
    | "body_template"
    | "message_template"
    | "email_fields"
    | "destination_filter"
  >,
  request: RequestRecord | undefined
): boolean {
  // One claim of these gathers up to 50 (Sheets) or 500 requests.
  if (claim.forward_format === "sheets" || claim.forward_format === "file_drop") return false;
  if (!request) return true;
  // The files are loaded from storage and written into the body.
  if (claim.attachments === "inline" && request.email?.attachments?.length) return false;
  const templates = [claim.message_template ?? ""];
  const written =
    templates[0] +
    JSON.stringify(claim.body_template ?? "", (_key, value: unknown) => {
      if (typeof value === "string") templates.push(value);
      return value;
    });
  const conditions = (claim.destination_filter as { conditions?: unknown } | null)?.conditions;
  const reads = written.split("{{").length + entries(claim.email_fields) + entries(conditions);
  // The templates last: by then they are known to hold few placeholders.
  return isWithin(request, (SMALL_BYTES - written.length) / reads) && templates.every(staysBounded);
}

/** Whether every placeholder of a template writes at most a few times what it reads. */
function staysBounded(template: string): boolean {
  return parseTemplate(template).every((part) => {
    if (part.type === "text") return true;
    const others = part.placeholder.filters.filter(({ name }) => !BOUNDED_FILTERS.has(name));
    return others.length === 0 || (others.length === 1 && others[0]!.name === "json");
  });
}

const entries = (value: unknown): number => (Array.isArray(value) ? value.length : 0);

/** Whether a value read from JSON holds at most `room` characters, counting 32 for each value. */
function isWithin(value: unknown, room: number): boolean {
  const waiting = [value];
  while (waiting.length > 0) {
    const next = waiting.pop();
    room -= 32;
    if (typeof next === "string") room -= next.length;
    else if (next !== null && typeof next === "object") {
      for (const key in next) {
        room -= key.length;
        if (room < 0) return false;
        waiting.push((next as Record<string, unknown>)[key]);
      }
    }
    if (room < 0) return false;
  }
  return true;
}
