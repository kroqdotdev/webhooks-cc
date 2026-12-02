import { auditUserAction } from "@/lib/audit";
import { authenticateRequestRequireUser } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/request-validation";
import { applyRateLimitHeaders, checkRateLimitWithInfo } from "@/lib/rate-limit";
import { MAX_REPLAY, replayRequests, requestsInRange } from "@/lib/replay";
import { resolveEndpointAccess, TURNED_OFF_ERROR } from "@/lib/supabase/teams-endpoints";
import { reportError } from "@/lib/observability";

/**
 * POST /api/endpoints/{slug}/replay: sends the endpoint's requests received
 * between `since` and `until` (milliseconds; `kind` "email" or "http"
 * optional) through its destinations again, oldest first, at most 500.
 * Owner only. Without `until` the range ends at the server's now, which the
 * answer names as `appliedUntil`, so a continuation keeps the same end.
 */
export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;
  const { slug } = await params;

  const rateLimit = await checkRateLimitWithInfo(request, "replay", 10);
  if (rateLimit.response) return rateLimit.response;
  const reply = (body: unknown, status = 200) =>
    applyRateLimitHeaders(Response.json(body, { status }), rateLimit);

  const parsed = await parseJsonBody(request);
  if ("error" in parsed) return parsed.error;
  const body = (parsed.data ?? {}) as Record<string, unknown>;
  const millis = (value: unknown) =>
    value === undefined || value === null
      ? null
      : // The largest time a Date holds; past it toISOString throws.
        typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 8.64e15
        ? value
        : undefined;
  const since = millis(body.since);
  const until = millis(body.until);
  if (since === undefined || until === undefined) {
    return reply({ error: "since and until are millisecond timestamps" }, 400);
  }
  if (
    body.kind !== undefined &&
    body.kind !== null &&
    body.kind !== "email" &&
    body.kind !== "http"
  ) {
    return reply({ error: 'kind is "email" or "http"' }, 400);
  }

  const access = await resolveEndpointAccess(auth.userId, slug);
  if (!access?.isOwner) return reply({ error: "Endpoint not found" }, 404);
  if (access.turnedOff) return reply({ error: TURNED_OFF_ERROR }, 409);

  try {
    const { ids, nextSince, appliedUntil } = await requestsInRange(access.endpointId, {
      since,
      until,
      kind: (body.kind as "email" | "http" | null | undefined) ?? null,
    });
    const queued = await replayRequests(access.endpointId, ids);
    await auditUserAction(request, auth.userId, {
      action: "endpoint.replayed",
      status: 200,
      targetId: slug,
      metadata: { requests: ids.length, queued },
    });
    // Cut off at the limit: `nextSince` is where the next call starts,
    // inclusive, and only there when requests are left.
    return reply({
      requests: ids.length,
      queued,
      limit: MAX_REPLAY,
      appliedUntil,
      ...(nextSince !== null ? { nextSince } : {}),
    });
  } catch (error) {
    reportError("Failed to replay requests", error);
    return reply({ error: "Internal server error" }, 500);
  }
}
