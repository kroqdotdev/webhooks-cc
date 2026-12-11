import { serverAnalyticsEnabled } from "@/lib/analytics-server";
import { createAdminClient } from "@/lib/supabase/admin";
import { reportError } from "@/lib/observability";
import type { Json } from "@/lib/supabase/database";

/**
 * Daily counts of things that are neither audited nor reads, for the daily
 * analytics report (migration 00124): MCP tool calls, refusals that stop a
 * client (an API key where a session is needed, a rate limit), and guest
 * endpoints, which have no account to audit. Kept like the read counts
 * (lib/analytics-reads.ts): a map in memory, added to analytics_counts once a
 * minute per process in one statement, one row per account (or the site),
 * day, metric, client and key. A process that stops loses at most its last
 * minute, which a count for analytics can afford.
 */

const FLUSH_MS = 60_000;
/** Distinct keys held between flushes; past it new keys are dropped. */
const MAX_KEYS = 20_000;

/** Counts that belong to no account (guest endpoints) go under this id. */
export const SITE_SUBJECT = "00000000-0000-0000-0000-000000000000";

export type CountMetric = "mcp_tool" | "refused" | "rate_limited" | "guest";

/** Keys are our own codes and tool names: short, lower case, nothing a caller chose freely. */
const KEY = /^[a-z0-9][a-z0-9_.-]{0,47}$/;
/** An account id; anything else would fail the whole batch it is flushed in. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const globalForCounts = globalThis as unknown as {
  __analyticsCounts?: {
    counts: Map<string, number>;
    inFlight: number;
    timer: NodeJS.Timeout | null;
    flushing: boolean;
  };
};

function state() {
  globalForCounts.__analyticsCounts ??= {
    counts: new Map(),
    inFlight: 0,
    timer: null,
    flushing: false,
  };
  return globalForCounts.__analyticsCounts;
}

export interface CountRow {
  user_id: string;
  day: string;
  metric: CountMetric;
  client: string;
  key: string;
  count: number;
}

function keyOf(row: Omit<CountRow, "count">): string {
  return [row.user_id, row.day, row.metric, row.client, row.key].join("\t");
}

/**
 * Counts one occurrence. `userId` is the account, or {@link SITE_SUBJECT} for
 * the site's own counts; a null one (an agent with no account yet), one that
 * is not an id, and a key that is not one of our codes are left out. Never throws: it runs inside
 * authentication and rate limiting, which a count must not fail.
 */
export function countDaily(input: {
  userId: string | null;
  metric: CountMetric;
  client: string;
  key: string;
  now?: Date;
}): void {
  try {
    count(input);
  } catch (error) {
    console.warn("[analytics] count failed:", error instanceof Error ? error.message : error);
  }
}

function count(input: Parameters<typeof countDaily>[0]): void {
  if (!input.userId || !UUID.test(input.userId) || !KEY.test(input.key)) return;
  if (!serverAnalyticsEnabled()) return;
  const day = (input.now ?? new Date()).toISOString().slice(0, 10);
  const key = keyOf({
    user_id: input.userId,
    day,
    metric: input.metric,
    client: input.client.slice(0, 32) || "unknown",
    key: input.key,
  });
  const s = state();
  const current = s.counts.get(key);
  if (current === undefined && s.counts.size + s.inFlight >= MAX_KEYS) return;
  s.counts.set(key, (current ?? 0) + 1);
  if (!s.timer) {
    s.timer = setInterval(() => void flushDailyCounts(), FLUSH_MS);
    s.timer.unref();
  }
}

/** Takes what has been counted so far, leaving the counter empty. */
export function takeDailyCounts(): CountRow[] {
  const s = state();
  const rows: CountRow[] = [];
  for (const [key, count] of s.counts) {
    const [user_id, day, metric, client, k] = key.split("\t");
    rows.push({ user_id, day, metric: metric as CountMetric, client, key: k, count });
  }
  s.counts.clear();
  return rows;
}

function restore(rows: CountRow[]): void {
  const s = state();
  for (const row of rows) {
    const key = keyOf(row);
    s.counts.set(key, (s.counts.get(key) ?? 0) + row.count);
  }
}

/** Adds the counts to the database; never throws. */
export async function flushDailyCounts(): Promise<void> {
  const s = state();
  if (s.flushing || s.counts.size === 0) return;
  s.flushing = true;
  const rows = takeDailyCounts();
  s.inFlight = rows.length;
  try {
    const { error } = await createAdminClient().rpc("analytics_add_counts", {
      p_rows: rows as unknown as Json,
    });
    if (error) throw new Error(error.message);
  } catch (error) {
    restore(rows);
    reportError("[analytics] could not store daily counts", error);
  } finally {
    s.inFlight = 0;
    s.flushing = false;
  }
}
