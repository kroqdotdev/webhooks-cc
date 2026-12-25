import { beforeEach, describe, expect, test, vi } from "vitest";

const mockFns = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  requireActiveTeam: vi.fn(),
}));

vi.mock("./admin", () => ({
  createAdminClient: mockFns.createAdminClient,
}));

vi.mock("./teams-gating", () => ({
  requireActiveTeam: mockFns.requireActiveTeam,
}));

import { getShareMetadataForOwnedEndpoints, listTeamEndpoints } from "./teams-endpoints";

// ---------------------------------------------------------------------------
// Minimal supabase-js query-builder double (same shape as
// teams-invites.test.ts). Responses are queued per `${table}:${operation}`
// and consumed in call order; filters are recorded for assertions.
// ---------------------------------------------------------------------------

interface QueryResult {
  data?: unknown;
  error?: unknown;
}

interface RecordedCall {
  table: string;
  op: string;
  filters: [string, string, unknown][];
}

let recorded: RecordedCall[] = [];

function createFakeAdmin(responses: Record<string, QueryResult[]>) {
  return {
    from(table: string) {
      let op = "select";
      const filters: [string, string, unknown][] = [];

      const take = (): QueryResult => {
        const queue = responses[`${table}:${op}`];
        return { data: null, error: null, ...queue?.shift() };
      };

      const builder: Record<string, unknown> = {};
      const chain = () => builder;

      for (const method of [
        "not",
        "order",
        "limit",
        "range",
        "returns",
        "select",
        "neq",
      ] as const) {
        builder[method] = chain;
      }
      for (const method of ["eq", "is", "in"] as const) {
        builder[method] = (column: string, value: unknown) => {
          filters.push([method, column, value]);
          return builder;
        };
      }
      for (const method of ["insert", "update", "delete"] as const) {
        builder[method] = () => {
          op = method;
          return builder;
        };
      }

      const settle = () => {
        recorded.push({ table, op, filters });
        return Promise.resolve(take());
      };

      builder.maybeSingle = settle;
      builder.single = settle;
      builder.then = (
        onFulfilled?: (value: QueryResult) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) => settle().then(onFulfilled, onRejected);

      return builder;
    },
  };
}

const TEAM = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  recorded = [];
  vi.clearAllMocks();
});

describe("listTeamEndpoints", () => {
  test("returns every share in share order with owner details", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "team_members:select": [{ data: { id: "member_1" } }],
        "team_endpoints:select": [
          {
            data: [
              {
                shared_by: "user_2",
                shared_at: "2026-10-01T10:00:00Z",
                endpoints: {
                  id: "ep_1",
                  user_id: "user_2",
                  slug: "acme-one",
                  name: "Acme",
                  request_count: 42,
                  disabled_at: "2026-11-01T00:00:00Z",
                  users: { email: "member@example.com", name: null },
                },
              },
              {
                shared_by: "user_1",
                shared_at: "2026-10-02T10:00:00Z",
                endpoints: {
                  id: "ep_2",
                  user_id: "user_1",
                  slug: "acme-two",
                  name: null,
                  request_count: 0,
                  disabled_at: null,
                  users: { email: "owner@example.com", name: "Owner" },
                },
              },
            ],
          },
        ],
      })
    );

    await expect(listTeamEndpoints("user_1", TEAM)).resolves.toEqual([
      {
        id: "ep_1",
        slug: "acme-one",
        name: "Acme",
        ownerId: "user_2",
        ownerName: null,
        ownerEmail: "member@example.com",
        sharedBy: "user_2",
        sharedAt: Date.parse("2026-10-01T10:00:00Z"),
        requestCount: 42,
        turnedOff: true,
        turnedOffAt: Date.parse("2026-11-01T00:00:00Z"),
      },
      {
        id: "ep_2",
        slug: "acme-two",
        name: null,
        ownerId: "user_1",
        ownerName: "Owner",
        ownerEmail: "owner@example.com",
        sharedBy: "user_1",
        sharedAt: Date.parse("2026-10-02T10:00:00Z"),
        requestCount: 0,
        turnedOff: false,
        turnedOffAt: null,
      },
    ]);

    const shares = recorded.find((c) => c.table === "team_endpoints");
    expect(shares?.filters).toEqual([["eq", "team_id", TEAM]]);
    // Metadata only: a suspended team still lists its shares.
    expect(mockFns.requireActiveTeam).not.toHaveBeenCalled();
  });

  test("returns null for a non-member and reads no shares", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "team_members:select": [{ data: null }],
      })
    );

    await expect(listTeamEndpoints("user_9", TEAM)).resolves.toBeNull();
    expect(recorded.map((c) => c.table)).toEqual(["team_members"]);
  });

  test("returns null for a malformed team id without a query", async () => {
    mockFns.createAdminClient.mockReturnValue(createFakeAdmin({}));

    await expect(listTeamEndpoints("user_1", "not-a-uuid")).resolves.toBeNull();
    expect(recorded).toEqual([]);
  });

  test("returns an empty list when nothing is shared", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "team_members:select": [{ data: { id: "member_1" } }],
        "team_endpoints:select": [{ data: [] }],
      })
    );

    await expect(listTeamEndpoints("user_1", TEAM)).resolves.toEqual([]);
  });

  test("a database error propagates", async () => {
    const dbError = { code: "57014", message: "canceling statement" };
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "team_members:select": [{ data: { id: "member_1" } }],
        "team_endpoints:select": [{ error: dbError }],
      })
    );

    await expect(listTeamEndpoints("user_1", TEAM)).rejects.toBe(dbError);
  });
});

describe("getShareMetadataForOwnedEndpoints", () => {
  const share = (n: number, team: string) => ({
    team_id: team,
    endpoint_id: `ep_${n}`,
    teams: { name: `Team ${team}` },
    endpoints: { user_id: "user_1" },
  });

  test("filters by the owner, never by a list of endpoint ids", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "team_endpoints:select": [{ data: [share(1, "a"), share(2, "a"), share(1, "b")] }],
      })
    );

    await expect(getShareMetadataForOwnedEndpoints("user_1")).resolves.toEqual(
      new Map([
        [
          "ep_1",
          [
            { teamId: "a", teamName: "Team a" },
            { teamId: "b", teamName: "Team b" },
          ],
        ],
        ["ep_2", [{ teamId: "a", teamName: "Team a" }]],
      ])
    );
    expect(recorded).toEqual([
      { table: "team_endpoints", op: "select", filters: [["eq", "endpoints.user_id", "user_1"]] },
    ]);
  });

  test("reads on past PostgREST's 1,000 rows", async () => {
    const page = (from: number, count: number) => ({
      data: Array.from({ length: count }, (_, i) => share(from + i, "a")),
    });
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({ "team_endpoints:select": [page(0, 1000), page(1000, 1000), page(2000, 5)] })
    );

    const shares = await getShareMetadataForOwnedEndpoints("user_1");
    expect(shares.size).toBe(2005);
    expect(recorded).toHaveLength(3);
  });

  test("a database error on a later page propagates", async () => {
    const dbError = { code: "57014", message: "canceling statement" };
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "team_endpoints:select": [
          { data: Array.from({ length: 1000 }, (_, i) => share(i, "a")) },
          { error: dbError },
        ],
      })
    );

    await expect(getShareMetadataForOwnedEndpoints("user_1")).rejects.toBe(dbError);
  });
});
