import { createAdminClient } from "@/lib/supabase/admin";
import { LOG_COLUMNS, staffEmails, toEntry, type ModerationEntry } from "./accounts";
import type { BlockedDomain } from "./signup";

/*
 * The Moderation page (migration 00116): every suspended, timed-out and
 * banned account, bans whose account is gone, every endpoint staff turned
 * off, where the app and GoTrue disagree, and the sign-up block list. The
 * state comes from users and endpoints, the who and why from the
 * moderation log, with a report's link where the action came from one.
 * Bounded reads on partial indexes; staff only. Each list shows its newest
 * 500 and says when there are more (`more`): staff find the rest by account
 * (Accounts), by slug (the endpoint lookup), or a ban without its account
 * by the address an appeal came from (findOrphanBans()).
 */

const LIMIT = 500;

export interface ModeratedAccount {
  id: string;
  email: string;
  status: "suspended" | "timeout" | "banned";
  /** Null only for a ban without a suspension (a row written by hand). */
  suspendedAt: string | null;
  suspendedUntil: string | null;
  /** Endpoints the suspension keeps off. */
  endpointsOff: number;
  current: ModerationEntry | null;
  reportId: string | null;
  /** What the restriction is for; a lift never emails the owner for "csam". */
  category: string | null;
  /** A ban whose deletion of the account is under way: not lifted until it ends. */
  deleting: boolean;
}

export interface OrphanBan {
  id: string;
  category: string | null;
  reason: string | null;
  staff: string | null;
  createdAt: string;
}

export interface ModeratedEndpoint {
  id: string;
  slug: string;
  name: string | null;
  owner: { id: string; email: string } | null;
  disabledAt: string;
  /** "abuse": a report's takedown, turned on from the report; "staff": from its page. */
  disabledReason: "abuse" | "staff";
  current: ModerationEntry | null;
  reportId: string | null;
}

export interface Mismatch {
  userId: string;
  email: string;
  kind: "banned_not_suspended" | "suspended_not_banned" | "ban_end_differs";
  bannedUntil: string | null;
  suspendedAt: string | null;
  suspendedUntil: string | null;
}

export interface ModerationOverview {
  accounts: ModeratedAccount[];
  bans: OrphanBan[];
  endpoints: ModeratedEndpoint[];
  mismatches: Mismatch[];
  blockedDomains: BlockedDomain[];
  /** Lists cut at their first 500: there are more than shown. */
  more: { accounts: boolean; bans: boolean; endpoints: boolean; blockedDomains: boolean };
}

type CurrentRow = {
  user_id: string | null;
  endpoint_id: string | null;
  log_id: number | null;
  report_id: string | null;
  endpoints_off: number | null;
};

