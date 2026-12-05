import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { addNote, listNotes, noteBodyOf, notesAfterWrite, NOTE_MAX } from "@/lib/moderation/notes";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { createAdminClient } from "@/lib/supabase/admin";
import { opsBody } from "@/lib/tunnels/ops-request";
import { isUuid } from "@/lib/uuid";

type Params = { params: Promise<{ id: string }> };

/** Staff notes on the account, newest first. Never shown to the user. */
export async function GET(request: Request, { params }: Params) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  try {
    return opsJson({ notes: await listNotes(id), me: auth.userId });
  } catch (error) {
    reportError("[ops] reading notes failed", error);
    return opsJson({ error: "The notes could not be loaded." }, { status: 500 });
  }
}

/** Adds a note (`body`). Audited without its text. */
export async function POST(request: Request, { params }: Params) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  const body = await opsBody(request);
  if (body instanceof Response) return body;
  const text = noteBodyOf(body.body);
  if (!text)
    return opsJson(
      { error: `Write the note, up to ${NOTE_MAX.toLocaleString("en-US")} characters.` },
      { status: 400 }
    );
  try {
    const { data: user, error } = await createAdminClient()
      .from("users")
      .select("id")
      .eq("id", id)
      .maybeSingle();
    if (error) throw error;
    if (!user) return opsJson({ error: "Not found" }, { status: 404 });
    const noteId = await addNote(id, auth.userId, text);
    await auditUserAction(request, auth.userId, {
      action: "ops.account_note_added",
      status: 200,
      targetUserId: id,
      targetId: noteId,
    });
    return opsJson({ ok: true, id: noteId, notes: await notesAfterWrite(id), me: auth.userId });
  } catch (error) {
    reportError("[ops] adding a note failed", error);
    return opsJson({ error: "The note was not saved." }, { status: 500 });
  }
}
