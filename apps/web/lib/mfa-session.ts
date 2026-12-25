import { createAdminClient } from "@/lib/supabase/admin";
import { lookedUpRow } from "@/lib/auth-unavailable";
import { reportError } from "@/lib/observability";
import { hasVerifiedFactor, jwtClaims, sessionAal } from "@/lib/mfa";

/**
 * Whether a session counts as having passed the second factor: aal2 from
 * GoTrue, or a session a site switch carried the factor to (migration
 * 00088). GoTrue cannot raise a session to aal2 from the server, so a switch
 * between webhooks.cc and mailhooks.cc lists the new session's id in
 * mfa_trusted_sessions when the session it started from had passed it.
 * Server only; the token must already be validated (getUser).
 */

function sessionIdOf(token: string): string | null {
  const id = jwtClaims(token)?.session_id;
  return typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
}

/** Throws when the lookup fails. */
async function findTrustedSession(token: string, userId: string): Promise<boolean> {
  const sessionId = sessionIdOf(token);
  if (!sessionId) return false;
  const found = lookedUpRow(
    await createAdminClient()
      .from("mfa_trusted_sessions")
      .select("session_id")
      .eq("session_id", sessionId)
      .eq("user_id", userId)
      .limit(1)
  );
  return found !== null;
}

/** As above, but a lookup that fails counts as a session that did not pass. */
export async function isTrustedSession(token: string, userId: string): Promise<boolean> {
  try {
    return await findTrustedSession(token, userId);
  } catch (error) {
    reportError("[mfa] trusted session lookup failed", (error as { message?: string }).message);
    return false;
  }
}

/**
 * The session passed the second factor, here or before a site switch. A
 * carried session counts only while the account still has an authenticator
 * (the database drops the rows when factors change; this is the second lock).
 */
export async function passedSecondFactor(
  user: { id: string; factors?: { status?: string }[] | null },
  token: string
): Promise<boolean> {
  if (sessionAal(token) === "aal2") return true;
  if (!hasVerifiedFactor(user)) return false;
  return isTrustedSession(token, user.id);
}

/**
 * The account has an authenticator and this session has not passed it.
 * Throws when that could not be looked up, so the caller can say "try again"
 * instead of refusing a session that passed.
 */
export async function owesSecondFactor(
  user: { id: string; factors?: { status?: string }[] | null },
  token: string
): Promise<boolean> {
  if (!hasVerifiedFactor(user)) return false;
  if (sessionAal(token) === "aal2") return false;
  return !(await findTrustedSession(token, user.id));
}

/** Lists a session made by a site switch as having passed the second factor. */
export async function trustSession(token: string, userId: string): Promise<void> {
  const sessionId = sessionIdOf(token);
  if (!sessionId) return;
  const { error } = await createAdminClient()
    .from("mfa_trusted_sessions")
    // ON CONFLICT DO NOTHING: needs only the INSERT grant.
    .upsert(
      { session_id: sessionId, user_id: userId },
      { onConflict: "session_id", ignoreDuplicates: true }
    );
  if (error) reportError("[mfa] carrying the second factor across a switch failed", error.message);
}
