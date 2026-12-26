import { reportError } from "@/lib/observability";
import { createAdminClient } from "@/lib/supabase/admin";
import { inChunks } from "@/lib/supabase/in-chunks";
import { grantActive } from "@/lib/support/shared";

/**
 * Account metadata for staff: what answers most support questions without
 * opening anyone's captured data. Request and email contents are never read
 * here; they need a grant (lib/ops/view.ts).
 */

export interface AccountSummary {
  id: string;
  email: string;
  name: string | null;
  plan: string;
  createdAt: string;
}

/** Finds accounts by email (substring), exact id, or endpoint slug. */
export async function searchAccounts(query: string): Promise<AccountSummary[]> {
  const admin = createAdminClient();
  const q = query.trim();
  if (!q) {
    const { data, error } = await admin
      .from("users")
      .select("id, email, name, plan, created_at")
      .order("created_at", { ascending: false })
      .limit(30);
    if (error) throw error;
    return (data ?? []).map(toSummary);
  }

  const ids = new Set<string>();
  if (/^[0-9a-f-]{36}$/i.test(q)) ids.add(q.toLowerCase());
  const { data: bySlug } = await admin
    .from("endpoints")
    .select("user_id")
    .eq("slug", q)
    .not("user_id", "is", null)
    .limit(1);
  for (const row of bySlug ?? []) if (row.user_id) ids.add(row.user_id);

  // ILIKE wildcards in the query are matched literally.
  const pattern = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const { data: byEmail, error } = await admin
    .from("users")
    .select("id, email, name, plan, created_at")
    .ilike("email", pattern)
    .order("created_at", { ascending: false })
    .limit(30);
  if (error) throw error;
  const results = new Map((byEmail ?? []).map((row) => [row.id, toSummary(row)]));

  const extra = [...ids].filter((id) => !results.has(id));
  if (extra.length > 0) {
    const { data } = await admin
      .from("users")
      .select("id, email, name, plan, created_at")
      .in("id", extra);
    for (const row of data ?? []) results.set(row.id, toSummary(row));
  }
  return [...results.values()];
}

function toSummary(row: {
  id: string;
  email: string;
  name: string | null;
  plan: string;
  created_at: string;
}): AccountSummary {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    plan: row.plan,
    createdAt: row.created_at,
  };
}

export interface AccountDetail extends AccountSummary {
  homeSite: string;
  internal: boolean;
  staff: boolean;
  /** When staff suspended the account after a report of abuse (migration 00114). */
  suspendedAt: string | null;
  /** The newest report about one of its endpoints, where a suspension is lifted. */
  suspensionReportId: string | null;
  lastSignInAt: string | null;
  twoFactor: boolean;
  billing: {
    subscriptionStatus: string | null;
    interval: string | null;
    periodEnd: string | null;
    billingPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
    pendingPlan: string | null;
    requestsUsed: number;
    requestLimit: number;
    blockRequests: number;
    overageActive: boolean;
  };
  teams: { id: string; name: string; role: string; subscribed: boolean; business: boolean }[];
  endpoints: {
    id: string;
    slug: string;
    name: string | null;
    site: string;
    createdAt: string;
    captured7d: number;
    rejected7d: number;
    failedDeliveries7d: number;
    lastEmailAt: string | null;
    /** Turned off after a report, or with the account's suspension. */
    disabledReason: "abuse" | "staff" | "suspended" | null;
  }[];
  /**
   * Whether statements about its endpoints are held back for child sexual
   * abuse (ops_child_abuse_hold()), so the endpoint dialogs do not offer
   * one; null when it could not be read (the server still decides).
   */
  childAbuseHold: boolean | null;
  apiKeys: number;
  agents: number;
  /**
   * The newest audit events the account made or that were done to it (by
   * the system, Polar, an agent or another account, staff included), newest
   * first. `by` is the actor's kind (audit_events.actor_type) when someone
   * other than the account acted, else null.
   */
  activity: ActivityEntry[];
  tickets: { id: string; number: number; subject: string; status: string; lastMessageAt: string }[];
  /** The ticket whose grant lets staff view contents now, if any. */
  activeGrant: { ticketId: string; number: number } | null;
}

