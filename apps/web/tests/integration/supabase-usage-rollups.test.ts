import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEndpointForUser } from "@/lib/supabase/endpoints";
import { adminClient, anonClient } from "./helpers/clients";
import { createTestAccount } from "./helpers/accounts";
import { captureWebhook } from "./helpers/capture";
import { activateTeam, createTestTeam, shareEndpoint } from "./helpers/teams";

const admin = adminClient();

const ts = Date.now();
const createdUserIds: string[] = [];
const createdTeamIds: string[] = [];
const createdEndpointIds: string[] = [];

async function createTestUser(label: string): Promise<string> {
  return createTestAccount(`test-rollup-${label}-${ts}@webhooks-test.local`, {
    track: createdUserIds,
  });
}

async function createTestEndpoint(userId: string) {
  const endpoint = await createEndpointForUser({ userId, name: "rollup endpoint" });
  createdEndpointIds.push(endpoint.id);
  return endpoint;
}

const capture = (slug: string, body = "{}") => captureWebhook(slug, { p_body: body });

async function statsFor(endpointId: string) {
  const { data, error } = await admin
    .from("endpoint_daily_stats")
    .select("day, user_id, team_id, captured, team_billed, quota_rejected, bytes")
    .eq("endpoint_id", endpointId);
  if (error) throw error;
  return data ?? [];
}

const today = new Date().toISOString().slice(0, 10);

afterAll(async () => {
  if (createdEndpointIds.length > 0) {
    await admin.from("endpoint_daily_stats").delete().in("endpoint_id", createdEndpointIds);
    await admin.from("requests").delete().in("endpoint_id", createdEndpointIds);
    await admin.from("team_endpoints").delete().in("endpoint_id", createdEndpointIds);
    await admin.from("endpoints").delete().in("id", createdEndpointIds);
  }
  if (createdTeamIds.length > 0) {
    await admin.from("teams").delete().in("id", createdTeamIds);
  }
  for (const userId of createdUserIds) {
    await admin.auth.admin.deleteUser(userId);
  }
});

describe("endpoint_daily_stats", () => {
  let ownerId: string;

  beforeAll(async () => {
    ownerId = await createTestUser("owner");
  });

  it("counts captures and bytes per endpoint per UTC day", async () => {
    const endpoint = await createTestEndpoint(ownerId);
    expect((await capture(endpoint.slug, "abc")).status).toBe("ok");
    expect((await capture(endpoint.slug, "abcdef")).status).toBe("ok");

    expect(await statsFor(endpoint.id)).toEqual([
      {
        day: today,
        user_id: ownerId,
        team_id: null,
        captured: 2,
        team_billed: 0,
        quota_rejected: 0,
        bytes: 9,
      },
    ]);
  });

  it("counts quota rejections separately from captures", async () => {
    const userId = await createTestUser("exhausted");
    const endpoint = await createTestEndpoint(userId);
    expect((await capture(endpoint.slug)).status).toBe("ok");

    const { error } = await admin
      .from("users")
      .update({ requests_used: 50, request_limit: 50 })
      .eq("id", userId);
    if (error) throw error;

    expect((await capture(endpoint.slug)).status).toBe("quota_exceeded");
    expect((await capture(endpoint.slug)).status).toBe("quota_exceeded");

    const [row] = await statsFor(endpoint.id);
    expect(row).toMatchObject({ captured: 1, quota_rejected: 2 });
  });

  it("records team-billed captures with the billing team", async () => {
    const teamId = await createTestTeam(ownerId, { track: createdTeamIds });
    await activateTeam(teamId, 1);

    const endpoint = await createTestEndpoint(ownerId);
    expect((await capture(endpoint.slug)).status).toBe("ok");

    await shareEndpoint(teamId, endpoint.id, ownerId);

    expect((await capture(endpoint.slug)).status).toBe("ok");

    const [row] = await statsFor(endpoint.id);
    expect(row).toMatchObject({ captured: 2, team_billed: 1, team_id: teamId });
  });

  it("keeps history after the endpoint is deleted", async () => {
    const endpoint = await createTestEndpoint(ownerId);
    expect((await capture(endpoint.slug)).status).toBe("ok");

    const { error } = await admin.from("endpoints").delete().eq("id", endpoint.id);
    if (error) throw error;

    const [row] = await statsFor(endpoint.id);
    expect(row).toMatchObject({ captured: 1, user_id: ownerId });
  });
});

describe("audit_events and endpoint_daily_stats access", () => {
  it("are not readable or writable by anon", async () => {
    const anon = anonClient();

    for (const table of ["audit_events", "endpoint_daily_stats"] as const) {
      const { error } = await anon.from(table).select("*").limit(1);
      expect(error, `${table} select`).not.toBeNull();
    }

    const { error: insertError } = await anon
      .from("audit_events")
      .insert({ actor_type: "system", action: "test.anon_insert" });
    expect(insertError).not.toBeNull();
  });
});
