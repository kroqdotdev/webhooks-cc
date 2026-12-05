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
  let waiting: number | null = null;
  // Open reports of shared previews, when sharing is configured here.
  let reports: number | null = null;
  // Open reports of endpoints (migration 00114), whether or not sharing is.
  let endpointReports: number | null = null;
  // Open billing exceptions (migration 00118), cached for 30 seconds.
  let billing: number | null = null;
  if (session.aal2) {
    try {
      waiting = await waitingCount();
    } catch {
      waiting = null;
    }
    try {
      endpointReports = await openReportCount("endpoint");
    } catch {
      endpointReports = null;
    }
    try {
      billing = await openBillingExceptionCount();
    } catch {
      billing = null;
    }
    if (tunnelConfig()) {
      try {
        reports = await openReportCount();
      } catch {
        reports = null;
      }
    }
  }
  return opsJson({
    staff: true,
    aal2: session.aal2,
    hasFactor: session.hasFactor,
    waiting,
    reports,
    endpointReports,
    billing,
  });
}