export interface ActivityEntry {
  action: string;
  outcome: string;
  via: string | null;
  at: string;
  by: string | null;
}

/** How many audit events the account page lists. */
export const ACTIVITY_LIMIT = 30;

interface AuditRow {
  id: number | string;
  action: string;
  outcome: string;
  via: string | null;
  occurred_at: string;
  actor_type: string;
  actor_user_id: string | null;
}

/**
 * The account's activity from two reads, each on its own index: the events
 * it made (audit_events_actor) and those done to it (audit_events_target_user),
 * each the newest `limit`. Merged newest first, an event in both once.
 */
export function mergeActivity(
  userId: string,
  asActor: AuditRow[],
  asTarget: AuditRow[],
  limit = ACTIVITY_LIMIT
): ActivityEntry[] {
  const rows = new Map<number | string, AuditRow>();
  for (const row of [...asActor, ...asTarget]) rows.set(row.id, row);
  return [...rows.values()]
    .sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at))
    .slice(0, limit)
    .map((row) => ({
      action: row.action,
      outcome: row.outcome,
      via: row.via,
      at: row.occurred_at,
      by: row.actor_user_id === userId ? null : row.actor_type,
    }));
}

const AUDIT_COLUMNS = "id, action, outcome, via, occurred_at, actor_type, actor_user_id";

