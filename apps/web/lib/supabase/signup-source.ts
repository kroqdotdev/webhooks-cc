import type { User } from "@supabase/supabase-js";
import { reportError } from "@/lib/observability";
import { shouldRecordSignupSource } from "@/lib/signup-source";
import { createAdminClient } from "./admin";

/**
 * Keeps where an account came from (lib/signup-source.ts) on the auth user an
 * OAuth sign-in just made, in `app_metadata`: only the service role writes
 * it, and GoTrue merges its keys rather than replacing them on the next
 * provider sign-in, as it does with `user_metadata`. An email sign-up carries
 * its source in `user_metadata` from the start. Best effort: a sign-in never
 * fails over it.
 */
export async function recordSignupSource(user: User, source: string): Promise<void> {
  if (!shouldRecordSignupSource(user)) return;
  try {
    const { error } = await createAdminClient().auth.admin.updateUserById(user.id, {
      app_metadata: { signup_source: source },
    });
    if (error) throw error;
  } catch (error) {
    reportError("[signup] could not record where an account came from", error);
  }
}

/** The source kept on an auth user, from an OAuth sign-in or an email sign-up. */
export function signupSourceOf(user: {
  app_metadata?: Record<string, unknown> | null;
  user_metadata?: Record<string, unknown> | null;
}): string | null {
  const fromApp = user.app_metadata?.signup_source;
  if (typeof fromApp === "string") return fromApp;
  const fromUser = user.user_metadata?.signup_source;
  return typeof fromUser === "string" ? fromUser : null;
}
