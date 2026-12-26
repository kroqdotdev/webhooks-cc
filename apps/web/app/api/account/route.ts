import { auditUserAction } from "@/lib/audit";
import { authenticateRequestRequireUser, authenticateSessionRequest } from "@/lib/api-auth";
import { requestApproval } from "@/lib/approvals/request";
import { loggablePolarError } from "@/lib/polar";
import {
  applyRateLimitHeaders,
  rateLimitedJson,
  checkRateLimitByKeyWithInfo,
} from "@/lib/rate-limit";
import { AccountDeletionBillingError, deleteAccountForUser } from "@/lib/supabase/account";
import { parseDisplayName, updateDisplayName } from "@/lib/supabase/profile";
import { createAdminClient } from "@/lib/supabase/admin";
import { reportError } from "@/lib/observability";
import { parseJsonBodyWith } from "@/lib/request-validation";
import { z } from "zod";

const NAME_REQUIRED = "name is required (a string, or null to clear it)";
// A field left out stays out of the parsed body, so `"name" in` still tells
// "clear it" (null) from "not sent".
const patchBody = z.object({
  name: z.unknown().optional(),
  approvalEmails: z.unknown().optional(),
});

const NAME_RATE_LIMIT_MAX = 20;
const NAME_RATE_LIMIT_WINDOW_MS = 10 * 60_000;

/**
 * Sets or clears the display name, or the approval-email setting. With a
 * browser session both apply at once. With an API key (or an agent token) a
 * rename becomes an approval the account's owner answers (`account.rename`),
 * and the approval-email setting is refused: it decides whether the owner
 * hears about approvals at all, so only the owner changes it.
 */
export async function PATCH(request: Request) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;

  const rateLimit = await checkRateLimitByKeyWithInfo(
    `account-name:${auth.userId}`,
    NAME_RATE_LIMIT_MAX,
    NAME_RATE_LIMIT_WINDOW_MS
  );
  if (rateLimit.response) return rateLimit.response;
  const reply = rateLimitedJson(rateLimit);

  const read = await parseJsonBodyWith(request, patchBody, {
    message: NAME_REQUIRED,
    invalidJson: "Invalid JSON body",
  });
  if ("error" in read) return applyRateLimitHeaders(read.error, rateLimit);

  if ("approvalEmails" in read.data) {
    if (auth.keyId) {
      return reply(
        { error: "approvalEmails can only be changed from a signed-in browser session" },
        403
      );
    }
    return setApprovalEmails(request, auth.userId, read.data.approvalEmails, rateLimit);
  }
  if (!("name" in read.data)) {
    return reply({ error: NAME_REQUIRED }, 400);
  }

  if (auth.keyId) {
    return applyRateLimitHeaders(
      await requestApproval(
        request,
        { userId: auth.userId, keyId: auth.keyId, agentRegistrationId: auth.agentRegistrationId },
        "account.rename",
        { name: read.data.name }
      ),
      rateLimit
    );
  }

  const parsed = parseDisplayName(read.data.name);
  if (!parsed.ok) {
    await auditUserAction(request, auth.userId, {
      action: "account.name_updated",
      status: 400,
      reason: parsed.error,
    });
    return reply({ error: parsed.error }, 400);
  }

  try {
    const name = await updateDisplayName(auth.userId, parsed.value);
    await auditUserAction(request, auth.userId, {
      action: "account.name_updated",
      status: 200,
      metadata: { cleared: parsed.value === null },
    });
    return reply({ name });
  } catch (error) {
    reportError("Display name update failed", error);
    await auditUserAction(request, auth.userId, { action: "account.name_updated", status: 500 });
    return reply({ error: "Failed to update name" }, 500);
  }
}

export async function DELETE(request: Request) {
  const auth = await authenticateSessionRequest(request);
  if (!auth.success) return auth.response;

  try {
    await deleteAccountForUser(auth.userId);
    await auditUserAction(request, auth.userId, { action: "account.deleted", status: 200 });
    return Response.json({ success: true });
  } catch (error) {
    if (error instanceof AccountDeletionBillingError) {
      reportError("Account deletion blocked by billing", loggablePolarError(error.cause));
      await auditUserAction(request, auth.userId, {
        action: "account.deleted",
        status: 409,
        metadata: { code: error.code },
      });
      return Response.json(
        {
          error:
            "We could not cancel your subscription, so the account was not deleted. Try again in a moment, or cancel the subscription from the billing section first.",
          code: error.code,
        },
        { status: 409 }
      );
    }
    reportError("Account deletion failed", error);
    await auditUserAction(request, auth.userId, { action: "account.deleted", status: 500 });
    return Response.json({ error: "Failed to delete account" }, { status: 500 });
  }
}

/** The opt-in email for every approval asked for on the account (lib/approvals). */
async function setApprovalEmails(
  request: Request,
  userId: string,
  value: unknown,
  rateLimit: Parameters<typeof applyRateLimitHeaders>[1]
): Promise<Response> {
  const reply = rateLimitedJson(rateLimit);
  if (typeof value !== "boolean") {
    return reply({ error: "approvalEmails must be true or false" }, 400);
  }
  const { error } = await createAdminClient()
    .from("users")
    .update({ approval_emails: value })
    .eq("id", userId);
  if (error) {
    reportError("PATCH /api/account approvalEmails failed", error);
    return reply({ error: "Could not save that" }, 500);
  }
  await auditUserAction(request, userId, {
    action: "account.approval_emails_updated",
    status: 200,
    metadata: { enabled: value },
  });
  return reply({ approvalEmails: value });
}
