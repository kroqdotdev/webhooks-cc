import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { CompGrantError, revokeCompGrant } from "@/lib/ops/comp-grants";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { isUuid } from "@/lib/uuid";

/**
 * Ends a comp grant now. A plan ends (the account goes back to Free, a team
 * to suspended, unless a subscription or staff keep it); credits are taken
 * back as far as they are left.
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ grantId: string }> }
) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { grantId } = await params;
  if (!isUuid(grantId)) return opsJson({ error: "Not found" }, { status: 404 });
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
    await auditUserAction(request, auth.userId, {
      action: "ops.comp_revoked",
      status,
      targetId: grantId,
      reason: error instanceof CompGrantError ? error.message : undefined,
    });
    return opsJson(
      { error: error instanceof CompGrantError ? error.message : "The grant did not end." },
      { status }
    );
  }
}
