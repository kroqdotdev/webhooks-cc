import { auditUserAction } from "@/lib/audit";
import { authenticateRequestRequireUser } from "@/lib/api-auth";
import { rateLimitedJson } from "@/lib/rate-limit";
import { checkAccountRateLimit } from "@/lib/rate-limit-overrides";
import { createTeam, listTeamsForUser } from "@/lib/supabase/teams-crud";
import { reportError } from "@/lib/observability";
import { parseJsonBodyWith } from "@/lib/request-validation";
import { z } from "zod";

const TEAM_CREATE_RATE_LIMIT_MAX = 10;
const TEAM_CREATE_RATE_LIMIT_WINDOW_MS = 10 * 60_000;

export async function GET(request: Request) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;

  try {
    const teams = await listTeamsForUser(auth.userId);
    return Response.json(teams);
  } catch (error) {
    reportError("Failed to list teams", error);
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}

const createTeamBody = z.object({ name: z.unknown().optional() });

export async function POST(request: Request) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;

  const rateLimit = await checkAccountRateLimit(
    "teams",
    auth.userId,
    `team-create:${auth.userId}`,
    TEAM_CREATE_RATE_LIMIT_MAX,
    TEAM_CREATE_RATE_LIMIT_WINDOW_MS
  );
  if (rateLimit.response) return rateLimit.response;
  const reply = rateLimitedJson(rateLimit);

  const parsed = await parseJsonBodyWith(request, createTeamBody, { message: "Invalid JSON body" });
  if ("error" in parsed) return parsed.error;
  const body = parsed.data;

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length === 0 || name.length > 100) {
    return Response.json({ error: "Name must be between 1 and 100 characters" }, { status: 400 });
  }

  try {
    const result = await createTeam(auth.userId, name);
    if ("error" in result) {
      await auditUserAction(request, auth.userId, {
        action: "team.created",
        status: 400,
        reason: result.error,
        metadata: { name },
      });
      return reply({ error: result.error }, 400);
    }
    await auditUserAction(request, auth.userId, {
      action: "team.created",
      status: 200,
      teamId: result.id,
      metadata: { name },
    });
    return reply(result);
  } catch (error) {
    reportError("Failed to create team", error);
    await auditUserAction(request, auth.userId, {
      action: "team.created",
      status: 500,
      metadata: { name },
    });
    return reply({ error: "Internal server error" }, 500);
  }
}
