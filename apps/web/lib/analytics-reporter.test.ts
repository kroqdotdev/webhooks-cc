import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));

const { SITE_DISTINCT_ID, dailyAccountEvents, duePeriods, siteDayEvent } =
  await import("./analytics-reporter");

describe("duePeriods", () => {
  it("lists finished hours, oldest first, once they have settled", () => {
    const hours = duePeriods(new Date("2026-11-02T14:05:00Z"), "signups");
    expect(hours).toHaveLength(48);
    // 13:00 to 14:00 ended five minutes ago, inside the settling time.
    expect(hours.at(-1)?.toISOString()).toBe("2026-11-02T12:00:00.000Z");
    expect(hours[0].toISOString()).toBe("2026-10-31T13:00:00.000Z");
    expect(duePeriods(new Date("2026-11-02T14:15:00Z"), "signups").at(-1)?.toISOString()).toBe(
      "2026-11-02T13:00:00.000Z"
    );
  });

  it("reports package downloads a day later than the rest, once npm has counted the day", () => {
    expect(
      duePeriods(new Date("2026-12-10T00:20:00Z"), "package_downloads").map((d) =>
        d.toISOString().slice(0, 10)
      )
    ).toEqual(["2026-12-06", "2026-12-07", "2026-12-08"]);
  });

  it("lists the last three finished days", () => {
    expect(
      duePeriods(new Date("2026-11-02T00:20:00Z"), "daily_usage").map((d) => d.toISOString())
    ).toEqual(["2026-10-30T00:00:00.000Z", "2026-10-31T00:00:00.000Z", "2026-11-01T00:00:00.000Z"]);
  });
});

