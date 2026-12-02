import { endpointReportsForOps, recordEmailReport } from "@/lib/abuse/reports";
import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { opsBody } from "@/lib/tunnels/ops-request";
import { isReportKind } from "@/lib/tunnels/report-kinds";

/*
 * Reports about capture endpoints (migration 00114), apart from the preview
 * reports under Sharing. They work whether or not sharing is configured.
 */

/** Open reports, or the latest resolved ones. */
export async function GET(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const view = new URL(request.url).searchParams.get("view") === "resolved" ? "resolved" : "open";
  try {
    return opsJson({ reports: await endpointReportsForOps(view) });
  } catch (error) {
    reportError("[ops] listing endpoint reports failed", error);
    return opsJson({ error: "Reports could not be loaded." }, { status: 500 });
  }
}

const PROBLEMS = {
  not_ours: "That is not an address webhooks.cc serves.",
  unknown_endpoint: "No endpoint has that address now.",
  preview: "That is a preview: it is reported under Sharing.",
} as const;

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/**
 * Records a report that arrived by email: `address` (the endpoint's URL or
 * an address it receives mail at), `kind`, `details` and, when the reporter
 * gave them, `reporterName` and `reporterEmail` (they then hear the
 * decision).
 */
export async function POST(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const body = await opsBody(request);
  if (body instanceof Response) return body;
  const address = text(body.address, 2000);
  if (!address) return opsJson({ error: "Paste the reported address." }, { status: 400 });
  const kind = typeof body.kind === "string" && isReportKind(body.kind) ? body.kind : null;
  if (!kind) return opsJson({ error: "Pick what it was reported for." }, { status: 400 });
  const details = text(body.details, 4000);
  if (!details || details.length < 10)
    return opsJson({ error: "Say what the email reported, in a sentence." }, { status: 400 });
  const reporterEmail = text(body.reporterEmail, 320);
  if (reporterEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(reporterEmail))
    return opsJson({ error: "The reporter's email does not look right." }, { status: 400 });
  try {
    const report = await recordEmailReport({
      address,
      kind,
      details,
      reporterName: text(body.reporterName, 200),
      reporterEmail,
    });
    if ("problem" in report) return opsJson({ error: PROBLEMS[report.problem] }, { status: 400 });
    await auditUserAction(request, auth.userId, {
      action: "ops.report_recorded",
      status: 200,
      targetId: report.id,
      targetUserId: report.user_id,
      metadata: { target: "endpoint" },
    });
    return opsJson({ ok: true, id: report.id });
  } catch (error) {
    reportError("[ops] recording an endpoint report failed", error);
    return opsJson({ error: "The report could not be saved." }, { status: 500 });
  }
}
