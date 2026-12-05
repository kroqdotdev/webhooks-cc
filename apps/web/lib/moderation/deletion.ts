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

export async function deleteAccountByStaff(userId: string): Promise<DeletedAccount> {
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
  await deleteAccountForUser(userId);
  return { email: user.email };
}

/** Whether a typed confirmation names the account: its email, ignoring case and spaces around it. */
export function confirmsEmail(typed: unknown, email: string): boolean {
  return typeof typed === "string" && typed.trim().toLowerCase() === email.trim().toLowerCase();
}
