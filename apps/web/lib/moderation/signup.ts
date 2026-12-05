import { createAdminClient } from "@/lib/supabase/admin";

/*
 * Addresses refused for a new account (migration 00116): a banned person's
 * address (its keyed hash is on the ban list) and addresses at a domain on
 * the staff's sign-up block list. GoTrue's before-user-created hook and the
 * trigger on auth.users refuse them in the database; the agent paths, which
 * create accounts through the admin API (no hook) or name one by email,
 * ask here.
 */

export type SignupRefusal = "banned" | "blocked_domain";

/** Why a new account at this address is refused, or null. */
export async function signupRefusal(email: string): Promise<SignupRefusal | null> {
  const { data, error } = await createAdminClient().rpc("signup_email_refusal", {
    p_email: email,
  });
  if (error) throw error;
  return data ?? null;
}

/**
 * For paths that name an account by email rather than make one: only a ban
 * refuses there. An account that exists at a domain blocked later keeps
 * working; one that does not exist yet is made through GoTrue, which
 * refuses the domain itself.
 */
export async function isBannedAddress(email: string): Promise<boolean> {
  return (await signupRefusal(email)) === "banned";
}

/** A domain as the block list keeps it, or null when it is not one. */
export function normalizeBlockedDomain(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let domain = value.trim().toLowerCase();
  // Pasted as an address or with a leading "@" or dot.
  if (domain.includes("@")) domain = domain.slice(domain.lastIndexOf("@") + 1);
  domain = domain.replace(/^\.+/, "").replace(/\.+$/, "");
  if (domain.length < 3 || domain.length > 253) return null;
  const label = "[a-z0-9]([a-z0-9-]*[a-z0-9])?";
  if (!new RegExp(`^${label}(\\.${label})+$`).test(domain)) return null;
  return domain;
}

export interface BlockedDomain {
  domain: string;
  reason: string | null;
  staff: string | null;
  createdAt: string;
}

export async function blockDomain(
  domain: string,
  reason: string | null,
  staffId: string
): Promise<boolean> {
  const { error } = await createAdminClient()
    .from("signup_blocked_domains")
    .insert({ domain, reason, staff_id: staffId });
  if (error) {
    if (error.code === "23505") return false;
    throw error;
  }
  return true;
}

export async function unblockDomain(domain: string): Promise<boolean> {
  const { data, error } = await createAdminClient()
    .from("signup_blocked_domains")
    .delete()
    .eq("domain", domain)
    .select("domain");
  if (error) throw error;
  return (data ?? []).length > 0;
}
