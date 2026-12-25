import { beforeEach, describe, expect, test, vi } from "vitest";

const listRequestsForSandboxEndpoint = vi.hoisted(() => vi.fn());

vi.mock("@/lib/agent/sandbox", () => ({
  authenticateSandbox: async () => ({ ok: true, registration: { id: "agent_1" } }),
  sandboxNotFound: () => Response.json({ error: "not_found" }, { status: 404 }),
}));
vi.mock("@/lib/supabase/endpoints", () => ({
  getSandboxEndpointBySlug: async () => ({ id: "endpoint_1" }),
}));
vi.mock("@/lib/supabase/requests", () => ({ listRequestsForSandboxEndpoint }));

import { GET } from "./route";

const list = (query: string) =>
  GET(new Request(`https://webhooks.cc/api/agent/sandbox/endpoints/demo/requests${query}`), {
    params: Promise.resolve({ slug: "demo" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  listRequestsForSandboxEndpoint.mockResolvedValue([{ id: "request_1", body: "the body" }]);
});

describe("the bodies parameter of a sandbox list", () => {
  test.each(["false", "no", ""])("refuses bodies=%s, which it cannot honour", async (bodies) => {
    const response = await list(`?bodies=${bodies}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_request" });
    expect(listRequestsForSandboxEndpoint).not.toHaveBeenCalled();
  });

  test.each(["", "?bodies=true"])("lists with bodies for %j", async (query) => {
    const response = await list(query);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ id: "request_1", body: "the body" }]);
  });
});
