import {
  type ServerEvent,
  flushServerAnalytics,
  sendServerEventsOrThrow,
  serverAnalyticsEnabled,
  stableEventUuid,
} from "@/lib/analytics-server";
import { createAdminClient } from "@/lib/supabase/admin";
import { reportError } from "@/lib/observability";
import { flushApiReads } from "@/lib/analytics-reads";
import { flushDailyCounts } from "@/lib/analytics-counts";
import { downloadsOn, PackageSourceError, snapshotCliDownloads } from "@/lib/analytics-packages";
import { parseSignupSource } from "@/lib/signup-source";
import { signupSourceOf } from "@/lib/supabase/signup-source";

/**
 * Server-side analytics reports (migration 00080): the accounts created in
 * each hour (`account_signed_up`) and, for each UTC day, a usage snapshot per
 * account (`usage_daily`, plus `first_request_captured` on an account's first
 * day with captures, `api_reads_daily` for each client it read through, from
 * lib/analytics-reads.ts, and `mcp_tools_daily`, `api_refusals_daily` and
 * `rate_limited_daily` from lib/analytics-counts.ts) that also brings its
 * person properties up to date. Webhook traffic and API calls reach PostHog
 * only as these daily counts. The site's own day (`site_daily`: guest
 * endpoints, captures without an account, claims) and the downloads of what
 * we publish (`package_downloads_daily`, lib/analytics-packages.ts, from a
 * day after the day ends, since npm and pypistats count it some hours later)
 * go under the site, with no person (migration 00124).
 *
 * Each period is claimed in analytics_report_runs before it is sent, so
 * several processes never send it twice, and released again when reading it
 * fails; periods missed while the app was down are caught up within the
 * lookback. Events carry stable ids and their period's timestamp, so a resend
 * is dropped by PostHog.
 */

const TICK_MS = 5 * 60_000;
const FIRST_TICK_MS = 60_000;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** How long after a period ends before it is reported, so late writes land. */
const SETTLE_MS = 10 * 60_000;
const SIGNUP_LOOKBACK_HOURS = 48;
const DAILY_LOOKBACK_DAYS = 3;
/** Rows per page: below PostgREST's row cap, and a page's events fit posthog-node's queue. */
const PAGE_SIZE = 500;

type Report = "signups" | "daily_usage" | "site_daily" | "package_downloads";

const REPORTS: readonly Report[] = ["signups", "daily_usage", "site_daily", "package_downloads"];

/** The distinct id of the site's own events, which have no person. */
export const SITE_DISTINCT_ID = "site:webhooks.cc";
/** npm counts a day some hours after it ends: its days are reported this much later. */
const PACKAGE_DELAY_MS = DAY_MS;

/** The finished periods in the lookback, oldest first. */
export function duePeriods(now: Date, report: Report): Date[] {
  const size = report === "signups" ? HOUR_MS : DAY_MS;
  const count = report === "signups" ? SIGNUP_LOOKBACK_HOURS : DAILY_LOOKBACK_DAYS;
  const delay = report === "package_downloads" ? PACKAGE_DELAY_MS : 0;
  const lastStart = Math.floor((now.getTime() - SETTLE_MS - delay) / size) * size - size;
  const periods: Date[] = [];
  for (let i = count - 1; i >= 0; i--) periods.push(new Date(lastStart - i * size));
  return periods;
}

async function claimedPeriods(report: Report, since: Date): Promise<Set<number>> {
  const { data, error } = await createAdminClient()
    .from("analytics_report_runs")
    .select("period_start")
    .eq("report", report)
    .gte("period_start", since.toISOString());
  if (error) throw new Error(error.message);
  return new Set((data ?? []).map((row) => Date.parse(row.period_start)));
}

/** True when this process claimed the period; false when another one has it. */
async function claim(report: Report, periodStart: Date): Promise<boolean> {
  const { error } = await createAdminClient()
    .from("analytics_report_runs")
    .insert({ report, period_start: periodStart.toISOString() });
  if (!error) return true;
  if (error.code === "23505") return false;
  throw new Error(error.message);
}

