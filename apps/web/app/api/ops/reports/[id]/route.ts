import {
  AbuseActionError,
  EndpointDeleteError,
  deleteEndpointForAbuse,
  endpointBeingDeleted,
  setAccountSuspended,
  setEndpointTurnedOff,
  turnOffForReport,
} from "@/lib/abuse/actions";
import {
  heldForChildAbuse,
  heldForChildAbuseAfter,
  sendEndpointStatement,
  type EndpointAction,
} from "@/lib/abuse/notices";
import {
  endpointReportForOps,
  endpointReportRow,
  EVIDENCE_BATCH,
  keepEndpointEvidence,
  keepEvidence,
  leftUp as resolvedWithoutAction,
  setEvidenceHold,
} from "@/lib/abuse/reports";
import { auditUserAction } from "@/lib/audit";
import { logReportAction, markEmailed } from "@/lib/moderation/accounts";
import { reportError } from "@/lib/observability";
import { reviewAllowed } from "@/lib/ops/view";
import { createAdminClient } from "@/lib/supabase/admin";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { opsBody } from "@/lib/tunnels/ops-request";
import { tellDecision, type ReportRow } from "@/lib/tunnels/reports";
import { isUuid } from "@/lib/uuid";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  try {
    const report = await endpointReportForOps(id);
    return report ? opsJson({ report }) : opsJson({ error: "Not found" }, { status: 404 });
  } catch (error) {
    reportError("[ops] reading an endpoint report failed", error);
    return opsJson({ error: "The report could not be loaded." }, { status: 500 });
  }
}

/** The facts a statement rests on, as staff wrote them: 20 to 2,000 characters. */
function factsOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length >= 20 && trimmed.length <= 2000 ? trimmed : null;
}

async function endpointName(endpointId: string): Promise<string | null> {
  const { data, error } = await createAdminClient()
    .from("endpoints")
    .select("name")
    .eq("id", endpointId)
    .maybeSingle();
  if (error) throw error;
  return data?.name ?? null;
}

/** " The owner was told why." when the statement went, else why it did not. */
function toldOwner(report: ReportRow, told: boolean, childAbuseHeld = false): string {
  if (told) return " The owner was sent a statement of reasons.";
  if (report.kind === "csam")
    return " The owner was not told: the police decide when they may know.";
  if (childAbuseHeld)
    return " The owner was not told: the account or the endpoint is restricted for child sexual abuse, which the person is never told of.";
  return " No statement went to the owner (no address, or the send failed); write to them yourself.";
}

/**
 * What staff do about a report of an endpoint. Each action is audited.
 * - `turn_off`, `delete_endpoint`, `suspend` (with `confirm: true` and
 *   `facts`, the reasons in staff's own words, never quoting what was
 *   captured): act on an open report and send the owner a statement of
 *   reasons (not for child sexual abuse).
 * - `turn_on`, `lift_suspension` (with `confirm: true`): undo, for example
 *   after the owner contested the decision.
 * - `resolve` with `outcome` ("removed" or "kept") and a `note`: closes the
 *   report and tells a reporter who left an email.
 * - `keep_evidence` with `requestIds`: copies captured requests of the
 *   reported account into the report's evidence.
 * - `keep_endpoint_evidence` (with `confirm: true`): copies the endpoint's
 *   latest requests without anyone reading them.
 * - `hold_evidence` with `hold`: keeps the evidence past its year for the
 *   police or a court, or releases it.
 */
