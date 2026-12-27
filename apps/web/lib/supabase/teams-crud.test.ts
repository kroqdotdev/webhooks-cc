import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const mockFns = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  revokePlanSubscription: vi.fn(),
  revokeAllAddons: vi.fn(),
}));

vi.mock("./admin", () => ({
  createAdminClient: mockFns.createAdminClient,
}));

vi.mock("./team-billing", () => ({
  revokePlanSubscription: mockFns.revokePlanSubscription,
  isComplimentaryTeam: (team: {
    polar_subscription_id: string | null;
    subscription_status: string | null;
  }) => team.polar_subscription_id === null && team.subscription_status !== null,
}));

vi.mock("./capacity-billing", () => ({
  revokeAllAddons: mockFns.revokeAllAddons,
}));

import { createFakeAdmin, recorded, type QueryResult } from "@/tests/fakes/recorded-queries";
import { createTeam, deleteTeam, listTeamsForUser, updateTeam } from "./teams-crud";

const OWNER_MEMBERSHIP: QueryResult = { data: { role: "owner" } };

const deletedTeam = () => recorded.some((call) => call.table === "teams" && call.op === "delete");

beforeEach(() => {
  recorded.length = 0;
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const NEW_TEAM_ROW = {
  id: "team_1",
  name: "Acme",
  created_by: "user_1",
  created_at: "2026-01-01T00:00:00Z",
  subscription_status: null,
  polar_subscription_id: null,
  seats: 0,
  requests_used: 0,
  request_limit: 0,
  block_requests: 0,
  period_end: null,
  cancel_at_period_end: false,
  pending_seats: null,
  business: false,
  billing_interval: null,
  billing_period_end: null,
  pending_plan: null,
  pending_interval: null,
};

const CREATED = {
  id: "team_1",
  name: "Acme",
  created_by: "user_1",
  created_at: "2026-01-01T00:00:00Z",
};

describe("createTeam", () => {
  test("creates a suspended, seatless team without checking the caller's plan", async () => {
    const admin = createFakeAdmin({ "teams:select": [{ data: NEW_TEAM_ROW }] }, CREATED);
    mockFns.createAdminClient.mockReturnValue(admin);

    const result = await createTeam("user_1", "Acme");

    expect(result).toMatchObject({
      id: "team_1",
      name: "Acme",
      role: "owner",
      memberCount: 1,
      suspended: true,
      subscriptionStatus: null,
      seats: 0,
      requestsUsed: 0,
      requestLimit: 0,
      periodEnd: null,
      cancelAtPeriodEnd: false,
      complimentary: false,
    });
    expect(admin.rpc).toHaveBeenCalledWith("create_team_with_owner", {
      p_user_id: "user_1",
      p_name: "Acme",
    });
  });

  test("returns a staff owner's team live and complimentary, as the database made it", async () => {
    const periodEnd = "2026-02-01T00:00:00Z";
    const admin = createFakeAdmin(
      {
        "teams:select": [
          {
            data: {
              ...NEW_TEAM_ROW,
              subscription_status: "active",
              business: true,
              seats: 10,
              request_limit: 2_500_000,
              billing_interval: "month",
              period_end: periodEnd,
            },
          },
        ],
      },
      CREATED
    );
    mockFns.createAdminClient.mockReturnValue(admin);

    const result = await createTeam("user_1", "Acme");

    expect(result).toMatchObject({
      suspended: false,
      subscriptionStatus: "active",
      business: true,
      seats: 10,
      requestLimit: 2_500_000,
      periodEnd: Date.parse(periodEnd),
      complimentary: true,
    });
  });
});

describe("listTeamsForUser", () => {
  test("maps billing state and leaves an unsubscribed period end null", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "team_members:select": [
          { data: [{ team_id: "team_1", role: "owner" }] },
          { data: [{ team_id: "team_1" }, { team_id: "team_1" }] },
        ],
        "teams:select": [
          {
            data: [
              {
                id: "team_1",
                name: "Acme",
                created_by: "user_1",
                created_at: "2026-01-01T00:00:00Z",
                subscription_status: null,
                seats: 0,
                requests_used: 0,
                request_limit: 0,
                period_end: null,
                cancel_at_period_end: false,
              },
            ],
          },
        ],
      })
    );

    const [team] = await listTeamsForUser("user_1");

    expect(team).toMatchObject({
      id: "team_1",
      memberCount: 2,
      role: "owner",
      suspended: true,
      subscriptionStatus: null,
      periodEnd: null,
    });
  });

  test("reports a subscribed team as active with its seat allowance", async () => {
    const periodEnd = "2026-09-01T00:00:00Z";
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "team_members:select": [
          { data: [{ team_id: "team_1", role: "member" }] },
          { data: [{ team_id: "team_1" }] },
        ],
        "teams:select": [
          {
            data: [
              {
                id: "team_1",
                name: "Acme",
                created_by: "user_1",
                created_at: "2026-01-01T00:00:00Z",
                subscription_status: "active",
                polar_subscription_id: "sub_1",
                seats: 3,
                requests_used: 42,
                request_limit: 300_000,
                block_requests: 50_000,
                period_end: periodEnd,
                cancel_at_period_end: true,
              },
            ],
          },
        ],
      })
    );

    const [team] = await listTeamsForUser("user_2");

    expect(team).toMatchObject({
      role: "member",
      suspended: false,
      subscriptionStatus: "active",
      seats: 3,
      requestsUsed: 42,
      // Monthly blocks count in the pool's allowance.
      requestLimit: 350_000,
      blockRequests: 50_000,
      periodEnd: Date.parse(periodEnd),
      cancelAtPeriodEnd: true,
      complimentary: false,
    });
  });
});