async function sendSignups(hourStart: Date): Promise<number> {
  const hourEnd = new Date(hourStart.getTime() + HOUR_MS);
  const admin = createAdminClient();
  let sent = 0;
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await admin
      .from("users")
      .select("id, plan, home_site, created_at")
      .gte("created_at", hourStart.toISOString())
      .lt("created_at", hourEnd.toISOString())
      .order("id")
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    const users = data ?? [];
    const events: ServerEvent[] = [];
    for (const user of users) {
      // How they signed up (github, google, email); a failed lookup only loses that.
      const { data: auth } = await admin.auth.admin.getUserById(user.id);
      const provider = auth?.user?.app_metadata?.provider ?? "unknown";
      // The page or tool the sign-up started on (lib/signup-source.ts), when known.
      const source = parseSignupSource(auth?.user ? signupSourceOf(auth.user) : null);
      events.push({
        distinctId: user.id,
        event: "account_signed_up",
        timestamp: new Date(user.created_at),
        uuid: stableEventUuid(`signup:${user.id}`),
        properties: { site: user.home_site, provider, signup_source: source ?? "unknown" },
        set: { plan: user.plan },
        setOnce: {
          signed_up_at: user.created_at,
          signup_site: user.home_site,
          signup_source: source ?? "unknown",
        },
      });
    }
    await sendServerEventsOrThrow(events);
    sent += users.length;
    if (users.length < PAGE_SIZE) return sent;
  }
}

export interface DailyCountRow {
  metric: string;
  client: string;
  key: string;
  count: number;
}

/** The event each kind of daily count becomes, and what its key is called there. */
const COUNT_EVENTS: Record<string, { event: string; key: string; count: string }> = {
  mcp_tool: { event: "mcp_tools_daily", key: "tool", count: "calls" },
  refused: { event: "api_refusals_daily", key: "reason", count: "refusals" },
  rate_limited: { event: "rate_limited_daily", key: "family", count: "refusals" },
};

export interface DailyAccountRow {
  user_id: string;
  plan: string;
  billing_interval: string | null;
  subscription_status: string | null;
  home_site: string | null;
  signed_up_at: string;
  request_limit: number;
  requests_used: number;
  overage_active: boolean;
  captured: number;
  /** Of `captured`, the emails (migration 00123). */
  emails_captured?: number;
  quota_rejected: number;
  bytes: number;
  endpoints_with_traffic: number;
  first_capture: boolean;
  audited_actions: number;
  api_reads: number;
  /** Reads per client name, from analytics_api_reads. */
  api_reads_by_client: Record<string, number> | null;
  /** The client's version per client name, where the client sent one (migration 00123). */
  api_read_versions?: Record<string, string> | null;
  /**
   * `whk share` previews and `whk tunnel --live` sessions started that day
   * (reconnects of one run count once), and what the previews served
   * (migration 00123).
   */
  shares_started?: number;
  live_started?: number;
  share_requests?: number;
  share_bytes?: number;
  /** Deliveries and parses that finished that day (migration 00124). */
  deliveries_succeeded?: number;
  deliveries_failed?: number;
  deliveries_skipped?: number;
  parses?: number;
  pages_parsed?: number;
  /** The account's counts from lib/analytics-counts.ts (migration 00124). */
  daily_counts?: DailyCountRow[] | null;
  endpoints_count: number;
  email_endpoints_count: number;
  layout_endpoints_count: number;
  destinations_count: number;
  verified_domains_count: number;
  api_keys_count: number;
  connected_agents_count: number;
  teams_count: number;
  /** Live `whk auth login` keys (migration 00123). */
  cli_logins_count?: number;
}

/**
 * The events for one account's day: its usage, its reads per client, and its
 * first capture when it was that day.
 */
