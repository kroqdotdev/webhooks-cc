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

/** Turns an endpoint off after a report, or back on. Whether it changed. */
export async function setEndpointTurnedOff(endpointId: string, off: boolean): Promise<boolean> {
  const { data, error } = await createAdminClient().rpc("ops_set_endpoint_disabled", {
    p_endpoint_id: endpointId,
    p_disabled: off,
    p_reason: "abuse",
  });
  if (error) throw error;
  // A live tunnel relaying it has nothing left to relay.
  if (data && off && tunnelConfig()) await closeRunsWithoutAccess();
  return data === true;
}

/**
 * Deletes an endpoint and what it captured, as its owner's delete does.
 * Whether it was there.
 */
export async function deleteEndpointForAbuse(endpointId: string): Promise<boolean> {
  const admin = createAdminClient();
  // Off first, so nothing is captured or sent while the rows go.
  await setEndpointTurnedOff(endpointId, true);
  const { error: requestsError } = await admin
    .from("requests")
    .delete()
    .eq("endpoint_id", endpointId);
  if (requestsError) throw requestsError;
  const { data, error } = await admin
    .from("endpoints")
    .delete()
    .eq("id", endpointId)
    .select("id")
    .maybeSingle();
  if (error) throw error;
  if (data && tunnelConfig()) await closeRunsWithoutAccess();
  return !!data;
}

export interface SuspensionResult {
  /** Endpoints turned off, or back on. */
  endpoints: number;
  /** Live shares and tunnels stopped (suspending only). */
  sharesStopped: number;
}

/**
 * Suspends an account or lifts its suspension. Refuses staff accounts and
 * an account already in that state.
 */
export async function setAccountSuspended(
  userId: string,
  suspended: boolean
): Promise<SuspensionResult> {
  const admin = createAdminClient();
  const { data, error } = await admin.rpc("ops_set_account_suspended", {
    p_user_id: userId,
    p_suspended: suspended,
  });
  if (error) throw error;
  const answer = data as { status: string; endpoints?: number };
  if (answer.status === "not_found") throw new AbuseActionError("That account is gone.", 404);
  if (answer.status === "staff")
    throw new AbuseActionError("Staff accounts are never suspended.", 400);

  // The database has the state now, and every route reads it; GoTrue's ban
  // also stops new sign-ins and refreshes. Set again when the state was
  // already there, so a try that failed after the database repairs here.
  const { error: banError } = await admin.auth.admin.updateUserById(userId, {
    ban_duration: suspended ? BAN : "none",
  });
  if (banError) throw banError;
  if (answer.status === "unchanged")
    throw new AbuseActionError(
      suspended ? "The account is suspended already." : "The account is not suspended.",
      409
    );

  let sharesStopped = 0;
  if (suspended && tunnelConfig()) {
    sharesStopped = (await stopShares({ userId }, "staff")).stopped;
  }
  return { endpoints: answer.endpoints ?? 0, sharesStopped };
}
