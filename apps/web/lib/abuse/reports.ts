import { publicEnv } from "@/lib/env";
import { reportError } from "@/lib/observability";
import { reviewAllowed } from "@/lib/ops/view";
import { createAdminClient } from "@/lib/supabase/admin";
import { inChunks } from "@/lib/supabase/in-chunks";
import { createReport, type ReportRow } from "@/lib/tunnels/reports";
import type { ReportKind } from "@/lib/tunnels/report-kinds";
import { resolveReportTarget, type TargetProblem } from "./targets";

/*
 * Reports about capture endpoints, for the operations center (migration
 * 00114): the queue, one report with what staff did about it, reports staff
 * record from an email, and the evidence kept for a report. Reading what an
 * endpoint captured goes through a review session (lib/ops/view.ts); reading
 * evidence is logged here. Both logs are abuse_review_log, which the owner
 * never sees.
 */

export interface OpsEndpointReport {
  id: string;
  source: ReportRow["source"];
  kind: ReportRow["kind"];
  /** What the reporter pasted. Staff only. */
  url: string;
  slug: string | null;
  details: string;
  reporter: { name: string | null; email: string | null; goodFaith: boolean };
  status: ReportRow["status"];
  outcome: string | null;
  statementSentAt: string | null;
  resolvedAt: string | null;
  createdAt: string;
  /** The endpoint now, or null once it is deleted. */
  endpoint: {
    id: string;
    slug: string;
    name: string | null;
    captureUrl: string;
    disabledAt: string | null;
    disabledReason: "abuse" | "suspended" | null;
    requestCount: number;
    createdAt: string;
  } | null;
  owner: {
    id: string;
    email: string | null;
    plan: string;
    suspendedAt: string | null;
    staff: boolean;
  } | null;
  evidenceCount: number;
  /** Whether a review of the account can be opened now. */
  reviewOpen: boolean;
}

export interface OpsEvidence {
  id: string;
  requestId: string;
  endpointSlug: string;
  kind: string;
  method: string;
  path: string;
  size: number | null;
  receivedAt: string;
  keptAt: string;
  expiresAt: string | null;
  legalHold: boolean;
}

export interface OpsReviewEntry {
  action: string;
  targetId: string | null;
  staff: string | null;
  createdAt: string;
}

export interface OpsEndpointReportDetail extends OpsEndpointReport {
  evidence: OpsEvidence[];
  log: OpsReviewEntry[];
  /** Other reports about the same endpoint or account, newest first. */
  related: {
    id: string;
    kind: ReportRow["kind"];
    status: ReportRow["status"];
    createdAt: string;
  }[];
}

function captureUrl(slug: string): string {
  return `${publicEnv().NEXT_PUBLIC_WEBHOOK_URL}/w/${slug}`;
}

/** Open reports (the newest first) or the latest resolved ones, at most 200. */
export async function endpointReportsForOps(
  view: "open" | "resolved"
): Promise<OpsEndpointReport[]> {
  let query = createAdminClient()
    .from("abuse_reports")
    .select("*")
    .eq("target", "endpoint")
    .eq("status", view)
    .limit(200);
  query =
    view === "open"
      ? query.order("created_at", { ascending: false })
      : query.order("resolved_at", { ascending: false });
  const { data, error } = await query;
  if (error) throw error;
  const rows = data ?? [];
  if (view === "open") rows.sort((a, b) => Number(b.kind === "csam") - Number(a.kind === "csam"));
  return describe(rows);
}