describe("dailyAccountEvents", () => {
  const row = {
    user_id: "user-1",
    plan: "pro",
    billing_interval: "month",
    subscription_status: "active",
    home_site: "webhooks",
    signed_up_at: "2026-10-01T10:00:00Z",
    request_limit: 100000,
    requests_used: 1200,
    overage_active: false,
    captured: 40,
    quota_rejected: 0,
    bytes: 52000,
    endpoints_with_traffic: 2,
    first_capture: false,
    audited_actions: 3,
    api_reads: 0,
    api_reads_by_client: {},
    endpoints_count: 4,
    email_endpoints_count: 1,
    layout_endpoints_count: 0,
    destinations_count: 2,
    verified_domains_count: 0,
    api_keys_count: 1,
    connected_agents_count: 1,
    teams_count: 0,
  };

  it("reports the day's usage at its end and brings the person up to date", () => {
    const [usage, ...rest] = dailyAccountEvents("2026-11-01", row);
    expect(rest).toEqual([]);
    expect(usage.event).toBe("usage_daily");
    expect(usage.timestamp?.toISOString()).toBe("2026-11-01T23:59:59.000Z");
    expect(usage.properties).toMatchObject({ day: "2026-11-01", captured: 40 });
    expect(usage.set).toMatchObject({ plan: "pro", destinations_count: 2 });
  });

  it("marks a staff account so charts can leave it out", () => {
    expect(dailyAccountEvents("2026-11-01", row)[0].set).toMatchObject({ staff: false });
    expect(dailyAccountEvents("2026-11-01", row, true)[0].set).toMatchObject({ staff: true });
  });

  it("adds the first capture once, with an id of its own", () => {
    const events = dailyAccountEvents("2026-11-01", { ...row, first_capture: true });
    expect(events.map((e) => e.event)).toEqual(["usage_daily", "first_request_captured"]);
    expect(events[1].uuid).not.toBe(events[0].uuid);
  });

  it("sends the day's reads in total and one event per client", () => {
    const events = dailyAccountEvents("2026-11-01", {
      ...row,
      api_reads: 7,
      api_reads_by_client: { python_sdk: 5, cli: "2" as unknown as number, mcp: 0 },
      first_capture: true,
    });
    expect(events.map((e) => e.event)).toEqual([
      "usage_daily",
      "api_reads_daily",
      "api_reads_daily",
      "first_request_captured",
    ]);
    expect(events[0].properties?.api_reads).toBe(7);
    expect(events[1].properties).toEqual({ day: "2026-11-01", client: "cli", reads: 2 });
    expect(events[2].properties).toEqual({ day: "2026-11-01", client: "python_sdk", reads: 5 });
    expect(events[1].timestamp?.toISOString()).toBe("2026-11-01T23:59:59.000Z");
    expect(new Set(events.map((e) => e.uuid)).size).toBe(4);
  });

  it("reports shares, emails and client versions when the database sends them", () => {
    const events = dailyAccountEvents("2026-11-01", {
      ...row,
      emails_captured: 4,
      shares_started: 2,
      live_started: 1,
      share_requests: "310" as unknown as number,
      share_bytes: 900000,
      cli_logins_count: 1,
      api_reads: 3,
      api_reads_by_client: { cli: 2, node: 1 },
      api_read_versions: { cli: "1.11.0" },
    });
    expect(events[0].properties).toMatchObject({
      emails_captured: 4,
      shares_started: 2,
      live_tunnels_started: 1,
      share_requests: 310,
      share_bytes: 900000,
    });
    expect(events[0].set).toMatchObject({ cli_logins_count: 1 });
    expect(events[1].properties).toEqual({
      day: "2026-11-01",
      client: "cli",
      reads: 2,
      client_version: "1.11.0",
    });
    expect(events[2].properties).toEqual({ day: "2026-11-01", client: "node", reads: 1 });
  });

  it("reports zeros while the database is a release behind", () => {
    const [usage] = dailyAccountEvents("2026-11-01", row);
    expect(usage.properties).toMatchObject({ shares_started: 0, emails_captured: 0 });
  });

  it("sends tool calls, refusals and rate limits as events of their own", () => {
    const events = dailyAccountEvents("2026-12-09", {
      ...row,
      deliveries_succeeded: 5,
      deliveries_failed: 1,
      parses: 2,
      pages_parsed: "7" as unknown as number,
      daily_counts: [
        { metric: "mcp_tool", client: "mcp", key: "get_request", count: 4 },
        { metric: "mcp_tool", client: "mcp_remote", key: "list_endpoints", count: 1 },
        { metric: "refused", client: "cli", key: "session_only", count: 2 },
        { metric: "rate_limited", client: "any", key: "search", count: 3 },
        { metric: "guest", client: "webhooks", key: "endpoint_created", count: 9 },
        { metric: "mcp_tool", client: "mcp", key: "zero", count: 0 },
      ],
    });
    expect(events[0].properties).toMatchObject({
      deliveries_succeeded: 5,
      deliveries_failed: 1,
      deliveries_skipped: 0,
      parses: 2,
      pages_parsed: 7,
    });
    expect(events.slice(1).map((e) => [e.event, e.properties])).toEqual([
      ["mcp_tools_daily", { day: "2026-12-09", client: "mcp", tool: "get_request", calls: 4 }],
      [
        "mcp_tools_daily",
        { day: "2026-12-09", client: "mcp_remote", tool: "list_endpoints", calls: 1 },
      ],
      [
        "api_refusals_daily",
        { day: "2026-12-09", client: "cli", reason: "session_only", refusals: 2 },
      ],
      ["rate_limited_daily", { day: "2026-12-09", family: "search", refusals: 3 }],
    ]);
    expect(new Set(events.map((e) => e.uuid)).size).toBe(events.length);
  });

  it("reads bigint counts that arrive as strings", () => {
    const [usage] = dailyAccountEvents("2026-11-01", {
      ...row,
      captured: "12" as unknown as number,
    });
    expect(usage.properties?.captured).toBe(12);
  });
});

describe("siteDayEvent", () => {
  it("sends the site's day with no person", () => {
    const event = siteDayEvent("2026-12-09", {
      guest_endpoints_created: { webhooks: 7, mailhooks: 2 },
      ownerless_captures: "31",
      endpoints_claimed: 1,
    });
    expect(event).toMatchObject({
      distinctId: SITE_DISTINCT_ID,
      event: "site_daily",
      personless: true,
      properties: {
        day: "2026-12-09",
        guest_endpoints_created: 9,
        guest_endpoints_created_mailhooks: 2,
        ownerless_captures: 31,
        endpoints_claimed: 1,
      },
    });
    expect(siteDayEvent("2026-12-09", {}).properties).toMatchObject({
      guest_endpoints_created: 0,
      ownerless_captures: 0,
    });
  });
});
