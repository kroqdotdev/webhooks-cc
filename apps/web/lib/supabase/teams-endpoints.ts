import { createAdminClient } from "./admin";
import { isUuid } from "@/lib/uuid";
import { isEndpointSite } from "@/lib/site";
import type { Json } from "./database";
import { emailAddress } from "./endpoints";
import { requireActiveTeam } from "./teams-gating";
import type {
  TeamEndpointShare,
  TeamEndpointRow,
  SharedEndpoint,
  TeamSharedEndpoint,
} from "./teams-types";
import { closeRunsWithoutAccess } from "@/lib/tunnels/access";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Ids from the URL go straight into uuid columns; a malformed one is a miss,
// not a database error.

function parseMillis(timestamp: string | null): number {
  if (!timestamp) return Date.now();
  const value = Date.parse(timestamp);
  return Number.isFinite(value) ? value : Date.now();
}

function webhookUrl(slug: string): string | undefined {
  const base = process.env.WEBHOOK_BASE_URL ?? process.env.NEXT_PUBLIC_WEBHOOK_URL;
  if (!base) return undefined;
  return `${base}/w/${slug}`;
}

function normalizeMockHeaders(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(([, v]) => typeof v === "string")
  ) as Record<string, string>;
}

function normalizeMockResponse(mock_response: Json | null): SharedEndpoint["mockResponse"] {
  if (!mock_response || typeof mock_response !== "object" || Array.isArray(mock_response)) {
    return null;
  }
  const mr = mock_response as Record<string, unknown>;
  if (typeof mr.status !== "number") return null;
  return {
    status: mr.status,
    body: typeof mr.body === "string" ? mr.body : "",
    headers: normalizeMockHeaders(mr.headers),
    ...(typeof mr.delay === "number" &&
    Number.isInteger(mr.delay) &&
    mr.delay > 0 &&
    mr.delay <= 30000
      ? { delay: mr.delay }
      : {}),
  };
}

/** The most rows asked for at once: PostgREST's own cap (max rows). */
const PAGE = 1000;
/** The columns that put shares in order, oldest first; no two rows share all three. */
const SHARE_ORDER = ["shared_at", "team_id", "endpoint_id"] as const;
/** The same for endpoints. */
const ENDPOINT_ORDER = ["created_at", "id"] as const;

/** The `.or()` filter for the rows after `row`, or for every row without one. */
function after<Key extends string>(order: readonly Key[], row?: Record<Key, string>): string {
  if (!row) return `${order[0]}.gt.-infinity`;
  return order
    .map((column, i) => {
      const same = order.slice(0, i).map((earlier) => `${earlier}.eq."${row[earlier]}"`);
      return `and(${[...same, `${column}.gt."${row[column]}"`].join(",")})`;
    })
    .join(",");
}

/**
 * Every row of a share list, in pages. The share lists embed what they need in
 * one query instead of reading it by a list of ids: such a list rides in the
 * URL, and past about 420 endpoints the reply's headers, which echo it, are too
 * large to read (lib/supabase/in-chunks.ts). Three rules for `page`:
 *
 * - It filters on the table it starts from. PostgREST looks an embedded row up
 *   once per outer row, so a filter on it reads every customer's rows.
 * - It sorts by `order`, and the next page starts after the last row rather
 *   than at an offset, so a share removed meanwhile never hides another one.
 * - `order` starts with a time, which has no index. In PostgREST's prepared
 *   plans the limit is unknown, and sorted by an id Postgres may walk that
 *   whole index instead of the few rows the filter names.
 *
 * Only a page less than half full ends the list: a fuller one may have been cut
 * by a cap lower than PAGE, and one more read settles it.
 */
async function everyRow<Key extends string, Row extends Record<Key, string>>(
  order: readonly Key[],
  page: (after: string) => PromiseLike<{ data: Row[] | null; error: unknown }>
): Promise<Row[]> {
  const rows: Row[] = [];
  for (;;) {
    const { data, error } = await page(after(order, rows.at(-1)));
    if (error) throw error;
    if (data) rows.push(...data);
    if (!data || data.length < PAGE / 2) return rows;
  }
}

/**
 * Narrows a set of team ids to the subscribed ones. Callers that only need a
 * yes/no answer pass `limit: 1`.
 */
