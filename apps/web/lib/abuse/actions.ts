import { reportError } from "@/lib/observability";
import { createAdminClient } from "@/lib/supabase/admin";
import { closeRunsWithoutAccess } from "@/lib/tunnels/access";
import { tunnelConfig } from "@/lib/tunnels/config";
import { stopShares } from "@/lib/tunnels/stops";

/*
 * What staff do about an endpoint used for abuse (migration 00114). Each
 * route that calls these audits the action and sends the notices; these only
 * change state.
 *
 * - Turning an endpoint off refuses its captures (410 for HTTP, 550 5.2.1
 *   for mail) and stops its destinations. Its owner can still read what it
 *   captured, delete it, and export: when the captures themselves do harm
 *   (stolen passwords), keep what is needed as evidence and delete the
 *   endpoint, or suspend the account.
 * - Deleting an endpoint removes it and what it captured; evidence kept
 *   before stays.
 * - Suspending an account bans it in GoTrue (no sign-in or refresh), ends its
 *   sessions, refuses its API keys and agent tokens, turns its endpoints off
 *   and stops its live shares and tunnels. Its subscription is left alone:
 *   billing is the owner's to settle.
 *
 * Once the database has changed, nothing here throws: what follows (the
 * GoTrue ban, stopping shares) is reported and named in `warnings`, so the
 * route still audits the action and sends the owner's statement.
 */

/** GoTrue's ban for a suspension: a hundred years, lifted by hand. */
const BAN = "876000h";

export class AbuseActionError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "AbuseActionError";
  }
}

const RESOLVED_MEANWHILE = "The report was resolved meanwhile. Open a new one to act again.";

/** The staff member acting on a report, and the facts they wrote (the log row's reason). */
export interface ReportActor {
  staffId: string;
  reason: string;
}

type ReportAnswer = {
  status: string;
  endpoints?: number;
  /** The moderation log row written with the action (turning off, suspending). */
  log_id?: number | null;
  suspended_through?: string | null;
};

/**
 * Acts on an open report in the database (ops_act_on_report): the action,
 * its moderation log row and the record of it on the report are one
 * transaction, refused when the report is resolved.
 */
async function actOnReport(
  reportId: string,
  action: "turn_off" | "suspend" | "delete",
  actor?: ReportActor
): Promise<ReportAnswer> {
  const { data, error } = await createAdminClient().rpc("ops_act_on_report", {
    p_report_id: reportId,
    p_action: action,
    p_staff_id: actor?.staffId ?? null,
    p_reason: actor?.reason ?? null,
  });
  if (error) {
    if (error.message === "report_not_open") throw new AbuseActionError(RESOLVED_MEANWHILE, 409);
    throw error;
  }
  if (data.status === "not_found") throw new AbuseActionError("No such report.", 404);
  if (data.status === "not_open") throw new AbuseActionError(RESOLVED_MEANWHILE, 409);
  if (data.status === "no_endpoint")
    throw new AbuseActionError("The endpoint is gone already.", 409);
  if (data.status === "no_account")
    throw new AbuseActionError("No account is behind this endpoint.", 400);
  return data;
}

/**
 * Turns a report's endpoint off, logged in the same transaction. Whether it
 * changed (false: off already), and the log row's id.
 */
export async function turnOffForReport(
  reportId: string,
  actor: ReportActor
): Promise<{ changed: boolean; logId: number | null }> {
  const answer = await actOnReport(reportId, "turn_off", actor);
  return { changed: answer.status === "ok", logId: answer.log_id ?? null };
}

/** What turning a report's endpoint back on did (ops_turn_on_for_report, migration 00121). */
export type ReportTurnOn =
  | { status: "ok"; logId: number | null; heldBySuspension: boolean }
  | { status: "not_found" }
  | { status: "no_endpoint" }
  | { status: "unchanged"; disabledReason: string | null; deleting: boolean };

/**
 * Turns a report's endpoint back on (or, while its account is suspended,
 * leaves it off for the suspension), clears a failed delete's mark on the
 * report and writes the moderation log row, in one transaction: a turn-on
 * without its row would leave the report's takedown standing in
 * ops_child_abuse_hold() once the endpoint is deleted. Only a report's
 * takedown is undone; `unchanged` says why nothing was.
 */
