import { auditSystemEvent } from "@/lib/audit";
import { sendEmail } from "@/lib/email/mailer";
import { serverEnv } from "@/lib/env";
import { reportError } from "@/lib/observability";
import { utcDay } from "@/lib/ops/metrics";
import { webhooksOrigin } from "@/lib/site";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  outcomeKind,
  tellClosedWithoutDecision,
  tellDecision,
  type ReportRow,
} from "@/lib/tunnels/reports";

/*
 * Reports nobody decides (migration 00115). Once an hour the web app closes
 * reports still open 90 days after they were made, through
 * abuse_reports_close_stale(), which reads one as staff would have resolved
 * it: "removed" while what staff did about it stands, "kept" otherwise. A
 * reporter who left an email hears that it was taken down, or that it closed
 * without a decision. Once a day, from 07:00 UTC, staff get one digest of the
 * reports open longer than 7 days, without their contents (they read them in
 * the operations center); ops_daily_runs keeps it to one a day across
 * processes and restarts.
 */

export const CLOSE_AFTER_DAYS = 90;
export const DIGEST_AFTER_DAYS = 7;
const DIGEST_HOUR_UTC = 7;
const DIGEST_JOB = "abuse-reports-digest";
/** Reports a digest lists by link; the rest are counted. */
const DIGEST_LISTED = 30;
const CLOSE_BATCH = 100;
const DAY_MS = 86_400_000;
const POLL_MS = 3_600_000;
const FIRST_DELAY_MS = 120_000;

export type StaleReport = Pick<ReportRow, "id" | "target" | "kind" | "created_at"> & {
  /** Whether evidence is kept for it; such a report waits for staff instead of closing. */
  evidence: boolean;
};

/** Closes reports open longer than CLOSE_AFTER_DAYS and tells their reporters. How many closed. */
export async function closeStaleReports(): Promise<number> {
  const admin = createAdminClient();
  let closed = 0;
  // A few batches a run at most; a larger backlog finishes on later runs.
  for (let round = 0; round < 10; round++) {
    const { data, error } = await admin.rpc("abuse_reports_close_stale", {
      p_days: CLOSE_AFTER_DAYS,
      p_limit: CLOSE_BATCH,
    });
    if (error) throw error;
    const rows = data ?? [];
    for (const report of rows) {
      const outcome = outcomeKind(report.outcome);
      await auditSystemEvent({
        action: "abuse.report_closed_undecided",
        outcome: "ok",
        userId: report.user_id,
        targetId: report.id,
        metadata: { target: report.target, outcome },
      });
      if (outcome === "removed") await tellDecision(report);
      else await tellClosedWithoutDecision(report);
    }
    closed += rows.length;
    if (rows.length < CLOSE_BATCH) break;
  }
  if (closed > 0) console.info(`[abuse] closed ${closed} reports without a decision`);
  return closed;
}

function ageInDays(createdAt: string, now: Date): number {
  return Math.floor((now.getTime() - Date.parse(createdAt)) / DAY_MS);
}

function reportLink(report: StaleReport, origin: string): string {
  return report.target === "endpoint"
    ? `${origin}/ops/reports?report=${report.id}`
    : `${origin}/ops/sharing`;
}

/** The digest for reports open longer than DIGEST_AFTER_DAYS, oldest first; null when there are none. */
export function buildStaleDigest(
  reports: StaleReport[],
  now: Date,
  origin: string,
  total = reports.length
): { subject: string; text: string } | null {
  if (reports.length === 0) return null;
  const oldest = [...reports].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const count = Math.max(total, oldest.length);
  const lines = oldest.slice(0, DIGEST_LISTED).map((report) => {
    const days = ageInDays(report.created_at, now);
    const what = report.target === "endpoint" ? "endpoint" : "preview";
    const urgent = report.kind === "csam" ? " URGENT, may be child sexual abuse:" : "";
    const closes = report.evidence
      ? "keeps evidence, so it waits for a decision"
      : `closes in ${Math.max(0, CLOSE_AFTER_DAYS - days)}`;
    return `- ${what},${urgent} open ${days} days, ${closes}: ${reportLink(report, origin)}`;
  });
  const more = count > DIGEST_LISTED ? `\n...and ${count - DIGEST_LISTED} more.\n` : "";
  return {
    subject:
      count === 1
        ? `1 report has waited more than ${DIGEST_AFTER_DAYS} days`
        : `${count} reports have waited more than ${DIGEST_AFTER_DAYS} days`,
    text:
      `These reports are still open in the operations center. A report nobody decides ` +
      `closes ${CLOSE_AFTER_DAYS} days after it was made, left up unless something done ` +
      `about it still stands, and its reporter is told; one with evidence kept waits for ` +
      `a decision.\n\n` +
      `${lines.join("\n")}\n${more}`,
  };
}

