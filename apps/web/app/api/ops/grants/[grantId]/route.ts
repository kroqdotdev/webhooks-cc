import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { CompGrantError, revokeCompGrant } from "@/lib/ops/comp-grants";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { createAdminClient } from "@/lib/supabase/admin";
import { isUuid } from "@/lib/uuid";

/**
 * Ends a comp grant now. A plan ends (the account goes back to Free, a team
 * to suspended, unless a subscription or staff keep it); credits are taken
 * back as far as they are left. The caller confirms with `?confirm=true`,
 * as every other ops action does in its body.
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ grantId: string }> }
) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { grantId } = await params;
  if (!isUuid(grantId)) return opsJson({ error: "Not found" }, { status: 404 });
  if (new URL(request.url).searchParams.get("confirm") !== "true") {
    return opsJson({ error: "Confirm ending the grant." }, { status: 400 });
  }
  try {
    const result = await revokeCompGrant(grantId, auth.userId);
    await auditUserAction(request, auth.userId, {
      action: "ops.comp_revoked",
      status: 200,
      targetUserId: result.userId,
      teamId: result.teamId,
      targetId: grantId,
      metadata: { kind: result.kind, takenBack: result.takenBack },
    });
    return opsJson({ takenBack: result.takenBack });
  } catch (error) {
    const status = error instanceof CompGrantError ? error.status : 500;
    if (!(error instanceof CompGrantError)) reportError("[ops] ending a comp grant failed", error);
    const owner = await grantOwner(grantId);
    await auditUserAction(request, auth.userId, {
      action: "ops.comp_revoked",
      status,
      targetUserId: owner?.user_id,
      teamId: owner?.team_id,
      targetId: grantId,
      reason: error instanceof CompGrantError ? error.message : undefined,
    });
    return opsJson(
      { error: error instanceof CompGrantError ? error.message : "The grant did not end." },
      { status }
    );
  }
}

/** Whose grant it was, for the audit of a failure; nothing when it cannot be read. */
async function grantOwner(
  grantId: string
): Promise<{ user_id: string | null; team_id: string | null } | null> {
  try {
    const { data } = await createAdminClient()
      .from("comp_grants")
      .select("user_id, team_id")
      .eq("id", grantId)
      .maybeSingle();
    return data;
  } catch {
    return null;
  }
}
