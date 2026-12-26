import { authenticateSessionRequest, extractBearerToken } from "@/lib/api-auth";
import {
  authLookupFailed,
  authUnavailableResponse,
  sessionLookupFailed,
  withinLookupTime,
} from "@/lib/auth-unavailable";
import { auditUserAction } from "@/lib/audit";
import { hasVerifiedFactor } from "@/lib/mfa";
import { owesSecondFactor } from "@/lib/mfa-session";
import { remainingRecoveryCodes, replaceRecoveryCodes } from "@/lib/mfa-recovery";
import { reportError } from "@/lib/observability";
import { checkRateLimitByKey } from "@/lib/rate-limit";
import { createAdminClient } from "@/lib/supabase/admin";

const NO_STORE = { "Cache-Control": "no-store" };

/** How many unused recovery codes the account has. */
export async function GET(request: Request) {
  const auth = await authenticateSessionRequest(request);
  if (!auth.success) return auth.response;
  try {
    return Response.json(
      { remaining: await remainingRecoveryCodes(auth.userId) },
      { headers: NO_STORE }
    );
  } catch (error) {
    reportError("[mfa] counting recovery codes failed", error);
    return Response.json({ error: "Recovery codes could not be read." }, { status: 500 });
  }
}

/**
 * Ten new recovery codes, replacing any earlier ones. Only for a session
 * that signed in with the authenticator code, so a stolen password cannot
 * make codes that skip the authenticator.
 */
export async function POST(request: Request) {
  const auth = await authenticateSessionRequest(request);
  if (!auth.success) return auth.response;
  const limited = await checkRateLimitByKey(`mfa:codes:${auth.userId}`, 10, 60 * 60_000);
  if (limited) return limited;
  const token = extractBearerToken(request)!;
  let passed: boolean;
  try {
    passed = await withinLookupTime(async () => {
      const {
        data: { user },
        error,
      } = await createAdminClient().auth.getUser(token);
      if (sessionLookupFailed(error)) throw error;
      return !!user && hasVerifiedFactor(user) && !(await owesSecondFactor(user, token));
    });
  } catch (lookupError) {
    authLookupFailed("[mfa] checking the session for new recovery codes failed", lookupError);
    return authUnavailableResponse();
  }
  if (!passed) {
    return Response.json(
      { error: "Turn on two-factor sign-in first, then make recovery codes." },
      { status: 409 }
    );
  }
  try {
    const codes = await replaceRecoveryCodes(auth.userId);
    await auditUserAction(request, auth.userId, {
      action: "account.recovery_codes_created",
      status: 201,
    });
    return Response.json({ codes }, { status: 201, headers: NO_STORE });
  } catch (error) {
    reportError("[mfa] making recovery codes failed", error);
    return Response.json({ error: "Recovery codes could not be made." }, { status: 500 });
  }
}
