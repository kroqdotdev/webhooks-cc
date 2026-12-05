import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { getClientIp } from "@/lib/rate-limit";
import { describeNetwork } from "@/lib/network-blocks/cidr";
import {
  BlockExistsError,
  addNetworkBlock,
  listNetworkBlocks,
  parseBlockInput,
} from "@/lib/network-blocks/ops";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { opsBody, reasonOf } from "@/lib/tunnels/ops-request";

/**
 * Network blocks (migration 00119): the live ones and those that ended
 * lately, with refusals today and over 7 days, and the address this staff
 * member is seen from, so the page can warn before they block themselves.
 */
export async function GET(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  try {
    const blocks = await listNetworkBlocks();
    return opsJson({ ...blocks, you: getClientIp(request) });
  } catch (error) {
    reportError("[ops] listing network blocks failed", error);
    return opsJson({ error: "Network blocks could not be loaded." }, { status: 500 });
  }
}

/** { network, surfaces, reason, expiresAt }: blocks an address or a range. */
export async function POST(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const body = await opsBody(request);
  if (body instanceof Response) return body;
  const input = parseBlockInput(body);
  if ("problem" in input) return opsJson({ error: input.problem }, { status: 400 });
  const reason = reasonOf(body.reason);
  if (!reason) return opsJson({ error: "Say why, in a few words." }, { status: 400 });
  try {
    const block = await addNetworkBlock({ ...input, reason, staffId: auth.userId });
    await auditUserAction(request, auth.userId, {
      action: "ops.network_block_added",
      status: 200,
      targetId: block.network,
      reason,
      metadata: { block: block.id, surfaces: input.surfaces, expires_at: input.expiresAt },
    });
    return opsJson({
      ok: true,
      id: block.id,
      message: `Blocked ${describeNetwork(input.network)}.`,
    });
  } catch (error) {
    if (error instanceof BlockExistsError) {
      return opsJson(
        {
          error: `${describeNetwork(input.network)} is already blocked. Change that block's end instead.`,
        },
        { status: 409 }
      );
    }
    reportError("[ops] adding a network block failed", error);
    return opsJson({ error: "The block could not be saved." }, { status: 500 });
  }
}
