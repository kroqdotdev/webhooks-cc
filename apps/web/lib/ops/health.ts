import type { SupabaseClient } from "@supabase/supabase-js";
import { serverEnv } from "@/lib/env";
import { getCapacityProductIds, getPageProductIds } from "@/lib/polar";
import { parseSmtpTarget } from "@/lib/status/canary";
import { isObjectStorageConfigured } from "@/lib/storage/object-store";
import { createAdminClient } from "@/lib/supabase/admin";
import { withSupabaseCallTimeout } from "@/lib/supabase/call-timeout";

/**
 * System health for /ops/health (migration 00118): the queues the web app's
 * workers drain, failed deliveries by hour, the pg_cron jobs, and which
 * status checks are configured. ops_health_queues() and friends stop every
 * count at 10,000 and walk indexes only, never `requests`; the answer is
 * cached for 30 seconds per process, so a page left open or several staff
 * at once cost one read.
 *
 * Levels: "bad" needs someone now, "warn" is worth a look, "ok" is quiet.
 */

export type HealthLevel = "ok" | "warn" | "bad";

export interface QueueHealth {
  key: string;
  label: string;
  /** What drains it, in a few words. */
  drainedBy: string;
  waiting: number;
  /** Due now (the rest wait for a delay or a retry time). */
  due: number | null;
  retrying: number | null;
  capped: boolean;
  /** The oldest item that is due, or the oldest waiting where nothing is scheduled. */
  oldestAt: string | null;
  level: HealthLevel;
  /** Why it is not ok, in plain words. */
  note: string | null;
  href?: string;
}

export interface CronHealth {
  id: number;
  name: string;
  schedule: string;
  active: boolean;
  lastStart: string | null;
  lastStatus: string | null;
  lastMessage: string | null;
  runs24h: number;
  failures24h: number;
  /** More runs than the window reads happened in 24 hours: the counts are a floor. */
  countsPartial: boolean;
  lastFailureAt: string | null;
  lastFailureMessage: string | null;
  level: HealthLevel;
  note: string | null;
}

export interface StatusCheck {
  key: string;
  label: string;
  on: boolean;
  /** Why it is off, when it is. Never the URL. */
  detail: string;
}

export interface HealthReport {
  asOf: string;
  queues: QueueHealth[];
  failed: { hour: string; failed: number }[];
  failedCapped: boolean;
  failedLastHour: { count: number; capped: boolean };
  cron: CronHealth[];
  checks: StatusCheck[];
  counts: { bad: number; warn: number };
}

// ---------------------------------------------------------------------------
// Thresholds, in minutes of age of the oldest due item.

interface AgeRule {
  warn: number;
  bad: number;
}

export const QUEUE_RULES: Record<string, AgeRule> = {
  // The forwarding worker polls every few seconds; a delivery due for
  // minutes means it is behind or stopped.
  forwarding: { warn: 5, bad: 30 },
  // Drops batch on the destination's delay, which next_attempt_at already
  // includes; past due they wait only on the worker.
  fileDrops: { warn: 10, bad: 60 },
  // A parse job holds its email back from delivery.
  parses: { warn: 10, bad: 60 },
  // Deleted requests' objects: late costs storage, not service.
  storageDeletions: { warn: 60, bad: 24 * 60 },
  // The refund worker's own queue (not the ones held for a person).
  refunds: { warn: 60, bad: 6 * 60 },
};

/** Refunds held for a person: a decision is due within a few days. */
const HELD_RULE: AgeRule = { warn: 3 * 24 * 60, bad: 14 * 24 * 60 };

export function ageLevel(oldestAt: string | null, rule: AgeRule, now: number): HealthLevel {
  if (!oldestAt) return "ok";
  const minutes = (now - Date.parse(oldestAt)) / 60_000;
  if (minutes >= rule.bad) return "bad";
  if (minutes >= rule.warn) return "warn";
  return "ok";
}

