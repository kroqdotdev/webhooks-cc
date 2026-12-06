import {
  AbuseActionError,
  EndpointDeleteError,
  beginEndpointDelete,
  endpointBeingDeleted,
  failEndpointDelete,
  finishEndpointDelete,
} from "@/lib/abuse/actions";
import { heldForChildAbuse, heldForChildAbuseAfter, sendStatement } from "@/lib/abuse/notices";
import { endpointReportRow, keepEndpointEvidence } from "@/lib/abuse/reports";
import { publicEnv } from "@/lib/env";
import { reportError } from "@/lib/observability";
import { createAdminClient } from "@/lib/supabase/admin";
import { createReport } from "@/lib/tunnels/reports";
import { isReportKind } from "@/lib/tunnels/report-kinds";
import { statementAllowed, type ModerationCategory } from "./categories";
import { LOG_COLUMNS, markEmailed, staffEmails, toEntry, type ModerationEntry } from "./accounts";

/*
 * Staff act on one endpoint from the operations center, with or without an
 * account behind it (guest and agent sandbox endpoints have none), and
 * without a report (migration 00116). Turning off and on go through
 * ops_moderate_endpoint() with its log row; deleting is the report's delete
 * (lib/abuse/actions.ts): off and marked as being deleted first, so nothing
 * is captured or turned back on while the rest happens. Keeping the latest
 * requests as evidence, once it is off, opens a report recorded by staff for
 * that evidence and resolves it as taken down, so the evidence follows the
 * reports' rules: readable from the report, held or released there, deleted
 * a year after the decision. A try that failed partway leaves its report on
 * the delete, and the next try keeps the evidence under it.
 */

export interface EndpointModeration {
  id: string;
  slug: string;
  name: string | null;
  url: string;
  owner: { id: string; email: string; suspendedAt: string | null } | null;
  /** An agent sandbox endpoint (no account until claimed). */
  sandbox: boolean;
  createdAt: string;
  expiresAt: string | null;
  requestCount: number;
  /** Captures in the last 7 days; null when the count could not be read. */
  captured7d: number | null;
  lastEmailAt: string | null;
  disabledAt: string | null;
  disabledReason: "abuse" | "staff" | "suspended" | null;
  /**
   * The newest log row that turned it off for the reason it is off now (a
   * report's takedown is logged with its report, staff's without); null
   * while it is off only for its account's suspension.
   */
  current: ModerationEntry | null;
  /**
   * The report whose takedown keeps it off (reason "abuse"): the one its log
   * row names, or, for a takedown from before the log (00116), the newest
   * report that acted on it.
   */
  takedownReportId: string | null;
  /**
   * Whether statements to its owner are held back for child sexual abuse
   * (ops_child_abuse_hold()), so the dialogs do not offer one; false without
   * an owner, null when it could not be read (the server still decides).
   */
  childAbuseHold: boolean | null;
  history: ModerationEntry[];
  reports: { id: string; kind: string; status: string; createdAt: string }[];
}

export function captureUrl(slug: string): string {
  return `${publicEnv().NEXT_PUBLIC_WEBHOOK_URL}/w/${slug}`;
}

