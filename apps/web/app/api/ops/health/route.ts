import { reportError } from "@/lib/observability";
import { healthReport } from "@/lib/ops/health";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";

/** Queues, failed deliveries, pg_cron jobs and status checks, at most 30 seconds old. */
export async function GET(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  try {
    return opsJson(await healthReport());
  } catch (error) {
    reportError("[ops] reading system health failed", error);
    return opsJson({ error: "System health could not be read." }, { status: 500 });
  }
}
