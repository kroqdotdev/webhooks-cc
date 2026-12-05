import {
  AbuseActionError,
  stopSharesOfSuspended,
  syncGoTrueBan,
  type SuspensionResult,
} from "@/lib/abuse/actions";
import { sendStatement, type StatementAction } from "@/lib/abuse/notices";
import { reportError } from "@/lib/observability";
import { loggablePolarError } from "@/lib/polar";
import { AccountDeletionBillingError } from "@/lib/supabase/account";
import { createAdminClient } from "@/lib/supabase/admin";
import { statementAllowed, type ModerationCategory } from "./categories";
import { deleteAccountByStaff } from "./deletion";
import { sendAccessRestored } from "./notices";

/*
 * Staff moderate an account from the operations center (migration 00116):
 * suspend it until lifted, time it out until a date, ban it (a suspension
 * with the address's hash on the ban list, optionally deleting the
 * account), change a suspension's end, or lift it. The database changes in
 * one transaction with its log row (ops_moderate_account(), which suspends
 * through ops_set_account_suspended() as a report does); GoTrue's ban,
 * stopping live shares and the owner's email follow, and what of that did
 * not happen comes back as warnings, never as a failure of the action.
 */

export type AccountAction = "suspend" | "timeout" | "ban" | "lift";

export type ModerationStatus = "active" | "suspended" | "timeout" | "banned";

export type Mismatch = "banned_not_suspended" | "suspended_not_banned";

export interface ModerationEntry {
  id: number;
  action: string;
  category: string | null;
  reason: string | null;
  until: string | null;
  reportId: string | null;
  /** The staff member's email, or null when the system acted or they are gone. */
  staff: string | null;
  slug: string | null;
  ownerEmailed: boolean | null;
  createdAt: string;
}

export interface AccountModeration {
  status: ModerationStatus;
  suspendedAt: string | null;
  suspendedUntil: string | null;
  /** The action that made the current state, when one is recorded. */
  current: ModerationEntry | null;
  /** The report behind the current state, from its log row or the account's reports. */
  reportId: string | null;
  /** GoTrue's ban end, read from auth.users. */
  authBannedUntil: string | null;
  mismatch: Mismatch | null;
  staff: boolean;
  /** The account's moderation history, newest first (accounts and endpoints). */
  history: ModerationEntry[];
}

/** Log rows that set an account's suspension. */
const STATE_ACTIONS = ["suspend", "timeout", "ban", "change"];

type LogRow = {
  id: number;
  action: string;
  category: string | null;
  reason: string | null;
  until: string | null;
  report_id: string | null;
  staff_id: string | null;
  slug: string | null;
  owner_emailed: boolean | null;
  created_at: string;
};

export const LOG_COLUMNS =
  "id, action, category, reason, until, report_id, staff_id, slug, owner_emailed, created_at";

/** Staff members' emails by id. */
export async function staffEmails(ids: (string | null)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => !!id))];
  if (unique.length === 0) return new Map();
  const { data, error } = await createAdminClient()
    .from("users")
    .select("id, email")
    .in("id", unique);
  if (error) throw error;
  return new Map((data ?? []).map((row) => [row.id, row.email]));
}

export function toEntry(row: LogRow, staff: Map<string, string>): ModerationEntry {
  return {
    id: row.id,
    action: row.action,
    category: row.category,
    reason: row.reason,
    until: row.until,
    reportId: row.report_id,
    staff: row.staff_id ? (staff.get(row.staff_id) ?? null) : null,
    slug: row.slug,
    ownerEmailed: row.owner_emailed,
    createdAt: row.created_at,
  };
}

/** Where the app's suspension and GoTrue's ban disagree, by the database's rules. */
export function mismatchOf(
  suspendedAt: string | null,
  suspendedUntil: string | null,
  bannedUntil: string | null,
  now = Date.now()
): Mismatch | null {
  const banned = bannedUntil !== null && Date.parse(bannedUntil) > now;
  if (banned && !suspendedAt) return "banned_not_suspended";
  if (
    suspendedAt &&
    !banned &&
    (suspendedUntil === null || Date.parse(suspendedUntil) > now + 120_000)
  ) {
    return "suspended_not_banned";
  }
  return null;
}