export async function endpointReportRow(id: string): Promise<ReportRow | null> {
  const { data, error } = await createAdminClient()
    .from("abuse_reports")
    .select("*")
    .eq("id", id)
    .eq("target", "endpoint")
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function endpointReportForOps(id: string): Promise<OpsEndpointReportDetail | null> {
  const row = await endpointReportRow(id);
  if (!row) return null;
  const admin = createAdminClient();
  const [[report], evidence, log, related] = await Promise.all([
    describe([row]),
    admin
      .from("abuse_evidence")
      .select(
        "id, request_id, endpoint_slug, kind, method, path, size, received_at, kept_at, expires_at, legal_hold"
      )
      .eq("report_id", id)
      .order("received_at", { ascending: false })
      .limit(500),
    admin
      .from("abuse_review_log")
      .select("action, target_id, staff_id, created_at")
      .eq("report_id", id)
      .order("created_at", { ascending: false })
      .limit(200),
    relatedReports(row),
  ]);
  if (evidence.error) throw evidence.error;
  if (log.error) throw log.error;
  const staffIds = [
    ...new Set((log.data ?? []).flatMap((entry) => (entry.staff_id ? [entry.staff_id] : []))),
  ];
  const staffRows = staffIds.length
    ? ((await inChunks(staffIds, (chunk) =>
        admin.from("users").select("id, email").in("id", chunk)
      )) as { id: string; email: string }[])
    : [];
  const staffEmail = new Map(staffRows.map((user) => [user.id, user.email]));
  return {
    ...report,
    evidence: (evidence.data ?? []).map((e) => ({
      id: e.id,
      requestId: e.request_id,
      endpointSlug: e.endpoint_slug,
      kind: e.kind,
      method: e.method,
      path: e.path,
      size: e.size,
      receivedAt: e.received_at,
      keptAt: e.kept_at,
      expiresAt: e.expires_at,
      legalHold: e.legal_hold,
    })),
    log: (log.data ?? []).map((entry) => ({
      action: entry.action,
      targetId: entry.target_id,
      staff: entry.staff_id ? (staffEmail.get(entry.staff_id) ?? entry.staff_id) : null,
      createdAt: entry.created_at,
    })),
    related,
  };
}

async function relatedReports(row: ReportRow): Promise<OpsEndpointReportDetail["related"]> {
  const filters = [
    row.endpoint_id ? `endpoint_id.eq.${row.endpoint_id}` : null,
    row.user_id ? `user_id.eq.${row.user_id}` : null,
  ].filter(Boolean);
  if (filters.length === 0) return [];
  const { data, error } = await createAdminClient()
    .from("abuse_reports")
    .select("id, kind, status, created_at")
    .eq("target", "endpoint")
    .neq("id", row.id)
    .or(filters.join(","))
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) throw error;
  return (data ?? []).map((r) => ({
    id: r.id,
    kind: r.kind,
    status: r.status,
    createdAt: r.created_at,
  }));
}

async function describe(rows: ReportRow[]): Promise<OpsEndpointReport[]> {
  if (rows.length === 0) return [];
  const admin = createAdminClient();
  const endpointIds = [...new Set(rows.flatMap((r) => (r.endpoint_id ? [r.endpoint_id] : [])))];
  const userIds = [...new Set(rows.flatMap((r) => (r.user_id ? [r.user_id] : [])))];
  const reportIds = rows.map((r) => r.id);
  const [endpointRows, userRows, staffRows, evidenceRows] = await Promise.all([
    inChunks(endpointIds, (chunk) =>
      admin
        .from("endpoints")
        .select("id, slug, name, disabled_at, disabled_reason, request_count, created_at")
        .in("id", chunk)
    ),
    inChunks(userIds, (chunk) =>
      admin.from("users").select("id, email, plan, suspended_at").in("id", chunk)
    ),
    inChunks(userIds, (chunk) => admin.from("staff").select("user_id").in("user_id", chunk)),
    inChunks(reportIds, (chunk) =>
      admin.from("abuse_evidence").select("report_id").in("report_id", chunk)
    ),
  ]);
  type EndpointRow = {
    id: string;
    slug: string;
    name: string | null;
    disabled_at: string | null;
    disabled_reason: "abuse" | "suspended" | null;
    request_count: number;
    created_at: string;
  };
  type UserRow = { id: string; email: string; plan: string; suspended_at: string | null };
  const endpoints = new Map((endpointRows as EndpointRow[]).map((e) => [e.id, e]));
  const users = new Map((userRows as UserRow[]).map((u) => [u.id, u]));
  const staff = new Set((staffRows as { user_id: string }[]).map((s) => s.user_id));
  const evidence = new Map<string, number>();
  for (const e of evidenceRows as { report_id: string | null }[]) {
    if (e.report_id) evidence.set(e.report_id, (evidence.get(e.report_id) ?? 0) + 1);
  }
  return rows.map((r) => {
    const endpoint = r.endpoint_id ? endpoints.get(r.endpoint_id) : undefined;
    const owner = r.user_id ? users.get(r.user_id) : undefined;
    return {
      id: r.id,
      source: r.source,
      kind: r.kind,
      url: r.url,
      slug: r.slug,
      details: r.details,
      reporter: { name: r.reporter_name, email: r.reporter_email, goodFaith: r.good_faith },
      status: r.status,
      outcome: r.outcome,
      statementSentAt: r.statement_sent_at,
      resolvedAt: r.resolved_at,
      createdAt: r.created_at,
      endpoint: endpoint
        ? {
            id: endpoint.id,
            slug: endpoint.slug,
            name: endpoint.name,
            captureUrl: captureUrl(endpoint.slug),
            disabledAt: endpoint.disabled_at,
            disabledReason: endpoint.disabled_reason,
            requestCount: endpoint.request_count,
            createdAt: endpoint.created_at,
          }
        : null,
      owner: owner
        ? {
            id: owner.id,
            email: owner.email,
            plan: owner.plan,
            suspendedAt: owner.suspended_at,
            staff: staff.has(owner.id),
          }
        : null,
      evidenceCount: evidence.get(r.id) ?? 0,
      reviewOpen: !!r.user_id && reviewAllowed(r),
    };
  });
}

