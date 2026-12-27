import { beforeEach, expect, it, vi } from "vitest";
import { createFakeAdmin, recorded, type QueryResult } from "@/tests/fakes/recorded-queries";

let answer: QueryResult = {};
vi.mock("./admin", () => ({
  createAdminClient: () => createFakeAdmin({ "team_members:select": [answer] }),
}));

import { teamRole } from "./team-role";

beforeEach(() => {
  recorded.length = 0;
});

it("asks for this user in this team, and answers null for a stranger", async () => {
  answer = { data: { role: "owner" } };
  expect(await teamRole("team_1", "user_1")).toBe("owner");
  expect(recorded[0].filters).toEqual([
    ["eq", "team_id", "team_1"],
    ["eq", "user_id", "user_1"],
  ]);
  answer = { data: null };
  expect(await teamRole("team_1", "user_2")).toBeNull();
});

it("throws when the role could not be read, rather than answering that there is none", async () => {
  const error = { code: "57014", message: "canceling statement due to statement timeout" };
  answer = { error };
  await expect(teamRole("team_1", "user_1")).rejects.toBe(error);
});
