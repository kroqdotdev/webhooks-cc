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

/**
 * Acts on an open report in the database (ops_act_on_report): the action
 * and the record of it on the report are one transaction, refused when the
 * report is resolved.
 */
async function actOnReport(
  reportId: string,
  action: "turn_off" | "suspend" | "delete"
): Promise<{ status: string; endpoints?: number }> {
  const { data, error } = await createAdminClient().rpc("ops_act_on_report", {
    p_report_id: reportId,
    p_action: action,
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

/** Turns a report's endpoint off. Whether it changed (false: off already). */
export async function turnOffForReport(reportId: string): Promise<boolean> {
  return (await actOnReport(reportId, "turn_off")).status === "ok";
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
    /** Whether its captured requests were deleted before it failed. */
    readonly requestsDeleted: boolean
  ) {
    super("Deleting the endpoint failed after it was turned off.");
    this.name = "EndpointDeleteError";
  }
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
  // Recorded on the open report first, which a delete cannot undo.
  if (reportId) await actOnReport(reportId, "delete");
  const admin = createAdminClient();
  // Off first, so nothing is captured or sent while the rows go.
  const turnedOff = await setEndpointTurnedOff(endpointId, true, takedown);
  let data: { id: string } | null;
  let requestsDeleted = false;
  try {
    const { error: requestsError } = await admin
      .from("requests")
      .delete()
      .eq("endpoint_id", endpointId);
    if (requestsError) throw requestsError;
    requestsDeleted = true;
    const deleted = await admin
      .from("endpoints")
      .delete()
      .eq("id", endpointId)
      .select("id")
      .maybeSingle();
    if (deleted.error) throw deleted.error;
    data = deleted.data;
  } catch (error) {
    throw new EndpointDeleteError(error, turnedOff, requestsDeleted);
  }
  // A live tunnel of the endpoint loses its access with it (never throws).
  if (data && tunnelConfig()) await closeRunsWithoutAccess();
  return !!data;
}

export interface SuspensionResult {
  /** Endpoints turned off, or back on. */
  endpoints: number;
  /** Live shares and tunnels stopped (suspending only). */
  sharesStopped: number;
  /** What did not happen after the database changed, for staff to finish. */
  warnings: string[];
}

/** Why a lift from a report was refused (migration 00116). */
const REPORT_LIFT_REFUSED: Record<string, { message: string; status: number }> = {
  not_found: { message: "That account is gone.", status: 404 },
  banned: { message: "The account is banned. Lift the ban from the account's page.", status: 409 },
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
  /** The open report it is for, and the staff member acting. */
  report?: { id: string; staffId: string }
): Promise<SuspensionResult> {
  const admin = createAdminClient();
  let answer: { status: string; endpoints?: number };
  if (suspended && report) {
    answer = await actOnReport(report.id, "suspend");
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

  const sharesStopped = suspended ? await stopSharesOfSuspended(userId, warnings) : 0;
  return { endpoints: answer.endpoints ?? 0, sharesStopped, warnings };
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

/** Stops a suspended account's live shares and tunnels. How many; failures go to `warnings`. */
export async function stopSharesOfSuspended(userId: string, warnings: string[]): Promise<number> {
  if (!tunnelConfig()) return 0;
  try {
    const { stopped, edgeReached } = await stopShares({ userId }, "staff");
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
