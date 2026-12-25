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

      for (const method of ["not", "order", "limit", "returns", "select", "neq"] as const) {
        builder[method] = chain;
      }
      builder.or = (filter: string) => {
        filters.push(["or", "", filter]);
        return builder;
      };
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
                team_id: TEAM,
                endpoint_id: "ep_1",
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
                team_id: TEAM,
                endpoint_id: "ep_2",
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
    expect(shares?.filters).toEqual([
      ["eq", "team_id", TEAM],
      ["or", "", "shared_at.gt.-infinity"],
    ]);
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
  const CREATED = "2026-10-01T10:00:00.123456+00:00";
  const endpoint = (n: number, ...teams: string[]) => ({
    id: `ep_${n}`,
    created_at: CREATED,
    team_endpoints: teams.map((team) => ({ team_id: team, teams: { name: `Team ${team}` } })),
  });
  const page = (from: number, count: number) => ({
    data: Array.from({ length: count }, (_, i) => endpoint(from + i, "a")),
  });

  // A filter on an embedded table cannot drive the query: PostgREST looks the
  // embedded row up once per outer row, so asking team_endpoints for shares
  // whose endpoint has this owner read every customer's shares.
  test("starts from the owner's endpoints, not from every share", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({
        "endpoints:select": [{ data: [endpoint(1, "a", "b"), endpoint(2, "a")] }],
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
      {
        table: "endpoints",
        op: "select",
        filters: [
          ["eq", "user_id", "user_1"],
          ["or", "", "created_at.gt.-infinity"],
        ],
      },
    ]);
  });

  test("reads on past PostgREST's 1,000 rows, from the last row it got", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({ "endpoints:select": [page(0, 1000), page(1000, 1000), page(2000, 5)] })
    );

    const shares = await getShareMetadataForOwnedEndpoints("user_1");
    expect(shares.size).toBe(2005);
    expect(recorded.map((call) => call.filters.at(-1)![2])).toEqual([
      "created_at.gt.-infinity",
      ...["ep_999", "ep_1999"].map(
        (id) => `and(created_at.gt."${CREATED}"),and(created_at.eq."${CREATED}",id.gt."${id}")`
      ),
    ]);
  });

  test("reads on when PostgREST's own cap is lower than the page", async () => {
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({ "endpoints:select": [page(0, 600), page(600, 600), page(1200, 100)] })
    );

    const shares = await getShareMetadataForOwnedEndpoints("user_1");
    expect(shares.size).toBe(1300);
  });

  test("a database error on a later page propagates", async () => {
    const dbError = { code: "57014", message: "canceling statement" };
    mockFns.createAdminClient.mockReturnValue(
      createFakeAdmin({ "endpoints:select": [page(0, 1000), { error: dbError }] })
    );

    await expect(getShareMetadataForOwnedEndpoints("user_1")).rejects.toBe(dbError);
  });
});
