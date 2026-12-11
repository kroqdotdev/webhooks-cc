import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { hashApiKey } from "@/lib/supabase/api-keys";

/**
 * Migration 00124's daily counts against the dev stack: an MCP tool call
 * named by the stdio server and an API key turned away by a session-only
 * route reach analytics_counts through the web app's flush, finished
 * deliveries and parses are counted per endpoint and day by their triggers
 * (and only once, however often a finished row changes again), and the daily
 * report and the site's day return them.
 */

if (!process.env.SUPABASE_URL) throw new Error("SUPABASE_URL env var required");
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!SERVICE_ROLE_KEY) throw new Error("SUPABASE_SERVICE_ROLE_KEY env var required");

const admin = createClient(process.env.SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const today = () => new Date().toISOString().slice(0, 10);
let userId: string;
let apiKey: string;
const endpointId = randomUUID();

beforeAll(async () => {
  vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "phc_test");
  vi.stubEnv("ANALYTICS_SERVER", "true");
  const { data, error } = await admin.auth.admin.createUser({
    email: `test-usage-depth-${Date.now()}@webhooks-test.local`,
    password: "TestPassword123!",
    email_confirm: true,
  });
  if (error) throw error;
  userId = data.user!.id;
  const { hashApiKey } = await import("@/lib/supabase/api-keys");
  apiKey = `whcc_usagedepth_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const { error: keyError } = await admin.from("api_keys").insert({
    user_id: userId,
    key_hash: hashApiKey(apiKey),
    key_prefix: apiKey.slice(0, 12),
    name: "usage depth test key",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  });
  if (keyError) throw keyError;
  const { error: endpointError } = await admin.from("endpoints").insert({
    id: endpointId,
    slug: `usage-depth-${Date.now()}`,
    user_id: userId,
    is_ephemeral: false,
  });
  if (endpointError) throw endpointError;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await admin.from("analytics_counts").delete().eq("user_id", userId);
  await admin.from("endpoints").delete().eq("id", endpointId);
  if (userId) await admin.auth.admin.deleteUser(userId);
});

describe("counts the web app keeps", () => {
  it("adds a named tool call and a session-only refusal for the account", async () => {
    const { authenticateRequest, authenticateSessionRequest } = await import("@/lib/api-auth");
    const { flushDailyCounts } = await import("@/lib/analytics-counts");
    const headers = {
      authorization: `Bearer ${apiKey}`,
      "user-agent": "webhooks-cc-mcp/2.7.0 webhooks-cc-sdk/1.23.0",
    };
    const call = (extra: Record<string, string> = {}) =>
      new Request("http://localhost/api/endpoints", { headers: { ...headers, ...extra } });
    expect((await authenticateRequest(call({ "x-webhooks-cc-tool": "get_request" }))).success).toBe(
      true
    );
    // Later calls of the same tool call carry no header and count nothing,
    // and neither does a name that is not a tool, nor a tool named by a
    // client that is not the stdio server.
    expect((await authenticateRequest(call())).success).toBe(true);
    expect(
      (await authenticateRequest(call({ "x-webhooks-cc-tool": "made_up_tool" }))).success
    ).toBe(true);
    expect(
      (
        await authenticateRequest(
          call({ "x-webhooks-cc-tool": "get_request", "user-agent": "curl/8.0" })
        )
      ).success
    ).toBe(true);
    const { data: before } = await admin
      .from("api_keys")
      .select("last_used_at")
      .eq("key_hash", hashApiKey(apiKey))
      .single();
    const refused = await authenticateSessionRequest(call());
    expect(refused.success).toBe(false);

    // The refusal is counted after the answer, without waiting on it.
    const read = async () => {
      await flushDailyCounts();
      const { data, error } = await admin
        .from("analytics_counts")
        .select("metric, client, key, count")
        .eq("user_id", userId)
        .eq("day", today())
        .order("metric");
      expect(error).toBeNull();
      return data;
    };
    await vi.waitFor(async () => expect(await read()).toHaveLength(2), { timeout: 5000 });
    // A refused key is not a use of it.
    const { data: after } = await admin
      .from("api_keys")
      .select("last_used_at")
      .eq("key_hash", hashApiKey(apiKey))
      .single();
    expect(after?.last_used_at).toBe(before?.last_used_at);
    expect(await read()).toEqual([
      { metric: "mcp_tool", client: "mcp", key: "get_request", count: 1 },
      { metric: "refused", client: "mcp", key: "session_only", count: 1 },
    ]);
  });
});

describe("deliveries and parses, counted as they finish", () => {
  it("counts each finished delivery and parse once, and the report returns them", async () => {
    const requestId = randomUUID();
    const { error: requestError } = await admin.from("requests").insert({
      id: requestId,
      endpoint_id: endpointId,
      user_id: userId,
      method: "POST",
      path: "/usage-depth",
      headers: {},
      body: "{}",
      query_params: {},
      content_type: "application/json",
      ip: "127.0.0.1",
      size: 2,
    });
    expect(requestError).toBeNull();
    const { data: deliveries, error: deliveryError } = await admin
      .from("email_deliveries")
      .insert(
        [1, 2, 3].map(() => ({ request_id: requestId, endpoint_id: endpointId, kind: "http" }))
      )
      .select("id");
    expect(deliveryError).toBeNull();
    const [one, two, three] = (deliveries ?? []).map((row) => row.id as string);
    const settle = (ids: string[], status: string) =>
      admin.from("email_deliveries").update({ status }).in("id", ids);
    expect((await settle([one, two], "succeeded")).error).toBeNull();
    expect((await settle([three], "failed")).error).toBeNull();
    // A finished row changed again (a lease cleared, an attempt noted) is not a second delivery.
    expect(
      (await admin.from("email_deliveries").update({ attempts: 2 }).eq("id", one)).error
    ).toBeNull();
    const { error: parseError } = await admin
      .from("request_parses")
      .insert({ request_id: requestId, endpoint_id: endpointId });
    expect(parseError).toBeNull();
    expect(
      (
        await admin
          .from("request_parses")
          .update({ status: "done", pages: 3 })
          .eq("request_id", requestId)
      ).error
    ).toBeNull();
    // A redo (a replay, a changed layout) keeps the running total of pages:
    // it is another parse, but only the pages it added are new.
    const redo = (status: string, pages: number) =>
      admin.from("request_parses").update({ status, pages }).eq("request_id", requestId);
    expect((await redo("pending", 3)).error).toBeNull();
    expect((await redo("done", 5)).error).toBeNull();

    const { data: work } = await admin
      .from("endpoint_daily_work" as never)
      .select(
        "user_id, deliveries_succeeded, deliveries_failed, deliveries_skipped, parses, pages_parsed"
      )
      .eq("endpoint_id", endpointId);
    expect(work).toEqual([
      {
        user_id: userId,
        deliveries_succeeded: 2,
        deliveries_failed: 1,
        deliveries_skipped: 0,
        parses: 2,
        pages_parsed: 5,
      },
    ]);

    const { data: report, error } = await admin.rpc("analytics_daily_accounts", {
      p_day: today(),
    });
    expect(error).toBeNull();
    const mine = (report as { user_id: string; deliveries_succeeded: number; parses: number }[])
      .filter((row) => row.user_id === userId)
      .map((row) => [Number(row.deliveries_succeeded), Number(row.parses)]);
    expect(mine).toEqual([[2, 2]]);
  });

  it("returns the site's day", async () => {
    const { data, error } = await admin.rpc("analytics_site_daily", { p_day: today() });
    expect(error).toBeNull();
    expect(data).toMatchObject({
      guest_endpoints_created: expect.any(Object),
      ownerless_captures: expect.any(Number),
      endpoints_claimed: expect.any(Number),
    });
  });
});
