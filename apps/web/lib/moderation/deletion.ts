import { AbuseActionError } from "@/lib/abuse/actions";
import { isStaff } from "@/lib/staff";
import { deleteAccountForUser } from "@/lib/supabase/account";
import { createAdminClient } from "@/lib/supabase/admin";

/*
 * Staff delete an account (migration 00116): for an erasure request that
 * arrives by email, and for a ban that also deletes. It is the owner's own
 * deletion (deleteAccountForUser(): Polar subscriptions and add-ons revoked
 * first, owned teams' billing ended before the cascade, live previews and
 * tunnels closed, the stored objects of its requests queued by the delete
 * trigger), so both paths stay one function. Staff accounts are refused.
 * A billing failure throws AccountDeletionBillingError with the account
 * left whole, as for the owner.
 */

export interface DeletedAccount {
  email: string;
}

/** Refused when the account's address is no longer the one staff confirmed. */
export const EMAIL_CHANGED =
  "The account's email address changed since you confirmed. Check the account and confirm again.";

/**
 * Deletes the account. `confirmedEmail` is the address staff typed: the
 * deletion starts only while the account still has it (an owner who changed
 * it meanwhile is asked about again), and the address it returns, the one
 * to tell, is that one. Once it starts the account is the one confirmed,
 * whatever its address does next.
 */
export async function deleteAccountByStaff(
  userId: string,
  confirmedEmail: string | null
): Promise<DeletedAccount> {
  if (await isStaff(userId)) {
    throw new AbuseActionError("Staff accounts are not deleted from here.", 400);
  }
  const { data: user, error } = await createAdminClient()
    .from("users")
    .select("email")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!user) throw new AbuseActionError("That account is gone.", 404);
  if (confirmedEmail === null || !confirmsEmail(confirmedEmail, user.email))
    throw new AbuseActionError(EMAIL_CHANGED, 409);
  await deleteAccountForUser(userId);
  return { email: user.email };
}

/** Whether a typed confirmation names the account: its email, ignoring case and spaces around it. */
export function confirmsEmail(typed: unknown, email: string): boolean {
  return typeof typed === "string" && typed.trim().toLowerCase() === email.trim().toLowerCase();
}
