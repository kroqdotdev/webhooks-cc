import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ accountActive: vi.fn(), removeChannel: vi.fn() }));

vi.mock("@/lib/account-status", () => ({ accountActive: mocks.accountActive }));
vi.mock("@/lib/api-auth", () => ({
  authenticateRequestRequireUser: async () => ({ success: true, userId: "user-1" }),
}));
vi.mock("@/lib/env", () => ({
  serverEnv: () => ({ SUPABASE_URL: "http://localhost", SUPABASE_SERVICE_ROLE_KEY: "key" }),
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));
vi.mock("@/lib/supabase/teams-endpoints", () => ({
  resolveEndpointAccess: async () => ({ endpointId: "endpoint-1" }),
}));
vi.mock("@/lib/supabase/requests", () => ({
  getStreamRequestsByIds: async () => [],
  listRequestsAfterCursorForEndpointByUser: async () => ({ records: [], cursor: null }),
  listStreamRequestIdsSince: async () => [],
}));
vi.mock("@supabase/supabase-js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@supabase/supabase-js")>()),
  createClient: () => {
    const channel = {
      on: () => channel,
      subscribe: (status: (state: string) => void) => status("SUBSCRIBED"),
    };
    return {
      channel: () => channel,
      removeChannel: mocks.removeChannel,
      realtime: { disconnect: vi.fn() },
    };
  },
}));

import { GET } from "./route";

/** Opens the stream; `closed` says whether the server has ended it. */
async function open() {
  const abort = new AbortController();
  const response = await GET(
    new Request("https://webhooks.cc/api/stream/demo", { signal: abort.signal }),
    { params: Promise.resolve({ slug: "demo" }) }
  );
  const state = { closed: false, close: () => abort.abort() };
  const reader = response.body!.getReader();
  void (async () => {
    while (!(await reader.read()).done);
    state.closed = true;
  })();
  await vi.advanceTimersByTimeAsync(0);
  return state;
}

describe("an open stream and its account", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.accountActive.mockReset().mockResolvedValue(true);
    mocks.removeChannel.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("ends within a keepalive once the account is suspended", async () => {
    const stream = await open();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.accountActive).toHaveBeenCalledWith("user-1");
    expect(stream.closed).toBe(false);

    mocks.accountActive.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stream.closed).toBe(true);
    expect(mocks.removeChannel).toHaveBeenCalledTimes(1);

    // Nothing asks on after the end.
    mocks.accountActive.mockClear();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mocks.accountActive).not.toHaveBeenCalled();
  });

  it("stays open when the account could not be looked up, and asks again", async () => {
    const stream = await open();
    mocks.accountActive.mockRejectedValueOnce(new Error("no answer"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stream.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.accountActive).toHaveBeenCalledTimes(2);
    expect(stream.closed).toBe(false);
    stream.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(stream.closed).toBe(true);
  });
});
