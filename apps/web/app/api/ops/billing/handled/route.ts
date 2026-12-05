import { z } from "zod";
import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import {
  ExceptionMoved,
  ExceptionNotFound,
  ITEM_KEY,
  markHandled,
  reopenException,
} from "@/lib/ops/billing-exceptions";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";

const MAX_NOTE = 1000;

/**
 * The note request. `seen` is when the item last happened as the page showed
 * it (its `at`, an ISO timestamp with its offset): without it a save could
 * cover a repeat nobody read, so it is required.
 */
const markSchema = z.object({
  key: z.string({ error: "Unknown item." }).regex(ITEM_KEY, "Unknown item."),
  note: z
    .string({ error: "Write what was done." })
    .trim()
    .min(1, "Write what was done.")
    .max(MAX_NOTE, `Keep the note under ${MAX_NOTE} characters.`),
  seen: z.iso.datetime({
    offset: true,
    error: "Reload the page: it did not say when the item last happened.",
  }),
});

async function body(request: Request): Promise<unknown> {
  try {
    return (await request.json()) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Marks a billing exception handled with a note, or replaces the note. The
 * note stays in ops_exceptions_handled only: the audit event names the item,
 * never the note, since audit lines go to logs and analytics.
 */
export async function POST(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const input = await body(request);
  if (!input || typeof input !== "object") {
    return opsJson({ error: "Invalid JSON." }, { status: 400 });
  }
  const parsed = markSchema.safeParse(input);
  if (!parsed.success) {
    return opsJson(
      { error: parsed.error.issues[0]?.message ?? "Invalid request." },
      { status: 400 }
    );
  }
  const { key, note, seen } = parsed.data;
  try {
    await markHandled(key, note, auth.userId, seen);
  } catch (error) {
    if (error instanceof ExceptionMoved) {
      await auditUserAction(request, auth.userId, {
        action: "ops.exception_handled",
        status: 409,
        targetId: key,
        metadata: { key },
      });
      return opsJson(
        {
          error:
            "This happened again after the page loaded. Reload and read it before marking it handled.",
        },
        { status: 409 }
      );
    }
    if (error instanceof ExceptionNotFound) {
      await auditUserAction(request, auth.userId, {
        action: "ops.exception_handled",
        status: 404,
        targetId: key,
        // target_id is cut to 128 characters; the key in full finds the item.
        metadata: { key },
      });
      return opsJson(
        { error: "This item is no longer open here. Reload to see where it is." },
        { status: 404 }
      );
    }
    reportError("[ops] marking a billing exception handled failed", error);
    return opsJson({ error: "The note could not be saved." }, { status: 500 });
  }
  await auditUserAction(request, auth.userId, {
    action: "ops.exception_handled",
    status: 200,
    targetId: key,
    metadata: { key },
  });
  return opsJson({ ok: true });
}

/** Takes a handled mark back, so the item is open again. */
export async function DELETE(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const key = new URL(request.url).searchParams.get("key") ?? "";
  if (!ITEM_KEY.test(key)) return opsJson({ error: "Unknown item." }, { status: 400 });
  try {
    const reopened = await reopenException(key);
    await auditUserAction(request, auth.userId, {
      action: "ops.exception_reopened",
      status: reopened ? 200 : 404,
      targetId: key,
      metadata: { key },
    });
    if (!reopened) {
      return opsJson({ error: "This item was not marked handled." }, { status: 404 });
    }
    return opsJson({ ok: true });
  } catch (error) {
    reportError("[ops] reopening a billing exception failed", error);
    return opsJson({ error: "The item could not be reopened." }, { status: 500 });
  }
}
