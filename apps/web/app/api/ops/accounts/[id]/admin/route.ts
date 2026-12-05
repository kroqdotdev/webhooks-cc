import { reportError } from "@/lib/observability";
import { accountAdmin } from "@/lib/ops/account-admin";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { isUuid } from "@/lib/uuid";

/**
 * What the account page's administration sections show: sign-in facts,
 * Polar ids, API keys, connected agents and OAuth grants, and comp grants.
 * Never a secret. The account page's own read (GET ../) is audited as the
 * view, so this one is not.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  try {
    const detail = await accountAdmin(id);
    if (!detail) return opsJson({ error: "Not found" }, { status: 404 });
    return opsJson(detail);
  } catch (error) {
    reportError("[ops] reading account administration failed", error);
    return opsJson({ error: "The account's access could not be loaded." }, { status: 500 });
  }
}
