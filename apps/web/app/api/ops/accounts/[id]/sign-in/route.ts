import { z } from "zod";
import { auditUserAction, type AuditAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import {
  AccountAdminError,
  changeAccountEmail,
  resendConfirmation,
  sendPasswordReset,
  type ActionResult,
} from "@/lib/ops/account-admin";
import { parseJsonBodyWith } from "@/lib/request-validation";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { isUuid } from "@/lib/uuid";

const body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("resend_confirmation"), confirm: z.literal(true) }),
  z.object({ action: z.literal("password_reset"), confirm: z.literal(true) }),
  z.object({
    action: z.literal("change_email"),
    email: z.string().min(3).max(320),
    confirm: z.literal(true),
  }),
]);

const AUDIT: Record<z.infer<typeof body>["action"], AuditAction> = {
  resend_confirmation: "ops.confirmation_resent",
  password_reset: "ops.password_reset_sent",
  change_email: "ops.email_changed",
};

/**
 * Helps someone sign in: sends the sign-up confirmation again, sends a
 * password reset link, or moves the account to a new email address (both
 * addresses are told). Audited without the addresses.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  const parsed = await parseJsonBodyWith(request, body, {
    message: "Pick what to send and confirm it.",
    respond: opsJson,
  });
  if ("error" in parsed) return parsed.error;
  const input = parsed.data;

  try {
    let result: ActionResult;
    if (input.action === "resend_confirmation") result = await resendConfirmation(id);
    else if (input.action === "password_reset") result = await sendPasswordReset(id);
    else result = await changeAccountEmail(id, input.email);
    await auditUserAction(request, auth.userId, {
      action: AUDIT[input.action],
      status: 200,
      targetUserId: id,
      metadata: result.audit,
    });
    return opsJson({ message: result.message, warnings: result.warnings, emailed: result.emailed });
  } catch (error) {
    const status = error instanceof AccountAdminError ? error.status : 500;
    if (!(error instanceof AccountAdminError)) reportError("[ops] sign-in help failed", error);
    await auditUserAction(request, auth.userId, {
      action: AUDIT[input.action],
      status,
      targetUserId: id,
      reason: error instanceof AccountAdminError ? error.message : undefined,
    });
    return opsJson(
      {
        error:
          error instanceof AccountAdminError ? error.message : "It did not go through. Try again.",
      },
      { status }
    );
  }
}