export function dailyAccountEvents(
  day: string,
  row: DailyAccountRow,
  staff = false
): ServerEvent[] {
  const timestamp = new Date(`${day}T23:59:59.000Z`);
  const counts = (value: number | string) => Number(value);
  const usage: ServerEvent = {
    distinctId: row.user_id,
    event: "usage_daily",
    timestamp,
    uuid: stableEventUuid(`daily:${row.user_id}:${day}`),
    properties: {
      day,
      captured: counts(row.captured),
      emails_captured: counts(row.emails_captured ?? 0),
      quota_rejected: counts(row.quota_rejected),
      bytes: counts(row.bytes),
      endpoints_with_traffic: counts(row.endpoints_with_traffic),
      audited_actions: counts(row.audited_actions),
      api_reads: counts(row.api_reads ?? 0),
      shares_started: counts(row.shares_started ?? 0),
      live_tunnels_started: counts(row.live_started ?? 0),
      share_requests: counts(row.share_requests ?? 0),
      share_bytes: counts(row.share_bytes ?? 0),
      deliveries_succeeded: counts(row.deliveries_succeeded ?? 0),
      deliveries_failed: counts(row.deliveries_failed ?? 0),
      deliveries_skipped: counts(row.deliveries_skipped ?? 0),
      parses: counts(row.parses ?? 0),
      pages_parsed: counts(row.pages_parsed ?? 0),
    },
    set: {
      plan: row.plan,
      billing_interval: row.billing_interval,
      subscription_status: row.subscription_status,
      home_site: row.home_site,
      request_limit: row.request_limit,
      requests_used: row.requests_used,
      overage_active: row.overage_active,
      endpoints_count: counts(row.endpoints_count),
      email_endpoints_count: counts(row.email_endpoints_count),
      layout_endpoints_count: counts(row.layout_endpoints_count),
      destinations_count: counts(row.destinations_count),
      verified_domains_count: counts(row.verified_domains_count),
      api_keys_count: counts(row.api_keys_count),
      connected_agents_count: counts(row.connected_agents_count),
      teams_count: counts(row.teams_count),
      cli_logins_count: counts(row.cli_logins_count ?? 0),
      // Staff accounts (the owner's, the status canary's) are reported like
      // any account, by choice; this lets a chart leave them out.
      staff,
    },
    setOnce: { signed_up_at: row.signed_up_at },
  };
  const events = [usage];
  // One event per client, so a chart can sum reads broken down by client
  // next to the audit events, which carry the same client names.
  for (const [client, reads] of Object.entries(row.api_reads_by_client ?? {}).sort()) {
    if (!(counts(reads) > 0)) continue;
    events.push({
      distinctId: row.user_id,
      event: "api_reads_daily",
      timestamp,
      uuid: stableEventUuid(`api-reads:${row.user_id}:${day}:${client}`),
      properties: {
        day,
        client,
        reads: counts(reads),
        ...(row.api_read_versions?.[client]
          ? { client_version: row.api_read_versions[client] }
          : {}),
      },
    });
  }
  // One event per tool, refusal reason or rate-limit family and client, so
  // charts can break them down the way api_reads_daily is.
  for (const count of row.daily_counts ?? []) {
    const shape = COUNT_EVENTS[count.metric];
    if (!shape || !(counts(count.count) > 0)) continue;
    events.push({
      distinctId: row.user_id,
      event: shape.event,
      timestamp,
      uuid: stableEventUuid(
        `counts:${row.user_id}:${day}:${count.metric}:${count.client}:${count.key}`
      ),
      properties: {
        day,
        ...(count.client === "any" ? {} : { client: count.client }),
        [shape.key]: count.key,
        [shape.count]: counts(count.count),
      },
    });
  }
  if (row.first_capture) {
    events.push({
      distinctId: row.user_id,
      event: "first_request_captured",
      timestamp,
      uuid: stableEventUuid(`first-capture:${row.user_id}`),
      properties: { day },
      setOnce: { first_capture_day: day },
    });
  }
  return events;
}

async function sendDailyUsage(dayStart: Date): Promise<number> {
  const day = dayStart.toISOString().slice(0, 10);
  // This process's counts go in first, so the day is read with them.
  await flushApiReads();
  await flushDailyCounts();
  const admin = createAdminClient();
  // Internal accounts (users.internal: tests, the status page's canary) are
  // not customers; their usage stays out of the reports.
  const { data: internal, error: internalError } = await admin
    .from("users")
    .select("id")
    .eq("internal", true);
  if (internalError) throw new Error(internalError.message);
  const skip = new Set((internal ?? []).map((u) => u.id));
  const { data: staffRows, error: staffError } = await admin.from("staff").select("user_id");
  if (staffError) throw new Error(staffError.message);
  const staff = new Set((staffRows ?? []).map((s) => s.user_id as string));
  let sent = 0;
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await admin
      .rpc("analytics_daily_accounts", { p_day: day })
      .order("user_id")
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as unknown as DailyAccountRow[];
    const events: ServerEvent[] = [];
    for (const row of rows) {
      if (skip.has(row.user_id)) continue;
      events.push(...dailyAccountEvents(day, row, staff.has(row.user_id)));
    }
    // Out before the next page, so the queue never holds more than one, and
    // a refused batch gives the period back.
    await sendServerEventsOrThrow(events);
    sent += rows.length;
    if (rows.length < PAGE_SIZE) return sent;
  }
}

export interface SiteDay {
  guest_endpoints_created?: Record<string, number> | null;
  ownerless_captures?: number | string | null;
  endpoints_claimed?: number | string | null;
}

