import { createAdminClient } from "./admin";
import { revokeAllAddons } from "./capacity-billing";
import { isComplimentaryTeam, revokeTeamSubscription } from "./team-billing";
import type { Team, TeamRow } from "./teams-types";
import { closeRunsWithoutAccess } from "@/lib/tunnels/access";
import { stopSharesUnderTeamNames } from "@/lib/tunnels/names";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseMillis(timestamp: string | null): number {
  if (!timestamp) return Date.now();
  const value = Date.parse(timestamp);
  return Number.isFinite(value) ? value : Date.now();
}

const TEAM_COLUMNS =
  "id, name, created_by, created_at, subscription_status, polar_subscription_id, seats, requests_used, request_limit, block_requests, period_end, cancel_at_period_end, pending_seats, business, billing_interval, billing_period_end, pending_plan, pending_interval, comp_until";

function toTeam(team: TeamRow, role: "owner" | "member", memberCount: number): Team {
  return {
    id: team.id,
    name: team.name,
    createdBy: team.created_by,
    createdAt: parseMillis(team.created_at),
    memberCount,
    role,
    // A team is usable exactly while it has a subscription.
    suspended: team.subscription_status === null,
    subscriptionStatus: team.subscription_status,
    seats: team.seats,
    requestsUsed: team.requests_used,
    // The pool's allowance this period, monthly blocks included, so API
    // clients that compute requestLimit - requestsUsed count them.
    requestLimit: team.request_limit + team.block_requests,
    blockRequests: team.block_requests,
    business: team.business === true,
    billingInterval: team.billing_interval,
    pendingPlan: team.pending_plan,
    pendingInterval: team.pending_interval,
    periodEnd: team.period_end ? parseMillis(team.period_end) : null,
    billingPeriodEnd: team.billing_period_end
      ? parseMillis(team.billing_period_end)
      : team.period_end
        ? parseMillis(team.period_end)
        : null,
    cancelAtPeriodEnd: team.cancel_at_period_end,
    pendingSeats: team.pending_seats,
    complimentary: isComplimentaryTeam(team),
    complimentaryUntil:
      isComplimentaryTeam(team) && team.comp_until ? parseMillis(team.comp_until) : null,
  };
}

// ---------------------------------------------------------------------------
// createTeam
// ---------------------------------------------------------------------------

/**
 * Anyone can create a team, regardless of personal plan. The team starts
 * unsubscribed (suspended) until its owner buys seats, unless its owner is
 * staff: then it is live on Team Business at once (migration 00108).
 */
export async function createTeam(userId: string, name: string): Promise<Team | { error: string }> {
  const admin = createAdminClient();

  // Atomic: insert team + owner member in one transaction via stored procedure
  const { data, error } = await admin.rpc("create_team_with_owner", {
    p_user_id: userId,
    p_name: name,
  });

  if (error) throw error;

  const result = data as {
    id?: string;
    name?: string;
    created_by?: string;
    created_at?: string;
    error?: string;
  };

  if (result.error) {
    return { error: result.error };
  }

  if (!result.id || !result.name || !result.created_by) {
    return { error: "Unexpected response from create_team_with_owner" };
  }

  // Read back the state the database gave it (a staff team is live at once).
  const { data: row, error: rowError } = await admin
    .from("teams")
    .select(TEAM_COLUMNS)
    .eq("id", result.id)
    .maybeSingle();
  if (rowError) throw rowError;
  if (!row) {
    return { error: "Unexpected response from create_team_with_owner" };
  }

  return toTeam(row as TeamRow, "owner", 1);
}

// ---------------------------------------------------------------------------
// listTeamsForUser
// ---------------------------------------------------------------------------

export async function listTeamsForUser(userId: string): Promise<Team[]> {
  const admin = createAdminClient();

  // Get all team memberships for user
  const { data: memberships, error: memberError } = await admin
    .from("team_members")
    .select("team_id, role")
    .eq("user_id", userId);

  if (memberError) throw memberError;
  if (!memberships || memberships.length === 0) return [];

  const membershipMap = new Map<string, "owner" | "member">(
    memberships.map((m) => [m.team_id, m.role])
  );
  const teamIds = Array.from(membershipMap.keys());

  // Fetch team rows, including their billing state
  const { data: teamsData, error: teamsError } = await admin
    .from("teams")
    .select(TEAM_COLUMNS)
    .in("id", teamIds);

  if (teamsError) throw teamsError;

  const teams = (teamsData ?? []) as TeamRow[];

  // Batch: get all member counts
  const { data: allMembers, error: allMembersError } = await admin
    .from("team_members")
    .select("team_id")
    .in("team_id", teamIds);

  if (allMembersError) throw allMembersError;

  const countMap = new Map<string, number>();
  for (const row of allMembers ?? []) {
    countMap.set(row.team_id, (countMap.get(row.team_id) ?? 0) + 1);
  }

  return teams.map((team) =>
    toTeam(team, membershipMap.get(team.id) ?? "member", countMap.get(team.id) ?? 0)
  );
}

// ---------------------------------------------------------------------------
// updateTeam
// ---------------------------------------------------------------------------

export async function updateTeam(userId: string, teamId: string, name: string): Promise<boolean> {
  const admin = createAdminClient();

  // Verify caller is owner
  const { data: membership, error: memberError } = await admin
    .from("team_members")
    .select("role")
    .eq("team_id", teamId)
    .eq("user_id", userId)
    .eq("role", "owner")
    .maybeSingle();

  if (memberError) throw memberError;
  if (!membership) return false;

  const { data, error } = await admin
    .from("teams")
    .update({ name })
    .eq("id", teamId)
    .select("id")
    .maybeSingle();

  if (error) throw error;
  return !!data;
}

// ---------------------------------------------------------------------------
// deleteTeam
// ---------------------------------------------------------------------------

export async function deleteTeam(userId: string, teamId: string): Promise<boolean> {
  const admin = createAdminClient();

  // Verify caller is owner
  const { data: membership, error: memberError } = await admin
    .from("team_members")
    .select("role")
    .eq("team_id", teamId)
    .eq("user_id", userId)
    .eq("role", "owner")
    .maybeSingle();

  if (memberError) throw memberError;
  if (!membership) return false;

  // Read the subscription id before the row goes away.
  const { data: teamRow, error: teamError } = await admin
    .from("teams")
    .select("polar_subscription_id")
    .eq("id", teamId)
    .maybeSingle();

  if (teamError) throw teamError;

  // Stop billing BEFORE the row that records the subscription id disappears.
  // A failed revoke aborts the deletion so the owner can simply retry: the
  // opposite order would leave an orphaned Polar subscription that keeps
  // charging, with no stored id left to reconcile against. The inverse failure
  // (revoked subscription on a team that still exists) is recoverable in the
  // UI, so revoke-then-delete is the safe order.
  await revokeAllAddons({ kind: "team", teamId });
  const subscriptionId = teamRow?.polar_subscription_id ?? null;
  if (subscriptionId) {
    await revokeTeamSubscription(subscriptionId);
  }

  // The team's preview names go with it: previews under them stop first.
  await stopSharesUnderTeamNames([teamId]);

  const { data, error } = await admin
    .from("teams")
    .delete()
    .eq("id", teamId)
    .select("id")
    .maybeSingle();

  if (error) throw error;
  if (!data) return false;
  // Tunnels opened on this access end with it (lib/tunnels/access.ts).
  await closeRunsWithoutAccess();

  return true;
}