export async function POST(request: Request, { params }: Params) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  const body = await opsBody(request);
  if (body instanceof Response) return body;
  const action = typeof body.action === "string" ? body.action : "";

  try {
    const report = await endpointReportRow(id);
    if (!report) return opsJson({ error: "Not found" }, { status: 404 });
    // The action is done by now: a failed reread leaves the page to load it
    // again rather than calling a done action failed.
    const answer = async (message: string) => {
      let detail: Awaited<ReturnType<typeof endpointReportForOps>> = null;
      try {
        detail = await endpointReportForOps(id);
      } catch (error) {
        reportError("[ops] rereading a report failed", error);
      }
      return opsJson({ ok: true, message, report: detail });
    };
    // Resolved without action: its evidence went with the decision.
    const leftUp = resolvedWithoutAction(report);

    if (action === "turn_off" || action === "delete_endpoint" || action === "suspend") {
      if (body.confirm !== true) return opsJson({ error: "Confirm the action." }, { status: 400 });
      if (report.status !== "open")
        return opsJson(
          { error: "The report is resolved. Open a new one to act again." },
          { status: 409 }
        );
      const facts = factsOf(body.facts);
      if (!facts)
        return opsJson(
          { error: "Write the facts the decision rests on (20 to 2,000 characters)." },
          { status: 400 }
        );

      // Read before acting, while a deleted endpoint's reports still name it.
      let childAbuseHeld =
        report.kind !== "csam" && report.user_id
          ? await heldForChildAbuse(report.endpoint_id, report.user_id)
          : false;
      let done: EndpointAction;
      let message: string;
      let name: string | null = null;
      // The history row, marked emailed once the statement went.
      let logId: number | null = null;
      if (action === "suspend") {
        if (!report.user_id)
          return opsJson({ error: "No account is behind this endpoint." }, { status: 400 });
        if (report.endpoint_id) name = await endpointName(report.endpoint_id);
        // Logged in the suspension's own transaction, so the log's order is
        // the order of the changes.
        const result = await setAccountSuspended(report.user_id, true, {
          id: report.id,
          staffId: auth.userId,
          reason: facts,
        });
        done = "suspended";
        message =
          `Account suspended. ${result.endpoints} ${result.endpoints === 1 ? "endpoint" : "endpoints"} turned off` +
          (result.sharesStopped ? `, ${result.sharesStopped} live shares stopped.` : ".") +
          result.warnings.map((warning) => ` ${warning}`).join("");
        logId = result.logId ?? null;
        await auditUserAction(request, auth.userId, {
          action: "ops.account_suspended",
          status: 200,
          targetUserId: report.user_id,
          metadata: {
            reportId: report.id,
            endpoints: result.endpoints,
            incomplete: result.warnings.length > 0,
          },
        });
      } else {
        if (!report.endpoint_id)
          return opsJson({ error: "The endpoint is gone already." }, { status: 409 });
        name = await endpointName(report.endpoint_id);
        if (action === "turn_off") {
          const off = await turnOffForReport(report.id, { staffId: auth.userId, reason: facts });
          if (!off.changed)
            return opsJson({ error: "The endpoint is off already." }, { status: 409 });
          done = "turned_off";
          message = "Endpoint turned off.";
          logId = off.logId;
          await auditUserAction(request, auth.userId, {
            action: "ops.endpoint_turned_off",
            status: 200,
            targetId: report.endpoint_id,
            targetUserId: report.user_id,
            metadata: { reportId: report.id },
          });
        } else {
          const endpointId = report.endpoint_id;
          let deleted: boolean;
          try {
            deleted = await deleteEndpointForAbuse(endpointId, report.id);
          } catch (error) {
            if (!(error instanceof EndpointDeleteError)) throw error;
            reportError("[ops] deleting a reported endpoint failed", error.cause);
            // The failed delete is recorded, with whether its captures went.
            await auditUserAction(request, auth.userId, {
              action: "ops.endpoint_deleted",
              status: 502,
              targetId: endpointId,
              targetUserId: report.user_id,
              metadata: {
                reportId: report.id,
                slug: report.slug,
                requestsDeleted: error.requestsDeleted,
              },
            });
            // It stays off: record that too; the statement goes with the delete.
            if (error.turnedOff) {
              await auditUserAction(request, auth.userId, {
                action: "ops.endpoint_turned_off",
                status: 200,
                targetId: endpointId,
                targetUserId: report.user_id,
                metadata: { reportId: report.id, deleteFailed: true },
              });
            }
            return opsJson(
              {
                error:
                  "Deleting failed partway. The endpoint is off and captures nothing; delete it again. The owner was not told yet.",
              },
              { status: 502 }
            );
          }
          if (!deleted) return opsJson({ error: "The endpoint is gone already." }, { status: 409 });
          done = "deleted";
          message = "Endpoint deleted.";
          logId = await logReportAction({
            userId: report.user_id,
            slug: report.slug,
            action: "delete_endpoint",
            category: report.kind,
            reason: facts,
            reportId: report.id,
            staffId: auth.userId,
          });
          await auditUserAction(request, auth.userId, {
            action: "ops.endpoint_deleted",
            status: 200,
            targetId: endpointId,
            targetUserId: report.user_id,
            metadata: { reportId: report.id, slug: report.slug },
          });
        }
      }
      // Again just before sending, since another staff member may act meanwhile.
      if (!childAbuseHeld && report.kind !== "csam" && report.user_id)
        childAbuseHeld = await heldForChildAbuseAfter(null, report.user_id);
      const told = !childAbuseHeld && (await sendEndpointStatement(report, done, facts, name));
      if (told && logId !== null) await markEmailed(logId);
      return answer(message + toldOwner(report, told, childAbuseHeld));
    }

    if (action === "turn_on") {
      if (body.confirm !== true) return opsJson({ error: "Confirm the action." }, { status: 400 });
      if (!report.endpoint_id) return opsJson({ error: "The endpoint is gone." }, { status: 409 });
      if (!(await setEndpointTurnedOff(report.endpoint_id, false, "abuse"))) {
        // Only a report's takedown is undone here (migration 00116).
        const [{ data: off }, deleting] = await Promise.all([
          createAdminClient()
            .from("endpoints")
            .select("disabled_reason")
            .eq("id", report.endpoint_id)
            .maybeSingle(),
          endpointBeingDeleted(report.endpoint_id).catch(() => false),
        ]);
        return opsJson(
          {
            error: deleting
              ? "It is being deleted right now, so it stays off. Reload in a minute."
              : off?.disabled_reason === "staff"
                ? "Staff turned it off on the endpoint's page, not from a report. Turn it back on there."
                : "It was not turned off after a report. If the account is suspended, lift that instead.",
          },
          { status: 409 }
        );
      }
      const { data: now, error: nowError } = await createAdminClient()
        .from("endpoints")
        .select("disabled_reason")
        .eq("id", report.endpoint_id)
        .maybeSingle();
      // It is on (or held by a suspension) already: a failed reread must not
      // keep that from the audit.
      if (nowError) reportError("[ops] rereading a turned-on endpoint failed", nowError);
      const held = nowError ? null : now?.disabled_reason === "suspended";
      // A delete that failed partway no longer stands once its endpoint is on.
      const { error: clearError } = await createAdminClient()
        .from("abuse_reports")
        .update({ endpoint_deleted_at: null })
        .eq("id", report.id);
      if (clearError) reportError("[ops] clearing a failed delete failed", clearError);
      await logReportAction({
        userId: report.user_id,
        endpointId: report.endpoint_id,
        slug: report.slug,
        action: "turn_on",
        category: null,
        reason: "Turned back on from the report.",
        reportId: report.id,
        staffId: auth.userId,
      });
      await auditUserAction(request, auth.userId, {
        action: "ops.endpoint_turned_on",
        status: 200,
        targetId: report.endpoint_id,
        targetUserId: report.user_id,
        metadata: { reportId: report.id, heldBySuspension: held },
      });
      return answer(
        held === null
          ? "The report no longer keeps the endpoint off. Reload to see whether a suspension still does."
          : held
            ? "The report no longer keeps the endpoint off, but the account is suspended, so it stays off until the suspension is lifted."
            : "Endpoint turned back on. Tell the owner in your reply."
      );
    }

    if (action === "lift_suspension") {
      if (body.confirm !== true) return opsJson({ error: "Confirm the action." }, { status: 400 });
      if (!report.user_id) return opsJson({ error: "No account is behind it." }, { status: 400 });
      // A ban (migration 00116) is lifted only from the account's page, where
      // the dialog says the address may sign up again and the log says unban:
      // the lift is refused while one stands, checked in the database under
      // the account's lock, and logged in the same transaction.
      const result = await setAccountSuspended(report.user_id, false, {
        id: report.id,
        staffId: auth.userId,
      });
      await auditUserAction(request, auth.userId, {
        action: "ops.account_suspension_lifted",
        status: 200,
        targetUserId: report.user_id,
        metadata: {
          reportId: report.id,
          endpoints: result.endpoints,
          incomplete: result.warnings.length > 0,
        },
      });
      return answer(
        `Suspension lifted; ${result.endpoints} ${result.endpoints === 1 ? "endpoint" : "endpoints"} back on. ` +
          "Endpoints turned off after a report stay off. Tell the owner in your reply." +
          result.warnings.map((warning) => ` ${warning}`).join("")
      );
    }

    if (action === "resolve") {
      const outcome = body.outcome === "removed" || body.outcome === "kept" ? body.outcome : null;
      if (!outcome)
        return opsJson({ error: "Say whether anything was taken down." }, { status: 400 });
      const note = typeof body.note === "string" ? body.note.trim() : "";
      if (note.length < 3 || note.length > 180)
        return opsJson({ error: "Say what you did, in a few words." }, { status: 400 });
      const { data: state, error: resolveError } = await createAdminClient().rpc(
        "ops_resolve_endpoint_report",
        { p_report_id: id, p_staff_id: auth.userId, p_outcome: outcome, p_note: note }
      );
      if (resolveError) throw resolveError;
      if (state === "action_stands")
        return opsJson(
          {
            error:
              "What you did about this report still stands: resolve it as taken down, or undo it first.",
          },
          { status: 409 }
        );
      const resolved = state === "ok" ? await endpointReportRow(id) : null;
      if (!resolved) return opsJson({ error: "It was resolved already." }, { status: 409 });
      await tellDecision(resolved);
      await auditUserAction(request, auth.userId, {
        action: "ops.report_resolved",
        status: 200,
        targetId: id,
        targetUserId: resolved.user_id,
        metadata: { outcome, target: "endpoint" },
      });
      return answer(resolved.reporter_email ? "Resolved. The reporter was told." : "Resolved.");
    }

    if (action === "keep_evidence") {
      const ids = Array.isArray(body.requestIds) ? body.requestIds : [];
      if (
        ids.length === 0 ||
        ids.length > EVIDENCE_BATCH ||
        !ids.every((value): value is string => typeof value === "string" && isUuid(value))
      )
        return opsJson({ error: `Name 1 to ${EVIDENCE_BATCH} requests to keep.` }, { status: 400 });
      if (!reviewAllowed(report))
        return opsJson(
          { error: "Evidence is kept while the report is open or recently decided." },
          { status: 409 }
        );
      if (leftUp)
        return opsJson(
          { error: "The report was resolved without action, so nothing is kept for it." },
          { status: 409 }
        );
      const kept = await keepEvidence(report, auth.userId, ids);
      await auditUserAction(request, auth.userId, {
        action: "ops.evidence_kept",
        status: 200,
        targetId: report.id,
        targetUserId: report.user_id,
        metadata: { count: kept },
      });
      return answer(
        kept === 0
          ? "Nothing new was kept: those requests are kept already, or not the account's."
          : `Kept ${kept} ${kept === 1 ? "request" : "requests"} as evidence.`
      );
    }

    if (action === "keep_endpoint_evidence") {
      if (body.confirm !== true) return opsJson({ error: "Confirm the action." }, { status: 400 });
      if (!report.endpoint_id) return opsJson({ error: "The endpoint is gone." }, { status: 409 });
      if (!reviewAllowed(report))
        return opsJson(
          { error: "Evidence is kept while the report is open or recently decided." },
          { status: 409 }
        );
      if (leftUp)
        return opsJson(
          { error: "The report was resolved without action, so nothing is kept for it." },
          { status: 409 }
        );
      const kept = await keepEndpointEvidence(report, auth.userId);
      await auditUserAction(request, auth.userId, {
        action: "ops.evidence_kept",
        status: 200,
        targetId: report.id,
        targetUserId: report.user_id,
        metadata: { count: kept, unread: true },
      });
      return answer(
        kept === 0
          ? "Nothing new was kept: the endpoint has no requests, or they are kept already."
          : `Kept the latest ${kept} ${kept === 1 ? "request" : "requests"} as evidence, unread.`
      );
    }

    if (action === "hold_evidence") {
      if (typeof body.hold !== "boolean")
        return opsJson({ error: "Say whether to hold the evidence." }, { status: 400 });
      const goes = !body.hold && resolvedWithoutAction(report);
      const changed = await setEvidenceHold(report, auth.userId, body.hold);
      await auditUserAction(request, auth.userId, {
        action: "ops.evidence_hold_changed",
        status: 200,
        targetId: report.id,
        targetUserId: report.user_id,
        metadata: { hold: body.hold, count: changed },
      });
      return answer(
        body.hold
          ? "The evidence is held until you release it."
          : goes
            ? "The hold is released and the evidence deleted: the report was resolved without action."
            : "The hold is released. Evidence past its year is deleted overnight."
      );
    }

    return opsJson({ error: "Unknown action." }, { status: 400 });
  } catch (error) {
    if (error instanceof AbuseActionError)
      return opsJson({ error: error.message }, { status: error.status });
    reportError("[ops] acting on an endpoint report failed", error);
    return opsJson({ error: "The action could not be completed." }, { status: 500 });
  }
}
