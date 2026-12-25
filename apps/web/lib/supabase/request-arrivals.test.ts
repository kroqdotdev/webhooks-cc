import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestScope } from "./requests";

// What a held request list looks at and reads (lib/waits): both leave out
// what is past the account's retention and past the endpoint's own.

let rows: object[] = [];
const calls: [string, ...unknown[]][] = [];

/** A PostgREST query that notes its filters and answers nothing. */
const query: unknown = new Proxy(
  {},
  {
    get: (_, name: string) => {
      if (name === "then") {
        return (resolve: (answer: unknown) => void) =>
          resolve({ data: rows, error: null, status: 200 });
      }
      return (...args: unknown[]) => {
        calls.push([name, ...args]);
        return query;
      };
    },
  }
);
vi.mock("./admin", () => ({ createAdminClient: () => ({ from: () => query }) }));

const { listArrivals, readArrivals } = await import("./requests");

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 20);
const scope = {
  endpoint: { id: "ep_1", ownerId: "u1", retentionDays: 1 },
  retention: { cutoff: NOW - 31 * DAY, exemptTeamBilled: true },
} as unknown as RequestScope;

beforeEach(() => {
  calls.length = 0;
  rows = [];
  vi.useFakeTimers({ now: NOW });
  return () => vi.useRealTimers();
});

describe.each([
  ["the look", () => listArrivals(scope, { from: 0, limit: 10 })],
  ["the newest", () => listArrivals(scope, { limit: 10 })],
  ["the read", () => readArrivals(scope, { ids: ["r1"] })],
])("%s", (_, run) => {
  it("leaves out captures past either retention", async () => {
    await run();
    expect(calls).toContainEqual([
      "or",
      `team_id.not.is.null,received_at.gte.${new Date(NOW - 31 * DAY).toISOString()}`,
    ]);
    expect(calls).toContainEqual(["gte", "received_at", new Date(NOW - DAY).toISOString()]);
  });
});

it("counts a local app's answer to a live capture beside the request's own size", async () => {
  const row = { id: "r1", received_at: "2026-12-19T12:00:00Z", size: 7, kind: "http" };
  rows = [row, { ...row, id: "r2", live_outcome: "answered" }];
  const sizes = (await listArrivals(scope, { limit: 10 })).map(({ size }) => size);
  expect(sizes).toEqual([7, 7 + 64 * 1024]);
});