async function filterActiveTeamIds(teamIds: string[], limit?: number): Promise<string[]> {
  if (teamIds.length === 0) return [];

  const admin = createAdminClient();
  let query = admin
    .from("teams")
    .select("id")
    .in("id", teamIds)
    .not("subscription_status", "is", null);
  if (limit !== undefined) query = query.limit(limit);

  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []).map((row) => row.id);
}

// ---------------------------------------------------------------------------
// shareEndpointWithTeam
// ---------------------------------------------------------------------------

export async function shareEndpointWithTeam(
  userId: string,
  teamId: string,
  endpointId: string
): Promise<{ success: boolean; error?: string }> {
  const admin = createAdminClient();

  // Verify user owns the endpoint
  const { data: endpoint, error: endpointError } = await admin
    .from("endpoints")
    .select("id")
    .eq("id", endpointId)
    .eq("user_id", userId)
    .maybeSingle();

  if (endpointError) throw endpointError;
  if (!endpoint) return { success: false, error: "Endpoint not found or not owned by you" };

  // Verify user is a team member
  const { data: membership, error: memberError } = await admin
    .from("team_members")
    .select("id")
    .eq("team_id", teamId)
    .eq("user_id", userId)
    .maybeSingle();

  if (memberError) throw memberError;
  if (!membership) return { success: false, error: "You are not a member of this team" };

  // Sharing hands a whole team read access, so it needs the team's subscription.
  // Unsharing stays ungated: revoking access must keep working after a lapse.
  const inactiveError = await requireActiveTeam(teamId);
  if (inactiveError) return { success: false, error: inactiveError };

  // Insert share
  const { error: insertError } = await admin
    .from("team_endpoints")
    .insert({ team_id: teamId, endpoint_id: endpointId, shared_by: userId });

  if (insertError) {
    if (insertError.code === "23505") {
      return { success: false, error: "Endpoint is already shared with this team" };
    }
    throw insertError;
  }

  return { success: true };
}

// ---------------------------------------------------------------------------
// unshareEndpointFromTeam
// ---------------------------------------------------------------------------

export async function unshareEndpointFromTeam(
  userId: string,
  teamId: string,
  endpointId: string
): Promise<boolean> {
  const admin = createAdminClient();

  // Verify user owns the endpoint
  const { data: endpoint, error: endpointError } = await admin
    .from("endpoints")
    .select("id")
    .eq("id", endpointId)
    .eq("user_id", userId)
    .maybeSingle();

  if (endpointError) throw endpointError;
  if (!endpoint) return false;

  const { data, error } = await admin
    .from("team_endpoints")
    .delete()
    .eq("team_id", teamId)
    .eq("endpoint_id", endpointId)
    .select("endpoint_id")
    .maybeSingle();

  if (error) throw error;
  if (data) await closeRunsWithoutAccess();
  return !!data;
}

// ---------------------------------------------------------------------------
// removeMemberShares
// ---------------------------------------------------------------------------

/**
 * Deletes the share rows a departing member created for this team, so their
 * endpoints stop billing the team's pooled quota. Callers run this BEFORE
 * deleting the membership row and let a failure propagate: aborting the
 * removal is recoverable (retry), while a swallowed failure after the
 * membership is gone would leave the departed member's traffic draining the
 * pool with nothing left to retry it. On the seat-revocation webhook path the
 * thrown error becomes a 500, which Polar redelivers, so cleanup is retried
 * there automatically.
 */
export async function removeMemberShares(teamId: string, userId: string): Promise<void> {
  const admin = createAdminClient();
  const { error } = await admin
    .from("team_endpoints")
    .delete()
    .eq("team_id", teamId)
    .eq("shared_by", userId);

  if (error) throw error;
}

// ---------------------------------------------------------------------------
// getTeamSharesForEndpoint
// ---------------------------------------------------------------------------

