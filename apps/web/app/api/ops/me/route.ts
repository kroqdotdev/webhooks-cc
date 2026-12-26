import { staffSession, opsJson } from "@/lib/staff";
import { waitingCount } from "@/lib/ops/tickets";
import { tunnelConfig } from "@/lib/tunnels/config";
import { openReportCount } from "@/lib/tunnels/reports";
import { openBillingExceptionCount } from "@/lib/ops/billing-exceptions";

/**
 * Whether the signed-in person is staff, for the account menu and the ops
 * shell. Anyone else gets the same 404 as every other ops route.
 */
export async function GET(request: Request) {
  const session = await staffSession(request);
  if (!session) return opsJson({ error: "Not found" }, { status: 404 });
  // Null for a count that could not be read.
  const count = (open: () => Promise<number>) => (session.aal2 ? open().catch(() => null) : null);
  const [waiting, reports, endpointReports, billing] = await Promise.all([
    count(waitingCount),
    // Open reports of shared previews, when sharing is configured here.
    tunnelConfig() ? count(openReportCount) : null,
    // Open reports of endpoints (migration 00114), whether or not sharing is.
    count(() => openReportCount("endpoint")),
    // Open billing exceptions (migration 00118), cached for 30 seconds.
    count(openBillingExceptionCount),
  ]);
  return opsJson({
    staff: true,
    aal2: session.aal2,
    waiting,
    reports,
    endpointReports,
    billing,
  });
}