function ageWords(minutes: number): string {
  if (minutes < 90) return `${Math.max(1, Math.round(minutes))} minutes`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} hours`;
  return `${Math.floor(minutes / 1440)} days`;
}

/**
 * How late a job may be before it counts as not running: three periods of
 * its schedule, for the shapes pg_cron jobs here use (every minute, every N
 * minutes, hourly, daily). Null for a schedule it does not read.
 */
export function cronGraceMinutes(schedule: string): number | null {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minute, hour, day, month, weekday] = parts;
  if (day !== "*" || month !== "*" || weekday !== "*") return null;
  if (hour === "*") {
    if (minute === "*") return 5;
    const every = /^\*\/(\d+)$/.exec(minute);
    if (every) return Number(every[1]) * 3;
    if (/^\d+(,\d+)*$/.test(minute)) return 3 * 60;
    return null;
  }
  if (/^\d+$/.test(minute) && /^\d+$/.test(hour)) return 26 * 60;
  if (/^\d+$/.test(minute) && /^\d+(,\d+)+$/.test(hour)) {
    // In order, so the gaps between them do not depend on how they were listed.
    const hours = hour
      .split(",")
      .map(Number)
      .sort((a, b) => a - b);
    const gaps = hours.map((h, i) => ((hours[(i + 1) % hours.length] - h + 24) % 24 || 24) * 60);
    return Math.max(...gaps) + 60;
  }
  return null;
}

interface CronRow {
  jobid: number;
  jobname: string;
  schedule: string;
  active: boolean;
  last_start: string | null;
  last_end: string | null;
  last_status: string | null;
  last_message: string | null;
  runs_24h: number;
  failures_24h: number;
  last_failure_at: string | null;
  last_failure_message: string | null;
  counts_partial?: boolean | null;
}

export function cronHealth(row: CronRow, now: number): CronHealth {
  let level: HealthLevel = "ok";
  let note: string | null = null;
  const grace = cronGraceMinutes(row.schedule);
  if (!row.active) {
    // The page labels it paused; a job paused on purpose is not a fault.
  } else if (row.last_status === "failed") {
    level = "bad";
    note = "Its last run failed.";
  } else if (
    row.last_start &&
    grace !== null &&
    now - Date.parse(row.last_start) > grace * 60_000
  ) {
    level = "bad";
    const since = ageWords((now - Date.parse(row.last_start)) / 60_000);
    // pg_cron starts no new run while one is going, so an overdue job whose
    // last run never finished is still in it.
    note =
      row.last_status && row.last_status !== "succeeded"
        ? `Running for ${since} (it may be stuck).`
        : `No run for ${since}.`;
  } else if (!row.last_start && grace !== null) {
    // pg_cron's history is kept 14 days (prune_cron_run_details()), longer
    // than any grace: a job with none there has not run since, or is new.
    level = "warn";
    note = "No run in the 14 days of history kept (a new job shows this until its first run).";
  } else if (Number(row.failures_24h) > 0) {
    level = "warn";
    note = `${row.counts_partial ? "At least " : ""}${row.failures_24h} failed run${Number(row.failures_24h) === 1 ? "" : "s"} in the last 24 hours.`;
  } else if (row.last_status && row.last_status !== "succeeded") {
    note = `Running now (${row.last_status}).`;
  }
  return {
    id: Number(row.jobid),
    name: row.jobname,
    schedule: row.schedule,
    active: row.active,
    lastStart: row.last_start,
    lastStatus: row.last_status,
    lastMessage: row.last_message,
    runs24h: Number(row.runs_24h),
    failures24h: Number(row.failures_24h),
    countsPartial: row.counts_partial === true,
    lastFailureAt: row.last_failure_at,
    lastFailureMessage: row.last_failure_message,
    level,
    note,
  };
}

type QueueJson = {
  waiting?: number;
  due?: number;
  retrying?: number;
  capped?: boolean;
  oldestDueAt?: string | null;
  oldestAt?: string | null;
  stuck?: number;
  idle?: number;
  noCustomer?: number;
  requestsWaiting?: number;
  pagesWaiting?: number;
  oldestClaimedAt?: string | null;
  count?: number;
};

const QUEUES: { key: string; label: string; drainedBy: string; href?: string }[] = [
  { key: "forwarding", label: "Forwarding deliveries", drainedBy: "the forwarding worker" },
  {
    key: "fileDrops",
    label: "File drops",
    drainedBy: "the forwarding worker, through the MX host",
  },
  { key: "parses", label: "Email parsing", drainedBy: "the parse worker" },
  { key: "storageDeletions", label: "Object storage deletions", drainedBy: "the storage deleter" },
  { key: "refunds", label: "Refunds", drainedBy: "the refund worker" },
];

/** Which workers this server starts (the same checks their start functions make). */
export interface WorkersOn {
  forwarding: boolean;
  parse: boolean;
  storage: boolean;
  refunds: boolean;
  /** The overage reporter runs per resource, each with its own products. */
  overageRequests: boolean;
  overagePages: boolean;
}

/**
 * Why a worker does not run in this server's processes, by queue, when its
 * start function would not start it. Every process has the same settings,
 * so nothing drains that queue.
 */
export function workersOff(on: WorkersOn): Record<string, string> {
  const off: Record<string, string> = {};
  if (!on.forwarding) {
    off.forwarding = "EMAIL_FORWARDING_WORKER is off";
    off.fileDrops = "EMAIL_FORWARDING_WORKER is off";
  }
  if (!on.parse) off.parses = "PARSE_WORKER is off";
  if (!on.storage) off.storageDeletions = "object storage is not configured";
  if (!on.refunds) off.refunds = "POLAR_ACCESS_TOKEN is not set";
  if (!on.overageRequests) off.overageRequests = "the extra-request product ids are not set";
  if (!on.overagePages) off.overagePages = "the page block product ids are not set";
  return off;
}

export function shapeQueues(
  raw: Record<string, QueueJson>,
  now: number,
  off: Record<string, string> = {}
): QueueHealth[] {
  const queues: QueueHealth[] = [];
  for (const spec of QUEUES) {
    const q = raw[spec.key];
    if (!q) continue;
    const rule = QUEUE_RULES[spec.key];
    const oldest = q.oldestDueAt ?? null;
    const level = ageLevel(oldest, rule, now);
    const late =
      level === "ok" || !oldest
        ? null
        : `The oldest due item has waited ${ageWords((now - Date.parse(oldest)) / 60_000)}.`;
    const stopped = off[spec.key] ? `Its worker is off on this server: ${off[spec.key]}.` : null;
    queues.push({
      ...spec,
      waiting: q.waiting ?? 0,
      due: q.due ?? null,
      retrying: q.retrying ?? null,
      capped: q.capped === true,
      oldestAt: oldest,
      level,
      note: [late, (q.waiting ?? 0) > 0 ? stopped : null].filter(Boolean).join(" ") || null,
    });
  }
  const held = raw.refundsHeld;
  if (held) {
    queues.push({
      key: "refundsHeld",
      label: "Refunds held for a person",
      drainedBy: "staff, on the Refunds page",
      waiting: held.waiting ?? 0,
      due: null,
      retrying: null,
      capped: held.capped === true,
      oldestAt: held.oldestAt ?? null,
      // Every refund is held while automatic refunds are off, so waiting
      // is normal; only one left for days is worth a look.
      level: ageLevel(held.oldestAt ?? null, HELD_RULE, now),
      note:
        (held.waiting ?? 0) === 0
          ? null
          : held.oldestAt && ageLevel(held.oldestAt, HELD_RULE, now) !== "ok"
            ? `The oldest has waited ${ageWords((now - Date.parse(held.oldestAt)) / 60_000)} for a decision.`
            : "Waiting for a decision.",
      href: "/ops/refunds",
    });
  }
  const overage = raw.overage;
  if (overage) {
    const failing = overage.stuck ?? 0;
    const idle = overage.idle ?? 0;
    const noCustomer = overage.noCustomer ?? 0;
    const claimed = overage.oldestClaimedAt ?? null;
    const failingFor = claimed ? (now - Date.parse(claimed)) / 60_000 : 0;
    const level: HealthLevel =
      failing > 0 && failingFor > 60 ? "bad" : failing > 0 || noCustomer > 0 ? "warn" : "ok";
    const accounts = (count: number) => (count === 1 ? "1 account" : `${count} accounts`);
    const stopped = (waiting: number | undefined, reason: string | undefined, what: string) =>
      (waiting ?? 0) > 0 && reason ? `${what} is not reported on this server: ${reason}.` : null;
    const notes = [
      failing === 1
        ? `1 account's overage has gone unconfirmed for ${ageWords(failingFor)}.`
        : failing > 1
          ? `${failing} accounts' overage has gone unconfirmed, the oldest for ${ageWords(failingFor)}.`
          : null,
      failing > 0 && idle < failing
        ? "The send or its confirmation keeps failing (PostHog has the error)."
        : null,
      idle > 0
        ? `${idle === 1 ? "1 account has" : `${idle} accounts have`} not been claimed by any reporter for over 5 minutes.`
        : null,
      noCustomer > 0
        ? `${accounts(noCustomer)} with overage but no Polar customer, so it is never reported.`
        : null,
      stopped(overage.requestsWaiting, off.overageRequests, "Request overage"),
      stopped(overage.pagesWaiting, off.overagePages, "Page overage"),
    ].filter(Boolean);
    queues.push({
      key: "overage",
      label: "Overage reports",
      drainedBy: "the overage reporter, every 30 seconds",
      waiting: overage.waiting ?? 0,
      due: null,
      retrying: failing,
      capped: false,
      oldestAt: claimed,
      level,
      note: notes.join(" ") || null,
    });
  }
  return queues;
}

