import { beforeEach, describe, expect, test, vi } from "vitest";

const mockFns = vi.hoisted(() => ({
  listRequestsForEndpointByUser: vi.fn(),
  listRequestChangesForEndpointByUser: vi.fn(),
  listPaginatedRequestsForEndpointByUser: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({
  authenticateRequestRequireUser: async () => ({ success: true, userId: "user_1" }),
}));

vi.mock("@/lib/supabase/requests", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/requests")>();
  return {
    parseBodiesParam: actual.parseBodiesParam,
    parseExtractsParam: actual.parseExtractsParam,
    clearRequestsForEndpointByUser: vi.fn(),
    withEmailExtracts: vi.fn(),
    ...mockFns,
  };
});

import { GET } from "./route";
import { GET as GET_PAGE } from "./paginated/route";

const params = { params: Promise.resolve({ slug: "demo" }) };
const list = (query: string) =>
  GET(new Request(`https://webhooks.cc/api/endpoints/demo/requests?${query}`), params);
const page = (query: string) =>
  GET_PAGE(
    new Request(`https://webhooks.cc/api/endpoints/demo/requests/paginated?${query}`),
    params
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockFns.listRequestsForEndpointByUser.mockResolvedValue([]);
  mockFns.listRequestChangesForEndpointByUser.mockResolvedValue({ recent: [], requests: [] });
  mockFns.listPaginatedRequestsForEndpointByUser.mockResolvedValue({ items: [], hasMore: false });
});

/**
 * `bodies` holds for every way of listing an endpoint's requests. The `wait`
 * cases are here because holding the list open (`wait`) is being added by
 * another branch, which returns before this one's code and merges without a
 * conflict: until that path passes `bodies` on, they fail. Fix the route
 * then, not these tests.
 */
describe("the bodies parameter", () => {
  const ways: [string, (query: string) => Promise<Response>, string, () => unknown[][]][] = [
    ["the list", list, "", () => mockFns.listRequestsForEndpointByUser.mock.calls],
    ["have", list, "have=", () => mockFns.listRequestChangesForEndpointByUser.mock.calls],
    ["wait", list, "wait=1", () => mockFns.listRequestsForEndpointByUser.mock.calls],
    ["a page", page, "", () => mockFns.listPaginatedRequestsForEndpointByUser.mock.calls],
  ];

  test.each(ways)("%s leaves bodies out only when asked", async (_name, call, query, calls) => {
    expect((await call(`${query}&bodies=false`)).status).toBe(200);
    expect((await call(`${query}&bodies=true`)).status).toBe(200);
    expect((await call(query)).status).toBe(200);
    expect(calls().map(([input]) => (input as { bodies: boolean }).bodies)).toEqual([
      false,
      true,
      true,
    ]);
  });

  test.each(ways)("%s refuses another value", async (_name, call, query, calls) => {
    const response = await call(`${query}&bodies=no`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_bodies" });
    expect(calls()).toEqual([]);
  });
});
