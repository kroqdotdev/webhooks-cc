import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { readSavedReply } from "@/lib/ops/saved-replies";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { createAdminClient } from "@/lib/supabase/admin";

export async function GET(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { data, error } = await createAdminClient()
    .from("support_saved_replies")
    .select("id, title, body, updated_at")
    .order("title", { ascending: true });
  if (error) {
    reportError("[ops] listing saved replies failed", error);
    return opsJson({ error: "Saved replies could not be loaded." }, { status: 500 });
  }
  return opsJson(data ?? []);
}

export async function POST(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const reply = await readSavedReply(request);
  if (reply instanceof Response) return reply;
  const { data, error } = await createAdminClient()
    .from("support_saved_replies")
    .insert(reply)
    .select("id, title, body, updated_at")
    .single();
  if (error) {
    reportError("[ops] saving a reply failed", error);
    return opsJson({ error: "The saved reply could not be created." }, { status: 500 });
  }
  await auditUserAction(request, auth.userId, {
    action: "ops.saved_reply_changed",
    status: 201,
    targetId: data.id,
  });
  return opsJson(data, { status: 201 });
}
