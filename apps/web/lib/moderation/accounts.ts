import {
  AbuseActionError,
  stopSharesOfSuspended,
  syncGoTrueBan,
  type SuspensionResult,
} from "@/lib/abuse/actions";
import { heldForChildAbuseAfter, sendStatement, type StatementAction } from "@/lib/abuse/notices";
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

export type Mismatch = "banned_not_suspended" | "suspended_not_banned" | "ban_end_differs";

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
  /**
   * What the current restriction is for (its category, or a report's kind);
   * null when it is active or the category was not recorded. Decides whether
   * a lift may tell the owner (never for child sexual abuse).
   */
  category: string | null;
  /** A ban whose deletion of the account is under way: lifting is refused until it ends. */
  deleting: boolean;
  /**
   * Whether statements to the owner are held back for child sexual abuse
   * (ops_child_abuse_hold()): the server then withholds every statement of
   * reasons, so the dialogs do not offer one. Null when it could not be read
   * (the server still decides).
   */
  childAbuseHold: boolean | null;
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

/** How far GoTrue's ban end may sit from a timeout's (seconds are rounded up; requests take time). */
const BAN_END_SLACK_MS = 120_000;
/** A ban ending sooner than this is a timeout's, never a suspension's (whose ban lasts a hundred years). */
const INDEFINITE_MS = 50 * 365 * 86_400_000;

/** Where the app's suspension and GoTrue's ban disagree, by the database's rules (ops_moderation_mismatches()). */
export function mismatchOf(
  suspendedAt: string | null,
  suspendedUntil: string | null,
  bannedUntil: string | null,
  now = Date.now()
): Mismatch | null {
  const banEnd = bannedUntil === null ? null : Date.parse(bannedUntil);
  const banned = banEnd !== null && banEnd > now;
  if (banned && !suspendedAt) return "banned_not_suspended";
  // A timeout about to end is left alone: GoTrue may let go a moment before the job.
  if (!suspendedAt || (suspendedUntil !== null && Date.parse(suspendedUntil) <= now + 120_000))
    return null;
  if (!banned) return "suspended_not_banned";
  const differs =
    suspendedUntil === null
      ? banEnd < now + INDEFINITE_MS
      : Math.abs(banEnd - Date.parse(suspendedUntil)) > BAN_END_SLACK_MS;
  return differs ? "ban_end_differs" : null;
}

