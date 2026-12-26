import { reportError } from "@/lib/observability";
import { openBillingExceptionCount } from "@/lib/ops/billing-exceptions";
import { healthReport } from "@/lib/ops/health";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { openReportCount } from "@/lib/tunnels/reports";

/**
 * The overview's "needs attention" strip: open billing exceptions, open
 * endpoint reports and what system health flags. Each part is null when it
 * could not be read, so one failure never hides the others.
 */
export async function GET(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const [billing, reports, health] = await Promise.allSettled([
    openBillingExceptionCount(),
    openReportCount("endpoint"),
    healthReport(),
  ]);
  if (billing.status === "rejected")
    reportError("[ops] billing exception count failed", billing.reason);
  if (reports.status === "rejected") reportError("[ops] open report count failed", reports.reason);
  if (health.status === "rejected")
    reportError("[ops] reading system health failed", health.reason);
  return opsJson({
    billing: billing.status === "fulfilled" ? billing.value : null,
    reports: reports.status === "fulfilled" ? reports.value : null,
    health:
      health.status === "fulfilled"
        ? {
            bad: health.value.counts.bad,
            warn: health.value.counts.warn,
            flagged: [
              ...health.value.queues
                .filter((q) => q.level !== "ok")
                .map((q) => ({ label: q.label, level: q.level })),
              ...health.value.cron
                .filter((j) => j.level !== "ok")
                .map((j) => ({ label: `pg_cron ${j.name}`, level: j.level })),
            ],
          }
        : null,
  });
}
