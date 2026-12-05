import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { changeNetworkBlockEnd, liftNetworkBlock, parseEnd } from "@/lib/network-blocks/ops";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { opsBody, reasonOf } from "@/lib/tunnels/ops-request";
import { isUuid } from "@/lib/uuid";

type Params = { params: Promise<{ id: string }> };

const GONE = "That block was lifted or removed meanwhile. Reload the list.";

/** { expiresAt }: a new end (null for none). A block past its end applies again. */
export async function PATCH(request: Request, { params }: Params) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  const body = await opsBody(request);
  if (body instanceof Response) return body;
  if (!("expiresAt" in body)) return opsJson({ error: "Choose when it ends." }, { status: 400 });
  const end = parseEnd(body.expiresAt);
  if (end !== null && typeof end === "object") {
    return opsJson({ error: end.problem }, { status: 400 });
  }
  try {
    const changed = await changeNetworkBlockEnd(id, end);
    if (!changed) return opsJson({ error: GONE }, { status: 404 });
    await auditUserAction(request, auth.userId, {
      action: "ops.network_block_changed",
      status: 200,
      targetId: changed.network,
      metadata: { block: id, expires_at: end, previous_expires_at: changed.previous },
    });
    return opsJson({ ok: true });
  } catch (error) {
    reportError("[ops] changing a network block failed", error);
    return opsJson({ error: "The block could not be changed." }, { status: 500 });
  }
}

/** { reason }: lifts a block now. */
export async function DELETE(request: Request, { params }: Params) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  const body = await opsBody(request);
  if (body instanceof Response) return body;
  const reason = reasonOf(body.reason);
  if (!reason) return opsJson({ error: "Say why, in a few words." }, { status: 400 });
  try {
    const lifted = await liftNetworkBlock(id, reason, auth.userId);
    if (!lifted) return opsJson({ error: GONE }, { status: 404 });
    await auditUserAction(request, auth.userId, {
      action: "ops.network_block_lifted",
      status: 200,
      targetId: lifted.network,
      reason,
      metadata: { block: id },
    });
    return opsJson({ ok: true });
  } catch (error) {
    reportError("[ops] lifting a network block failed", error);
    return opsJson({ error: "The block could not be lifted." }, { status: 500 });
  }
}