/** Which status checks run here (lib/status), never their URLs. */
export function statusChecks(
  env: Record<string, string | undefined>,
  workers: { forwarding: boolean; parse: boolean } = { forwarding: true, parse: true }
): StatusCheck[] {
  const slug = !!env.STATUS_CANARY_SLUG;
  // The canary turns the email leg off when this does not parse.
  const smtp = !!env.STATUS_CANARY_SMTP && parseSmtpTarget(env.STATUS_CANARY_SMTP) !== null;
  const check = (key: string, label: string, on: boolean, missing: string): StatusCheck => ({
    key,
    label,
    on,
    detail: on ? "Pings its status page heartbeat." : `Off: ${missing}.`,
  });
  return [
    check(
      "capture",
      "Webhook capture canary",
      slug && !!env.STATUS_HEARTBEAT_CAPTURE_URL,
      !slug ? "STATUS_CANARY_SLUG is not set" : "STATUS_HEARTBEAT_CAPTURE_URL is not set"
    ),
    check(
      "mail",
      "Email capture canary",
      slug && !!env.STATUS_HEARTBEAT_MAIL_URL && smtp,
      !slug
        ? "STATUS_CANARY_SLUG is not set"
        : !env.STATUS_HEARTBEAT_MAIL_URL
          ? "STATUS_HEARTBEAT_MAIL_URL is not set"
          : !env.STATUS_CANARY_SMTP
            ? "STATUS_CANARY_SMTP is not set"
            : "STATUS_CANARY_SMTP is not a host or host:port"
    ),
    // A heartbeat pings only from a worker this process starts
    // (instrumentation.ts), so a worker turned off here has none.
    check(
      "forwarding",
      "Forwarding worker heartbeat",
      !!env.STATUS_HEARTBEAT_FORWARDING_URL && workers.forwarding,
      !env.STATUS_HEARTBEAT_FORWARDING_URL
        ? "STATUS_HEARTBEAT_FORWARDING_URL is not set"
        : "the forwarding worker is off here (EMAIL_FORWARDING_WORKER)"
    ),
    check(
      "parsing",
      "Parse worker heartbeat",
      !!env.STATUS_HEARTBEAT_PARSING_URL && workers.parse,
      !env.STATUS_HEARTBEAT_PARSING_URL
        ? "STATUS_HEARTBEAT_PARSING_URL is not set"
        : "the parse worker is off here (PARSE_WORKER)"
    ),
  ];
}

