import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";

/**
 * API read counts (migration 00089): the web app's flush adds counts per
 * account, day and client, a second flush adds to them, rows for accounts
 * that no longer exist are dropped, and the daily report lists an account
 * whose only activity was reading, with its reads per client.
 */

if (!process.env.SUPABASE_URL) throw new Error("SUPABASE_URL env var required");
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!SERVICE_ROLE_KEY) throw new Error("SUPABASE_SERVICE_ROLE_KEY env var required");

const admin = createClient(process.env.SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

// A day no other suite writes to, no account was created on, and the nightly
// cleanup (rows older than 35 days) never reaches.
const DAY = "2099-02-03";
const now = new Date(`${DAY}T12:00:00Z`);
let userId: string;

beforeAll(async () => {
  vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "phc_test");
  vi.stubEnv("ANALYTICS_SERVER", "true");
  const { data, error } = await admin.auth.admin.createUser({
    email: `test-api-reads-${Date.now()}@webhooks-test.local`,
    password: "TestPassword123!",
    email_confirm: true,
  });
  if (error) throw error;
  userId = data.user!.id;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (userId) await admin.auth.admin.deleteUser(userId);
});

describe("API read counts", () => {
  it("adds flushed counts and reports them per client for the day", async () => {
    const { countApiRead, flushApiReads } = await import("@/lib/analytics-reads");
    const read = { method: "GET", userId, via: "api_key" as const, now };
    countApiRead({ ...read, userAgent: "webhooks-cc-python/0.5.0" });
    countApiRead({ ...read, userAgent: "whk-cli/1.8.0" });
    countApiRead({ ...read, method: "POST", userAgent: "whk-cli/1.8.0" });
    countApiRead({ ...read, userId: crypto.randomUUID(), userAgent: "whk-cli/1.8.0" });
    await flushApiReads();
    countApiRead({ ...read, userAgent: "webhooks-cc-python/0.5.0" });
    await flushApiReads();
    // A client that names no version keeps the one already stored.
    countApiRead({ ...read, userAgent: "whk-cli/edge" });
    await flushApiReads();

    const { data: rows, error } = await admin
      .from("analytics_api_reads")
      .select("user_id, client, reads, client_version")
      .eq("day", DAY)
      .order("client");
    expect(error).toBeNull();
    expect(rows).toEqual([
      { user_id: userId, client: "cli", reads: 2, client_version: "1.8.0" },
      { user_id: userId, client: "python_sdk", reads: 2, client_version: "0.5.0" },
    ]);

    const { data: report, error: reportError } = await admin.rpc("analytics_daily_accounts", {
      p_day: DAY,
    });
    expect(reportError).toBeNull();
    const mine = (
      report as {
        user_id: string;
        api_reads: number;
        api_reads_by_client: object;
        api_read_versions: object;
      }[]
    ).filter((row) => row.user_id === userId);
    expect(mine).toHaveLength(1);
    expect(Number(mine[0].api_reads)).toBe(4);
    expect(mine[0].api_reads_by_client).toEqual({ cli: 2, python_sdk: 2 });
    expect(mine[0].api_read_versions).toEqual({ cli: "1.8.0", python_sdk: "0.5.0" });
  });
});

describe("Tunnel runs in the daily report (migration 00123)", () => {
  type TunnelRow = {
    user_id: string;
    shares_started: number;
    live_started: number;
    share_requests: number;
    share_bytes: number;
  };

  it("counts a run once, on the day it started, with its later reconnects", async () => {
    const { data: created, error: createError } = await admin.auth.admin.createUser({
      email: `test-tunnel-report-${Date.now()}@webhooks-test.local`,
      password: "TestPassword123!",
      email_confirm: true,
    });
    if (createError) throw createError;
    const tunnelUser = created.user!.id;
    try {
      const run = (
        kind: "share" | "live",
        instance: string | null,
        start: string,
        requests: number
      ) => ({
        kind,
        user_id: tunnelUser,
        name: kind === "share" ? `acme-${instance ?? "solo"}` : null,
        instance,
        started_at: start,
        ended_at: new Date(Date.parse(start) + 30 * 60_000).toISOString(),
        requests,
        bytes: requests * 100,
      });
      const { error } = await admin.from("tunnel_shares").insert([
        // Started the day before, reconnected on the day: the day before's.
        run("share", "run-b", "2099-03-01T22:00:00Z", 1),
        run("share", "run-b", "2099-03-02T02:00:00Z", 2),
        // Started on the day, reconnected after midnight: the day's, with both.
        run("share", "run-a", "2099-03-02T23:00:00Z", 5),
        run("share", "run-a", "2099-03-03T01:00:00Z", 7),
        // A row without an instance is a run of its own.
        run("share", null, "2099-03-02T05:00:00Z", 3),
        // A live session that reconnected on the same day.
        run("live", "run-l", "2099-03-02T04:00:00Z", 9),
        run("live", "run-l", "2099-03-02T04:20:00Z", 9),
      ]);
      expect(error).toBeNull();

      const reportFor = async (day: string) => {
        const { data, error: reportError } = await admin.rpc("analytics_daily_accounts", {
          p_day: day,
        });
        expect(reportError).toBeNull();
        return (data as TunnelRow[])
          .filter((row) => row.user_id === tunnelUser)
          .map((row) => ({
            shares: Number(row.shares_started),
            live: Number(row.live_started),
            requests: Number(row.share_requests),
            bytes: Number(row.share_bytes),
          }));
      };
      // An account whose only activity was a tunnel is listed.
      expect(await reportFor("2099-03-01")).toEqual([
        { shares: 1, live: 0, requests: 3, bytes: 300 },
      ]);
      expect(await reportFor("2099-03-02")).toEqual([
        { shares: 2, live: 1, requests: 15, bytes: 1500 },
      ]);
      // The reconnect after midnight starts nothing that day.
      expect(await reportFor("2099-03-03")).toEqual([]);
    } finally {
      await admin.from("tunnel_shares").delete().eq("user_id", tunnelUser);
      await admin.auth.admin.deleteUser(tunnelUser);
    }
  });
});