export async function getTeamSharesForEndpoint(
  userId: string,
  endpointId: string
): Promise<TeamEndpointShare[]> {
  const admin = createAdminClient();

  // Verify user owns the endpoint
  const { data: endpoint, error: endpointError } = await admin
    .from("endpoints")
    .select("id")
    .eq("id", endpointId)
    .eq("user_id", userId)
    .maybeSingle();

  if (endpointError) throw endpointError;
  if (!endpoint) return [];

  // Fetch team_endpoints rows
  const { data: sharesData, error: sharesError } = await admin
    .from("team_endpoints")
    .select("team_id, endpoint_id, shared_by")
    .eq("endpoint_id", endpointId);

  if (sharesError) throw sharesError;
  if (!sharesData || sharesData.length === 0) return [];

  const shares = sharesData as Pick<TeamEndpointRow, "team_id" | "endpoint_id" | "shared_by">[];
  const teamIds = [...new Set(shares.map((s) => s.team_id))];

  // Fetch team names
  const { data: teamsData, error: teamsError } = await admin
    .from("teams")
    .select("id, name")
    .in("id", teamIds);

  if (teamsError) throw teamsError;

  const teamMap = new Map(
    ((teamsData ?? []) as { id: string; name: string }[]).map((t) => [t.id, t.name])
  );

  return shares.map((s) => ({
    teamId: s.team_id,
    teamName: teamMap.get(s.team_id) ?? "",
  }));
}

// ---------------------------------------------------------------------------
// getSharedEndpointsForUser
// ---------------------------------------------------------------------------

export async function getSharedEndpointsForUser(userId: string): Promise<SharedEndpoint[]> {
  const admin = createAdminClient();

  // Get all teams the user is a member of
  const { data: memberships, error: memberError } = await admin
    .from("team_members")
    .select("team_id")
    .eq("user_id", userId);

  if (memberError) throw memberError;
  if (!memberships || memberships.length === 0) return [];

  const teamIds = memberships.map((m) => m.team_id);

  // Suspended teams share nothing: a team is usable only while it carries a
  // subscription of its own, whatever personal plan its members are on.
  const { data: teamsData, error: teamsError } = await admin
    .from("teams")
    .select("id, name")
    .in("id", teamIds)
    .not("subscription_status", "is", null);

  if (teamsError) throw teamsError;

  const activeTeams = (teamsData ?? []) as { id: string; name: string }[];
  if (activeTeams.length === 0) return [];

  const activeTeamIds = activeTeams.map((t) => t.id);
  const teamMap = new Map(activeTeams.map((t) => [t.id, t.name]));

  type ShareRow = Pick<TeamEndpointRow, "team_id" | "endpoint_id" | "shared_at"> & {
    endpoints: {
      id: string;
      user_id: string | null;
      slug: string;
      name: string | null;
      mock_response: Json | null;
      is_ephemeral: boolean;
      created_at: string;
      show_email_extracts: boolean;
      site: string;
      delete_after_delivery: boolean | null;
      agent_repo: string | null;
      disabled_at: string | null;
      endpoint_destinations:
        { enabled: boolean; legacy_role: string | null; secret_encrypted: string | null }[] | null;
    };
  };

  // Every share of the active (non-suspended) teams with its endpoint, the
  // user's own endpoints left out. Ordered by share time so `fromTeam` (the
  // first share seen per endpoint) is stable across calls and matches the
  // team capture_webhook() bills.
  const shares = await everyRow(SHARE_ORDER, (after) =>
    admin
      .from("team_endpoints")
      .select(
        "team_id, endpoint_id, shared_at, endpoints!inner(id, user_id, slug, name, mock_response, is_ephemeral, created_at, show_email_extracts, site, delete_after_delivery, agent_repo, disabled_at, endpoint_destinations(enabled, legacy_role, secret_encrypted))"
      )
      .in("team_id", activeTeamIds)
      .neq("endpoints.user_id", userId)
      .or(after)
      .order("shared_at")
      .order("team_id")
      .order("endpoint_id")
      .limit(PAGE)
      .returns<ShareRow[]>()
  );

  // One entry per endpoint. `fromTeam` is the oldest share; `fromTeams` lists
  // every one of the caller's subscribed teams the endpoint is shared with, so
  // a team filter on the client side can match any of them.
  const byEndpoint = new Map<string, SharedEndpoint>();

  for (const share of shares) {
    const ep = share.endpoints;
    const team = { teamId: share.team_id, teamName: teamMap.get(share.team_id) ?? "" };
    const existing = byEndpoint.get(share.endpoint_id);
    if (existing) {
      if (!existing.fromTeams.some((t) => t.teamId === team.teamId)) {
        existing.fromTeams.push(team);
      }
      continue;
    }

    byEndpoint.set(share.endpoint_id, {
      id: ep.id,
      slug: ep.slug,
      name: ep.name,
      url: webhookUrl(ep.slug),
      mockResponse: normalizeMockResponse(ep.mock_response),
      isEphemeral: ep.is_ephemeral,
      createdAt: parseMillis(ep.created_at),
      fromTeam: team,
      fromTeams: [team],
      ownerId: ep.user_id ?? "",
      emailAddress: emailAddress(ep.slug, ep.user_id),
      showEmailExtracts: ep.show_email_extracts,
      site: isEndpointSite(ep.site) ? ep.site : "both",
      // Whether anything is forwarded (any destination on), and whether a log can exist.
      forwardEnabled: (ep.endpoint_destinations ?? []).some((d) => d.enabled),
      hasForwardSecret: (ep.endpoint_destinations ?? []).length > 0,
      // Fix prompts: none where requests go once delivered, and the
      // repository they open in (members may read it, not change it).
      deleteAfterDelivery: ep.delete_after_delivery === true,
      agentRepo: ep.agent_repo ?? null,
      turnedOff: ep.disabled_at !== null,
      turnedOffAt: ep.disabled_at ? parseMillis(ep.disabled_at) : null,
    });
  }

  return [...byEndpoint.values()];
}