export async function turnOnForReport(reportId: string, staffId: string): Promise<ReportTurnOn> {
  const { data, error } = await createAdminClient().rpc("ops_turn_on_for_report", {
    p_report_id: reportId,
    p_staff_id: staffId,
    p_reason: "Turned back on from the report.",
  });
  if (error) throw error;
  if (data.status === "ok")
    return {
      status: "ok",
      logId: data.log_id ?? null,
      heldBySuspension: data.held_by_suspension === true,
    };
  if (data.status === "unchanged")
    return {
      status: "unchanged",
      disabledReason: data.disabled_reason ?? null,
      deleting: data.deleting === true,
    };
  return data.status === "not_found" ? { status: "not_found" } : { status: "no_endpoint" };
}

/**
 * Turns an endpoint off, or back on (which, while its account is suspended,
 * leaves it off for the suspension). `abuse` is a report's takedown, `staff`
 * one made on the endpoint's page (migration 00116); each turns on only its
 * own. Whether it changed. A live tunnel for it stays connected but relays
 * nothing: captures are refused before they are relayed.
 */
export async function setEndpointTurnedOff(
  endpointId: string,
  off: boolean,
  reason: "abuse" | "staff" = "abuse"
): Promise<boolean> {
  const { data, error } = await createAdminClient().rpc("ops_set_endpoint_disabled", {
    p_endpoint_id: endpointId,
    p_disabled: off,
    p_reason: reason,
  });
  if (error) throw error;
  return data === true;
}

/**
 * A delete that failed after it turned the endpoint off: the endpoint stays
 * off (`turnedOff`: this call turned it off), so the route records that.
 */
export class EndpointDeleteError extends Error {
  constructor(
    readonly cause: unknown,
    readonly turnedOff: boolean,
    /** Whether any of its captured requests were deleted before it failed. */
    readonly requestsDeleted: boolean
  ) {
    super("Deleting the endpoint failed after it was turned off.");
    this.name = "EndpointDeleteError";
  }
}

/** A delete under way (migration 00116): the endpoint is off and nothing turns it on. */
export interface EndpointDeletion {
  /** Whether beginning it turned the endpoint off. */
  turnedOff: boolean;
  /** The report holding evidence an earlier try kept, to keep using. */
  evidenceReportId: string | null;
  /**
   * This try (migration 00121): finishing or failing names it, so a try that
   * stalled past 30 minutes cannot finish or fail the one that followed.
   */
  attempt: string;
}

/**
 * Begins deleting an endpoint: off, as `takedown`, and marked as being
 * deleted in one transaction, so no path turns it back on while its rows
 * go. Null when it is gone already; a 409 while another delete of it is
 * under way. A staff delete names its category, reason and staff member
 * (`staffDelete`): a delete for child sexual abuse then holds statements
 * back from the moment it begins, and one that fails logs the takedown it
 * leaves, in the database under the endpoint's lock (migration 00121).
 */
export async function beginEndpointDelete(
  endpointId: string,
  takedown: "abuse" | "staff",
  staffDelete?: { category: string; reason: string; staffId: string }
): Promise<EndpointDeletion | null> {
  const { data, error } = await createAdminClient().rpc("ops_begin_endpoint_delete", {
    p_endpoint_id: endpointId,
    p_reason: takedown,
    p_category: staffDelete?.category ?? null,
    p_note: staffDelete?.reason ?? null,
    p_staff_id: staffDelete?.staffId ?? null,
  });
  if (error) throw error;
  if (data.status === "busy")
    throw new AbuseActionError("It is being deleted right now. Reload in a minute.", 409);
  if (data.status !== "ok") return null;
  if (!data.attempt) throw new Error("ops_begin_endpoint_delete answered without an attempt");
  return {
    turnedOff: data.turned_off === true,
    evidenceReportId: data.evidence_report_id ?? null,
    attempt: data.attempt,
  };
}

/** Whether a delete of the endpoint is under way, which holds it off. */
export async function endpointBeingDeleted(endpointId: string): Promise<boolean> {
  const { data, error } = await createAdminClient()
    .from("endpoint_deletions")
    .select("started_at")
    .eq("endpoint_id", endpointId)
    .is("failed_at", null)
    .gt("started_at", new Date(Date.now() - 30 * 60_000).toISOString())
    .maybeSingle();
  if (error) throw error;
  return data !== null;
}

/**
 * Marks a delete as stopped: the endpoint stays off, and turning it back on
 * works again. Only while `deletion` is still the try under way: one that
 * stalled and was followed by another changes nothing.
 */
