import { auditUserAction } from "@/lib/audit";
import { authenticateRequestRequireUser } from "@/lib/api-auth";
import { askForBillingChange } from "@/lib/billing/ask";
import { polarFailure } from "@/lib/billing/polar-failure";
import { resubscribeTeam, TeamBillingError } from "@/lib/supabase/team-billing";
import { ERROR_STATUS } from "../shared";

export async function POST(request: Request, { params }: { params: Promise<{ teamId: string }> }) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;

  const { teamId } = await params;
  // An API key or agent token of the owner: the owner approves it first (202).
  const asked = await askForBillingChange(request, auth, teamId, { kind: "resubscribe" });
  if (asked) return asked;

  try {
    await resubscribeTeam(auth.userId, teamId);
    await auditUserAction(request, auth.userId, {
      action: "team.subscription_resumed",
      status: 204,
      teamId,
    });
    return new Response(null, { status: 204 });
  } catch (error) {
    if (error instanceof TeamBillingError) {
      const status = ERROR_STATUS[error.code] ?? 400;
      await auditUserAction(request, auth.userId, {
        action: "team.subscription_resumed",
        status,
        reason: error.message,
        teamId,
        metadata: { code: error.code },
      });
      return Response.json({ error: error.message }, { status });
    }

    await auditUserAction(request, auth.userId, {
      action: "team.subscription_resumed",
      status: 500,
      teamId,
    });

    return polarFailure("Team resubscribe", error, "Failed to reactivate subscription");
  }
}
