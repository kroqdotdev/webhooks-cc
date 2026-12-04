import { z } from "zod";
import { auditUserAction, type AuditAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { AccountAdminError, runAccessAction, type AccessAction } from "@/lib/ops/account-admin";
import { parseJsonBodyWith } from "@/lib/request-validation";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { createAdminClient } from "@/lib/supabase/admin";
import { isUuid } from "@/lib/uuid";

const body = z.object({
  action: z.enum(["revoke_keys", "revoke_agents", "revoke_oauth", "sign_out"]),
  /** The keys or connections to revoke; left out, all of them. */
  ids: z.array(z.string()).min(1).max(200).optional(),
  /** Email the owner a short notice of what was done. */
  notify: z.boolean().default(false),
  confirm: z.literal(true),
});

const AUDIT: Record<AccessAction, AuditAction> = {
  revoke_keys: "ops.api_keys_revoked",
  revoke_agents: "ops.agents_revoked",
  revoke_oauth: "ops.agents_revoked",
  sign_out: "ops.signed_out_everywhere",
};

/**
 * Takes access away from an account without suspending it, for one that
 * was compromised: revokes API keys, disconnects agents or OAuth grants, or
 * ends every session. Confirmed, audited, and the owner emailed when staff
 * choose to.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  const parsed = await parseJsonBodyWith(request, body, {
    message: "Pick what to revoke and confirm it.",
    respond: opsJson,
  });
  if ("error" in parsed) return parsed.error;
  const { action, notify } = parsed.data;
  const ids = parsed.data.ids ?? null;
  if (ids && !ids.every(isUuid)) return opsJson({ error: "Unknown ids." }, { status: 400 });

  const { data: exists, error: lookupError } = await createAdminClient()
    .from("users")
    .select("id")
    .eq("id", id)
    .maybeSingle();
  if (lookupError) {
    reportError("[ops] account lookup failed", lookupError);
    return opsJson({ error: "The account could not be read." }, { status: 500 });
  }
  if (!exists) return opsJson({ error: "Not found" }, { status: 404 });

  try {
    const result = await runAccessAction(id, action, ids, notify);
    await auditUserAction(request, auth.userId, {
      action: AUDIT[action],
      status: 200,
      targetUserId: id,
      metadata: { ...result.audit, emailed: result.emailed },
    });
    return opsJson({
      message: result.message,
      warnings: result.warnings,
      emailed: result.emailed,
    });
  } catch (error) {
    const status = error instanceof AccountAdminError ? error.status : 500;
    if (!(error instanceof AccountAdminError)) reportError("[ops] access action failed", error);
    await auditUserAction(request, auth.userId, {
      action: AUDIT[action],
      status,
      targetUserId: id,
      reason: error instanceof AccountAdminError ? error.message : undefined,
    });
    return opsJson(
      {
        error:
          error instanceof AccountAdminError
            ? error.message
            : "It did not finish. Reload the account to see what changed, and try again.",
      },
      { status }
    );
  }
}
