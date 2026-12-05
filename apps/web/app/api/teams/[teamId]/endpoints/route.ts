import { auditUserAction } from "@/lib/audit";
import { authenticateRequestRequireUser } from "@/lib/api-auth";
import { applyRateLimitHeaders } from "@/lib/rate-limit";
import { checkAccountRateLimit } from "@/lib/rate-limit-overrides";
import { listTeamEndpoints, shareEndpointWithTeam } from "@/lib/supabase/teams";
import { reportError } from "@/lib/observability";
import { parseJsonBodyWith } from "@/lib/request-validation";
import { z } from "zod";

/**
 * Lists every endpoint shared with the team. Any member may read it, also
 * while the team is suspended, so endpoint owners can still unshare.
 */
export async function GET(request: Request, { params }: { params: Promise<{ teamId: string }> }) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;

  const { teamId } = await params;

  try {
    const endpoints = await listTeamEndpoints(auth.userId, teamId);
    if (endpoints === null) {
      return Response.json({ error: "Team not found" }, { status: 404 });
    }
    return Response.json({ endpoints });
  } catch (error) {
    reportError("Failed to list team endpoints", error);
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}

const shareEndpointBody = z.object({ endpointId: z.unknown().optional() });

export async function POST(request: Request, { params }: { params: Promise<{ teamId: string }> }) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;

  const rateLimit = await checkAccountRateLimit(
    "teams",
    auth.userId,
    `team-share:${auth.userId}`,
    30,
    10 * 60_000
  );
  if (rateLimit.response) return rateLimit.response;

  const { teamId } = await params;

  const parsed = await parseJsonBodyWith(request, shareEndpointBody, {
    message: "Invalid JSON body",
  });
  if ("error" in parsed) return parsed.error;
  const body = parsed.data;

  const endpointId = typeof body.endpointId === "string" ? body.endpointId : "";
  if (!endpointId) {
    return Response.json({ error: "endpointId is required" }, { status: 400 });
  }

  try {
    const result = await shareEndpointWithTeam(auth.userId, teamId, endpointId);
    await auditUserAction(request, auth.userId, {
      action: "team.endpoint_shared",
      status: result.success ? 200 : 400,
      reason: result.success ? undefined : result.error,
      teamId,
      targetId: endpointId,
    });
    if (!result.success) {
      return applyRateLimitHeaders(
        Response.json({ error: result.error }, { status: 400 }),
        rateLimit
      );
    }
    return applyRateLimitHeaders(Response.json({ success: true }), rateLimit);
  } catch (error) {
    reportError("Failed to share endpoint", error);
    await auditUserAction(request, auth.userId, {
      action: "team.endpoint_shared",
      status: 500,
      teamId,
      targetId: endpointId,
    });
    return applyRateLimitHeaders(
      Response.json({ error: "Internal server error" }, { status: 500 }),
      rateLimit
    );
  }
}
