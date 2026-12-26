import { memoryCounter } from "@/lib/analytics-counter";
import {
  clientVersionFromUserAgent,
  requestClient,
  serverAnalyticsEnabled,
} from "@/lib/analytics-server";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Json } from "@/lib/supabase/database";

/**
 * Read calls per account, UTC day and client (migration 00089), for the daily
 * analytics report: reads are not audited, so without these the SDKs, the CLI
 * and the MCP servers would only show up when they change something.
 *
 * Counting is in memory and costs nothing per request but a map update. Every
 * minute each process adds what it counted to analytics_api_reads in one
 * statement, one row per account, day and client, so the database sees a
 * handful of upserts a minute however busy the API is, and several processes
 * add up. A process that stops loses at most its last minute of counts, which
 * a count for analytics can afford. Nothing reaches PostHog from here: the
 * daily report (lib/analytics-reporter.ts) sends the day's totals, and flushes
 * its own process's counts first. Counts that only reach the database after
 * their day was reported (the database failing for longer than the report's
 * settling time, or another process still holding them) are kept there but
 * never sent: a day is reported once, under ids PostHog will not take twice.
 */

type Via = "api_key" | "agent_token";

/** Only reads: writes are counted by the audit trail, which carries the client too. */
function isRead(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

/**
 * Counts one API call made with an API key or agent token, when it is a read
 * by an account. Browser sessions are left out (the dashboard has its own
 * analytics), and so are agents' sandbox tokens, which have no account yet.
 */
export function countApiRead(input: {
  method: string;
  userAgent: string | null;
  userId: string | null;
  via: Via;
  now?: Date;
}): void {
  if (!input.userId || !isRead(input.method) || !serverAnalyticsEnabled()) return;
  const day = (input.now ?? new Date()).toISOString().slice(0, 10);
  const key = `${input.userId}\t${day}\t${requestClient(input.via, input.userAgent)}`;
  counter.add(key, clientVersionFromUserAgent(input.userAgent));
}

export interface ApiReadRow {
  user_id: string;
  day: string;
  client: string;
  reads: number;
  /** The version of the client this process saw last that day, if it names one. */
  client_version: string | null;
}

const counter = memoryCounter<ApiReadRow>({
  slot: "__apiReads",
  toRow: (key, reads, client_version) => {
    const [user_id, day, client] = key.split("\t");
    return { user_id, day, client, reads, client_version };
  },
  store: (rows) =>
    createAdminClient().rpc("analytics_add_api_reads", { p_rows: rows as unknown as Json }),
  failed: "[analytics] could not store API read counts",
});
export const takeApiReads = counter.take;
export const flushApiReads = counter.flush;
