import { beforeEach, describe, expect, test, vi } from "vitest";

const mockFns = vi.hoisted(() => ({ createAdminClient: vi.fn() }));

vi.mock("./admin", () => ({ createAdminClient: mockFns.createAdminClient }));

import { createFakeAdmin, recorded } from "@/tests/fakes/recorded-queries";
import { TEAM_INACTIVE_MESSAGE, hasActiveTeamMembership, requireActiveTeam } from "./teams-gating";

beforeEach(() => {
  recorded.length = 0;
  vi.clearAllMocks();
});

describe("requireActiveTeam", () => {
  test("passes a subscribed team", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({ "teams:select": [{ data: { subscription_status: "active" } }] })
    );

    await expect(requireActiveTeam("team_1")).resolves.toBeNull();
  });

  test("rejects a team without a subscription", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({ "teams:select": [{ data: { subscription_status: null } }] })
    );

    await expect(requireActiveTeam("team_1")).resolves.toBe(TEAM_INACTIVE_MESSAGE);
  });

  test("reports a missing team", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({ "teams:select": [{ data: null }] })
    );

    await expect(requireActiveTeam("team_1")).resolves.toBe("Team not found");
  });

  test("a past_due team is still usable", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({ "teams:select": [{ data: { subscription_status: "past_due" } }] })
    );

    await expect(requireActiveTeam("team_1")).resolves.toBeNull();
  });
});

describe("hasActiveTeamMembership", () => {
  test("is true when one of the user's teams is subscribed", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "team_members:select": [{ data: [{ team_id: "team_1" }, { team_id: "team_2" }] }],
        "teams:select": [{ data: [{ id: "team_2" }] }],
      })
    );

    await expect(hasActiveTeamMembership("user_1")).resolves.toBe(true);
  });

  test("is false when every team is unsubscribed", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "team_members:select": [{ data: [{ team_id: "team_1" }] }],
        "teams:select": [{ data: [] }],
      })
    );

    await expect(hasActiveTeamMembership("user_1")).resolves.toBe(false);
  });

  test("skips the team lookup for a user with no memberships", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({ "team_members:select": [{ data: [] }] })
    );

    await expect(hasActiveTeamMembership("user_1")).resolves.toBe(false);
    expect(recorded.map((call) => call.table)).toEqual(["team_members"]);
  });
});
