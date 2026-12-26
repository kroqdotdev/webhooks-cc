import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { listEndpointsForUser } from "@/lib/supabase/endpoints";
import {
  getSharedEndpointsForUser,
  getShareMetadataForOwnedEndpoints,
  listTeamEndpoints,
} from "@/lib/supabase/teams-endpoints";
import { replayRequests } from "@/lib/replay";
import type { Database } from "@/lib/supabase/database";

/*
 * Accounts and teams with more endpoints than one `.in()` filter carries: the
 * ids ride in the URL, PostgREST echoes them in a header, and past about 420
 * the read fails (lib/supabase/in-chunks.ts). 1,100 is also more than
 * PostgREST returns at once, so every list here takes two pages.
 */

const COUNT = 1100;
/** PostgREST's cap on one answer (max rows). */
const MAX_ROWS = 1000;

const admin = createClient<Database>(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { autoRefreshToken: false, persistSession: false } }
);

const ts = Date.now();
let ownerId: string;
let memberId: string;
let outsiderId: string;
let teamId: string;
let lapsedTeamId: string;
/** Every endpoint of the owner's, in the order they were shared. */
let endpoints: { id: string; slug: string }[];

async function createUser(name: string): Promise<string> {
  const { data, error } = await admin.auth.admin.createUser({
    email: `test-many-endpoints-${name}-${ts}@webhooks-test.local`,
    password: "TestPassword123!",
    email_confirm: true,
  });
  if (error) throw error;
  return data.user!.id;
}

async function createTeam(name: string, status: "active" | null): Promise<string> {
  const { data, error } = await admin
    .from("teams")
    .insert({ name, created_by: ownerId, subscription_status: status, seats: status ? 2 : 0 })
    .select("id")
    .single();
  if (error) throw error;
  const { error: memberError } = await admin.from("team_members").insert([
    { team_id: data.id, user_id: ownerId, role: "owner" },
    { team_id: data.id, user_id: memberId, role: "member" },
  ]);
  if (memberError) throw memberError;
  return data.id;
}

beforeAll(async () => {
  [ownerId, memberId, outsiderId] = await Promise.all(
    ["owner", "member", "outsider"].map(createUser)
  );
  teamId = await createTeam("Many Endpoints", "active");
  lapsedTeamId = await createTeam("Many Endpoints Lapsed", null);

  endpoints = [];
  for (let from = 0; from < COUNT; from += 550) {
    const { data, error } = await admin
      .from("endpoints")
      .insert(
        Array.from({ length: 550 }, (_, i) => ({
          user_id: ownerId,
          slug: `many-${ts}-${from + i}`,
          name: `Endpoint ${from + i}`,
        }))
      )
      .select("id, slug");
    if (error) throw error;
    endpoints.push(...data);
  }

  // The shares around the page boundary were made at the same moment, which
  // leaves their order to the endpoint's id.
  const tied = (i: number) => i >= 990 && i < 1010;
  endpoints.splice(990, 20, ...endpoints.slice(990, 1010).sort((x, y) => (x.id < y.id ? -1 : 1)));
  const sharedAt = (i: number) => new Date(ts - (COUNT - (tied(i) ? 990 : i)) * 1000).toISOString();
  const { error: shareError } = await admin.from("team_endpoints").insert([
    ...endpoints.map((endpoint, i) => ({
      team_id: teamId,
      endpoint_id: endpoint.id,
      shared_by: ownerId,
      shared_at: sharedAt(i),
    })),
    // The first ones are shared with a team without a subscription as well.
    ...endpoints.slice(0, 10).map((endpoint, i) => ({
      team_id: lapsedTeamId,
      endpoint_id: endpoint.id,
      shared_by: ownerId,
      shared_at: sharedAt(COUNT + i),
    })),
  ]);
  if (shareError) throw shareError;
});

afterAll(async () => {
  await admin.from("teams").delete().in("id", [teamId, lapsedTeamId].filter(Boolean));
  if (ownerId) await admin.from("endpoints").delete().eq("user_id", ownerId);
  for (const id of [ownerId, memberId, outsiderId]) {
    if (id) await admin.auth.admin.deleteUser(id);
  }
});

