import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { changeNote, noteBodyOf, notesAfterWrite, NOTE_MAX } from "@/lib/moderation/notes";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { opsBody } from "@/lib/tunnels/ops-request";
import { isUuid } from "@/lib/uuid";

type Params = { params: Promise<{ id: string; noteId: string }> };

const REFUSED = {
  not_found: { error: "That note is gone.", status: 404 },
  not_author: { error: "Only the note's author can change or delete it.", status: 403 },
} as const;

async function change(request: Request, { params }: Params, edit: boolean) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id, noteId } = await params;
  if (!isUuid(id) || !isUuid(noteId)) return opsJson({ error: "Not found" }, { status: 404 });
  let text: string | null = null;
  if (edit) {
    const body = await opsBody(request);
    if (body instanceof Response) return body;
    text = noteBodyOf(body.body);
    if (!text)
      return opsJson(
        { error: `Write the note, up to ${NOTE_MAX.toLocaleString("en-US")} characters.` },
        { status: 400 }
      );
  }
  try {
    const result = await changeNote(id, noteId, auth.userId, text);
    await auditUserAction(request, auth.userId, {
      action: edit ? "ops.account_note_changed" : "ops.account_note_deleted",
      status: result === "ok" ? 200 : REFUSED[result].status,
      targetUserId: id,
      targetId: noteId,
    });
    if (result !== "ok")
      return opsJson({ error: REFUSED[result].error }, { status: REFUSED[result].status });
    return opsJson({ ok: true, notes: await notesAfterWrite(id), me: auth.userId });
  } catch (error) {
    reportError("[ops] changing a note failed", error);
    return opsJson({ error: "The note was not changed." }, { status: 500 });
  }
}

/** Edits a note's text (`body`); only its author can. Audited without the text. */
export async function PATCH(request: Request, context: Params) {
  return change(request, context, true);
}

/** Deletes a note; only its author can. */
export async function DELETE(request: Request, context: Params) {
  return change(request, context, false);
}
