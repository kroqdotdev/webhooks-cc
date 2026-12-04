import { postGrant } from "@/lib/ops/grant-routes";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { isUuid } from "@/lib/uuid";

/**
 * Gives the account one-time request blocks, parsed-page credits or a
 * complimentary plan until a date, without Polar (migration 00117).
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  return postGrant(request, auth.userId, { userId: id });
}
