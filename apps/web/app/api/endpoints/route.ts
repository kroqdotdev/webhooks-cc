import { auditUserAction } from "@/lib/audit";
import { SITE_HEADER, isEndpointSite, parseSite } from "@/lib/site";
import { rememberHomeSite } from "@/lib/supabase/home-site";
import { allowPrivateTargets } from "@/lib/forwarding/config";
import { authenticateRequestRequireUser } from "@/lib/api-auth";
import {
  parseJsonBody,
  validateNotificationUrl,
  validateMockResponseField,
  validateResponseRules,
} from "@/lib/request-validation";
import { applyRateLimitHeaders } from "@/lib/rate-limit";
import { checkAccountRateLimit } from "@/lib/rate-limit-overrides";
import { createEndpointForUser, listEndpointsForUser } from "@/lib/supabase/endpoints";
import { listFavoriteEndpointIds } from "@/lib/supabase/endpoint-favorites";
import {
  getShareMetadataForOwnedEndpoints,
  getSharedEndpointsForUser,
  hasActiveTeamMembership,
} from "@/lib/supabase/teams";
import { serverEnv } from "@/lib/env";
import { reportError } from "@/lib/observability";

export async function GET(request: Request) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;

  // The dashboard loads this on every visit: a browser session records the
  // site it is on, so later emails link there (password sign-ins never pass
  // through a route of ours). API keys leave it alone.
  if (!auth.keyId) {
    // Awaited, so emails sent after the page loads link to this site; it
    // never throws.
    await rememberHomeSite(auth.userId, parseSite(request.headers.get(SITE_HEADER)));
  }

  try {
    // Only endpoints shared WITH the caller are gated (they are the paid
    // feature, so they need a team that carries a subscription). `sharedWith`
    // on the caller's OWN endpoints is management surface and must never be
    // gated, not even on membership: shares outlive the sharer's membership,
    // so an owner who left every team still needs the unshare control for
    // teams that can otherwise keep reading their endpoint.
    const onActiveTeam = await hasActiveTeamMembership(auth.userId);

    const [endpoints, shareMetadata, sharedEndpoints, favorites] = await Promise.all([
      listEndpointsForUser(auth.userId),
      getShareMetadataForOwnedEndpoints(auth.userId),
      onActiveTeam ? getSharedEndpointsForUser(auth.userId) : Promise.resolve([]),
      listFavoriteEndpointIds(auth.userId),
    ]);

    const owned = endpoints.map((ep) => ({
      ...ep,
      sharedWith: shareMetadata.get(ep.id) ?? [],
      favorite: favorites.has(ep.id),
    }));

    const shared = sharedEndpoints.map((ep) => ({
      id: ep.id,
      slug: ep.slug,
      name: ep.name ?? undefined,
      url: ep.url,
      mockResponse: ep.mockResponse ?? undefined,
      isEphemeral: ep.isEphemeral ?? undefined,
      createdAt: ep.createdAt,
      fromTeam: ep.fromTeam,
      fromTeams: ep.fromTeams,
      emailAddress: ep.emailAddress,
      showEmailExtracts: ep.showEmailExtracts,
      site: ep.site,
      forwardEnabled: ep.forwardEnabled,
      hasForwardSecret: ep.hasForwardSecret,
      deleteAfterDelivery: ep.deleteAfterDelivery,
      agentRepo: ep.agentRepo,
      turnedOff: ep.turnedOff,
      turnedOffAt: ep.turnedOffAt,
      favorite: favorites.has(ep.id),
    }));

    return Response.json({ owned, shared });
  } catch (error) {
    reportError("Failed to list endpoints", error);
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;

  const rateLimit = await checkAccountRateLimit(
    "endpoints",
    auth.userId,
    `endpoint-create:${auth.userId}`,
    serverEnv().ENDPOINT_CREATE_RATE_LIMIT,
    serverEnv().ENDPOINT_CREATE_RATE_WINDOW_MS
  );
  if (rateLimit.response) {
    return rateLimit.response;
  }

  const parsed = await parseJsonBody(request);
  if ("error" in parsed) return parsed.error;
  const body = parsed.data as Record<string, unknown>;

  const name = typeof body.name === "string" ? body.name.trim() : undefined;
  if (name !== undefined && (name.length === 0 || name.length > 100)) {
    return Response.json({ error: "Name must be between 1 and 100 characters" }, { status: 400 });
  }

  // Which site's dashboard lists it: the dashboard sends the site it is on;
  // the API, SDKs, CLI and MCP leave it out and get both.
  if (body.site !== undefined && !isEndpointSite(body.site)) {
    return Response.json(
      { error: 'site must be "webhooks", "mailhooks" or "both"' },
      { status: 400 }
    );
  }

  if (body.isEphemeral !== undefined && typeof body.isEphemeral !== "boolean") {
    return Response.json({ error: "isEphemeral must be a boolean" }, { status: 400 });
  }

  const expiresAt =
    typeof body.expiresAt === "number" && Number.isFinite(body.expiresAt)
      ? body.expiresAt
      : undefined;
  if (body.expiresAt !== undefined && (expiresAt === undefined || expiresAt <= Date.now())) {
    return Response.json({ error: "expiresAt must be a future timestamp" }, { status: 400 });
  }

  const mockCheck = validateMockResponseField(body.mockResponse);
  if (!mockCheck.valid) return mockCheck.response;

  const notifCheck = validateNotificationUrl(body.notificationUrl, {
    allowPrivate: allowPrivateTargets(),
  });
  if (!notifCheck.valid) return notifCheck.response;

  const rulesCheck = validateResponseRules(body.responseRules);
  if (!rulesCheck.valid) return rulesCheck.response;

  const isEphemeral = body.isEphemeral === true || expiresAt !== undefined;

  try {
    const created = await createEndpointForUser({
      userId: auth.userId,
      name,
      site: isEndpointSite(body.site) ? body.site : undefined,
      isEphemeral,
      expiresAt,
      mockResponse:
        body.mockResponse === undefined
          ? undefined
          : (body.mockResponse as Record<string, unknown>),
      responseRules:
        body.responseRules === undefined ? undefined : (body.responseRules as unknown[]),
      notificationUrl:
        typeof body.notificationUrl === "string" && body.notificationUrl.length > 0
          ? body.notificationUrl
          : undefined,
    });

    await auditUserAction(request, auth.userId, {
      action: "endpoint.created",
      status: 200,
      targetId: created.slug,
      metadata: { endpoint_id: created.id, ephemeral: isEphemeral },
    });
    return applyRateLimitHeaders(Response.json(created), rateLimit);
  } catch (error) {
    if (error instanceof Error && error.message.includes("Too many active demo endpoints")) {
      return applyRateLimitHeaders(
        Response.json({ error: error.message }, { status: 429 }),
        rateLimit
      );
    }

    reportError("Failed to create endpoint", error);
    await auditUserAction(request, auth.userId, { action: "endpoint.created", status: 500 });
    return applyRateLimitHeaders(
      Response.json({ error: "Internal server error" }, { status: 500 }),
      rateLimit
    );
  }
}