/** The site's own day, as one event with no person. */
export function siteDayEvent(day: string, site: SiteDay): ServerEvent {
  const guests = site.guest_endpoints_created ?? {};
  return {
    distinctId: SITE_DISTINCT_ID,
    event: "site_daily",
    timestamp: new Date(`${day}T23:59:59.000Z`),
    uuid: stableEventUuid(`site:${day}`),
    personless: true,
    properties: {
      day,
      guest_endpoints_created: Object.values(guests).reduce((sum, n) => sum + Number(n), 0),
      guest_endpoints_created_mailhooks: Number(guests.mailhooks ?? 0),
      ownerless_captures: Number(site.ownerless_captures ?? 0),
      endpoints_claimed: Number(site.endpoints_claimed ?? 0),
    },
  };
}

async function sendSiteDay(dayStart: Date): Promise<number> {
  const day = dayStart.toISOString().slice(0, 10);
  await flushDailyCounts();
  const { data, error } = await createAdminClient().rpc("analytics_site_daily", { p_day: day });
  if (error) throw new Error(error.message);
  await sendServerEventsOrThrow([siteDayEvent(day, (data ?? {}) as SiteDay)]);
  return 1;
}

async function sendPackageDownloads(dayStart: Date): Promise<number> {
  const day = dayStart.toISOString().slice(0, 10);
  const { rows, pending } = await downloadsOn(fetch, day);
  const timestamp = new Date(`${day}T23:59:59.000Z`);
  await sendServerEventsOrThrow(
    rows.map((row) => ({
      distinctId: SITE_DISTINCT_ID,
      event: "package_downloads_daily",
      timestamp,
      uuid: stableEventUuid(`downloads:${row.source}:${row.package}:${day}`),
      personless: true,
      properties: { day, source: row.source, package: row.package, downloads: row.downloads },
    }))
  );
  // What was sent goes again with the same ids when the day is tried again,
  // and PostHog drops the repeats.
  if (pending.length) {
    throw new PackageSourceError(pending.map((error) => error.message).join("; "));
  }
  return rows.length;
}

const SENDERS: Record<Report, (period: Date) => Promise<number>> = {
  signups: sendSignups,
  daily_usage: sendDailyUsage,
  site_daily: sendSiteDay,
  package_downloads: sendPackageDownloads,
};

/** Gives a period back after a failed read or send, so the next tick tries it again. */
async function release(report: Report, periodStart: Date): Promise<void> {
  const { error } = await createAdminClient()
    .from("analytics_report_runs")
    .delete()
    .eq("report", report)
    .eq("period_start", periodStart.toISOString());
  if (error) {
    // The claim stays, so the period is skipped: a gap in a chart, said out loud.
    reportError("[analytics] could not release a report period", error.message, {
      report,
      period: periodStart.toISOString(),
    });
  }
}

async function runReport(report: Report, now: Date): Promise<void> {
  const periods = duePeriods(now, report);
  const done = await claimedPeriods(report, periods[0]);
  for (const period of periods) {
    if (done.has(period.getTime())) continue;
    if (!(await claim(report, period))) continue;
    let sent: number;
    try {
      sent = await SENDERS[report](period);
    } catch (error) {
      // Tried again whole on the next tick. Pages already sent go again
      // with the same ids and timestamps, so PostHog drops the repeats.
      await release(report, period).catch(() => undefined);
      throw error;
    }
    if (sent) console.info(`[analytics] ${report} ${period.toISOString()} sent=${sent}`);
  }
}

const globalForReporter = globalThis as unknown as { __analyticsReporter?: NodeJS.Timeout };

export function startAnalyticsReporter(): void {
  if (globalForReporter.__analyticsReporter || !serverAnalyticsEnabled()) return;

  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const now = new Date();
      // The CLI's downloads come only as a running total: one snapshot a day.
      try {
        await snapshotCliDownloads(fetch, now.toISOString().slice(0, 10));
      } catch (error) {
        if (error instanceof PackageSourceError) {
          console.warn("[analytics] could not read the CLI's download total:", error.message);
        } else {
          reportError("[analytics] could not store the CLI's download total", error);
        }
      }
      for (const report of REPORTS) {
        try {
          await runReport(report, now);
        } catch (error) {
          // A download source that has not counted the day yet, or did not
          // answer, is not ours to fix: it is tried again on the next tick.
          if (error instanceof PackageSourceError) {
            console.warn(
              "[analytics] package downloads not ready:",
              error instanceof Error ? error.message : error
            );
          } else {
            reportError("[analytics] report failed", error, { report });
          }
        }
      }
      await flushServerAnalytics();
    } finally {
      running = false;
    }
  };

  setTimeout(() => void tick(), FIRST_TICK_MS).unref();
  globalForReporter.__analyticsReporter = setInterval(() => void tick(), TICK_MS);
  globalForReporter.__analyticsReporter.unref();
}
