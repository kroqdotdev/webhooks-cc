import { createAdminClient } from "@/lib/supabase/admin";
import { grantActive, VIEW_SESSION_MINUTES } from "@/lib/support/shared";
import { redactSignatureError } from "@/lib/signature-error";

/**
 * Read-only views of an account, opened from a ticket the user gave access
 * on (migration 00087) or from a report of abuse about one of its endpoints
 * (migration 00114), which needs no consent. A view is a row in
 * support_view_sessions that lasts 30 minutes; every read checks that it is
 * still live and that what allows it still holds (the ticket's grant, or the
 * report being open or decided in the last 30 days). Staff keep their own
 * identity throughout: nothing here signs anyone in as the user, and there
 * is no write path. Each endpoint and request opened is logged: a ticket's
 * view to support_access_log, which the user reads under Account; a report's
 * review to abuse_review_log, which only staff read, so a review never tips
 * off an abuser.
 */

export class ViewError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "ViewError";
  }
}

export interface ViewSession {
  id: string;
  userId: string;
  /** The ticket that allows the view, or null for a report's review. */
  ticketId: string | null;
  ticketNumber: number | null;
  /** The report under review that allows the view, or null for a ticket's. */
  reportId: string | null;
  expiresAt: string;
  account: { email: string; name: string | null; homeSite: string };
}

/** How long after its decision a report still opens its account for review. */
export const REVIEW_AFTER_DECISION_DAYS = 30;

type ViewAction = "view_started" | "view_endpoint" | "view_request" | "view_ended";

async function log(
  session: { userId: string; ticketId: string | null; reportId: string | null },
  staffId: string,
  action: ViewAction,
  targetId: string | null
): Promise<void> {
  const admin = createAdminClient();
  const { error } = session.reportId
    ? await admin.from("abuse_review_log").insert({
        report_id: session.reportId,
        user_id: session.userId,
        staff_id: staffId,
        action,
        target_id: targetId,
      })
    : await admin.from("support_access_log").insert({
        user_id: session.userId,
        ticket_id: session.ticketId,
        staff_id: staffId,
        action,
        target_id: targetId,
      });
  if (error) throw error;
}

/** Whether a report allows reviewing its account now. */
export function reviewAllowed(
  report: { status: string; resolved_at: string | null },
  now = Date.now()
): boolean {
  if (report.status === "open") return true;
  if (!report.resolved_at) return false;
  return now - Date.parse(report.resolved_at) < REVIEW_AFTER_DECISION_DAYS * 86_400_000;
}

async function openSession(
  staffId: string,
  userId: string,
  reason: { ticketId: string } | { reportId: string }
): Promise<ViewSession> {
  const expiresAt = new Date(Date.now() + VIEW_SESSION_MINUTES * 60_000).toISOString();
  const { data: session, error } = await createAdminClient()
    .from("support_view_sessions")
    .insert({
      staff_id: staffId,
      user_id: userId,
      ticket_id: "ticketId" in reason ? reason.ticketId : null,
      report_id: "reportId" in reason ? reason.reportId : null,
      expires_at: expiresAt,
    })
    .select("id")
    .single();
  if (error) throw error;
  // Logged before anything is shown: no view without a line in its log.
  await log(
    {
      userId,
      ticketId: "ticketId" in reason ? reason.ticketId : null,
      reportId: "reportId" in reason ? reason.reportId : null,
    },
    staffId,
    "view_started",
    null
  );
  return (await getViewSession(staffId, session.id)) as ViewSession;
}

export async function startViewSession(staffId: string, ticketId: string): Promise<ViewSession> {
  const { data: ticket, error } = await createAdminClient()
    .from("support_tickets")
    .select("id, number, user_id, status, closed_at, access_granted")
    .eq("id", ticketId)
    .maybeSingle();
  if (error) throw error;
  if (!ticket) throw new ViewError("No such ticket.", 404);
  if (!grantActive(ticket)) {
    throw new ViewError("The user has not given access on this ticket.", 403);
  }
  return openSession(staffId, ticket.user_id, { ticketId: ticket.id });
}

/** A review of the account behind a report about one of its endpoints. */
export async function startReportReview(
  staffId: string,
  reportId: string,
  /** For a report of child sexual abuse, which staff do not review unless they must. */
  csamConfirmed = false
): Promise<ViewSession> {
  const { data: report, error } = await createAdminClient()
    .from("abuse_reports")
    .select("id, target, kind, user_id, status, resolved_at")
    .eq("id", reportId)
    .maybeSingle();
  if (error) throw error;
  if (!report || report.target !== "endpoint") throw new ViewError("No such report.", 404);
  if (!report.user_id) throw new ViewError("No account is behind this endpoint.", 400);
  if (report.kind === "csam" && !csamConfirmed) {
    throw new ViewError(
      "This is a report of child sexual abuse: keep the latest requests unread instead, or confirm that you must open the review.",
      409
    );
  }
  if (!reviewAllowed(report)) {
    throw new ViewError(
      `A report opens its account for ${REVIEW_AFTER_DECISION_DAYS} days after its decision.`,
      403
    );
  }
  return openSession(staffId, report.user_id, { reportId: report.id });
}

