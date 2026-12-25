import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AnswerView } from "@/lib/waits/respond";

const mocks = vi.hoisted(() => ({
  holdingSwitch: vi.fn(),
  answerWait: vi.fn(),
  listRequestsForEndpointByUser: vi.fn(),
  listRequestChangesForEndpointByUser: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({
  authenticateRequestRequireUser: async () => ({ success: true, userId: "u1" }),
}));
vi.mock("@/lib/supabase/requests", async (load) => ({
  ...(await load<typeof import("@/lib/supabase/requests")>()),
  listRequestsForEndpointByUser: mocks.listRequestsForEndpointByUser,
  listRequestChangesForEndpointByUser: mocks.listRequestChangesForEndpointByUser,
}));
vi.mock("@/lib/waits/switch", () => mocks);
vi.mock("@/lib/waits/respond", async (load) => ({
  ...(await load<typeof import("@/lib/waits/respond")>()),
  answerWait: mocks.answerWait,
}));

const { GET } = await import("./route");

const list = (query: string) =>
  GET(new Request(`https://webhooks.test/api/endpoints/acme/requests?${query}`), {
    params: Promise.resolve({ slug: "acme" }),
  });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.holdingSwitch.mockResolvedValue("on");
  mocks.answerWait.mockResolvedValue(Response.json(["held"]));
  mocks.listRequestsForEndpointByUser.mockResolvedValue([]);
});

describe("GET /api/endpoints/{slug}/requests with wait", () => {
  it("is held while staff allow it, and not looked up without wait", async () => {
    expect(await (await list("wait=5&cursor=c&since=7")).json()).toEqual(["held"]);
    expect(mocks.answerWait.mock.calls[0]![0]).toMatchObject({
      waitMs: 5_000,
      cursor: "c",
      since: 7,
    });
    mocks.holdingSwitch.mockClear();
    expect(await (await list("since=7")).json()).toEqual([]);
    expect(mocks.holdingSwitch).not.toHaveBeenCalled();
  });

  it.each(["off", "unknown"])("is the plain list while the switch is %s", async (state) => {
    mocks.holdingSwitch.mockResolvedValue(state);
    const response = await list("wait=5&cursor=c&since=7&limit=3&kind=email");
    expect(await response.json()).toEqual([]);
    expect(response.headers.get("x-wait-cursor")).toBeNull();
    expect(mocks.answerWait).not.toHaveBeenCalled();
    expect(mocks.listRequestsForEndpointByUser).toHaveBeenCalledExactlyOnceWith({
      userId: "u1",
      slug: "acme",
      since: 7,
      limit: 3,
      kind: "email",
      bodies: true,
    });
  });

  it("never holds the dashboard's refresh, which has an answer of its own", async () => {
    mocks.listRequestChangesForEndpointByUser.mockResolvedValue({ recent: [], requests: [] });
    const response = await list("wait=5&have=");
    expect(await response.json()).toEqual({ recent: [], requests: [] });
    expect(mocks.answerWait).not.toHaveBeenCalled();
  });

  // A held answer is shared by everyone who asked for the same (respond.ts).
  // So every parameter the route reads is either about which requests come,
  // or part of `view`, which answers are told apart by, or (`have`) never held. This fails for a new
  // one until it is listed here and, if it changes how a request looks, passed on.
  it("passes on every parameter it reads that changes how a request looks", async () => {
    const WHICH = ["limit", "since", "kind", "wait", "cursor", "have"];
    const VIEW: Record<keyof AnswerView, [string, string]> = {
      bodies: ["bodies=false", ""],
      extracts: ["extracts=true", ""],
    };
    const read = vi.spyOn(URLSearchParams.prototype, "get");
    await list("wait=5");
    const names = new Set(read.mock.calls.map(([name]) => name));
    read.mockRestore();
    expect([...names].sort()).toEqual([...WHICH, ...Object.keys(VIEW)].sort());

    for (const [name, values] of Object.entries(VIEW)) {
      mocks.answerWait.mockClear();
      for (const query of values) await list(`wait=5&${query}`);
      const [one, other] = mocks.answerWait.mock.calls.map(([input]) => input.view);
      expect(one[name]).toBeDefined();
      expect(one[name]).not.toEqual(other[name]);
    }
  });

  it("refuses a wait that is no number of seconds", async () => {
    expect((await list("wait=soon")).status).toBe(400);
  });
});