test("updateTeam is for the owner: a member renames nothing", async () => {
  mockFns.createAdminClient.mockReturnValue(
    createFakeAdmin({ "team_members:select": [{ data: { role: "member" } }] })
  );

  await expect(updateTeam("user_2", "team_1", "Renamed")).resolves.toBe(false);
  expect(recorded.map((call) => call.table)).toEqual(["team_members"]);
});

describe("deleteTeam", () => {
  test("revokes the Polar subscription before deleting the team", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "team_members:select": [OWNER_MEMBERSHIP],
        "teams:select": [{ data: { polar_subscription_id: "sub_123" } }],
        "teams:delete": [{ data: { id: "team_1" } }],
      })
    );
    mockFns.revokePlanSubscription.mockImplementation(() => {
      // The delete must not have run yet: once the row is gone, a failed
      // revoke would leave an orphaned subscription with no stored id.
      expect(deletedTeam()).toBe(false);
      return Promise.resolve();
    });

    await expect(deleteTeam("user_1", "team_1")).resolves.toBe(true);
    expect(mockFns.revokeAllAddons).toHaveBeenCalledWith({ kind: "team", teamId: "team_1" });
    expect(mockFns.revokePlanSubscription).toHaveBeenCalledWith("sub_123");
    expect(deletedTeam()).toBe(true);
  });

  test("aborts the deletion when an add-on cannot be ended, so Polar never keeps charging", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "team_members:select": [OWNER_MEMBERSHIP],
        "teams:select": [{ data: { polar_subscription_id: "sub_123" } }],
        "teams:delete": [{ data: { id: "team_1" } }],
      })
    );
    mockFns.revokeAllAddons.mockRejectedValueOnce(new Error("polar down"));

    await expect(deleteTeam("user_1", "team_1")).rejects.toThrow("polar down");
    expect(mockFns.revokePlanSubscription).not.toHaveBeenCalled();
    expect(deletedTeam()).toBe(false);
  });

  test("skips the revoke when the team never subscribed", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "team_members:select": [OWNER_MEMBERSHIP],
        "teams:select": [{ data: { polar_subscription_id: null } }],
        "teams:delete": [{ data: { id: "team_1" } }],
      })
    );

    await expect(deleteTeam("user_1", "team_1")).resolves.toBe(true);
    expect(mockFns.revokePlanSubscription).not.toHaveBeenCalled();
  });

  test("aborts the deletion when the revoke fails, so the owner can retry", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "team_members:select": [OWNER_MEMBERSHIP],
        "teams:select": [{ data: { polar_subscription_id: "sub_123" } }],
        "teams:delete": [{ data: { id: "team_1" } }],
      })
    );
    mockFns.revokePlanSubscription.mockRejectedValue(new Error("polar down"));

    await expect(deleteTeam("user_1", "team_1")).rejects.toThrow("polar down");
    expect(deletedTeam()).toBe(false);
  });

  test("does not touch Polar when the caller is not the owner", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({ "team_members:select": [{ data: { role: "member" } }] })
    );

    await expect(deleteTeam("user_2", "team_1")).resolves.toBe(false);
    expect(deletedTeam()).toBe(false);
    expect(mockFns.revokePlanSubscription).not.toHaveBeenCalled();
  });
});