export async function accountModeration(userId: string): Promise<AccountModeration | null> {
  const admin = createAdminClient();
  const [user, ban, staffRow, log, banned] = await Promise.all([
    admin.from("users").select("id, suspended_at, suspended_until").eq("id", userId).maybeSingle(),
    admin.from("banned_emails").select("id").eq("user_id", userId).limit(1),
    admin.from("staff").select("user_id").eq("user_id", userId).maybeSingle(),
    admin
      .from("moderation_actions")
      .select(LOG_COLUMNS)
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(50),
    admin.rpc("ops_auth_banned_until", { p_user_id: userId }),
  ]);
  if (user.error) throw user.error;
  if (!user.data) return null;
  if (ban.error) throw ban.error;
  if (log.error) throw log.error;
  if (banned.error) throw banned.error;

  const rows = (log.data ?? []) as LogRow[];
  const staff = await staffEmails(rows.map((row) => row.staff_id));
  const history = rows.map((row) => toEntry(row, staff));
  const suspendedAt = user.data.suspended_at;
  const suspendedUntil = user.data.suspended_until;
  const isBanned = (ban.data ?? []).length > 0;
  const status: ModerationStatus = isBanned
    ? "banned"
    : !suspendedAt
      ? "active"
      : suspendedUntil
        ? "timeout"
        : "suspended";

  // The row that set the state: the newest of its kind since the suspension
  // began (a suspension from a report before 00116 has none).
  const current = suspendedAt
    ? (history.find(
        (entry) =>
          STATE_ACTIONS.includes(entry.action) &&
          !entry.slug &&
          Date.parse(entry.createdAt) >= Date.parse(suspendedAt) - 5_000
      ) ?? null)
    : null;
  let reportId = current?.reportId ?? null;
  if (suspendedAt && !reportId && !current) {
    const { data: report, error } = await admin
      .from("abuse_reports")
      .select("id")
      .eq("target", "endpoint")
      .eq("user_id", userId)
      .not("acted_at", "is", null)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    reportId = report?.id ?? null;
  }
  const authBannedUntil = (banned.data as string | null) ?? null;
  return {
    status,
    suspendedAt,
    suspendedUntil,
    current,
    reportId,
    authBannedUntil,
    mismatch: mismatchOf(suspendedAt, suspendedUntil, authBannedUntil),
    staff: !!staffRow.data,
    history,
  };
}

export interface ModerateAccountInput {
  userId: string;
  action: AccountAction;
  /** A timeout's end. */
  until: Date | null;
  category: ModerationCategory;
  reason: string;
  staffId: string;
  /** Whether the owner gets a statement of reasons (or, lifting, a notice). */
  email: boolean;
  /** With a ban: delete the account too, keeping the ban. */
  deleteAccount?: boolean;
}

export interface ModerateAccountResult extends SuspensionResult {
  /** What the log row recorded: the action, or 'change' / 'unban'. */
  logged: string;
  /** Whether this call started the suspension. */
  started: boolean;
  until: string | null;
  emailed: boolean;
  /** With deleteAccount: whether the account was deleted. */
  deleted: boolean;
}

const REFUSED: Record<string, { message: string; status: number }> = {
  not_found: { message: "That account is gone.", status: 404 },
  staff: { message: "Staff accounts are never suspended, timed out or banned.", status: 400 },
  banned: {
    message: "The account is banned. Lift the ban first to suspend or time it out instead.",
    status: 409,
  },
  not_suspended: { message: "The account is not suspended.", status: 409 },
  invalid_until: {
    message: "Pick an end at least a minute ahead and at most a year away.",
    status: 400,
  },
  unchanged: { message: "The account is in that state already.", status: 409 },
};

/** Which statement an account action sends. */
function statementFor(
  action: AccountAction,
  until: Date | null,
  deleted: boolean
): StatementAction {
  if (action === "ban") return deleted ? "banned_deleted" : "banned";
  if (action === "timeout" && until) return "timed_out";
  return "account_suspended";
}

