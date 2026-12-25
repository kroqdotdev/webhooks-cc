import { beforeEach, describe, expect, test, vi } from "vitest";

/**
 * Only the database is made up here, so these hold however the routes are
 * put together, and look at what each caller gets.
 */
const db = vi.hoisted(() => {
  type Row = Record<string, unknown> & { id: string; received_at: string };
  const state = { requests: [] as Row[], requestReads: 0 };

  const tables: Record<string, () => Record<string, unknown>[]> = {
    endpoints: () => [
      { id: "endpoint_1", user_id: "user_1", retention_days: null, disabled_at: null },
    ],
    users: () => [{ plan: "pro", retention_floor_days: null, retention_floor_until: null }],
    // Without it the switch cannot be read, and `wait` would be the plain list.
    ops_switches: () => [{ off: false }],
    requests: () => state.requests,
  };

  /** Honours the columns, `in`, `gte` and the order: the rest finds everything. */
  function from(table: string) {
    let rows = tables[table]();
    let columns: string[] = [];
    const query = {
      select(list: string) {
        columns = list.split(",").map((column) => column.trim());
        return query;
      },
      in(column: string, values: unknown[]) {
        rows = rows.filter((row) => values.includes(row[column]));
        return query;
      },
      gte(column: string, value: string) {
        rows = rows.filter((row) => Date.parse(String(row[column])) >= Date.parse(value));
        return query;
      },
      order(column: string, { ascending }: { ascending: boolean }) {
        if (column === "received_at") {
          rows = [...rows].sort(
            (a, b) =>
              (Date.parse(String(a[column])) - Date.parse(String(b[column]))) * (ascending ? 1 : -1)
          );
        }
        return query;
      },
      eq: () => query,
      or: () => query,
      limit: () => query,
      range: () => query,
      returns: () => query,
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null, status: 200 }),
      then(resolve: (answer: unknown) => void, reject: (error: unknown) => void) {
        if (table === "requests") state.requestReads++;
        const data = rows.map((row) =>
          Object.fromEntries(columns.map((column) => [column, row[column] ?? null]))
        );
        // Long enough for two calls made together to be reading at once.
        return new Promise((done) => setTimeout(done, 5))
          .then(() => ({ data, error: null, status: 200 }))
          .then(resolve, reject);
      },
    };
    return query;
  }

  const channel = {
    on: () => channel,
    subscribe: () => channel,
    teardown: () => {},
  };
  return {
    state,
    client: { from, channel: () => channel, removeChannel: async () => "ok" },
  };
});

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => db.client }));
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  serverEnv: () => ({ SUPABASE_URL: "http://supabase.test", SUPABASE_SERVICE_ROLE_KEY: "key" }),
}));
vi.mock("@/lib/api-auth", () => ({
  authenticateRequestRequireUser: async () => ({ success: true, userId: "user_1" }),
  validateBearerTokenWithPlan: async () => ({ userId: "user_1", plan: "pro" }),
}));

import { GET } from "./route";
import { GET as GET_PAGE } from "./paginated/route";

type Listed = { id: string; body?: string; bodyOmitted?: true };

const params = { params: Promise.resolve({ slug: "demo" }) };
const list = (query: string) =>
  GET(new Request(`https://webhooks.cc/api/endpoints/demo/requests?${query}`), params);
const page = (query: string) =>
  GET_PAGE(
    new Request(`https://webhooks.cc/api/endpoints/demo/requests/paginated?${query}`),
    params
  );

function capture(): string {
  const id = crypto.randomUUID();
  db.state.requests.push({
    id,
    endpoint_id: "endpoint_1",
    method: "POST",
    path: "/orders",
    headers: {},
    body: "the body",
    query_params: {},
    ip: "192.0.2.1",
    size: 8,
    received_at: new Date().toISOString(),
    kind: "http",
  });
  return id;
}

beforeEach(() => {
  db.state.requests = [];
  capture();
  db.state.requestReads = 0;
});

const WITH = { body: "the body" };
const WITHOUT = { bodyOmitted: true };
function bodyOf({ body, bodyOmitted }: Listed) {
  return {
    ...(body !== undefined ? { body } : {}),
    ...(bodyOmitted !== undefined ? { bodyOmitted } : {}),
  };
}

describe("the bodies parameter", () => {
  /**
   * `bodies` holds for every way of listing an endpoint's requests. Held
   * calls (`wait`) return before this route's own code and share one read
   * between those that wake together (lib/waits/respond.ts).
   */
  const ways: [string, (query: string) => Promise<Response>, string, (json: never) => Listed[]][] =
    [
      ["the list", list, "", (json) => json],
      ["have", list, "have=", (json: { requests: Listed[] }) => json.requests],
      ["wait", list, "wait=1", (json) => json],
      ["a page", page, "", (json: { items: Listed[] }) => json.items],
    ];

  test.each(ways)("%s leaves bodies out only when asked", async (_name, call, query, items) => {
    for (const [asked, expected] of [
      ["&bodies=false", WITHOUT],
      ["&bodies=true", WITH],
      ["", WITH],
    ] as const) {
      const response = await call(`${query}${asked}`);
      expect(response.status).toBe(200);
      expect(items((await response.json()) as never).map(bodyOf)).toEqual([expected]);
    }
  });

  test.each(ways)("%s refuses another value", async (_name, call, query) => {
    const response = await call(`${query}&bodies=no`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_bodies" });
    expect(db.state.requestReads).toBe(0);
  });

  test("two calls held together each get what they asked for", async () => {
    const first = await list("wait=1");
    const cursor = encodeURIComponent(first.headers.get("X-Wait-Cursor") ?? "");
    const id = capture();
    const answers = await Promise.all(
      ["&bodies=false", "&bodies=true", "&bodies=false", ""].map(async (asked) => {
        const response = await list(`wait=1&cursor=${cursor}${asked}`);
        const items = (await response.json()) as Listed[];
        return bodyOf(items.find((item) => item.id === id)!);
      })
    );
    expect(answers).toEqual([WITHOUT, WITH, WITHOUT, WITH]);
  });
});
