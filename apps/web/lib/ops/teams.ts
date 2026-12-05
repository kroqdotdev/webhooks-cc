import { createAdminClient } from "@/lib/supabase/admin";
import { isUuid } from "@/lib/uuid";
import { listCompGrants, type CompGrant } from "./comp-grants";
import { polarLinks, polarOrganizationSlug } from "./polar-dashboard";

/*
 * Teams for staff (Operations > Teams): find a team by name or id, and see
 * who is in it, what it pays for and uses, what is shared with it, and what
 * staff gave it. Metadata only: never what the endpoints captured.
 */

export interface TeamSummary {
  id: string;
  name: string;
  owner: string | null;
  members: number;
  /** subscribed, complimentary (staff or a comp grant), or suspended. */
  state: "subscribed" | "complimentary" | "suspended";
  business: boolean;
  createdAt: string;
}

function teamState(row: {
  subscription_status: string | null;
  polar_subscription_id: string | null;
}): TeamSummary["state"] {
  if (row.subscription_status === null) return "suspended";
  return row.polar_subscription_id ? "subscribed" : "complimentary";
}

/** Teams by name (substring) or exact id; the newest without a query. */
export async function searchTeams(query: string): Promise<TeamSummary[]> {
  const admin = createAdminClient();
  const q = query.trim();
  const columns = "id, name, subscription_status, polar_subscription_id, business, created_at";
  let rows: {
    id: string;
    name: string;
    subscription_status: string | null;
    polar_subscription_id: string | null;
    business: boolean;
    created_at: string;
  }[];
  if (!q) {
    const { data, error } = await admin
      .from("teams")
      .select(columns)
      .order("created_at", { ascending: false })
      .limit(30);
    if (error) throw error;
    rows = data ?? [];
  } else {
    const pattern = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const { data, error } = await admin
      .from("teams")
      .select(columns)
      .ilike("name", pattern)
      .order("created_at", { ascending: false })
      .limit(30);
    if (error) throw error;
    rows = data ?? [];
    if (isUuid(q) && !rows.some((row) => row.id === q.toLowerCase())) {
      const { data: byId, error: idError } = await admin
        .from("teams")
        .select(columns)
        .eq("id", q.toLowerCase())
        .maybeSingle();
      if (idError) throw idError;
      if (byId) rows.unshift(byId);
    }
  }
  if (rows.length === 0) return [];

  const { data: members, error: memberError } = await admin
    .from("team_members")
    .select("team_id, user_id, role")
    .in(
      "team_id",
      rows.map((row) => row.id)
    );
  if (memberError) throw memberError;
  const ownerIds = [
    ...new Set((members ?? []).filter((m) => m.role === "owner").map((m) => m.user_id)),
  ];
  const emails = new Map<string, string>();
  if (ownerIds.length > 0) {
    const { data: owners, error: ownerError } = await admin
      .from("users")
      .select("id, email")
      .in("id", ownerIds);
    if (ownerError) throw ownerError;
    for (const owner of owners ?? []) emails.set(owner.id, owner.email);
  }
  return rows.map((row) => {
    const own = (members ?? []).filter((m) => m.team_id === row.id);
    const owner = own.find((m) => m.role === "owner");
    return {
      id: row.id,
      name: row.name,
      owner: owner ? (emails.get(owner.user_id) ?? null) : null,
      members: own.length,
      state: teamState(row),
      business: row.business,
      createdAt: row.created_at,
    };
  });
}

export interface TeamDetail {
  id: string;
  name: string;
  createdAt: string;
  state: TeamSummary["state"];
  /** Staff own it: complimentary Team Business for as long as they do (migration 00108). */
  staffOwned: boolean;
  business: boolean;
  billing: {
    subscriptionStatus: string | null;
    interval: string | null;
    seats: number;
    pendingSeats: number | null;
    pendingPlan: string | null;
    cancelAtPeriodEnd: boolean;
    periodStart: string | null;
    periodEnd: string | null;
    billingPeriodEnd: string | null;
    customerId: string | null;
    subscriptionId: string | null;
    customerUrl: string | null;
    subscriptionUrl: string | null;
  };
  usage: {
    requestsUsed: number;
    requestLimit: number;
    blockRequests: number;
    creditRequests: number;
    pagesUsed: number;
    creditPages: number;
    overageActive: boolean;
  };
  comp: { plan: string; seats: number; until: string } | null;
  members: { userId: string; email: string; name: string | null; role: string; joinedAt: string }[];
  invites: { id: string; email: string; invitedBy: string | null; createdAt: string }[];
  endpoints: {
    id: string;
    slug: string;
    name: string | null;
    ownerId: string | null;
    ownerEmail: string | null;
    sharedAt: string;
  }[];
  grants: CompGrant[];
}

