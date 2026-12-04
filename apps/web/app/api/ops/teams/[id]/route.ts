import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { teamDetail } from "@/lib/ops/teams";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { isUuid } from "@/lib/uuid";

/** A team's metadata: members, billing, usage, shared endpoints, invites, grants. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  try {
    const detail = await teamDetail(id);
    if (!detail) return opsJson({ error: "Not found" }, { status: 404 });
    await auditUserAction(request, auth.userId, {
      action: "ops.team_viewed",
      status: 200,
      teamId: id,
    });
    return opsJson(detail);
  } catch (error) {
    reportError("[ops] reading a team failed", error);
    return opsJson({ error: "The team could not be loaded." }, { status: 500 });
  }
}
