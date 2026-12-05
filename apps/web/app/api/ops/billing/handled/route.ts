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

async function body(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = (await request.json()) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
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
  if (!input) return opsJson({ error: "Invalid JSON." }, { status: 400 });
  const key = typeof input.key === "string" ? input.key : "";
  const note = typeof input.note === "string" ? input.note.trim() : "";
  // When the item last happened as the page showed it (its `at`).
  const seen = typeof input.seen === "string" ? input.seen : null;
  if (!ITEM_KEY.test(key)) return opsJson({ error: "Unknown item." }, { status: 400 });
  if (!note) return opsJson({ error: "Write what was done." }, { status: 400 });
  if (note.length > MAX_NOTE) {
    return opsJson({ error: `Keep the note under ${MAX_NOTE} characters.` }, { status: 400 });
  }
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