/** The live session, or null when it ended, expired, or what allowed it is gone. */
export async function getViewSession(
  staffId: string,
  sessionId: string
): Promise<ViewSession | null> {
  const admin = createAdminClient();
  const { data: session, error } = await admin
    .from("support_view_sessions")
    .select("id, staff_id, user_id, ticket_id, report_id, expires_at, ended_at")
    .eq("id", sessionId)
    .maybeSingle();
  if (error) throw error;
  if (!session || session.staff_id !== staffId || session.ended_at) return null;
  if (new Date(session.expires_at).getTime() <= Date.now()) return null;
  const { data: user, error: userError } = await admin
    .from("users")
    .select("email, name, home_site")
    .eq("id", session.user_id)
    .maybeSingle();
  if (userError) throw userError;
  if (!user) return null;
  const account = { email: user.email, name: user.name, homeSite: user.home_site };

  if (session.report_id) {
    const { data: report, error: reviewError } = await admin
      .from("abuse_reports")
      .select("user_id, status, resolved_at")
      .eq("id", session.report_id)
      .maybeSingle();
    if (reviewError) throw reviewError;
    if (!report || report.user_id !== session.user_id || !reviewAllowed(report)) return null;
    return {
      id: session.id,
      userId: session.user_id,
      ticketId: null,
      ticketNumber: null,
      reportId: session.report_id,
      expiresAt: session.expires_at,
      account,
    };
  }

  if (!session.ticket_id) return null;
  const { data: ticket, error: ticketError } = await admin
    .from("support_tickets")
    .select("number, status, closed_at, access_granted")
    .eq("id", session.ticket_id)
    .maybeSingle();
  if (ticketError) throw ticketError;
  if (!ticket || !grantActive(ticket)) return null;
  return {
    id: session.id,
    userId: session.user_id,
    ticketId: session.ticket_id,
    ticketNumber: ticket.number,
    reportId: null,
    expiresAt: session.expires_at,
    account,
  };
}

export async function endViewSession(staffId: string, sessionId: string): Promise<void> {
  const session = await getViewSession(staffId, sessionId);
  const { error } = await createAdminClient()
    .from("support_view_sessions")
    .update({ ended_at: new Date().toISOString() })
    .eq("id", sessionId)
    .eq("staff_id", staffId)
    .is("ended_at", null);
  if (error) throw error;
  if (session) await log(session, staffId, "view_ended", null);
}

export async function viewEndpoints(session: ViewSession) {
  const { data, error } = await createAdminClient()
    .from("endpoints")
    .select("id, slug, name, site, created_at, request_count")
    .eq("user_id", session.userId)
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) throw error;
  return (data ?? []).map((row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    site: row.site,
    requestCount: row.request_count,
  }));
}

async function ownedEndpoint(session: ViewSession, endpointId: string) {
  const { data, error } = await createAdminClient()
    .from("endpoints")
    .select("id, slug")
    .eq("id", endpointId)
    .eq("user_id", session.userId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new ViewError("No such endpoint in this account.", 404);
  return data;
}

interface EmailSummary {
  subject: string | null;
  from: string | null;
}

function emailSummary(email: unknown): EmailSummary | null {
  if (!email || typeof email !== "object") return null;
  const value = email as { subject?: unknown; from?: unknown };
  const from = Array.isArray(value.from)
    ? (value.from[0] as { address?: unknown } | undefined)
    : undefined;
  return {
    subject: typeof value.subject === "string" ? value.subject : null,
    from: typeof from?.address === "string" ? from.address : null,
  };
}

export async function viewRequests(staffId: string, session: ViewSession, endpointId: string) {
  const endpoint = await ownedEndpoint(session, endpointId);
  const { data, error } = await createAdminClient()
    .from("requests")
    .select("id, method, path, kind, received_at, size, content_type, email")
    .eq("endpoint_id", endpoint.id)
    .order("received_at", { ascending: false })
    .limit(50);
  if (error) throw error;
  await log(session, staffId, "view_endpoint", endpoint.slug);
  return (data ?? []).map((row) => ({
    id: row.id,
    method: row.method,
    path: row.path,
    kind: row.kind,
    receivedAt: row.received_at,
    size: row.size,
    contentType: row.content_type,
    email: row.kind === "email" ? emailSummary(row.email) : null,
  }));
}

export async function viewRequest(staffId: string, session: ViewSession, requestId: string) {
  const { data: row, error } = await createAdminClient()
    .from("requests")
    .select(
      "id, endpoint_id, method, path, kind, received_at, size, content_type, headers, body, query_raw, email, signature_verified, signature_error"
    )
    .eq("id", requestId)
    .maybeSingle();
  if (error) throw error;
  if (!row) throw new ViewError("No such request.", 404);
  await ownedEndpoint(session, row.endpoint_id);
  await log(session, staffId, "view_request", row.id);
  const email =
    row.kind === "email" && row.email && typeof row.email === "object" ? row.email : null;
  const emailValue = email as {
    subject?: string | null;
    from?: { address?: string; name?: string | null }[];
    to?: { address?: string }[];
    text?: string | null;
    attachments?: { filename?: string | null; contentType?: string; size?: number }[];
  } | null;
  return {
    id: row.id,
    method: row.method,
    path: row.path,
    kind: row.kind,
    receivedAt: row.received_at,
    size: row.size,
    contentType: row.content_type,
    query: row.query_raw,
    headers: row.headers,
    // Emails show their parsed text, not the raw message.
    body: row.kind === "email" ? null : row.body,
    signature:
      row.signature_verified === null
        ? null
        : {
            verified: row.signature_verified,
            error: redactSignatureError(row.signature_error),
          },
    email: emailValue
      ? {
          subject: emailValue.subject ?? null,
          from: emailValue.from?.map((entry) => entry.address ?? "").filter(Boolean) ?? [],
          to: emailValue.to?.map((entry) => entry.address ?? "").filter(Boolean) ?? [],
          text: emailValue.text ?? null,
          attachments:
            emailValue.attachments?.map((attachment) => ({
              filename: attachment.filename ?? null,
              contentType: attachment.contentType ?? null,
              size: attachment.size ?? null,
            })) ?? [],
        }
      : null,
  };
}