export async function moderationOverview(): Promise<ModerationOverview> {
  const admin = createAdminClient();
  // One more than shown, to tell staff when a list goes on.
  const [users, bans, endpoints, mismatches, domains, linkedBans] = await Promise.all([
    admin
      .from("users")
      .select("id, email, suspended_at, suspended_until")
      .not("suspended_at", "is", null)
      .order("suspended_at", { ascending: false })
      .order("id")
      .limit(LIMIT + 1),
    admin
      .from("banned_emails")
      .select("id, user_id, category, reason, staff_id, created_at")
      .is("user_id", null)
      .order("created_at", { ascending: false })
      .order("id")
      .limit(LIMIT + 1),
    admin
      .from("endpoints")
      .select("id, slug, name, user_id, disabled_at, disabled_reason")
      .in("disabled_reason", ["abuse", "staff"])
      .not("disabled_at", "is", null)
      .order("disabled_at", { ascending: false })
      .order("id")
      .limit(LIMIT + 1),
    admin.rpc("ops_moderation_mismatches", {}),
    admin
      .from("signup_blocked_domains")
      .select("domain, reason, staff_id, created_at")
      .order("domain")
      .limit(LIMIT + 1),
    // Bans with their account, to find one whose account is not suspended
    // (a row written by hand), which the account list would otherwise miss.
    admin
      .from("banned_emails")
      .select("user_id")
      .not("user_id", "is", null)
      .order("created_at", { ascending: false })
      .limit(LIMIT),
  ]);
  for (const result of [users, bans, endpoints, mismatches, domains, linkedBans]) {
    if (result.error) throw result.error;
  }

  const suspendedRows = (users.data ?? []).slice(0, LIMIT);
  const listed = new Set(suspendedRows.map((user) => user.id));
  const unlisted = [
    ...new Set(
      (linkedBans.data ?? []).map((ban) => ban.user_id as string).filter((id) => !listed.has(id))
    ),
  ];
  const { data: bannedOnly, error: bannedOnlyError } = unlisted.length
    ? await admin
        .from("users")
        .select("id, email, suspended_at, suspended_until")
        .in("id", unlisted)
        .is("suspended_at", null)
    : { data: [], error: null };
  if (bannedOnlyError) throw bannedOnlyError;
  const userRows = [...suspendedRows, ...(bannedOnly ?? [])];
  const endpointRows = (endpoints.data ?? []).slice(0, LIMIT);
  const banRows = (bans.data ?? []).slice(0, LIMIT);
  const domainRows = (domains.data ?? []).slice(0, LIMIT);
  const userIds = userRows.map((user) => user.id);
  const endpointIds = endpointRows.map((endpoint) => endpoint.id);

  const [bannedRows, currentRows, owners, suspensions] = await Promise.all([
    // Which listed accounts are banned, asked by id so no list limit hides one.
    userIds.length
      ? admin.from("banned_emails").select("user_id, category").in("user_id", userIds)
      : Promise.resolve({ data: [], error: null }),
    // The newest log row, report and count per account and endpoint, looked
    // up per id in the database.
    userIds.length || endpointIds.length
      ? admin.rpc("ops_moderation_current", {
          p_user_ids: userIds,
          p_endpoint_ids: endpointIds,
        })
      : Promise.resolve({ data: [], error: null }),
    (() => {
      const ids = [...new Set(endpointRows.map((row) => row.user_id).filter(Boolean))];
      return ids.length
        ? admin
            .from("users")
            .select("id, email")
            .in("id", ids as string[])
        : Promise.resolve({ data: [], error: null });
    })(),
    // What each suspension is for (a lift never tells the owner of one for
    // child sexual abuse) and whether a ban's deletion is under way.
    userIds.length
      ? admin
          .from("account_suspensions")
          .select("user_id, category, deleting_at")
          .in("user_id", userIds)
      : Promise.resolve({ data: [], error: null }),
  ]);
  for (const result of [bannedRows, currentRows, owners, suspensions]) {
    if (result.error) throw result.error;
  }
  const suspensionOf = new Map(
    (
      (suspensions.data ?? []) as {
        user_id: string;
        category: string | null;
        deleting_at: string | null;
      }[]
    ).map((row) => [row.user_id, row])
  );
  const banCategory = new Map<string, string | null>();
  for (const ban of (bannedRows.data ?? []) as {
    user_id: string | null;
    category: string | null;
  }[]) {
    if (ban.user_id && !banCategory.has(ban.user_id)) banCategory.set(ban.user_id, ban.category);
  }
  const current = (currentRows.data ?? []) as CurrentRow[];
  const logIds = current.map((row) => row.log_id).filter((id): id is number => id !== null);
  const { data: logRows, error: logError } = logIds.length
    ? await admin.from("moderation_actions").select(LOG_COLUMNS).in("id", logIds)
    : { data: [], error: null };
  if (logError) throw logError;
  const logById = new Map((logRows ?? []).map((row) => [row.id, row]));

  const staff = await staffEmails([
    ...(logRows ?? []).map((row) => row.staff_id),
    ...banRows.map((row) => row.staff_id),
    ...domainRows.map((row) => row.staff_id),
  ]);
  const byUser = new Map(current.filter((row) => row.user_id).map((row) => [row.user_id!, row]));
  const byEndpoint = new Map(
    current.filter((row) => row.endpoint_id).map((row) => [row.endpoint_id!, row])
  );
  const entry = (logId: number | null | undefined) => {
    const row = logId ? logById.get(logId) : undefined;
    return row ? toEntry(row, staff) : null;
  };
  const ownerEmail = new Map((owners.data ?? []).map((row) => [row.id, row.email]));

  return {
    accounts: userRows.map((user) => {
      const found = byUser.get(user.id);
      const suspension = user.suspended_at ? suspensionOf.get(user.id) : undefined;
      const deletingAt = suspensionOf.get(user.id)?.deleting_at ?? null;
      return {
        id: user.id,
        email: user.email,
        status: banCategory.has(user.id)
          ? "banned"
          : user.suspended_until
            ? "timeout"
            : "suspended",
        suspendedAt: user.suspended_at,
        suspendedUntil: user.suspended_until,
        endpointsOff: found?.endpoints_off ?? 0,
        // The row written with the change that made the suspension what it
        // is (account_suspensions.log_id), never the newest row.
        current: user.suspended_at ? entry(found?.log_id) : null,
        // The suspension's own record names its report (or none); one from
        // before 00116 falls back to the report that acted.
        reportId: user.suspended_at ? (found?.report_id ?? null) : null,
        category: suspension?.category ?? banCategory.get(user.id) ?? null,
        deleting: !!deletingAt && Date.parse(deletingAt) > Date.now() - 30 * 60_000,
      };
    }),
    bans: banRows.map((ban) => orphanBan(ban, staff)),
    endpoints: endpointRows.map((endpoint) => {
      const found = byEndpoint.get(endpoint.id);
      const latest = entry(found?.log_id);
      const reason = endpoint.disabled_reason === "staff" ? "staff" : "abuse";
      return {
        id: endpoint.id,
        slug: endpoint.slug,
        name: endpoint.name,
        owner:
          endpoint.user_id && ownerEmail.has(endpoint.user_id)
            ? { id: endpoint.user_id, email: ownerEmail.get(endpoint.user_id)! }
            : null,
        disabledAt: endpoint.disabled_at!,
        disabledReason: reason,
        current: latest,
        // Staff's takedown has no report; a report's names it in its log row,
        // or (from before the log) is the report that acted on the endpoint.
        reportId: latest ? latest.reportId : reason === "abuse" ? (found?.report_id ?? null) : null,
      };
    }),
    mismatches: (mismatches.data ?? []).map((row) => ({
      userId: row.user_id,
      email: row.email,
      kind: row.kind,
      bannedUntil: row.banned_until,
      suspendedAt: row.suspended_at,
      suspendedUntil: row.suspended_until,
    })),
    blockedDomains: domainRows.map((row) => ({
      domain: row.domain,
      reason: row.reason,
      staff: row.staff_id ? (staff.get(row.staff_id) ?? null) : null,
      createdAt: row.created_at,
    })),
    more: {
      accounts: (users.data ?? []).length > LIMIT,
      bans: (bans.data ?? []).length > LIMIT,
      endpoints: (endpoints.data ?? []).length > LIMIT,
      blockedDomains: (domains.data ?? []).length > LIMIT,
    },
  };
}