export async function accountDetail(userId: string): Promise<AccountDetail | null> {
  const admin = createAdminClient();
  const { data: user, error } = await admin
    .from("users")
    .select("*")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!user) return null;

  const sinceDay = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);

  const [authUser, staffRow, memberships, endpoints, keys, audit, auditOn, tickets, hold] =
    await Promise.all([
      admin.auth.admin.getUserById(userId),
      admin.from("staff").select("user_id").eq("user_id", userId).maybeSingle(),
      admin.from("team_members").select("team_id, role").eq("user_id", userId),
      admin
        .from("endpoints")
        .select("id, slug, name, site, created_at, last_email_at, disabled_reason")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(200),
      admin
        .from("api_keys")
        .select("id, is_agent_issued, agent_registration_id")
        .eq("user_id", userId),
      // Two reads rather than one with `or`, so each walks its own index
      // (actor, target user) newest first and stops at the limit.
      admin
        .from("audit_events")
        .select(AUDIT_COLUMNS)
        .eq("actor_user_id", userId)
        .order("occurred_at", { ascending: false })
        .limit(ACTIVITY_LIMIT),
      admin
        .from("audit_events")
        .select(AUDIT_COLUMNS)
        .eq("target_user_id", userId)
        .order("occurred_at", { ascending: false })
        .limit(ACTIVITY_LIMIT),
      admin
        .from("support_tickets")
        .select("id, number, subject, status, closed_at, access_granted, last_message_at")
        .eq("user_id", userId)
        .order("last_message_at", { ascending: false })
        .limit(50),
      admin.rpc("ops_child_abuse_hold", { p_user_id: userId }),
    ]);
  // A read that failed must not look like an account without teams, keys or
  // two-factor sign-in.
  for (const read of [authUser, staffRow, memberships, endpoints, keys, audit, auditOn, tickets]) {
    if (read.error) throw read.error;
  }
  if (hold.error) reportError("[ops] reading the child sexual abuse hold failed", hold.error);

  const teamRows = await inChunks(
    (memberships.data ?? []).map((row) => row.team_id),
    (chunk) => admin.from("teams").select("id, name, subscription_status, business").in("id", chunk)
  );

  // Both tables have a row per endpoint and day, so a chunk of 100 endpoints
  // is at most 800 rows, under PostgREST's 1000-row cap.
  const endpointIds = (endpoints.data ?? []).map((row) => row.id);
  const [stats, work] = await Promise.all([
    inChunks(
      endpointIds,
      (chunk) =>
        admin
          .from("endpoint_daily_stats")
          .select("endpoint_id, captured, quota_rejected")
          .in("endpoint_id", chunk)
          .gte("day", sinceDay),
      100
    ),
    inChunks(
      endpointIds,
      (chunk) =>
        admin
          .from("endpoint_daily_work")
          .select("endpoint_id, deliveries_failed")
          .in("endpoint_id", chunk)
          .gte("day", sinceDay),
      100
    ),
  ]);
  const failed = new Map<string, number>();
  for (const row of work)
    failed.set(row.endpoint_id, (failed.get(row.endpoint_id) ?? 0) + row.deliveries_failed);
  const captured = new Map<string, { captured: number; rejected: number }>();
  for (const row of stats) {
    const entry = captured.get(row.endpoint_id) ?? { captured: 0, rejected: 0 };
    entry.captured += row.captured;
    entry.rejected += row.quota_rejected;
    captured.set(row.endpoint_id, entry);
  }

  const grantTicket = (tickets.data ?? []).find((ticket) => grantActive(ticket));
  let suspensionReportId: string | null = null;
  if (user.suspended_at) {
    const { data: report, error: reportReadError } = await admin
      .from("abuse_reports")
      .select("id")
      .eq("target", "endpoint")
      .eq("user_id", user.id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (reportReadError) throw reportReadError;
    suspensionReportId = report?.id ?? null;
  }
  const factors = authUser.data.user?.factors ?? [];

  return {
    id: user.id,
    email: user.email,
    name: user.name,
    plan: user.plan,
    createdAt: user.created_at,
    homeSite: user.home_site,
    internal: user.internal ?? false,
    staff: !!staffRow.data,
    suspendedAt: user.suspended_at ?? null,
    suspensionReportId,
    lastSignInAt: authUser.data.user?.last_sign_in_at ?? null,
    twoFactor: factors.some((factor) => factor.status === "verified"),
    billing: {
      subscriptionStatus: user.subscription_status,
      interval: user.billing_interval,
      periodEnd: user.period_end,
      billingPeriodEnd: user.billing_period_end,
      cancelAtPeriodEnd: user.cancel_at_period_end,
      pendingPlan: user.pending_plan,
      requestsUsed: user.requests_used,
      requestLimit: user.request_limit,
      blockRequests: user.block_requests ?? 0,
      overageActive: user.overage_active ?? false,
    },
    teams: teamRows.map((team) => ({
      id: team.id,
      name: team.name,
      role: memberships.data?.find((row) => row.team_id === team.id)?.role ?? "member",
      subscribed: team.subscription_status !== null,
      business: team.business,
    })),
    endpoints: (endpoints.data ?? []).map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      site: row.site,
      createdAt: row.created_at,
      captured7d: captured.get(row.id)?.captured ?? 0,
      rejected7d: captured.get(row.id)?.rejected ?? 0,
      failedDeliveries7d: failed.get(row.id) ?? 0,
      lastEmailAt: row.last_email_at,
      disabledReason: row.disabled_reason ?? null,
    })),
    childAbuseHold: hold.error ? null : hold.data === true,
    apiKeys: (keys.data ?? []).filter((key) => !key.agent_registration_id).length,
    agents: new Set(
      (keys.data ?? []).map((key) => key.agent_registration_id).filter((id): id is string => !!id)
    ).size,
    activity: mergeActivity(userId, audit.data ?? [], auditOn.data ?? []),
    tickets: (tickets.data ?? []).map((ticket) => ({
      id: ticket.id,
      number: ticket.number,
      subject: ticket.subject,
      status: ticket.status,
      lastMessageAt: ticket.last_message_at,
    })),
    activeGrant: grantTicket ? { ticketId: grantTicket.id, number: grantTicket.number } : null,
  };
}