export async function accountModeration(userId: string): Promise<AccountModeration | null> {
  const admin = createAdminClient();
  const [user, ban, staffRow, log, banned, suspension, hold] = await Promise.all([
    admin.from("users").select("id, suspended_at, suspended_until").eq("id", userId).maybeSingle(),
    admin
      .from("banned_emails")
      .select("id, category")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(1),
    admin.from("staff").select("user_id").eq("user_id", userId).maybeSingle(),
    admin
      .from("moderation_actions")
      .select(LOG_COLUMNS)
      .eq("user_id", userId)
      // In the order things changed, as the endpoint page lists them.
      .order("id", { ascending: false })
      .limit(50),
    admin.rpc("ops_auth_banned_until", { p_user_id: userId }),
    admin
      .from("account_suspensions")
      .select("category, report_id, log_id, deleting_at")
      .eq("user_id", userId)
      .maybeSingle(),
    admin.rpc("ops_child_abuse_hold", { p_user_id: userId }),
  ]);
  if (user.error) throw user.error;
  if (!user.data) return null;
  if (ban.error) throw ban.error;
  if (log.error) throw log.error;
  if (banned.error) throw banned.error;
  if (suspension.error) throw suspension.error;
  if (hold.error)
    reportError("[moderation] reading the child sexual abuse hold failed", hold.error);

  const rows = (log.data ?? []) as LogRow[];
  // The row that made the suspension what it is, written with the change
  // (account_suspensions.log_id), read on its own so no history limit or
  // late row hides it.
  const logId = user.data.suspended_at ? (suspension.data?.log_id ?? null) : null;
  let currentRow = logId ? (rows.find((row) => row.id === logId) ?? null) : null;
  if (logId && !currentRow) {
    const { data: row, error } = await admin
      .from("moderation_actions")
      .select(LOG_COLUMNS)
      .eq("id", logId)
      .maybeSingle();
    if (error) throw error;
    currentRow = (row as LogRow | null) ?? null;
  }
  const staff = await staffEmails(
    [...rows, ...(currentRow ? [currentRow] : [])].map((row) => row.staff_id)
  );
  const history = rows.map((row) => toEntry(row, staff));
  const suspendedAt = user.data.suspended_at;
  const suspendedUntil = user.data.suspended_until;
  const banRow = (ban.data ?? [])[0] as { id: string; category: string | null } | undefined;
  const isBanned = !!banRow;
  const status: ModerationStatus = isBanned
    ? "banned"
    : !suspendedAt
      ? "active"
      : suspendedUntil
        ? "timeout"
        : "suspended";

  // Without a recorded row (a suspension from before it was kept), the
  // newest row of its kind since the suspension began, as before.
  const current = currentRow
    ? toEntry(currentRow, staff)
    : suspendedAt && !logId
      ? (history.find(
          (entry) =>
            STATE_ACTIONS.includes(entry.action) &&
            !entry.slug &&
            Date.parse(entry.createdAt) >= Date.parse(suspendedAt) - 5_000
        ) ?? null)
      : null;
  // The suspension's own record names its report (none from the account's
  // page); one from before 00116 falls back to the newest report that acted.
  const recorded = suspendedAt ? suspension.data : null;
  let reportId = recorded ? recorded.report_id : (current?.reportId ?? null);
  if (suspendedAt && !recorded && !reportId) {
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
  const deletingAt = suspension.data?.deleting_at ?? null;
  return {
    status,
    suspendedAt,
    suspendedUntil,
    current,
    reportId,
    category: recorded?.category ?? banRow?.category ?? null,
    deleting: !!deletingAt && Date.parse(deletingAt) > Date.now() - 30 * 60_000,
    childAbuseHold: hold.error ? null : hold.data === true,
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
  /**
   * With deleteAccount: the address staff typed to confirm it. The deletion
   * goes ahead only while the account still has it.
   */
  confirmEmail?: string;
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
  /**
   * Whether the owner was not emailed because the restriction was for child
   * sexual abuse (the person is never told of one), whatever staff asked.
   */
  withheld: boolean;
}

const REFUSED: Record<string, { message: string; status: number }> = {
  not_found: { message: "That account is gone.", status: 404 },
  staff: { message: "Staff accounts are never suspended, timed out or banned.", status: 400 },
  banned: {
    message: "The account is banned. Lift the ban first to suspend or time it out instead.",
    status: 409,
  },
  not_suspended: { message: "The account is not suspended.", status: 409 },
  deleting: {
    message:
      "The account is banned and its deletion is under way. Reload in a few minutes: if the deletion failed, the ban can be lifted then.",
    status: 409,
  },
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
    // Marked as under way with the ban, so a lift cannot come between them.
    p_delete: input.action === "ban" && input.deleteAccount === true,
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
  const sharesStopped = data.suspended
    ? await stopSharesOfSuspended(input.userId, warnings, data.suspended_through ?? null)
    : 0;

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
  // A statement is held back, as for the account's endpoints, while the
  // account is restricted or reported for child sexual abuse
  // (ops_child_abuse_hold()). Read before a deletion takes the account's
  // rows; when it cannot be read, nothing is sent. A lift's notice is not
  // held: it ends a restriction the person was told of, and says nothing of
  // any other.
  const heldBack =
    input.email && input.action !== "lift"
      ? await heldForChildAbuseAfter(null, input.userId)
      : false;

  let deleted = false;
  if (input.action === "ban" && input.deleteAccount) {
    try {
      await deleteAccountByStaff(input.userId, input.confirmEmail ?? null);
      deleted = true;
    } catch (deleteError) {
      // The ban stands; lifting it is allowed again.
      const { error: endError } = await admin.rpc("ops_end_account_deleting", {
        p_user_id: input.userId,
      });
      if (endError) reportError("[moderation] a failed ban deletion was not recorded", endError);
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
  // The person is never told of a restriction for child sexual abuse, so
  // neither of a change to it nor of its end: decided by the suspension the
  // action lifted or changed, read under the account's lock, never by the
  // category the request names.
  const withheld = input.email && (data.was_category === "csam" || heldBack);
  if (input.email && ownerEmail && !withheld) {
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
    withheld,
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
  const expected: Mismatch[] =
    how === "reban" ? ["suspended_not_banned", "ban_end_differs"] : ["banned_not_suspended"];
  if (!state.mismatch || !expected.includes(state.mismatch))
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
  // A repair GoTrue refused is logged as tried, never as done.
  const done = warnings.length === 0;
  const { error } = await admin.from("moderation_actions").insert({
    user_id: userId,
    action: "repair",
    reason:
      how === "suspend"
        ? done
          ? "Suspended here to match GoTrue's ban."
          : "Suspended here to match GoTrue's ban; GoTrue's ban was not set to match it."
        : how === "unban"
          ? done
            ? "Lifted GoTrue's ban to match the account."
            : "Tried to lift GoTrue's ban to match the account; GoTrue refused."
          : done
            ? "Set GoTrue's ban to match the suspension."
            : "Tried to set GoTrue's ban to match the suspension; GoTrue refused.",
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
  action: "delete_endpoint";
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
