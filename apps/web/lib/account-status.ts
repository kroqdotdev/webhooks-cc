import { lookedUpRow } from "@/lib/auth-unavailable";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Whether the account can act: it has a row and is not suspended, the rule
 * validateBearerTokenWithPlan() applies to every bearer. For the places that
 * learn who someone is another way (a sealed state, a cookie session) or that
 * outlive the check they started with. Throws when it could not be looked up.
 * In the database, session_account_ok() (migration 00133) is the same rule.
 */
export async function accountActive(userId: string): Promise<boolean> {
  const row = lookedUpRow(
    await createAdminClient().from("users").select("suspended_at").eq("id", userId).limit(1)
  );
  return row !== null && !row.suspended_at;
}