describe(`an account with ${COUNT} endpoints`, () => {
  it("lists the owner's endpoints and every team each is shared with", async () => {
    const [owned, shares] = await Promise.all([
      listEndpointsForUser(ownerId),
      getShareMetadataForOwnedEndpoints(ownerId),
    ]);
    // The list of owned endpoints itself still stops at PostgREST's cap.
    expect(owned).toHaveLength(MAX_ROWS);
    expect(shares.size).toBe(COUNT);
    const team = { teamId, teamName: "Many Endpoints" };
    const lapsed = { teamId: lapsedTeamId, teamName: "Many Endpoints Lapsed" };
    expect(shares.get(endpoints[0].id)).toEqual([team, lapsed]);
    expect(shares.get(endpoints[COUNT - 1].id)).toEqual([team]);
  });

  it("lists them for a team member, in share order, without the lapsed team", async () => {
    const shared = await getSharedEndpointsForUser(memberId);
    expect(shared.map((endpoint) => endpoint.slug)).toEqual(endpoints.map((e) => e.slug));
    expect(shared.every((endpoint) => endpoint.fromTeams.length === 1)).toBe(true);
    expect(shared[0]).toMatchObject({
      ownerId,
      fromTeam: { teamId, teamName: "Many Endpoints" },
      forwardEnabled: false,
    });
  });

  it("lists them on the team page with their owner", async () => {
    const listed = await listTeamEndpoints(memberId, teamId);
    expect(listed!.map((endpoint) => endpoint.slug)).toEqual(endpoints.map((e) => e.slug));
    expect(listed![0]).toMatchObject({
      ownerId,
      ownerEmail: `test-many-endpoints-owner-${ts}@webhooks-test.local`,
      sharedBy: ownerId,
    });
  });

  it("shows nothing to an outsider, and the owner none of their own as shared", async () => {
    await expect(getSharedEndpointsForUser(outsiderId)).resolves.toEqual([]);
    await expect(listTeamEndpoints(outsiderId, teamId)).resolves.toBeNull();
    await expect(getShareMetadataForOwnedEndpoints(outsiderId)).resolves.toEqual(new Map());
    await expect(getShareMetadataForOwnedEndpoints(memberId)).resolves.toEqual(new Map());
    await expect(getSharedEndpointsForUser(ownerId)).resolves.toEqual([]);
  });

  it("keeps every other endpoint when shares are removed between two pages", async () => {
    const removed = endpoints.slice(0, 5);
    const realFetch = globalThis.fetch;
    let pages = 0;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await realFetch(input, init);
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/team_endpoints?") && (init?.method ?? "GET") === "GET" && ++pages === 1) {
        spy.mockRestore();
        const { error } = await admin
          .from("team_endpoints")
          .delete()
          .eq("team_id", teamId)
          .in(
            "endpoint_id",
            removed.map((endpoint) => endpoint.id)
          );
        if (error) throw error;
      }
      return response;
    });
    try {
      const listed = await listTeamEndpoints(memberId, teamId);
      expect(pages).toBe(1);
      expect(listed!.map((endpoint) => endpoint.slug)).toEqual(endpoints.map((e) => e.slug));
    } finally {
      spy.mockRestore();
    }
  });
});

describe("a replay of 500 requests", () => {
  it("reads what is waiting for its parse without failing", async () => {
    const endpointId = endpoints[0].id;
    const { data, error } = await admin
      .from("requests")
      .insert(
        Array.from({ length: 500 }, () => ({
          endpoint_id: endpointId,
          user_id: ownerId,
          method: "POST",
          path: "/",
          headers: {},
          query_params: {},
          ip: "203.0.113.7",
          size: 0,
        }))
      )
      .select("id");
    if (error) throw error;
    // The endpoint has no destinations, so nothing is queued or sent.
    await expect(
      replayRequests(
        endpointId,
        data.map((row) => row.id)
      )
    ).resolves.toBe(0);
    // Slow on a busy machine: 500 inserts, each with its triggers.
  }, 120_000);
});