function untyped(): SupabaseClient {
  return createAdminClient() as unknown as SupabaseClient;
}

async function readHealth(now: number): Promise<HealthReport> {
  const db = untyped();
  const [queues, failed, cron] = await Promise.all([
    db.rpc("ops_health_queues"),
    db.rpc("ops_failed_deliveries_by_hour"),
    db.rpc("ops_cron_jobs"),
  ]);
  if (queues.error) throw queues.error;
  if (failed.error) throw failed.error;
  if (cron.error) throw cron.error;
  const raw = (queues.data ?? {}) as Record<string, QueueJson>;
  const failedRows = (failed.data ?? []) as { hour: string; failed: number; capped: boolean }[];
  const env = serverEnv();
  const parse = process.env.PARSE_WORKER !== "false" && process.env.PARSE_WORKER !== "0";
  const shaped = shapeQueues(
    raw,
    now,
    workersOff({
      forwarding: env.EMAIL_FORWARDING_WORKER,
      parse,
      storage: isObjectStorageConfigured(),
      refunds: !!process.env.POLAR_ACCESS_TOKEN,
      overageRequests: !!getCapacityProductIds(),
      overagePages: !!getPageProductIds(),
    })
  );
  const jobs = ((cron.data ?? []) as CronRow[]).map((row) => cronHealth(row, now));
  const all = [...shaped.map((q) => q.level), ...jobs.map((j) => j.level)];
  return {
    asOf: new Date(now).toISOString(),
    queues: shaped,
    failed: failedRows.map((row) => ({ hour: row.hour, failed: Number(row.failed) })),
    failedCapped: failedRows.some((row) => row.capped),
    failedLastHour: {
      count: raw.failedLastHour?.count ?? 0,
      capped: raw.failedLastHour?.capped === true,
    },
    cron: jobs,
    checks: statusChecks(env as unknown as Record<string, string | undefined>, {
      forwarding: env.EMAIL_FORWARDING_WORKER,
      parse,
    }),
    counts: {
      bad: all.filter((level) => level === "bad").length,
      warn: all.filter((level) => level === "warn").length,
    },
  };
}

const TTL_MS = 30_000;
/** How long each call of a health read may take. */
const HEALTH_READ_MS = 15_000;
let cached: { value: HealthReport; until: number } | null = null;
let inflight: Promise<HealthReport> | null = null;

/** The report, at most 30 seconds old. One read at a time per process. */
export async function healthReport(now = Date.now()): Promise<HealthReport> {
  if (cached && cached.until > now) return cached.value;
  if (!inflight) {
    // Every call the read makes is cut off after HEALTH_READ_MS, so a hung
    // request fails this read (and everyone waiting on it) instead of
    // holding the shared read, and the next request tries again.
    inflight = withSupabaseCallTimeout(HEALTH_READ_MS, () => readHealth(now))
      .then((value) => {
        // From when the read began (asOf), so a slow read never hands out a
        // report older than 30 seconds.
        cached = { value, until: Date.parse(value.asOf) + TTL_MS };
        return value;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}
