import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc }) }));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));

const { SITE_SUBJECT, countDaily, flushDailyCounts, takeDailyCounts } =
  await import("./analytics-counts");

const now = new Date("2026-12-10T12:00:00Z");
const USER = "6f1c2a1e-6c3b-4a8e-9a43-0f3a2b1c4d5e";

describe("countDaily", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "phc_test");
    vi.stubEnv("ANALYTICS_SERVER", "true");
    takeDailyCounts();
    rpc.mockReset();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("counts per account or the site, day, metric, client and key", () => {
    countDaily({ userId: USER, metric: "mcp_tool", client: "mcp", key: "get_request", now });
    countDaily({ userId: USER, metric: "mcp_tool", client: "mcp", key: "get_request", now });
    countDaily({ userId: USER, metric: "rate_limited", client: "any", key: "search", now });
    countDaily({
      userId: SITE_SUBJECT,
      metric: "guest",
      client: "webhooks",
      key: "endpoint_created",
      now,
    });
    expect(takeDailyCounts()).toEqual([
      {
        user_id: USER,
        day: "2026-12-10",
        metric: "mcp_tool",
        client: "mcp",
        key: "get_request",
        count: 2,
      },
      {
        user_id: USER,
        day: "2026-12-10",
        metric: "rate_limited",
        client: "any",
        key: "search",
        count: 1,
      },
      {
        user_id: SITE_SUBJECT,
        day: "2026-12-10",
        metric: "guest",
        client: "webhooks",
        key: "endpoint_created",
        count: 1,
      },
    ]);
  });

  it("leaves out accountless callers, ids that are not ids, keys that are not our codes and disabled analytics", () => {
    countDaily({ userId: null, metric: "mcp_tool", client: "mcp", key: "get_request", now });
    countDaily({ userId: USER, metric: "mcp_tool", client: "mcp", key: "Get Request", now });
    countDaily({ userId: USER, metric: "mcp_tool", client: "mcp", key: "a".repeat(49), now });
    countDaily({ userId: USER, metric: "mcp_tool", client: "mcp", key: "x\ty", now });
    // Not an id: a raw token must never reach the counts or the database's errors.
    countDaily({
      userId: "whcc_secret",
      metric: "mcp_tool",
      client: "mcp",
      key: "get_request",
      now,
    });
    vi.stubEnv("ANALYTICS_SERVER", "false");
    countDaily({ userId: USER, metric: "mcp_tool", client: "mcp", key: "get_request", now });
    expect(takeDailyCounts()).toEqual([]);
  });
});

describe("flushDailyCounts", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "phc_test");
    vi.stubEnv("ANALYTICS_SERVER", "true");
    takeDailyCounts();
    rpc.mockReset();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("adds the counts in one call and keeps them when the write fails", async () => {
    rpc.mockResolvedValueOnce({ error: { message: "down" } });
    const count = { userId: USER, metric: "refused" as const, client: "cli", now };
    countDaily({ ...count, key: "session_only" });
    await flushDailyCounts();
    countDaily({ ...count, key: "session_only" });
    rpc.mockResolvedValueOnce({ error: null });
    await flushDailyCounts();
    expect(rpc).toHaveBeenLastCalledWith("analytics_add_counts", {
      p_rows: [
        {
          user_id: USER,
          day: "2026-12-10",
          metric: "refused",
          client: "cli",
          key: "session_only",
          count: 2,
        },
      ],
    });
    expect(takeDailyCounts()).toEqual([]);
  });
});
