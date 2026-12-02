import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { startReportReview, startViewSession, ViewError } from "@/lib/ops/view";
import { isUuid } from "@/lib/uuid";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { ticketRowByNumber } from "@/lib/support/tickets";
import { parseJsonBodyWith } from "@/lib/request-validation";
import { z } from "zod";

const viewBody = z.object({
  ticketNumber: z.unknown().optional(),
  reportId: z.unknown().optional(),
  /** Opens the review of a report of child sexual abuse anyway. */
  confirm: z.unknown().optional(),
});

/**
 * Opens a 30-minute read-only view of the account behind a ticket with
 * access, or (with `reportId`) behind a report of abuse about one of its
 * endpoints, which needs no consent and is logged for staff only.
 */
export async function POST(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const parsed = await parseJsonBodyWith(request, viewBody, {
    message: "Invalid JSON.",
    respond: opsJson,
  });
  if ("error" in parsed) return parsed.error;
  const body = parsed.data;
  if (body.reportId !== undefined) {
    const reportId = typeof body.reportId === "string" ? body.reportId : "";
    if (!isUuid(reportId)) return opsJson({ error: "Name the report." }, { status: 400 });
    try {
      const session = await startReportReview(auth.userId, reportId, body.confirm === true);
      await auditUserAction(request, auth.userId, {
        action: "ops.review_started",
        status: 201,
        targetId: session.id,
        targetUserId: session.userId,
        metadata: { reportId, ...(body.confirm === true ? { confirmed: true } : {}) },
      });
      return opsJson(session, { status: 201 });
    } catch (error) {
      if (error instanceof ViewError)
        return opsJson({ error: error.message }, { status: error.status });
      reportError("[ops] starting a review failed", error);
      return opsJson({ error: "The review could not be opened." }, { status: 500 });
    }
  }
  const number = typeof body.ticketNumber === "number" ? body.ticketNumber : NaN;
  if (!Number.isInteger(number)) return opsJson({ error: "Name the ticket." }, { status: 400 });
  try {
    const ticket = await ticketRowByNumber(number);
    if (!ticket) return opsJson({ error: "No such ticket." }, { status: 404 });
    const session = await startViewSession(auth.userId, ticket.id);
    await auditUserAction(request, auth.userId, {
      action: "ops.view_started",
      status: 201,
      targetId: session.id,
      targetUserId: session.userId,
      metadata: { ticket: number },
    });
    return opsJson(session, { status: 201 });
  } catch (error) {
    if (error instanceof ViewError)
      return opsJson({ error: error.message }, { status: error.status });
    reportError("[ops] starting a view failed", error);
    return opsJson({ error: "The view could not be opened." }, { status: 500 });
  }
}