export async function failEndpointDelete(
  endpointId: string,
  deletion: EndpointDeletion
): Promise<void> {
  const { error } = await createAdminClient().rpc("ops_fail_endpoint_delete", {
    p_endpoint_id: endpointId,
    p_attempt: deletion.attempt,
  });
  // Without it, turning on waits out the delete's 30 minutes.
  if (error) reportError("[abuse] a failed endpoint delete was not recorded", error);
}

/**
 * Deletes an endpoint and what it captured, as its owner's delete does.
 * Whether it was there. Throws `EndpointDeleteError` when it fails once the
 * endpoint is off.
 */
export async function deleteEndpointForAbuse(
  endpointId: string,
  /** The open report it is for; staff acting from the operations center have none. */
  reportId: string | null,
  /**
   * Whose takedown it is while the rows go, and so which path turns it back
   * on if the delete fails: a report's, or staff's from the endpoint's page
   * (also when staff keep evidence under a report of their own).
   */
  takedown: "abuse" | "staff" = reportId ? "abuse" : "staff"
): Promise<boolean> {
  // Off first, so nothing is captured or sent while the rows go, and only
  // one delete runs (a 409 before the report records anything).
  const deletion = await beginEndpointDelete(endpointId, takedown);
  // Then recorded on the open report, before any row goes, since a delete
  // cannot be undone. A refusal undoes the start, so the endpoint is not
  // left off without the report that would turn it back on.
  if (reportId) {
    try {
      await actOnReport(reportId, "delete");
    } catch (recordError) {
      if (deletion) {
        await failEndpointDelete(endpointId, deletion);
        if (deletion.turnedOff) {
          await setEndpointTurnedOff(endpointId, false, takedown).catch((error) =>
            reportError("[abuse] an endpoint was left off after a refused delete", error)
          );
        }
      }
      throw recordError;
    }
  }
  if (!deletion) return false;
  const finished = await finishEndpointDelete(endpointId, deletion);
  if (finished.stopped)
    throw new AbuseActionError(
      "The delete stopped meanwhile and the endpoint is still there: try again.",
      409
    );
  return finished.deleted;
}

/** Requests deleted per call while an endpoint is deleted. */
const REQUEST_DELETE_BATCH = 5000;

/**
 * Deletes a begun delete's requests, then the endpoint: whether it was
 * there, and for a staff delete the log row the database wrote with the
 * delete, in its transaction (ops_finish_endpoint_delete(), migration
 * 00121), naming `evidenceReportId` when evidence was kept under a report.
 * `stopped` when the endpoint is still there but this try no longer runs (it
 * stalled past 30 minutes, then was turned back on or followed by another
 * try): from then on it deletes nothing, requests included. A failure marks
 * the delete stopped and throws `EndpointDeleteError`.
 */
export async function finishEndpointDelete(
  endpointId: string,
  deletion: EndpointDeletion,
  evidenceReportId: string | null = null
): Promise<{ deleted: boolean; stopped: boolean; logId: number | null }> {
  const admin = createAdminClient();
  const turnedOff = deletion.turnedOff;
  let finished: { status: "deleted" | "gone" | "stopped"; log_id: number | null };
  let requestsDeleted = false;
  try {
    // In batches, each only while this try is still the one under way, so a
    // try that stalled never deletes what the endpoint captured since it
    // was turned back on, nor what a newer try keeps as evidence.
    for (;;) {
      const { data: gone, error: requestsError } = await admin.rpc("ops_delete_endpoint_requests", {
        p_endpoint_id: endpointId,
        p_attempt: deletion.attempt,
        p_limit: REQUEST_DELETE_BATCH,
      });
      if (requestsError) throw requestsError;
      if (gone < 0) {
        // This try no longer runs. Either the endpoint is gone (another
        // process deleted it, and its deletion row went with it) or it is
        // still there and this try was stopped or followed by another.
        const { data: still, error: readError } = await admin
          .from("endpoints")
          .select("id")
          .eq("id", endpointId)
          .maybeSingle();
        if (readError) throw readError;
        return { deleted: false, stopped: still !== null, logId: null };
      }
      if (gone > 0) requestsDeleted = true;
      if (gone < REQUEST_DELETE_BATCH) break;
    }
    const { data, error } = await admin.rpc("ops_finish_endpoint_delete", {
      p_endpoint_id: endpointId,
      p_attempt: deletion.attempt,
      p_report_id: evidenceReportId,
    });
    if (error) throw error;
    finished = data;
  } catch (error) {
    await failEndpointDelete(endpointId, deletion);
    throw new EndpointDeleteError(error, turnedOff, requestsDeleted);
  }
  const deleted = finished.status === "deleted";
  // A live tunnel of the endpoint loses its access with it (never throws).
  if (deleted && tunnelConfig()) await closeRunsWithoutAccess();
  return { deleted, stopped: finished.status === "stopped", logId: finished.log_id ?? null };
}

