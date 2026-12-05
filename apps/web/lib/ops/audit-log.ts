import { createAdminClient } from "@/lib/supabase/admin";
import { isUuid } from "@/lib/uuid";

/**
 * The staff audit log for /ops/audit: every `ops.*` audit event, newest
 * first, filtered by staff member, action, the account acted on and dates,
 * paged by a cursor on (occurred_at, id) through the audit_events_ops
 * partial index (migration 00118). Rows name what they touched and link to
 * its ops page. Actions added later without a label here read as their
 * code made readable, so sibling features never break the page.
 */

export const AUDIT_PAGE_SIZE = 50;

const LABELS: Record<string, string> = {
  "ops.account_viewed": "Viewed an account",
  "ops.account_updated": "Changed an account",
  "ops.mfa_reset": "Reset two-factor sign-in",
  "ops.ticket_replied": "Replied to a ticket",
  "ops.note_added": "Added a ticket note",
  "ops.ticket_updated": "Updated a ticket",
  "ops.view_started": "Opened a support view",
  "ops.view_ended": "Ended a support view",
  "ops.review_started": "Opened an abuse review",
  "ops.refund_approved": "Approved a refund",
  "ops.refund_dismissed": "Dismissed a refund",
  "ops.switch_off": "Turned a switch off",
  "ops.switch_on": "Turned a switch on",
  "ops.saved_reply_changed": "Changed a saved reply",
  "ops.share_stopped": "Stopped a share",
  "ops.account_shares_stopped": "Stopped an account's shares",
  "ops.sharing_suspended": "Suspended sharing",
  "ops.sharing_restored": "Restored sharing",
  "ops.share_notice_lifted": "Lifted the visitor notice",
  "ops.share_notice_restored": "Restored the visitor notice",
  "ops.name_blocked": "Blocked a preview name",
  "ops.name_unblocked": "Unblocked a preview name",
  "ops.word_blocked": "Blocked a word",
  "ops.word_unblocked": "Unblocked a word",
  "ops.report_recorded": "Recorded a report",
  "ops.report_resolved": "Resolved a report",
  "ops.endpoint_turned_off": "Turned an endpoint off",
  "ops.endpoint_turned_on": "Turned an endpoint on",
  "ops.endpoint_deleted": "Deleted an endpoint",
  "ops.account_suspended": "Suspended an account",
  "ops.account_suspension_lifted": "Lifted a suspension",
  "ops.evidence_kept": "Kept evidence",
  "ops.evidence_hold_changed": "Changed an evidence hold",
  "ops.reputation_checked": "Checked domain reputation",
  "ops.exception_handled": "Marked a billing exception handled",
  "ops.exception_reopened": "Reopened a billing exception",
  "ops.api_keys_revoked": "Revoked API keys",
  "ops.agents_revoked": "Disconnected agents",
  "ops.signed_out_everywhere": "Signed an account out everywhere",
  "ops.confirmation_resent": "Resent the confirmation email",
  "ops.password_reset_sent": "Sent a password reset",
  "ops.email_changed": "Changed an account's email",
  "ops.comp_granted": "Gave a complimentary grant",
  "ops.comp_revoked": "Revoked a complimentary grant",
  "ops.team_viewed": "Viewed a team",
  "ops.account_timed_out": "Timed an account out",
  "ops.account_suspension_changed": "Changed a suspension",
  "ops.account_banned": "Banned an account",
  "ops.account_ban_lifted": "Lifted a ban",
  "ops.account_deleted": "Deleted an account",
  "ops.moderation_repaired": "Repaired a ban mismatch",
  "ops.account_note_added": "Added an account note",
  "ops.account_note_changed": "Changed an account note",
  "ops.account_note_deleted": "Deleted an account note",
  "ops.signup_domain_blocked": "Blocked a sign-up domain",
  "ops.signup_domain_unblocked": "Unblocked a sign-up domain",
  "ops.network_block_added": "Blocked a network",
  "ops.network_block_changed": "Changed a network block",
  "ops.network_block_lifted": "Lifted a network block",
  "ops.rate_limit_set": "Set a rate-limit override",
  "ops.rate_limit_cleared": "Cleared a rate-limit override",
};