export async function moderateAccount(input: ModerateAccountInput): Promise<ModerateAccountResult> {
  const admin = createAdminClient();
  const { data, error } = await admin.rpc("ops_moderate_account", {
    p_user_id: input.userId,
    p_action: input.action,
    p_until: input.action === "timeout" && input.until ? input.until.toISOString() : null,
    // A lift breaks no rule; the log keeps no category for it.
    p_category: input.action === "lift" ? null : input.category,
    p_reason: input.reason,
    p_staff_id: input.staffId,
  });
  if (error) throw error;
  const refused = REFUSED[data.status];
  if (refused) throw new AbuseActionError(refused.message, refused.status);

  const until = data.until ? new Date(data.until) : null;
  // GoTrue follows what the database holds once this committed, which a
  // staff action made meanwhile may have changed again.
  const sync = await syncGoTrueBan(input.userId);
  const warnings = sync.warnings;
  // Sign-in works again only once GoTrue let go and nothing suspended it since.
  const accessBack = input.action === "lift" && sync.ok && sync.state?.suspended === false;
  const sharesStopped = data.suspended ? await stopSharesOfSuspended(input.userId, warnings) : 0;

  // Read before a deletion takes the address with the account.
  let ownerEmail: string | null = null;
  if (input.email || input.deleteAccount) {
    const { data: owner } = await admin
      .from("users")
      .select("email")
      .eq("id", input.userId)
      .maybeSingle();
    ownerEmail = owner?.email ?? null;
  }

  let deleted = false;
  if (input.action === "ban" && input.deleteAccount) {
    try {
      await deleteAccountByStaff(input.userId);
      deleted = true;
    } catch (deleteError) {
      reportError(
        "[moderation] deleting a banned account failed",
        // A Polar SDK error's message embeds the response body (AGENTS.md).
        deleteError instanceof AccountDeletionBillingError
          ? loggablePolarError(deleteError.cause)
          : deleteError
      );
      warnings.push(
        deleteError instanceof AbuseActionError
          ? `The account was banned but not deleted: ${deleteError.message}`
          : "The account was banned but not deleted (billing or the database refused). Delete it from its page again."
      );
    }
  }

  let emailed = false;
  if (input.email && ownerEmail) {
    if (input.action === "lift" && !accessBack) {
      // The notice says sign-in works again, so it goes only once it does.
      warnings.push("The owner was not told, since signing in does not work yet.");
    } else if (input.action === "lift") {
      try {
        await sendAccessRestored(ownerEmail, data.logged === "unban" ? "unbanned" : "lifted");
        emailed = true;
      } catch (sendError) {
        console.error(
          "[moderation] access notice not sent",
          sendError instanceof Error ? sendError.message : sendError
        );
      }
    } else if (statementAllowed(input.category)) {
      emailed = await sendStatement({
        userId: input.userId,
        to: ownerEmail,
        action: statementFor(input.action, until, deleted),
        facts: input.reason,
        kind: input.category,
        source: "staff",
        until,
      });
    }
  }
  if (emailed && data.log_id) await markEmailed(data.log_id);

  return {
    endpoints: data.endpoints ?? 0,
    sharesStopped,
    warnings,
    logged: data.logged ?? input.action,
    started: data.suspended === true,
    until: data.until ?? null,
    emailed,
    deleted,
  };
}

/** Records on a log row that the owner was emailed. */
export async function markEmailed(logId: number): Promise<void> {
  const { error } = await createAdminClient()
    .from("moderation_actions")
    .update({ owner_emailed: true })
    .eq("id", logId);
  if (error) reportError("[moderation] emailed but not recorded", error);
}

/**
 * Repairs where the app and GoTrue disagree:
 * - `suspend`: GoTrue bans an account the app has as active; suspend it
 *   here too (the hand-made ban was meant), without emailing the owner.
 * - `unban`: lift GoTrue's ban instead, when it was a mistake.
 * - `reban`: the app has it suspended and GoTrue lets it in; ban it in
 *   GoTrue again, until the suspension's end.
 * Each is logged as a repair (the suspension also as a suspension).
 */
export async function repairMismatch(
  userId: string,
  how: "suspend" | "unban" | "reban",
  staffId: string
): Promise<{ warnings: string[] }> {
  const admin = createAdminClient();
  const state = await accountModeration(userId);
  if (!state) throw new AbuseActionError("That account is gone.", 404);
  const expected: Mismatch = how === "reban" ? "suspended_not_banned" : "banned_not_suspended";
  if (state.mismatch !== expected)
    throw new AbuseActionError("Nothing to repair: the account and GoTrue agree now.", 409);

  let warnings: string[];
  if (how === "suspend") {
    const result = await moderateAccount({
      userId,
      action: "suspend",
      until: null,
      category: "other",
      reason: "Banned in GoTrue without a suspension here; recorded by the repair.",
      staffId,
      email: false,
    });
    warnings = result.warnings;
  } else {
    // Lifting GoTrue's ban (the app has the account active) and banning it
    // again (the app has it suspended) are both GoTrue made to match.
    warnings = (await syncGoTrueBan(userId)).warnings;
  }
  const { error } = await admin.from("moderation_actions").insert({
    user_id: userId,
    action: "repair",
    reason:
      how === "suspend"
        ? "Suspended here to match GoTrue's ban."
        : how === "unban"
          ? "Lifted GoTrue's ban to match the account."
          : "Banned in GoTrue again to match the suspension.",
    staff_id: staffId,
  });
  if (error) reportError("[moderation] repair not logged", error);
  return { warnings };
}

/**
 * Logs a report's action (lib/abuse/actions.ts), best effort: the audit has
 * it too. The row's id, to mark it emailed once a statement went; null when
 * it was not logged.
 */
export async function logReportAction(row: {
  userId: string | null;
  endpointId?: string | null;
  slug?: string | null;
  action: "suspend" | "turn_off" | "turn_on" | "delete_endpoint";
  category: string | null;
  reason: string | null;
  reportId: string;
  staffId: string;
}): Promise<number | null> {
  const { data, error } = await createAdminClient()
    .from("moderation_actions")
    .insert({
      user_id: row.userId,
      endpoint_id: row.endpointId ?? null,
      slug: row.slug ?? null,
      action: row.action,
      category: row.category,
      reason: row.reason,
      report_id: row.reportId,
      staff_id: row.staffId,
      owner_emailed: false,
    })
    .select("id")
    .single();
  if (error) {
    reportError("[moderation] report action not logged", error);
    return null;
  }
  return data.id;
}