export interface SuspensionResult {
  /** Endpoints turned off, or back on. */
  endpoints: number;
  /** Live shares and tunnels stopped (suspending only). */
  sharesStopped: number;
  /** What did not happen after the database changed, for staff to finish. */
  warnings: string[];
  /** The moderation log row written with a report's suspension. */
  logId?: number | null;
}

/** Why a lift from a report was refused (migration 00116). */
const REPORT_LIFT_REFUSED: Record<string, { message: string; status: number }> = {
  not_found: { message: "That account is gone.", status: 404 },
  banned: { message: "The account is banned. Lift the ban from the account's page.", status: 409 },
  deleting: {
    message: "The account is banned and being deleted. Reload in a few minutes.",
    status: 409,
  },
  not_suspended: { message: "The account is not suspended.", status: 409 },
  not_from_report: {
    message:
      "Staff suspended the account from its page, not from this report. Lift it from the account's page.",
    status: 409,
  },
};

/**
 * Suspends an account or lifts its suspension. Refuses staff accounts and
 * an account already in that state. With a report, a suspension is made
 * with the report's record in one transaction, and a lift is logged in the
 * same transaction and refused, under the account's lock, while the account
 * is banned (so a ban made meanwhile stands) or when staff suspended it from
 * its page (a report lifts only what a report did).
 */
export async function setAccountSuspended(
  userId: string,
  suspended: boolean,
  /** The open report it is for, the staff member acting and the facts they wrote. */
  report?: { id: string; staffId: string; reason?: string }
): Promise<SuspensionResult> {
  const admin = createAdminClient();
  let answer: ReportAnswer;
  if (suspended && report) {
    answer = await actOnReport(report.id, "suspend", {
      staffId: report.staffId,
      reason: report.reason ?? "",
    });
  } else if (!suspended && report) {
    const { data, error } = await admin.rpc("ops_moderate_account", {
      p_user_id: userId,
      p_action: "lift",
      p_until: null,
      p_category: null,
      p_reason: "Lifted from the report.",
      p_staff_id: report.staffId,
      p_report_id: report.id,
    });
    if (error) throw error;
    const refused = REPORT_LIFT_REFUSED[data.status];
    if (data.status === "not_suspended") {
      // A lift that committed while GoTrue refused to follow is tried again
      // here: GoTrue is set to what the database holds before saying so.
      const retry = await syncGoTrueBan(userId);
      if (retry.warnings.length > 0) throw new AbuseActionError(retry.warnings[0], 502);
    }
    if (refused) throw new AbuseActionError(refused.message, refused.status);
    answer = data;
  } else {
    const { data, error } = await admin.rpc("ops_set_account_suspended", {
      p_user_id: userId,
      p_suspended: suspended,
    });
    if (error) throw error;
    answer = data;
  }
  if (answer.status === "not_found") throw new AbuseActionError("That account is gone.", 404);
  if (answer.status === "staff")
    throw new AbuseActionError("Staff accounts are never suspended.", 400);

  // GoTrue follows what the database holds now, a timeout's end included;
  // an account already in that state is repaired there all the same.
  const sync = await syncGoTrueBan(userId);
  const warnings = sync.warnings;
  if (answer.status === "unchanged") {
    if (warnings.length > 0) throw new AbuseActionError(warnings[0], 502);
    throw new AbuseActionError(
      suspended
        ? sync.state?.until
          ? "The account is timed out already. Make the suspension last until lifted from the account's page (Change end)."
          : "The account is suspended already."
        : "The account is not suspended.",
      409
    );
  }

  const sharesStopped = suspended
    ? await stopSharesOfSuspended(userId, warnings, answer.suspended_through ?? null)
    : 0;
  return {
    endpoints: answer.endpoints ?? 0,
    sharesStopped,
    warnings,
    logId: answer.log_id ?? null,
  };
}

/** GoTrue's ban duration until a moment, whole seconds rounded up (at least one). */
export function banDurationUntil(until: Date, now = Date.now()): string {
  return `${Math.max(1, Math.ceil((until.getTime() - now) / 1000))}s`;
}

/** What GoTrue's ban follows: the account's suspension, as the database holds it. */
export interface BanState {
  suspended: boolean;
  /** A timeout's end. */
  until: string | null;
}