type BanRow = {
  id: string;
  category: string | null;
  reason: string | null;
  staff_id: string | null;
  created_at: string;
};

function orphanBan(ban: BanRow, staff: Map<string, string>): OrphanBan {
  return {
    id: ban.id,
    category: ban.category,
    reason: ban.reason,
    staff: ban.staff_id ? (staff.get(ban.staff_id) ?? null) : null,
    createdAt: ban.created_at,
  };
}

/**
 * The bans without an account that an address matches, for staff answering
 * an appeal by email: hashed in the database with the ban key, never stored.
 */
export async function findOrphanBans(email: string): Promise<OrphanBan[]> {
  const admin = createAdminClient();
  const { data: ids, error } = await admin.rpc("ops_find_bans", { p_email: email });
  if (error) throw error;
  const banIds = (ids ?? []) as string[];
  if (banIds.length === 0) return [];
  const { data: rows, error: rowsError } = await admin
    .from("banned_emails")
    .select("id, category, reason, staff_id, created_at")
    .in("id", banIds.slice(0, LIMIT))
    .order("created_at", { ascending: false });
  if (rowsError) throw rowsError;
  const staff = await staffEmails((rows ?? []).map((row) => row.staff_id));
  return (rows ?? []).map((row) => orphanBan(row, staff));
}
