import type { User } from "@supabase/supabase-js";
import { accountActive } from "@/lib/account-status";
import { createClient } from "@/lib/supabase/server";
import {
  authLookupFailed,
  authUnavailableResponse,
  sessionLookupFailed,
  withinLookupTime,
} from "@/lib/auth-unavailable";
import { owesSecondFactor } from "@/lib/mfa-session";

/**
 * The signed-in person behind a device login's approval page: a browser
 * session (never an API key) that has passed the account's two-factor sign-in
 * when it has one. Approving mints a key that reads everything, and the page
 * shows where a login came from, so an aal1 session of an account with an
 * authenticator gets neither. Nor does a suspended account, whose session can
 * outlive the suspension. A session that could not be checked gets a 503.
 */
export async function deviceApprover(): Promise<
  { userId: string; email: string | null } | { error: Response }
> {
  let found: { user: User; owes: boolean } | null;
  try {
    found = await withinLookupTime(lookUpApprover);
  } catch (lookupError) {
    authLookupFailed("Failed to check the approving session against Supabase", lookupError);
    return { error: authUnavailableResponse() };
  }
  if (!found) return { error: Response.json({ error: "Unauthorized" }, { status: 401 }) };
  if (found.owes) {
    return {
      error: Response.json({ error: "Enter your two-factor code first." }, { status: 401 }),
    };
  }
  return { userId: found.user.id, email: found.user.email ?? null };
}

/**
 * Null for a browser that is not signed in or whose account is suspended;
 * throws when that could not be checked.
 */
async function lookUpApprover(): Promise<{ user: User; owes: boolean } | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.auth.getUser();
  if (sessionLookupFailed(error)) throw error;
  if (error || !data.user) return null;
  if (!(await accountActive(data.user.id))) return null;
  const {
    data: { session },
  } = await supabase.auth.getSession();
  return {
    user: data.user,
    owes: !session || (await owesSecondFactor(data.user, session.access_token)),
  };
}