/**
 * Sends staff the day's digest, once a day from DIGEST_HOUR_UTC. Whether it
 * went; a failed send gives the day back for the next run.
 */
export async function sendStaleDigest(now = new Date()): Promise<boolean> {
  if (now.getUTCHours() < DIGEST_HOUR_UTC) return false;
  const admin = createAdminClient();
  const day = utcDay(now);
  const cutoff = new Date(now.getTime() - DIGEST_AFTER_DAYS * DAY_MS).toISOString();
  const { data, error, count } = await admin
    .from("abuse_reports")
    .select("id, target, kind, created_at, abuse_evidence(count)", { count: "exact" })
    .eq("status", "open")
    .lt("created_at", cutoff)
    .order("created_at", { ascending: true })
    .limit(DIGEST_LISTED);
  if (error) throw error;
  // The embedded count is not in the hand-written types.
  const rows = (data ?? []) as unknown as (Omit<StaleReport, "evidence"> & {
    abuse_evidence: { count: number }[] | null;
  })[];
  const reports: StaleReport[] = rows.map(({ abuse_evidence, ...row }) => ({
    ...row,
    evidence: (abuse_evidence?.[0]?.count ?? 0) > 0,
  }));
  const digest = buildStaleDigest(reports, now, webhooksOrigin(), count ?? reports.length);
  if (!digest) return false;

  const { error: claimError } = await admin.from("ops_daily_runs").insert({ job: DIGEST_JOB, day });
  if (claimError) {
    if (claimError.code === "23505") return false; // sent today already
    throw claimError;
  }
  try {
    await sendEmail({
      to: serverEnv().SUPPORT_ALERT_EMAIL,
      kind: "report_staff_digest",
      subject: digest.subject,
      text: digest.text,
      headers: { "Auto-Submitted": "auto-generated" },
    });
    return true;
  } catch (err) {
    const { error: releaseError } = await admin
      .from("ops_daily_runs")
      .delete()
      .eq("job", DIGEST_JOB)
      .eq("day", day);
    if (releaseError) console.error("[abuse] digest day not given back", releaseError.message);
    throw err;
  }
}

/** Drops the once-a-day markers older than 30 days. */
async function pruneDailyRuns(now: Date): Promise<void> {
  const { error } = await createAdminClient()
    .from("ops_daily_runs")
    .delete()
    .lt("day", utcDay(new Date(now.getTime() - 30 * DAY_MS)));
  if (error) throw error;
}

export async function runStaleReports(now = new Date()): Promise<void> {
  try {
    await closeStaleReports();
  } catch (err) {
    reportError("[abuse] closing stale reports failed", err);
  }
  try {
    await sendStaleDigest(now);
    await pruneDailyRuns(now);
  } catch (err) {
    reportError("[abuse] the stale reports digest failed", err);
  }
}

const store = globalThis as unknown as { __abuseStaleReports?: ReturnType<typeof setInterval> };

/** Runs once an hour from the web app's start (instrumentation.ts). */
export function startStaleReports(): void {
  if (store.__abuseStaleReports) return;
  const tick = () => void runStaleReports();
  const first = setTimeout(tick, FIRST_DELAY_MS);
  first.unref?.();
  store.__abuseStaleReports = setInterval(tick, POLL_MS);
  store.__abuseStaleReports.unref?.();
}
