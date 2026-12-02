import { endpointReportRow, evidenceDetail } from "@/lib/abuse/reports";
import { reportError } from "@/lib/observability";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { isUuid } from "@/lib/uuid";

type Params = { params: Promise<{ id: string; evidenceId: string }> };

/**
 * One kept request in full. Each read is logged for staff. Evidence of a
 * report of child sexual abuse is read only with `?confirm=1`.
 */
export async function GET(request: Request, { params }: Params) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id, evidenceId } = await params;
  if (!isUuid(id) || !isUuid(evidenceId)) return opsJson({ error: "Not found" }, { status: 404 });
  try {
    const report = await endpointReportRow(id);
    if (!report) return opsJson({ error: "Not found" }, { status: 404 });
    if (report.kind === "csam" && new URL(request.url).searchParams.get("confirm") !== "1")
      return opsJson(
        { error: "This is evidence of child sexual abuse. Confirm that you must read it." },
        { status: 409 }
      );
    const evidence = await evidenceDetail(report, auth.userId, evidenceId);
    return evidence ? opsJson({ evidence }) : opsJson({ error: "Not found" }, { status: 404 });
  } catch (error) {
    reportError("[ops] reading evidence failed", error);
    return opsJson({ error: "The evidence could not be loaded." }, { status: 500 });
  }
}