/** An endpoint for staff, by its slug. Never its captured contents. */
export async function endpointModeration(slug: string): Promise<EndpointModeration | null> {
  const admin = createAdminClient();
  const { data: endpoint, error } = await admin
    .from("endpoints")
    .select(
      "id, slug, name, user_id, agent_registration_id, created_at, expires_at, request_count, last_email_at, disabled_at, disabled_reason, disabled_log_id"
    )
    .eq("slug", slug)
    .maybeSingle();
  if (error) throw error;
  if (!endpoint) return null;
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
  const [owner, log, stats, reports, hold] = await Promise.all([
    endpoint.user_id
      ? admin
          .from("users")
          .select("id, email, suspended_at")
          .eq("id", endpoint.user_id)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    admin
      .from("moderation_actions")
      .select(LOG_COLUMNS)
      .eq("endpoint_id", endpoint.id)
      // In the order the endpoint changed: ids are drawn under its lock,
      // while created_at is each transaction's start (migration 00121).
      .order("id", { ascending: false })
      .limit(30),
    admin
      .from("endpoint_daily_stats")
      .select("captured")
      .eq("endpoint_id", endpoint.id)
      .gte("day", since),
    admin
      .from("abuse_reports")
      .select("id, kind, status, created_at, acted_at")
      .eq("endpoint_id", endpoint.id)
      .order("created_at", { ascending: false })
      .limit(20),
    endpoint.user_id
      ? admin.rpc("ops_child_abuse_hold", {
          p_user_id: endpoint.user_id,
          p_endpoint_id: endpoint.id,
        })
      : Promise.resolve({ data: false, error: null }),
  ]);
  if (owner.error) throw owner.error;
  if (log.error) throw log.error;
  if (reports.error) throw reports.error;
  // Shown as unknown, never as a measured zero.
  if (stats.error) reportError("[moderation] reading an endpoint's captures failed", stats.error);
  if (hold.error)
    reportError("[moderation] reading the child sexual abuse hold failed", hold.error);
  const rows = log.data ?? [];
  const staff = await staffEmails(rows.map((row) => row.staff_id));
  const history = rows.map((row) => toEntry(row, staff));
  // The takedown in force, which the endpoint names (migration 00121): an
  // older one, undone since, is not this one, and none is named while a
  // delete that turned it off has written no row yet.
  const current =
    endpoint.disabled_reason === "abuse" || endpoint.disabled_reason === "staff"
      ? (history.find(
          (entry) =>
            entry.id === endpoint.disabled_log_id &&
            entry.action === "turn_off" &&
            (endpoint.disabled_reason === "abuse") === (entry.reportId !== null)
        ) ?? null)
      : null;
  return {
    id: endpoint.id,
    slug: endpoint.slug,
    name: endpoint.name,
    url: captureUrl(endpoint.slug),
    owner: owner.data
      ? { id: owner.data.id, email: owner.data.email, suspendedAt: owner.data.suspended_at }
      : null,
    sandbox: !endpoint.user_id && !!endpoint.agent_registration_id,
    createdAt: endpoint.created_at,
    expiresAt: endpoint.expires_at,
    requestCount: endpoint.request_count,
    captured7d: stats.error ? null : (stats.data ?? []).reduce((sum, row) => sum + row.captured, 0),
    lastEmailAt: endpoint.last_email_at,
    disabledAt: endpoint.disabled_at,
    disabledReason: endpoint.disabled_reason,
    current,
    takedownReportId:
      endpoint.disabled_reason === "abuse"
        ? (current?.reportId ??
          (reports.data ?? []).find((report) => report.acted_at !== null)?.id ??
          null)
        : null,
    childAbuseHold: hold.error ? null : hold.data === true,
    history,
    reports: (reports.data ?? []).map((report) => ({
      id: report.id,
      kind: report.kind,
      status: report.status,
      createdAt: report.created_at,
    })),
  };
}

export interface EndpointActionInput {
  slug: string;
  action: "turn_off" | "turn_on" | "delete";
  category: ModerationCategory;
  reason: string;
  staffId: string;
  /** Whether the owner gets a statement of reasons (turning off and deleting). */
  email: boolean;
  /** Deleting: keep the latest requests as evidence first. */
  keepEvidence?: boolean;
}

export interface EndpointActionResult {
  message: string;
  /** The endpoint acted on and its owner (null: none), for the audit. */
  endpointId: string;
  ownerId: string | null;
  emailed: boolean;
  /**
   * The owner was not emailed though staff asked: the account or the
   * endpoint is held for child sexual abuse, which the person is never told of.
   */
  withheld: boolean;
  /** The report opened for kept evidence. */
  reportId: string | null;
  evidenceKept: number;
  warnings: string[];
}

/** Where an endpoint delete failed partway, for the route to record. */
export class StaffEndpointDeleteError extends Error {
  constructor(
    readonly cause: unknown,
    readonly endpointId: string,
    readonly userId: string | null,
    readonly requestsDeleted: boolean,
    readonly reportId: string | null,
    /** Whether this attempt turned it off (staff's takedown, undone from its page). */
    readonly turnedOff: boolean
  ) {
    super("Deleting the endpoint failed partway.");
    this.name = "StaffEndpointDeleteError";
  }
}

