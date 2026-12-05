import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import {
  clearRateLimitOverride,
  listRateLimitOverrides,
  parseOverrideInput,
  setRateLimitOverride,
} from "@/lib/ops/rate-limits";
import { isRateLimitFamily } from "@/lib/rate-limit-families";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { createAdminClient } from "@/lib/supabase/admin";
import { opsBody, reasonOf } from "@/lib/tunnels/ops-request";
import { isUuid } from "@/lib/uuid";

type Params = { params: Promise<{ id: string }> };

async function accountExists(id: string): Promise<boolean> {
  const { data, error } = await createAdminClient()
    .from("users")
    .select("id")
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  return data !== null;
}

/** The account's rate-limit overrides (migration 00119). */
export async function GET(request: Request, { params }: Params) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  try {
    return opsJson({ overrides: await listRateLimitOverrides(id) });
  } catch (error) {
    reportError("[ops] listing rate-limit overrides failed", error);
    return opsJson({ error: "The rate limits could not be loaded." }, { status: 500 });
  }
}

/** { family, multiplier, reason, expiresAt }: sets or replaces one family's override. */
export async function POST(request: Request, { params }: Params) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  const body = await opsBody(request);
  if (body instanceof Response) return body;
  const input = parseOverrideInput(body);
  if ("problem" in input) return opsJson({ error: input.problem }, { status: 400 });
  const reason = reasonOf(body.reason);
  if (!reason) return opsJson({ error: "Say why, in a few words." }, { status: 400 });
  try {
    if (!(await accountExists(id))) return opsJson({ error: "Not found" }, { status: 404 });
    const saved = await setRateLimitOverride({
      userId: id,
      ...input,
      reason,
      staffId: auth.userId,
    });
    await auditUserAction(request, auth.userId, {
      action: "ops.rate_limit_set",
      status: 200,
      targetUserId: id,
      targetId: input.family,
      reason,
      metadata: {
        multiplier: input.multiplier,
        previous_multiplier: saved.previous,
        expires_at: input.expiresAt,
      },
    });
    return opsJson({ ok: true });
  } catch (error) {
    reportError("[ops] setting a rate-limit override failed", error);
    return opsJson({ error: "The override could not be saved." }, { status: 500 });
  }
}

/** { family, reason }: back to the usual limits for that family. */
export async function DELETE(request: Request, { params }: Params) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  const body = await opsBody(request);
  if (body instanceof Response) return body;
  if (!isRateLimitFamily(body.family)) {
    return opsJson({ error: "Choose which limits to change." }, { status: 400 });
  }
  const reason = reasonOf(body.reason);
  if (!reason) return opsJson({ error: "Say why, in a few words." }, { status: 400 });
  try {
    const cleared = await clearRateLimitOverride(id, body.family);
    if (cleared) {
      await auditUserAction(request, auth.userId, {
        action: "ops.rate_limit_cleared",
        status: 200,
        targetUserId: id,
        targetId: body.family,
        reason,
      });
    }
    return opsJson({ ok: true, cleared });
  } catch (error) {
    reportError("[ops] clearing a rate-limit override failed", error);
    return opsJson({ error: "The override could not be cleared." }, { status: 500 });
  }
}