export interface GoTrueSync {
  /** The state GoTrue was left matching; null when the account is gone or could not be read. */
  state: BanState | null;
  /** Whether GoTrue matches the database now (false: see `warnings`). */
  ok: boolean;
  /** What staff must finish. */
  warnings: string[];
}

const SYNC_TRIES = 5;

/**
 * Sets GoTrue's ban to what the database says now: until lifted, until a
 * timeout's end, or none. GoTrue cannot take part in a database
 * transaction, so this reads the account, sets the ban, and reads the
 * account again, until both reads agree. Every action that changes a
 * suspension calls it after its transaction commits, so whichever call
 * writes GoTrue last read the state after the last change, and GoTrue ends
 * as the database says however staff actions and the timeout job overlap.
 * Nothing is changed when the account cannot be read. Never throws.
 */
export async function syncGoTrueBan(userId: string): Promise<GoTrueSync> {
  const admin = createAdminClient();
  const read = async (): Promise<BanState | null> => {
    const { data, error } = await admin
      .from("users")
      .select("suspended_at, suspended_until")
      .eq("id", userId)
      .maybeSingle();
    if (error) throw error;
    return data ? { suspended: !!data.suspended_at, until: data.suspended_until } : null;
  };
  const unread = (error: unknown): GoTrueSync => {
    reportError("[abuse] reading an account for its GoTrue ban failed", error);
    return {
      state: null,
      ok: false,
      warnings: [
        "The account could not be read, so GoTrue's ban was not set to match. Repair it from the account page.",
      ],
    };
  };
  let state: BanState | null;
  try {
    state = await read();
  } catch (error) {
    return unread(error);
  }
  for (let attempt = 0; attempt < SYNC_TRIES; attempt++) {
    if (!state) return { state: null, ok: true, warnings: [] };
    const warning = await setGoTrueBan(userId, state);
    if (warning) return { state, ok: false, warnings: [warning] };
    let after: BanState | null;
    try {
      after = await read();
    } catch (error) {
      return unread(error);
    }
    if (after && after.suspended === state.suspended && after.until === state.until) {
      return { state: after, ok: true, warnings: [] };
    }
    state = after;
  }
  reportError("[abuse] an account kept changing while its GoTrue ban was set", undefined, {
    userId,
  });
  return {
    state,
    ok: false,
    warnings: [
      "The account changed while GoTrue's ban was being set. Check it on the account page.",
    ],
  };
}

/** Sets GoTrue's ban for one state. A warning for staff when GoTrue refused, else null. */
async function setGoTrueBan(userId: string, state: BanState): Promise<string | null> {
  try {
    const { error } = await createAdminClient().auth.admin.updateUserById(userId, {
      ban_duration: !state.suspended
        ? "none"
        : state.until
          ? banDurationUntil(new Date(state.until))
          : BAN,
    });
    if (error) throw error;
    return null;
  } catch (error) {
    reportError("[abuse] GoTrue ban not changed", error);
    return state.suspended
      ? "GoTrue did not take the ban, so new sign-ins are not stopped there; our routes still refuse the account. Repair it from the account page."
      : "GoTrue did not lift the ban, so the owner cannot sign in yet. Repair it from the account page.";
  }
}

/**
 * Stops the live shares and tunnels a suspension caught. How many; failures
 * go to `warnings`. `through` is when the suspension was made: while the
 * account is still suspended every share of it stops, and once a lift came
 * meanwhile only those started by then, never one the owner opened after
 * the lift.
 */
export async function stopSharesOfSuspended(
  userId: string,
  warnings: string[],
  through: string | null
): Promise<number> {
  if (!tunnelConfig()) return 0;
  try {
    let startedBefore: string | undefined;
    if (through) {
      const { data: now, error } = await createAdminClient()
        .from("users")
        .select("suspended_at")
        .eq("id", userId)
        .maybeSingle();
      if (error) throw error;
      if (!now) return 0;
      if (!now.suspended_at) startedBefore = through;
    }
    const { stopped, edgeReached } = await stopShares({ userId, startedBefore }, "staff");
    if (!edgeReached && stopped > 0) {
      warnings.push("The edge did not answer; it closes the stopped shares within 30 seconds.");
    }
    return stopped;
  } catch (error) {
    reportError("[abuse] shares not stopped for a suspended account", error);
    warnings.push("Live shares were not stopped; stop them under Sharing.");
    return 0;
  }
}