export async function teamDetail(teamId: string): Promise<TeamDetail | null> {
  const admin = createAdminClient();
  const { data: team, error } = await admin
    .from("teams")
    .select("*")
    .eq("id", teamId)
    .maybeSingle();
  if (error) throw error;
  if (!team) return null;

  const [members, invites, shared, grants, staffOwned, slug] = await Promise.all([
    admin
      .from("team_members")
      .select("user_id, role, joined_at")
      .eq("team_id", teamId)
      .order("joined_at", { ascending: true }),
    admin
      .from("team_invites")
      .select("id, invited_email, invited_by, created_at")
      .eq("team_id", teamId)
      .eq("status", "pending")
      .order("created_at", { ascending: false })
      .limit(100),
    admin
      .from("team_endpoints")
      .select("endpoint_id, shared_at")
      .eq("team_id", teamId)
      .order("shared_at", { ascending: false })
      .limit(200),
    listCompGrants({ teamId }),
    admin.rpc("team_is_staff_owned", { p_team_id: teamId }),
    team.polar_customer_id || team.polar_subscription_id
      ? polarOrganizationSlug()
      : Promise.resolve(null),
  ]);
  if (members.error) throw members.error;
  if (invites.error) throw invites.error;
  if (shared.error) throw shared.error;
  if (staffOwned.error) throw staffOwned.error;

  const endpointIds = (shared.data ?? []).map((row) => row.endpoint_id);
  const endpointRows = endpointIds.length
    ? await admin.from("endpoints").select("id, slug, name, user_id").in("id", endpointIds)
    : { data: [], error: null };
  if (endpointRows.error) throw endpointRows.error;

  const userIds = [
    ...new Set([
      ...(members.data ?? []).map((row) => row.user_id),
      ...(invites.data ?? []).map((row) => row.invited_by),
      ...(endpointRows.data ?? []).map((row) => row.user_id).filter((id): id is string => !!id),
    ]),
  ];
  const people = new Map<string, { email: string; name: string | null }>();
  if (userIds.length > 0) {
    const { data, error: peopleError } = await admin
      .from("users")
      .select("id, email, name")
      .in("id", userIds);
    if (peopleError) throw peopleError;
    for (const row of data ?? []) people.set(row.id, { email: row.email, name: row.name });
  }
  const endpointsById = new Map((endpointRows.data ?? []).map((row) => [row.id, row]));

  return {
    id: team.id,
    name: team.name,
    createdAt: team.created_at,
    state: teamState(team),
    staffOwned: staffOwned.data === true,
    business: team.business,
    billing: {
      subscriptionStatus: team.subscription_status,
      interval: team.billing_interval,
      seats: team.seats,
      pendingSeats: team.pending_seats,
      pendingPlan: team.pending_plan,
      cancelAtPeriodEnd: team.cancel_at_period_end,
      periodStart: team.period_start,
      periodEnd: team.period_end,
      billingPeriodEnd: team.billing_period_end,
      customerId: team.polar_customer_id,
      subscriptionId: team.polar_subscription_id,
      ...polarLinks(slug, {
        customerId: team.polar_customer_id,
        subscriptionId: team.polar_subscription_id,
      }),
    },
    usage: {
      requestsUsed: Number(team.requests_used),
      requestLimit: Number(team.request_limit),
      blockRequests: team.block_requests,
      creditRequests: Number(team.credit_requests),
      pagesUsed: team.pages_used,
      creditPages: Number(team.credit_pages),
      overageActive: team.overage_active,
    },
    comp:
      team.comp_plan && team.comp_until && team.comp_seats
        ? { plan: team.comp_plan, seats: team.comp_seats, until: team.comp_until }
        : null,
    members: (members.data ?? []).map((row) => ({
      userId: row.user_id,
      email: people.get(row.user_id)?.email ?? "(deleted account)",
      name: people.get(row.user_id)?.name ?? null,
      role: row.role,
      joinedAt: row.joined_at,
    })),
    invites: (invites.data ?? []).map((row) => ({
      id: row.id,
      email: row.invited_email,
      invitedBy: people.get(row.invited_by)?.email ?? null,
      createdAt: row.created_at,
    })),
    endpoints: (shared.data ?? []).flatMap((row) => {
      const endpoint = endpointsById.get(row.endpoint_id);
      if (!endpoint) return [];
      return [
        {
          id: endpoint.id,
          slug: endpoint.slug,
          name: endpoint.name,
          ownerId: endpoint.user_id,
          ownerEmail: endpoint.user_id ? (people.get(endpoint.user_id)?.email ?? null) : null,
          sharedAt: row.shared_at,
        },
      ];
    }),
    grants,
  };
}
