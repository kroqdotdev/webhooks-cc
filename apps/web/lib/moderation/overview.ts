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
 * (Accounts) or by slug (the endpoint lookup).
 */

const LIMIT = 500;

export interface ModeratedAccount {
  id: string;
  email: string;
  status: "suspended" | "timeout" | "banned";
  suspendedAt: string;
  suspendedUntil: string | null;
  /** Endpoints the suspension keeps off. */
  endpointsOff: number;
  current: ModerationEntry | null;
  reportId: string | null;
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
  kind: "banned_not_suspended" | "suspended_not_banned";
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
  const [users, bans, endpoints, mismatches, domains] = await Promise.all([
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
  ]);
  for (const result of [users, bans, endpoints, mismatches, domains]) {
    if (result.error) throw result.error;
  }

  const userRows = (users.data ?? []).slice(0, LIMIT);
  const endpointRows = (endpoints.data ?? []).slice(0, LIMIT);
  const banRows = (bans.data ?? []).slice(0, LIMIT);
  const domainRows = (domains.data ?? []).slice(0, LIMIT);
  const userIds = userRows.map((user) => user.id);
  const endpointIds = endpointRows.map((endpoint) => endpoint.id);

  const [bannedRows, currentRows, owners] = await Promise.all([
    // Which listed accounts are banned, asked by id so no list limit hides one.
    userIds.length
      ? admin.from("banned_emails").select("user_id").in("user_id", userIds)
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
  ]);
  for (const result of [bannedRows, currentRows, owners]) {
    if (result.error) throw result.error;
  }
  const bannedUsers = new Set(
    ((bannedRows.data ?? []) as { user_id: string | null }[])
      .map((ban) => ban.user_id)
      .filter(Boolean)
  );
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
      const row = entry(found?.log_id);
      // A log row from before the current suspension began is an old one.
      const latest =
        row && Date.parse(row.createdAt) >= Date.parse(user.suspended_at!) - 5_000 ? row : null;
      return {
        id: user.id,
        email: user.email,
        status: bannedUsers.has(user.id)
          ? "banned"
          : user.suspended_until
            ? "timeout"
            : "suspended",
        suspendedAt: user.suspended_at!,
        suspendedUntil: user.suspended_until,
        endpointsOff: found?.endpoints_off ?? 0,
        current: latest,
        // A suspension with its log row names its report there (or none); one
        // from before the log (00116) falls back to the report that acted.
        reportId: latest ? latest.reportId : (found?.report_id ?? null),
      };
    }),
    bans: banRows.map((ban) => ({
      id: ban.id,
      category: ban.category,
      reason: ban.reason,
      staff: ban.staff_id ? (staff.get(ban.staff_id) ?? null) : null,
      createdAt: ban.created_at,
    })),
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