const ACRONYMS: Record<string, string> = {
  api: "API",
  ip: "IP",
  ips: "IPs",
  mfa: "MFA",
  oauth: "OAuth",
  smtp: "SMTP",
  url: "URL",
};

/** "ops.endpoint_turned_off" reads "Turned an endpoint off"; unknown ones "Endpoint turned off". */
export function actionLabel(action: string): string {
  const known = LABELS[action];
  if (known) return known;
  const words = action
    .replace(/^ops\./, "")
    .replace(/[._]/g, " ")
    .trim()
    .split(" ")
    .map((word) => ACRONYMS[word] ?? word)
    .join(" ");
  return words ? words[0].toUpperCase() + words.slice(1) : action;
}

/** The actions the filter offers, labelled, in label order. */
export function knownActions(): { action: string; label: string }[] {
  return Object.entries(LABELS)
    .map(([action, label]) => ({ action, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

const TICKET_ACTIONS = new Set(["ops.ticket_replied", "ops.note_added", "ops.ticket_updated"]);
const REPORT_ACTIONS = new Set([
  "ops.report_recorded",
  "ops.report_resolved",
  "ops.evidence_kept",
  "ops.evidence_hold_changed",
]);
const ENDPOINT_ACTIONS = new Set([
  "ops.endpoint_turned_off",
  "ops.endpoint_turned_on",
  "ops.endpoint_deleted",
]);
const SHARING_ACTIONS = new Set([
  "ops.share_stopped",
  "ops.name_blocked",
  "ops.name_unblocked",
  "ops.word_blocked",
  "ops.word_unblocked",
  "ops.sharing_suspended",
  "ops.sharing_restored",
  "ops.share_notice_lifted",
  "ops.share_notice_restored",
  "ops.account_shares_stopped",
]);

export interface AuditFilters {
  staff?: string | null;
  action?: string | null;
  /** The account acted on: an account id or its email. */
  account?: string | null;
  /** UTC days, inclusive. */
  from?: string | null;
  to?: string | null;
  cursor?: string | null;
}

export interface AuditRowView {
  id: number;
  at: string;
  action: string;
  label: string;
  outcome: "ok" | "refused" | "error";
  staff: { id: string | null; label: string };
  /** href is null when the account is gone. */
  account: { id: string; label: string; href: string | null } | null;
  target: { label: string; href: string | null } | null;
  /** Our own short words from the event (a refusal's reason), when there are any. */
  detail: string | null;
}

export interface AuditPage {
  rows: AuditRowView[];
  next: string | null;
  /** The account filter did not match an account. */
  unknownAccount?: boolean;
  /** The account filter matched more accounts than are searched: events of the first ACCOUNT_LIMIT only. */
  accountsCapped?: boolean;
  /** The filter's `*` matched more addresses than are looked at, none of them equal to it. */
  accountsTooBroad?: boolean;
}

/** How many accounts an email filter searches events for. */
export const ACCOUNT_LIMIT = 100;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function encodeCursor(occurredAt: string, id: number): string {
  return Buffer.from(`${occurredAt}|${id}`, "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): { occurredAt: string; id: number } | null {
  let raw: string;
  try {
    raw = Buffer.from(cursor, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const match = /^(\d{4}-\d{2}-\d{2}[T ][0-9:.]+(?:Z|[+-]\d{2}(?::?\d{2})?)?)\|(\d{1,19})$/.exec(
    raw
  );
  if (!match || Number.isNaN(Date.parse(match[1]))) return null;
  return { occurredAt: match[1], id: Number(match[2]) };
}

/** Checks the filters; an error message for the first bad one. */
export function validateFilters(filters: AuditFilters): string | null {
  if (filters.staff && !isUuid(filters.staff)) return "Choose a staff member from the list.";
  if (filters.action && !/^ops\.[a-z0-9_.]{2,60}$/.test(filters.action)) return "Unknown action.";
  if (filters.from && !isCalendarDay(filters.from)) return "From must be a date.";
  if (filters.to && !isCalendarDay(filters.to)) return "To must be a date.";
  if (filters.from && filters.to && filters.from > filters.to) return "From is after To.";
  if (filters.cursor && !decodeCursor(filters.cursor)) return "That page link is no longer valid.";
  if (filters.account && filters.account.length > 320) return "Account is too long.";
  return null;
}

/** YYYY-MM-DD naming a day that exists (not 2026-13-01 or 2026-02-30). */
function isCalendarDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Rows read when matching an email, before the exact match is kept. */
const EMAIL_CANDIDATES = 1000;

/**
 * The accounts an id or email names. An email matches in any letter case
 * (users.email keeps the case it was signed up with), literally: `%` and `_`
 * are not wildcards. Two accounts can differ only by case, so all of them
 * are returned, up to ACCOUNT_LIMIT, and `capped` says when there were more.
 */
async function resolveAccounts(
  value: string
): Promise<{ ids: string[]; capped: boolean; tooBroad: boolean }> {
  const trimmed = value.trim();
  if (isUuid(trimmed)) return { ids: [trimmed], capped: false, tooBroad: false };
  // PostgREST reads `*` in a like pattern as `%`, with no escape for it, so
  // an address with one matches more here, and only the rows equal to it in
  // any case are kept below. Without one the escaped pattern is already an
  // exact match in the database's own case folding, so nothing is dropped
  // by JavaScript's, which differs for some letters outside ASCII.
  const { data, error } = await createAdminClient()
    .from("users")
    .select("id, email")
    .ilike(
      "email",
      trimmed.replace(/[\\%_]/g, (char) => `\\${char}`)
    )
    .limit(EMAIL_CANDIDATES);
  if (error) throw error;
  const rows = data ?? [];
  const wildcard = trimmed.includes("*");
  const wanted = trimmed.toLowerCase();
  const exact = wildcard ? rows.filter((row) => row.email?.toLowerCase() === wanted) : rows;
  // With a `*`, the candidates are a capped, unordered sample of what it
  // matches, so an address equal to the filter can be among those left out.
  const sampled = wildcard && rows.length >= EMAIL_CANDIDATES;
  return {
    ids: exact.slice(0, ACCOUNT_LIMIT).map((row) => row.id),
    capped: exact.length > ACCOUNT_LIMIT || (sampled && exact.length > 0),
    tooBroad: sampled && exact.length === 0,
  };
}

interface Row {
  id: number;
  occurred_at: string;
  actor_user_id: string | null;
  action: string;
  outcome: "ok" | "refused" | "error";
  target_user_id: string | null;
  team_id: string | null;
  target_id: string | null;
  metadata: Record<string, unknown> | null;
}

export async function staffAuditPage(filters: AuditFilters): Promise<AuditPage> {
  const admin = createAdminClient();
  let accountIds: string[] | null = null;
  let accountsCapped = false;
  if (filters.account?.trim()) {
    const resolved = await resolveAccounts(filters.account);
    accountIds = resolved.ids;
    accountsCapped = resolved.capped;
    if (accountIds.length === 0) {
      return resolved.tooBroad
        ? { rows: [], next: null, accountsTooBroad: true }
        : { rows: [], next: null, unknownAccount: true };
    }
  }
  // The same predicate as the audit_events_ops index, so the planner uses it.
  let query = admin
    .from("audit_events")
    .select(
      "id, occurred_at, actor_user_id, action, outcome, target_user_id, team_id, target_id, metadata"
    )
    .like("action", "ops.%");
  if (filters.action) query = query.eq("action", filters.action);
  if (filters.staff) query = query.eq("actor_user_id", filters.staff);
  if (accountIds) query = query.in("target_user_id", accountIds);
  if (filters.from) query = query.gte("occurred_at", `${filters.from}T00:00:00Z`);
  // The last microsecond of the day, which Postgres keeps: a bound for any
  // valid day, 9999-12-31 included, without a next day to name.
  if (filters.to) query = query.lte("occurred_at", `${filters.to}T23:59:59.999999Z`);
  const cursor = filters.cursor ? decodeCursor(filters.cursor) : null;
  if (cursor) {
    // The bound lets the index range-scan from the cursor; the `or` settles ties.
    query = query
      .lte("occurred_at", cursor.occurredAt)
      .or(
        `occurred_at.lt."${cursor.occurredAt}",and(occurred_at.eq."${cursor.occurredAt}",id.lt.${cursor.id})`
      );
  }
  const { data, error } = await query
    .order("occurred_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(AUDIT_PAGE_SIZE + 1);
  if (error) throw error;
  const fetched = (data ?? []) as unknown as Row[];
  const page = fetched.slice(0, AUDIT_PAGE_SIZE);
  const last = page.at(-1);
  const next =
    fetched.length > AUDIT_PAGE_SIZE && last ? encodeCursor(last.occurred_at, last.id) : null;
  return {
    rows: await describe(page),
    next,
    ...(accountsCapped ? { accountsCapped: true } : {}),
  };
}

async function describe(rows: Row[]): Promise<AuditRowView[]> {
  const admin = createAdminClient();
  const userIds = new Set<string>();
  const ticketIds = new Set<string>();
  const reportIds = new Set<string>();
  const endpointIds = new Set<string>();
  const teamIds = new Set<string>();
  for (const row of rows) {
    if (row.team_id) teamIds.add(row.team_id);
    if (row.actor_user_id) userIds.add(row.actor_user_id);
    if (row.target_user_id) userIds.add(row.target_user_id);
    if (!row.target_id || !isUuid(row.target_id)) continue;
    if (TICKET_ACTIONS.has(row.action)) ticketIds.add(row.target_id);
    else if (REPORT_ACTIONS.has(row.action)) reportIds.add(row.target_id);
    else if (ENDPOINT_ACTIONS.has(row.action)) endpointIds.add(row.target_id);
  }
  const none = { data: [], error: null };
  const [users, tickets, reports, endpoints, teams] = await Promise.all([
    userIds.size
      ? admin
          .from("users")
          .select("id, email")
          .in("id", [...userIds])
      : none,
    ticketIds.size
      ? admin
          .from("support_tickets")
          .select("id, number, subject")
          .in("id", [...ticketIds])
      : none,
    reportIds.size
      ? admin
          .from("abuse_reports")
          .select("id, target, slug, name")
          .in("id", [...reportIds])
      : none,
    endpointIds.size
      ? admin
          .from("endpoints")
          .select("id, slug")
          .in("id", [...endpointIds])
      : none,
    teamIds.size
      ? admin
          .from("teams")
          .select("id, name")
          .in("id", [...teamIds])
      : none,
  ]);
  for (const result of [users, tickets, reports, endpoints, teams]) {
    if (result.error) throw result.error;
  }
  const teamName = new Map(
    ((teams.data ?? []) as { id: string; name: string }[]).map((t) => [t.id, t.name])
  );
  const email = new Map(
    ((users.data ?? []) as { id: string; email: string }[]).map((u) => [u.id, u.email])
  );
  const ticket = new Map(
    ((tickets.data ?? []) as { id: string; number: number; subject: string }[]).map((t) => [
      t.id,
      t,
    ])
  );
  const report = new Map(
    (
      (reports.data ?? []) as {
        id: string;
        target: string;
        slug: string | null;
        name: string | null;
      }[]
    ).map((r) => [r.id, r])
  );
  const endpoint = new Map(
    ((endpoints.data ?? []) as { id: string; slug: string }[]).map((e) => [e.id, e.slug])
  );

  return rows.map((row) => {
    // Only an account that still exists has a page to open.
    const accountHref =
      row.target_user_id && email.has(row.target_user_id)
        ? `/ops/accounts/${row.target_user_id}`
        : null;
    let target: AuditRowView["target"] = null;
    const id = row.target_id;
    if (id && TICKET_ACTIONS.has(row.action)) {
      const t = ticket.get(id);
      target = t
        ? { label: `Ticket #${t.number}`, href: `/ops/tickets/${t.number}` }
        : { label: "A deleted ticket", href: null };
    } else if (id && REPORT_ACTIONS.has(row.action)) {
      const r = report.get(id);
      target = !r
        ? { label: "A deleted report", href: null }
        : r.target === "endpoint"
          ? {
              label: `Report on ${r.slug ?? "an endpoint"}`,
              href: `/ops/reports?report=${encodeURIComponent(id)}`,
            }
          : { label: `Report on ${r.name ?? "a preview"}`, href: "/ops/sharing" };
    } else if (id && ENDPOINT_ACTIONS.has(row.action)) {
      const slug = endpoint.get(id);
      target = { label: slug ? `Endpoint ${slug}` : "A deleted endpoint", href: accountHref };
    } else if (row.action.startsWith("ops.refund_")) {
      target = { label: "Refund", href: "/ops/refunds" };
    } else if (row.action.startsWith("ops.switch_")) {
      target = { label: id ? `Switch ${id.replace(/_/g, " ")}` : "Switch", href: "/ops/switches" };
    } else if (row.action === "ops.saved_reply_changed") {
      target = { label: "Saved reply", href: "/ops/saved-replies" };
    } else if (SHARING_ACTIONS.has(row.action)) {
      target = {
        label: id && !isUuid(id) ? id : "Sharing",
        href: "/ops/sharing",
      };
    } else if (row.action.startsWith("ops.exception_")) {
      target = { label: "Billing exception", href: "/ops/billing" };
    } else if (row.team_id) {
      // A team the action was on (ops.team_viewed keeps it only here).
      const name = teamName.get(row.team_id);
      target = name
        ? { label: `Team ${name}`, href: `/ops/teams/${row.team_id}` }
        : { label: "A deleted team", href: null };
    } else if (id) {
      // What the event names, as stored (a blocked domain, a network).
      target = { label: id, href: null };
    }
    const meta = row.metadata ?? {};
    const detail = typeof meta.reason === "string" ? meta.reason : null;
    return {
      id: row.id,
      at: row.occurred_at,
      action: row.action,
      label: actionLabel(row.action),
      outcome: row.outcome,
      staff: {
        id: row.actor_user_id,
        label: row.actor_user_id ? (email.get(row.actor_user_id) ?? "Former staff") : "System",
      },
      account: row.target_user_id
        ? {
            id: row.target_user_id,
            label: email.get(row.target_user_id) ?? "Deleted account",
            href: accountHref,
          }
        : null,
      target,
      detail,
    };
  });
}

/** Staff members, for the filter. */
export async function staffMembers(): Promise<{ id: string; label: string }[]> {
  const admin = createAdminClient();
  const { data, error } = await admin.from("staff").select("user_id");
  if (error) throw error;
  const ids = (data ?? []).map((row) => row.user_id);
  if (ids.length === 0) return [];
  const { data: users, error: usersError } = await admin
    .from("users")
    .select("id, email")
    .in("id", ids);
  if (usersError) throw usersError;
  const email = new Map((users ?? []).map((u) => [u.id, u.email]));
  return ids
    .map((id) => ({ id, label: email.get(id) ?? id }))
    .sort((a, b) => a.label.localeCompare(b.label));
}
