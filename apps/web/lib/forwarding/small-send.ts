import type { Database } from "@/lib/supabase/database";
import type { RequestRecord } from "@/lib/supabase/requests";

type Claim = Database["public"]["Functions"]["claim_email_deliveries"]["Returns"][number];

/** What a small send may read, in all: its request, once for everything that reads it. */
export const SMALL_BYTES = 64 * 1024;

/**
 * Whether a claimed delivery is sure to stay small, however it is written, so
 * that many can go out at once without filling the process's memory or
 * holding up the pages it serves. Every placeholder of a template can repeat
 * the whole request, and every condition and email field searches it, so the
 * request counts once for each. Asked before anything is worked out, and
 * answered without reading more of a large request than SMALL_BYTES.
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
  const template =
    (claim.body_template ? JSON.stringify(claim.body_template) : "") +
    (claim.message_template ?? "");
  const conditions = (claim.destination_filter as { conditions?: unknown } | null)?.conditions;
  const reads = template.split("{{").length + entries(claim.email_fields) + entries(conditions);
  return isWithin(request, (SMALL_BYTES - template.length) / reads);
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
