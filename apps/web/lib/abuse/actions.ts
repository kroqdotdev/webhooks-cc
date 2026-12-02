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
 * Turns an endpoint off after a report, or back on (which, while its account
 * is suspended, leaves it off for the suspension). Whether it changed. A live
 * tunnel for it stays connected but relays nothing: captures are refused
 * before they are relayed.
 */
export async function setEndpointTurnedOff(endpointId: string, off: boolean): Promise<boolean> {
  const { data, error } = await createAdminClient().rpc("ops_set_endpoint_disabled", {
    p_endpoint_id: endpointId,
    p_disabled: off,
    p_reason: "abuse",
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
  reportId: string
): Promise<boolean> {
  // Recorded on the open report first, which a delete cannot undo.
  await actOnReport(reportId, "delete");
  const admin = createAdminClient();
  // Off first, so nothing is captured or sent while the rows go.
  const turnedOff = await setEndpointTurnedOff(endpointId, true);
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

/**
 * Suspends an account or lifts its suspension. Refuses staff accounts and
 * an account already in that state.
 */
export async function setAccountSuspended(
  userId: string,
  suspended: boolean,
  /** The open report a suspension is for: suspended with it in one transaction. */
  reportId?: string
): Promise<SuspensionResult> {
  const admin = createAdminClient();
  let answer: { status: string; endpoints?: number };
  if (suspended && reportId) {
    answer = await actOnReport(reportId, "suspend");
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

  // The database has the state now, and every route reads it; GoTrue's ban
  // also stops new sign-ins and refreshes. Set again when the state was
  // already there, so a try that went wrong after the database repairs here.
  const warnings: string[] = [];
  try {
    const { error: banError } = await admin.auth.admin.updateUserById(userId, {
      ban_duration: suspended ? BAN : "none",
    });
    if (banError) throw banError;
  } catch (error) {
    reportError("[abuse] GoTrue ban not changed", error);
    warnings.push(
      suspended
        ? "GoTrue did not take the ban, so new sign-ins are not stopped there; our routes still refuse the account. Try suspending again."
        : "GoTrue did not lift the ban, so the owner cannot sign in yet. Try lifting it again."
    );
  }
  if (answer.status === "unchanged") {
    if (warnings.length > 0) throw new AbuseActionError(warnings[0], 502);
    throw new AbuseActionError(
      suspended ? "The account is suspended already." : "The account is not suspended.",
      409
    );
  }

  let sharesStopped = 0;
  if (suspended && tunnelConfig()) {
    try {
      sharesStopped = (await stopShares({ userId }, "staff")).stopped;
    } catch (error) {
      reportError("[abuse] shares not stopped for a suspended account", error);
      warnings.push("Live shares were not stopped; stop them under Sharing.");
    }
  }
  return { endpoints: answer.endpoints ?? 0, sharesStopped, warnings };
}
