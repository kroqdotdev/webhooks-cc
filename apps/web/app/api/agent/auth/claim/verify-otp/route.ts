import { checkRateLimit } from "@/lib/rate-limit";
import { parseJsonBody } from "@/lib/request-validation";
import { AgentRequestError, verifyVerifiedEmailOtp } from "@/lib/agent/agent-auth";
import { SIGNUPS_BLOCKED_MESSAGE } from "@/lib/network-blocks";
import { auditAgentEvent } from "@/lib/audit";
import { deprecated } from "@/lib/agent/legacy";
import { reportError } from "@/lib/observability";

/**
 * verified_email OTP completion (auth.md). Unauthenticated: the agent submits
 * the 6-digit OTP it received by email along with its claim_token. On success
 * the credential is minted and returned HERE (withheld until OTP confirmation),
 * bound to the matched-or-JIT-provisioned user for the verified email.
 * Deprecated with the rest of auth.md v0.1; every answer says so.
 */
export async function POST(request: Request) {
  return deprecated(await verifyOtp(request));
}

async function verifyOtp(request: Request): Promise<Response> {
  const rateLimited = await checkRateLimit(request, "agent-verify-otp", 10);
  if (rateLimited) return rateLimited;

  const parsed = await parseJsonBody(request, 1024);
  if ("error" in parsed) return parsed.error;
  const body = parsed.data as Record<string, unknown>;

  if (typeof body.claim_token !== "string" || typeof body.otp !== "string") {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }

  const registrationId =
    typeof body.registration_id === "string" ? body.registration_id : undefined;

  try {
    const result = await verifyVerifiedEmailOtp({
      claimToken: body.claim_token,
      otp: body.otp,
      request,
    });

    if (result.ok) {
      await auditAgentEvent(request, {
        action: "agent.claim.confirmed",
        status: 200,
        targetUserId: result.userId,
        metadata: { flow: "verified_email" },
      });
      return Response.json({
        registration_id: registrationId,
        status: "claimed",
        credential_type: "api_key",
        credential: result.credential,
        credential_expires: null,
        scopes: result.scopes,
      });
    }

    if (
      result.error === "otp_invalid" ||
      result.error === "too_many_keys" ||
      result.error === "interaction_required"
    ) {
      await auditAgentEvent(request, {
        action: "agent.claim.refused",
        status: result.error === "otp_invalid" ? 401 : result.error === "too_many_keys" ? 429 : 403,
        metadata: { flow: "verified_email", code: result.error },
      });
    }

    switch (result.error) {
      case "otp_invalid":
        return Response.json({ error: "otp_invalid" }, { status: 401 });
      case "otp_expired":
        return Response.json({ error: "otp_expired" }, { status: 410 });
      case "previously_claimed":
        return Response.json({ error: "previously_claimed" }, { status: 409 });
      case "claim_expired":
        return Response.json({ error: "claim_expired" }, { status: 410 });
      case "invalid_claim_token":
        return Response.json({ error: "invalid_claim_token" }, { status: 400 });
      case "too_many_keys":
        return Response.json({ error: "too_many_keys" }, { status: 429 });
      case "interaction_required":
        // The account has two-factor sign-in: an emailed code is not enough.
        return Response.json(
          {
            error: "interaction_required",
            error_description:
              "This account uses two-factor sign-in. Sign in to webhooks.cc and connect the agent from there.",
          },
          { status: 403 }
        );
      default:
        // Exhaustive over VerifyOtpResult["error"]; guard any future variant so
        // the handler never falls through without a response.
        return Response.json({ error: "internal_error" }, { status: 500 });
    }
  } catch (err) {
    // A refused address or network (the account the code would make): the
    // claim stays pending, and the agent reads why.
    if (err instanceof AgentRequestError) {
      await auditAgentEvent(request, {
        action: "agent.claim.refused",
        status: err.status,
        metadata: { flow: "verified_email", code: err.code },
      });
      return Response.json(
        err.code === "network_blocked"
          ? { error: "access_denied", error_description: SIGNUPS_BLOCKED_MESSAGE, code: err.code }
          : { error: err.code },
        { status: err.status, headers: { "Cache-Control": "no-store" } }
      );
    }
    reportError("POST /api/agent/auth/claim/verify-otp failed", err);
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}
