import { reportError } from "@/lib/observability";
import {
  knownActions,
  staffAuditPage,
  staffMembers,
  validateFilters,
  type AuditFilters,
} from "@/lib/ops/audit-log";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";

/**
 * A page of staff actions (`ops.*` audit events), newest first. Filters:
 * staff (an id), action, account (an id or email), from and to (UTC days),
 * cursor (from the previous page's `next`). The first page also lists the
 * staff members and actions the filters offer.
 */
export async function GET(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const params = new URL(request.url).searchParams;
  const filters: AuditFilters = {
    staff: params.get("staff") || null,
    action: params.get("action") || null,
    account: params.get("account") || null,
    from: params.get("from") || null,
    to: params.get("to") || null,
    cursor: params.get("cursor") || null,
  };
  const invalid = validateFilters(filters);
  if (invalid) return opsJson({ error: invalid }, { status: 400 });
  try {
    const [page, staff] = await Promise.all([
      staffAuditPage(filters),
      filters.cursor ? Promise.resolve(null) : staffMembers(),
    ]);
    return opsJson({
      ...page,
      ...(staff ? { staff, actions: knownActions() } : {}),
    });
  } catch (error) {
    reportError("[ops] reading the staff audit log failed", error);
    return opsJson({ error: "The audit log could not be loaded." }, { status: 500 });
  }
}