// ---------------------------------------------------------------------------
// listTeamEndpoints
// ---------------------------------------------------------------------------

/**
 * Every endpoint shared with one team, oldest share first. Any member may
 * read it, and it ignores the subscription: it is metadata, and members of a
 * suspended team still need it to unshare their endpoints. Returns null when
 * the caller is not a member.
 */
export async function listTeamEndpoints(
  userId: string,
  teamId: string
): Promise<TeamSharedEndpoint[] | null> {
  if (!isUuid(teamId)) return null;
  const admin = createAdminClient();

  const { data: membership, error: memberError } = await admin
    .from("team_members")
    .select("id")
    .eq("team_id", teamId)
    .eq("user_id", userId)
    .maybeSingle();

  if (memberError) throw memberError;
  if (!membership) return null;

  type ShareRow = Omit<TeamEndpointRow, "id"> & {
    endpoints: {
      id: string;
      user_id: string | null;
      slug: string;
      name: string | null;
      request_count: number;
      disabled_at: string | null;
      users: { email: string; name: string | null } | null;
    };
  };

  // The owner's foreign key is named because endpoint_favorites relates
  // endpoints to users as well.
  const shares = await everyRow(SHARE_ORDER, (after) =>
    admin
      .from("team_endpoints")
      .select(
        "team_id, endpoint_id, shared_by, shared_at, endpoints!inner(id, user_id, slug, name, request_count, disabled_at, users!endpoints_user_id_fkey(email, name))"
      )
      .eq("team_id", teamId)
      .or(after)
      .order("shared_at")
      .order("team_id")
      .order("endpoint_id")
      .limit(PAGE)
      .returns<ShareRow[]>()
  );

  const result: TeamSharedEndpoint[] = [];
  for (const share of shares) {
    const ep = share.endpoints;
    const owner = ep.users;
    result.push({
      id: ep.id,
      slug: ep.slug,
      name: ep.name,
      ownerId: ep.user_id ?? "",
      ownerName: owner?.name ?? null,
      ownerEmail: owner?.email ?? "",
      sharedBy: share.shared_by,
      sharedAt: parseMillis(share.shared_at),
      requestCount: ep.request_count ?? 0,
      turnedOff: !!ep.disabled_at,
      turnedOffAt: ep.disabled_at ? parseMillis(ep.disabled_at) : null,
    });
  }

  return result;
}

// ---------------------------------------------------------------------------
// resolveEndpointAccess
// ---------------------------------------------------------------------------

/** What a route answers when asked to send from an endpoint staff turned off. */
export { TURNED_OFF_ERROR } from "@/lib/turned-off";

/**
 * Whether staff turned an endpoint off (migration 00114). For routes that
 * send a captured request somewhere without the forwarding queue, which the
 * worker would otherwise stop.
 */