/**
 * Opens a report staff received by email (to support or abuse), so it is
 * handled and recorded like one from the form. Endpoints only: previews are
 * reported through the form or flagged by the edge.
 */
export async function recordEmailReport(input: {
  address: string;
  kind: ReportKind;
  details: string;
  reporterName: string | null;
  reporterEmail: string | null;
}): Promise<ReportRow | { problem: TargetProblem | "preview" }> {
  const target = await resolveReportTarget(input.address);
  if ("problem" in target) return target;
  if (target.target !== "endpoint") return { problem: "preview" };
  return createReport({
    url: input.address,
    target,
    kind: input.kind,
    details: input.details,
    reporterName: input.reporterName,
    reporterEmail: input.reporterEmail,
    goodFaith: true,
    source: "email",
  });
}

async function logReview(
  report: Pick<ReportRow, "id" | "user_id">,
  staffId: string,
  action: "evidence_kept" | "evidence_viewed" | "evidence_released",
  targetId: string | null
): Promise<void> {
  const { error } = await createAdminClient().from("abuse_review_log").insert({
    report_id: report.id,
    user_id: report.user_id,
    staff_id: staffId,
    action,
    target_id: targetId,
  });
  if (error) throw error;
}

/**
 * Logs what was already done (evidence kept or released): a failure is
 * reported rather than thrown, so the route still audits it.
 */
async function logDone(
  report: Pick<ReportRow, "id" | "user_id">,
  staffId: string,
  action: "evidence_kept" | "evidence_released",
  targetId: string | null
): Promise<void> {
  try {
    await logReview(report, staffId, action, targetId);
  } catch (error) {
    reportError("[ops] logging a review step failed", error);
  }
}

/** Whether a report was resolved without action: nothing is kept for it. */
export function leftUp(report: Pick<ReportRow, "status" | "outcome" | "acted_at">): boolean {
  return (
    report.status === "resolved" && (report.outcome ?? "").startsWith("kept") && !report.acted_at
  );
}

/**
 * Records that staff act on a report, before they do: its evidence is then
 * kept whatever it is resolved as, and the report while what it led to
 * stands.
 */
export async function markActed(reportId: string): Promise<void> {
  const { error } = await createAdminClient()
    .from("abuse_reports")
    .update({ acted_at: new Date().toISOString() })
    .eq("id", reportId)
    .is("acted_at", null);
  if (error) throw error;
}

/**
 * Whether what was done about a report still stands: its endpoint deleted
 * or off after a report, or its account suspended.
 */
export async function actionStands(report: ReportRow): Promise<boolean> {
  if (!report.acted_at) return false;
  if (!report.endpoint_id) return true;
  const admin = createAdminClient();
  const { data: endpoint, error } = await admin
    .from("endpoints")
    .select("disabled_reason")
    .eq("id", report.endpoint_id)
    .maybeSingle();
  if (error) throw error;
  if (!endpoint || endpoint.disabled_reason === "abuse") return true;
  if (!report.user_id) return false;
  const { data: user, error: userError } = await admin
    .from("users")
    .select("suspended_at")
    .eq("id", report.user_id)
    .maybeSingle();
  if (userError) throw userError;
  return !!user?.suspended_at;
}

/** At most this many requests are kept in one go. */
export const EVIDENCE_BATCH = 200;

/**
 * Copies captured requests of the reported account into the report's
 * evidence. How many were copied; requests of other accounts and requests
 * kept already are skipped.
 */