export async function moderateEndpoint(input: EndpointActionInput): Promise<EndpointActionResult> {
  const admin = createAdminClient();
  const { data: endpoint, error } = await admin
    .from("endpoints")
    .select("id, slug, name, user_id, disabled_reason")
    .eq("slug", input.slug)
    .maybeSingle();
  if (error) throw error;
  if (!endpoint) throw new AbuseActionError("No endpoint has that slug (deleted already?).", 404);
  const warnings: string[] = [];
  // No statement about an endpoint when it or its account is restricted or
  // reported for child sexual abuse, whatever category staff pick: the
  // person is never told of that restriction, nor of what follows from it.
  // Read before acting (a deleted endpoint's rows no longer name it) and
  // again just before sending.
  let withheld =
    input.email &&
    !!endpoint.user_id &&
    input.action !== "turn_on" &&
    (await heldForChildAbuse(endpoint.id, endpoint.user_id!));
  const mayEmail =
    input.email &&
    !!endpoint.user_id &&
    input.action !== "turn_on" &&
    !withheld &&
    statementAllowed(input.category);
  const stillMayEmail = async () => {
    if (!mayEmail) return false;
    if (await heldForChildAbuseAfter(null, endpoint.user_id!)) withheld = true;
    return !withheld;
  };

  if (input.action === "turn_off" || input.action === "turn_on") {
    const off = input.action === "turn_off";
    const { data: logId, error: rpcError } = await admin.rpc("ops_moderate_endpoint", {
      p_endpoint_id: endpoint.id,
      p_off: off,
      // Turning back on breaks no rule; the log keeps no category for it.
      p_category: off ? input.category : null,
      p_reason: input.reason,
      p_staff_id: input.staffId,
    });
    if (rpcError) throw rpcError;
    if (!logId) {
      // Read again: the reason may have changed since the row above.
      const [{ data: now }, deleting] = await Promise.all([
        admin.from("endpoints").select("disabled_reason").eq("id", endpoint.id).maybeSingle(),
        endpointBeingDeleted(endpoint.id).catch(() => false),
      ]);
      if (!now) throw new AbuseActionError("The endpoint is gone (deleted meanwhile?).", 409);
      const reason = now.disabled_reason;
      throw new AbuseActionError(
        !off && deleting
          ? "It is being deleted right now, so it stays off. Reload in a minute."
          : off
            ? reason === "abuse"
              ? "It is off already, after a report."
              : "The endpoint is off already."
            : reason === "abuse"
              ? "It was turned off after a report: turn it back on from that report."
              : reason === "suspended"
                ? "It is off because its account is suspended: lift the suspension instead."
                : "The endpoint is not turned off.",
        409
      );
    }
    let message = off ? "Endpoint turned off." : "Endpoint turned back on.";
    if (!off) {
      // Evidence a delete that failed kept stays under its report, which
      // nothing else resolves now that the endpoint is back on.
      const { data: stopped } = await admin
        .from("endpoint_deletions")
        .select("evidence_report_id")
        .eq("endpoint_id", endpoint.id)
        .not("evidence_report_id", "is", null)
        .maybeSingle();
      const evidence = stopped?.evidence_report_id
        ? await endpointReportRow(stopped.evidence_report_id).catch(() => null)
        : null;
      if (evidence?.status === "open") {
        warnings.push(
          "The evidence the failed delete kept is still under its report: resolve that report under Reports."
        );
      }
      const { data: now } = await admin
        .from("endpoints")
        .select("disabled_reason")
        .eq("id", endpoint.id)
        .maybeSingle();
      if (now?.disabled_reason === "suspended") {
        message =
          "Staff no longer keep the endpoint off, but its account is suspended, so it stays off until the suspension is lifted.";
      }
    }
    let emailed = false;
    if (off && (await stillMayEmail())) {
      emailed = await sendStatement({
        userId: endpoint.user_id,
        action: "turned_off",
        facts: input.reason,
        kind: input.category,
        source: "staff",
        endpoint: { slug: endpoint.slug, name: endpoint.name },
      });
      if (emailed) await markEmailed(logId);
    }
    return {
      message,
      endpointId: endpoint.id,
      ownerId: endpoint.user_id,
      emailed,
      withheld,
      reportId: null,
      evidenceKept: 0,
      warnings,
    };
  }

  // Deleting. Off first, as staff's takedown even with an evidence report, so
  // a delete that fails partway leaves it off in a way staff turn back on
  // from its page; marked as being deleted, so nothing turns it on meanwhile.
  const deletion = await beginEndpointDelete(endpoint.id, "staff", {
    category: input.category,
    reason: input.reason,
    staffId: input.staffId,
  });
  if (!deletion) throw new AbuseActionError("The endpoint is gone already.", 409);
  let reportId: string | null = null;
  let evidenceKept = 0;
  /**
   * Left off as staff's takedown, which marking the delete failed
   * (failEndpointDelete(), ops_fail_endpoint_delete()) logged like one under
   * the endpoint's lock, so its page says why.
   */
  const failed = (cause: unknown, requestsDeleted: boolean) => {
    return new StaffEndpointDeleteError(
      cause,
      endpoint.id,
      endpoint.user_id,
      requestsDeleted,
      reportId,
      deletion.turnedOff
    );
  };

  /** All the evidence a report holds. */
  const evidenceCount = async (id: string) => {
    const { count, error: countError } = await admin
      .from("abuse_evidence")
      .select("id", { count: "exact", head: true })
      .eq("report_id", id);
    if (countError) throw countError;
    return count ?? 0;
  };
  /** Resolves the evidence's report, which would otherwise stay open for good. */
  const resolveEvidence = async (note: string) => {
    if (!reportId) return;
    const { data: state, error: resolveError } = await admin.rpc("ops_resolve_endpoint_report", {
      p_report_id: reportId,
      p_staff_id: input.staffId,
      p_outcome: "removed",
      p_note: note,
    });
    if (resolveError || state !== "ok") {
      reportError("[moderation] evidence report not resolved", resolveError ?? state);
      warnings.push("The evidence's report stayed open; resolve it under Reports.");
    }
  };

  // The evidence, now that nothing new arrives: under the report an earlier
  // try opened when it is still open, else a new report recorded by staff.
  // Evidence an earlier try kept is reported and its report resolved even
  // when this try keeps none.
  if (!input.keepEvidence && deletion.evidenceReportId) {
    try {
      const earlier = await endpointReportRow(deletion.evidenceReportId);
      if (earlier && earlier.status === "open") {
        reportId = earlier.id;
        evidenceKept = await evidenceCount(earlier.id);
      }
    } catch (evidenceError) {
      await failEndpointDelete(endpoint.id, deletion);
      throw failed(evidenceError, false);
    }
  }
  if (input.keepEvidence) {
    try {
      const earlier = deletion.evidenceReportId
        ? await endpointReportRow(deletion.evidenceReportId)
        : null;
      const report =
        earlier && earlier.status === "open"
          ? earlier
          : await createReport({
              url: captureUrl(endpoint.slug),
              target: {
                target: "endpoint",
                slug: endpoint.slug,
                endpointId: endpoint.id,
                userId: endpoint.user_id,
                via: "url",
              },
              kind: isReportKind(input.category) ? input.category : "other",
              details: input.reason,
              reporterName: null,
              reporterEmail: null,
              goodFaith: true,
              source: "staff",
            });
      reportId = report.id;
      if (report !== earlier) {
        // On this try only: one that stalled never writes over the next's.
        const { data: recorded, error: recordError } = await admin
          .from("endpoint_deletions")
          .update({ evidence_report_id: report.id })
          .eq("endpoint_id", endpoint.id)
          .eq("attempt", deletion.attempt)
          .is("failed_at", null)
          .select("endpoint_id");
        if (recordError) throw recordError;
        if (!recorded?.length) {
          // A newer try took over, or the endpoint was turned back on: the
          // report this try just opened holds nothing, so it is closed.
          const { error: closeError } = await admin.rpc("ops_resolve_endpoint_report", {
            p_report_id: report.id,
            p_staff_id: input.staffId,
            p_outcome: "kept",
            p_note: "The delete stopped before any evidence was kept.",
          });
          if (closeError)
            reportError("[moderation] an empty evidence report stayed open", closeError);
          reportId = null;
          throw new Error("The delete stopped before its evidence was kept.");
        }
      }
      // Copies only what the report does not hold yet; the count is all it holds.
      await keepEndpointEvidence(report, input.staffId);
      evidenceKept = await evidenceCount(report.id);
    } catch (evidenceError) {
      await failEndpointDelete(endpoint.id, deletion);
      throw failed(evidenceError, false);
    }
  }

  let deleted: boolean;
  let stopped: boolean;
  let logId: number | null;
  try {
    ({ deleted, stopped, logId } = await finishEndpointDelete(endpoint.id, deletion, reportId));
  } catch (deleteError) {
    if (deleteError instanceof EndpointDeleteError)
      throw failed(deleteError.cause, deleteError.requestsDeleted);
    throw deleteError;
  }
  if (stopped) {
    // The endpoint is still there (turned back on after this try stalled,
    // or another try took over), so nothing was removed: the evidence's
    // report stays open for staff to decide.
    throw new AbuseActionError(
      reportId
        ? "The delete stopped meanwhile and the endpoint is still there. The evidence stays under its report, which is still open: resolve it under Reports."
        : "The delete stopped meanwhile and the endpoint is still there.",
      409
    );
  }
  if (!deleted) {
    await resolveEvidence(
      "The endpoint was deleted meanwhile; its latest requests are kept as evidence."
    );
    throw new AbuseActionError("The endpoint is gone already.", 409);
  }

  // Logged by the database with the delete itself (beginEndpointDelete()
  // recorded the category, reason and staff member).
  if (logId === null) reportError("[moderation] endpoint delete not logged");

  await resolveEvidence("Deleted from the operations center; latest requests kept as evidence.");

  let emailed = false;
  if (await stillMayEmail()) {
    emailed = await sendStatement({
      userId: endpoint.user_id,
      action: "deleted",
      facts: input.reason,
      kind: input.category,
      source: "staff",
      endpoint: { slug: endpoint.slug, name: endpoint.name },
    });
    if (emailed && logId !== null) await markEmailed(logId);
  }
  return {
    message:
      "Endpoint deleted." +
      (reportId
        ? ` Kept the latest ${evidenceKept} ${evidenceKept === 1 ? "request" : "requests"} as evidence under a report.`
        : ""),
    endpointId: endpoint.id,
    ownerId: endpoint.user_id,
    emailed,
    withheld,
    reportId,
    evidenceKept,
    warnings,
  };
}