export async function isTurnedOff(endpointId: string): Promise<boolean> {
  const { data, error } = await createAdminClient()
    .from("endpoints")
    .select("disabled_at")
    .eq("id", endpointId)
    .maybeSingle();
  if (error) throw error;
  return !!data?.disabled_at;
}

export async function resolveEndpointAccess(
  userId: string,
  slug: string
): Promise<{
  endpointId: string;
  ownerId: string;
  isOwner: boolean;
  /** The endpoint's own retention when shorter than its plan's, else null. */
  retentionDays: number | null;
  /** Staff turned it off (migration 00114): it captures and delivers nothing. */
  turnedOff: boolean;
  /** The receiver checks a provider's signature, and writes the verdict after the capture. */
  verifiesSignatures: boolean;
} | null> {
  const admin = createAdminClient();

  // Look up endpoint by slug
  const { data: endpoint, error: endpointError } = await admin
    .from("endpoints")
    .select("id, user_id, retention_days, disabled_at, signing_provider")
    .eq("slug", slug.toLowerCase())
    .maybeSingle();

  if (endpointError) throw endpointError;
  if (!endpoint) return null;

  const ownerId = endpoint.user_id ?? "";

  // Check ownership
  if (endpoint.user_id === userId) {
    return {
      endpointId: endpoint.id,
      ownerId,
      isOwner: true,
      retentionDays: endpoint.retention_days ?? null,
      turnedOff: endpoint.disabled_at !== null,
      verifiesSignatures: Boolean(endpoint.signing_provider),
    };
  }

  // A non-owner needs one team that the endpoint is shared with, that they
  // belong to, and that carries a subscription. Personal plans do not enter
  // into it — neither the requester's nor the endpoint owner's.
  const { data: teamAccess, error: teamAccessError } = await admin
    .from("team_members")
    .select("team_id")
    .eq("user_id", userId);

  if (teamAccessError) throw teamAccessError;
  if (!teamAccess || teamAccess.length === 0) return null;

  const userTeamIds = teamAccess.map((m) => m.team_id);

  // Every matching share, not just the first: one lapsed team must not mask a
  // subscribed one that shares the same endpoint.
  const { data: shareAccess, error: shareAccessError } = await admin
    .from("team_endpoints")
    .select("team_id")
    .eq("endpoint_id", endpoint.id)
    .in("team_id", userTeamIds);

  if (shareAccessError) throw shareAccessError;
  if (!shareAccess || shareAccess.length === 0) return null;

  const shareTeamIds = [...new Set(shareAccess.map((s) => s.team_id))];
  const activeShareTeamIds = await filterActiveTeamIds(shareTeamIds, 1);
  if (activeShareTeamIds.length === 0) return null;

  return {
    endpointId: endpoint.id,
    ownerId,
    isOwner: false,
    retentionDays: endpoint.retention_days ?? null,
    turnedOff: endpoint.disabled_at !== null,
    verifiesSignatures: Boolean(endpoint.signing_provider),
  };
}

// ---------------------------------------------------------------------------
// getShareMetadataForOwnedEndpoints
// ---------------------------------------------------------------------------

export async function getShareMetadataForOwnedEndpoints(
  userId: string
): Promise<Map<string, TeamEndpointShare[]>> {
  const admin = createAdminClient();

  type EndpointRow = {
    id: string;
    created_at: string;
    team_endpoints: { team_id: string; teams: { name: string } | null }[];
  };

  // The user's endpoints that are shared, each with its teams.
  const endpoints = await everyRow(ENDPOINT_ORDER, (after) =>
    admin
      .from("endpoints")
      .select("id, created_at, team_endpoints!inner(team_id, shared_at, teams(name))")
      .eq("user_id", userId)
      .or(after)
      .order("created_at")
      .order("id")
      .order("shared_at", { referencedTable: "team_endpoints" })
      .order("team_id", { referencedTable: "team_endpoints" })
      .limit(PAGE)
      .returns<EndpointRow[]>()
  );

  return new Map(
    endpoints.map((endpoint) => [
      endpoint.id,
      endpoint.team_endpoints.map((share) => ({
        teamId: share.team_id,
        teamName: share.teams?.name ?? "",
      })),
    ])
  );
}