export async function keepEvidence(
  report: ReportRow,
  staffId: string,
  requestIds: string[]
): Promise<number> {
  const { data, error } = await createAdminClient().rpc("ops_keep_evidence", {
    p_report_id: report.id,
    p_request_ids: requestIds,
    p_staff_id: staffId,
  });
  if (error) throw error;
  const kept = data ?? 0;
  if (kept > 0) {
    await logDone(
      report,
      staffId,
      "evidence_kept",
      requestIds.length === 1 ? requestIds[0] : `${kept} requests`
    );
  }
  return kept;
}

export interface EvidenceDetail extends OpsEvidence {
  headers: unknown;
  body: string | null;
  query: string | null;
  contentType: string | null;
  ip: string | null;
  email: {
    subject: string | null;
    from: string[];
    to: string[];
    text: string | null;
    attachments: { filename: string | null; contentType: string | null; size: number | null }[];
  } | null;
}

/**
 * Copies the reported endpoint's latest requests (at most 200) into the
 * evidence without anyone reading them: for child sexual abuse, and for an
 * endpoint with no account behind it, which cannot be reviewed. How many.
 */
export async function keepEndpointEvidence(report: ReportRow, staffId: string): Promise<number> {
  const { data, error } = await createAdminClient().rpc("ops_keep_endpoint_evidence", {
    p_report_id: report.id,
    p_staff_id: staffId,
  });
  if (error) throw error;
  const kept = data ?? 0;
  if (kept > 0) await logDone(report, staffId, "evidence_kept", `${kept} latest, unread`);
  return kept;
}

/** One kept request in full, logged before it is returned. */
export async function evidenceDetail(
  report: ReportRow,
  staffId: string,
  evidenceId: string
): Promise<EvidenceDetail | null> {
  const { data: row, error } = await createAdminClient()
    .from("abuse_evidence")
    .select("*")
    .eq("id", evidenceId)
    .eq("report_id", report.id)
    .maybeSingle();
  if (error) throw error;
  if (!row) return null;
  await logReview(report, staffId, "evidence_viewed", row.id);
  const email =
    row.kind === "email" && row.email && typeof row.email === "object"
      ? (row.email as {
          subject?: string | null;
          from?: { address?: string }[];
          to?: { address?: string }[];
          text?: string | null;
          attachments?: { filename?: string | null; contentType?: string; size?: number }[];
        })
      : null;
  return {
    id: row.id,
    requestId: row.request_id,
    endpointSlug: row.endpoint_slug,
    kind: row.kind,
    method: row.method,
    path: row.path,
    size: row.size,
    receivedAt: row.received_at,
    keptAt: row.kept_at,
    expiresAt: row.expires_at,
    legalHold: row.legal_hold,
    headers: row.headers,
    body: row.kind === "email" ? null : row.body,
    query: row.query_raw,
    contentType: row.content_type,
    ip: row.ip,
    email: email
      ? {
          subject: email.subject ?? null,
          from: email.from?.map((entry) => entry.address ?? "").filter(Boolean) ?? [],
          to: email.to?.map((entry) => entry.address ?? "").filter(Boolean) ?? [],
          text: email.text ?? null,
          attachments:
            email.attachments?.map((attachment) => ({
              filename: attachment.filename ?? null,
              contentType: attachment.contentType ?? null,
              size: attachment.size ?? null,
            })) ?? [],
        }
      : null,
  };
}

/**
 * Holds a report's evidence past its year (for the police or a court), or
 * releases the hold, after which the daily job deletes what is past its
 * date. How many rows changed.
 */
export async function setEvidenceHold(
  report: ReportRow,
  staffId: string,
  hold: boolean
): Promise<number> {
  const { data, error } = await createAdminClient()
    .from("abuse_evidence")
    .update({ legal_hold: hold })
    .eq("report_id", report.id)
    .eq("legal_hold", !hold)
    .select("id");
  if (error) throw error;
  const changed = (data ?? []).length;
  if (changed > 0 && !hold) {
    // Released on a report resolved without action: nothing keeps it now.
    if (leftUp(report)) {
      const { error: deleteError } = await createAdminClient()
        .from("abuse_evidence")
        .delete()
        .eq("report_id", report.id)
        .eq("legal_hold", false);
      if (deleteError) throw deleteError;
    }
    await logDone(report, staffId, "evidence_released", null);
  }
  return changed;
}
