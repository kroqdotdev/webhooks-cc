import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  getSession: vi.fn(),
  mfa: { getAuthenticatorAssuranceLevel: vi.fn() },
}));
const createClient = vi.hoisted(() => vi.fn(() => ({ auth })));
vi.mock("@/lib/supabase/client", () => ({ createClient }));

type Module = typeof import("./dashboard-early-reads");
let early: Module;

interface Asked {
  url: string;
  token: string | null;
  signal: AbortSignal | null;
  cache?: RequestCache;
  answer: (response: Response) => void;
}
let asked: Asked[];
const urls = () => asked.map((read) => read.url);
const LIST = "/api/endpoints";
const PAGE = "/api/endpoints/one/requests?limit=50";

const ROW = {
  id: "00000000-0000-4000-8000-0000000000aa",
  endpointId: "e1",
  method: "POST",
  path: "/first",
  headers: {},
  queryParams: {},
  ip: "192.0.2.1",
  size: 0,
  receivedAt: 1,
};
const page = (path = "/first") => Response.json([{ ...ROW, path }]);
const list = (slug = "one") => Response.json({ owned: [{ slug }], shared: [] });
const refused = (status: number, error: string) => Response.json({ error }, { status });
const never = new AbortController().signal;
const ignore = () => {};
const flush = () => vi.advanceTimersByTimeAsync(0);

/** What a visit to `address` finds: who is signed in, and what this browser remembers. */
function visit({ pathname = "/dashboard", search = "" } = {}) {
  vi.stubGlobal("window", { location: { pathname, search } });
}
function signedIn(token: string | null, user = "ada", level = ["aal1", "aal1"]) {
  auth.getSession.mockResolvedValue({
    data: { session: token && { access_token: token, user: { id: user } } },
  });
  auth.mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({
    data: { currentLevel: level[0], nextLevel: level[1] },
  });
}

beforeEach(async () => {
  vi.useFakeTimers();
  asked = [];
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  });
  visit();
  signedIn("token");
  vi.stubGlobal(
    "fetch",
    (url: string, init: RequestInit) =>
      new Promise<Response>((answer, reject) => {
        const signal = init.signal ?? null;
        const token = new Headers(init.headers).get("authorization");
        const aborted = () => reject(new DOMException("aborted", "AbortError"));
        if (signal?.aborted) return aborted();
        signal?.addEventListener("abort", aborted);
        asked.push({ url, token, signal, cache: init.cache, answer });
      })
  );
  // What was read early is kept for the page's life: each test is a page.
  vi.resetModules();
  createClient.mockClear();
  early = await import("./dashboard-early-reads");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("what a page load asks for early", () => {
  it("the list alone, when neither the address nor this browser names an endpoint", async () => {
    await early.startEarlyReads();
    expect(asked).toMatchObject([{ url: LIST, token: "Bearer token", cache: "no-store" }]);
    expect(early.takeEarlyRequests("token", "one")).toBeNull();
  });

  it("the list and the requests of the endpoint this account opened last", async () => {
    early.rememberEndpoint("ada", "one");
    await early.startEarlyReads();
    expect(urls()).toEqual([LIST, PAGE]);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(auth.getSession).toHaveBeenCalledTimes(1);
  });

  it("the address's endpoint before the remembered one", async () => {
    early.rememberEndpoint("ada", "one");
    visit({ search: "?endpoint=two&request=x" });
    await early.startEarlyReads();
    expect(urls()).toEqual([LIST, "/api/endpoints/two/requests?limit=50"]);
  });

  it("never the endpoint another account opened here", async () => {
    early.rememberEndpoint("ada", "one");
    signedIn("bobs", "bob");
    await early.startEarlyReads();
    expect(asked).toMatchObject([{ url: LIST, token: "Bearer bobs" }]);
  });

  it("no requests once the account has no endpoint, nor from a broken memory", async () => {
    early.rememberEndpoint("ada", "one");
    early.rememberEndpoint("ada", undefined);
    early.startEarlyRequests("token", "ada");
    for (const broken of ["{", '"one"', '["ada",7]', "null"]) {
      localStorage.setItem("dashboard_endpoint", broken);
      early.startEarlyRequests("token", "ada");
    }
    expect(asked).toEqual([]);
  });

  it("nothing on another page, and leaves the session alone there", async () => {
    visit({ pathname: "/" });
    await early.startEarlyReads();
    expect(asked).toEqual([]);
    expect(createClient).not.toHaveBeenCalled();
  });

  it.each([
    ["signed out", () => signedIn(null)],
    ["the second factor is owed", () => signedIn("token", "ada", ["aal1", "aal2"])],
    [
      "nobody can say whether it is",
      () => auth.mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({ data: null }),
    ],
    ["the session cannot be read", () => auth.getSession.mockRejectedValue(new Error("offline"))],
    ["a guest endpoint is to be claimed", () => localStorage.setItem("demo_endpoint", "{}")],
    [
      "storage is blocked",
      () =>
        vi.stubGlobal("localStorage", {
          getItem: () => {
            throw new Error("denied");
          },
          setItem: () => {
            throw new Error("denied");
          },
        }),
    ],
  ])("nothing when %s, and the page reads as it always did", async (_what, given) => {
    early.rememberEndpoint("ada", "one");
    given();
    expect(() => early.rememberEndpoint("ada", "one")).not.toThrow();
    await early.startEarlyReads();
    expect(asked).toEqual([]);
    const own = early.loadDashboardEndpoints("token");
    asked[0].answer(list());
    expect((await own).owned).toHaveLength(1);
    expect(urls()).toEqual([LIST]);
  });

  it("nothing more once the page has asked for itself", async () => {
    early.rememberEndpoint("ada", "one");
    const starting = early.startEarlyReads();
    void early.loadDashboardEndpoints("token");
    await starting;
    expect(urls()).toEqual([LIST]);
  });
});

describe("who gets the list of endpoints", () => {
  it("the page with that session, once", async () => {
    await early.startEarlyReads();
    const first = early.loadDashboardEndpoints("token");
    asked[0].answer(list());
    expect(await first).toEqual({ owned: [{ slug: "one" }], shared: [] });
    expect(asked).toHaveLength(1);
    void early.loadDashboardEndpoints("token");
    expect(urls()).toEqual([LIST, LIST]);
  });

  it("nobody else: another account's page asks for its own", async () => {
    await early.startEarlyReads();
    asked[0].answer(list("adas"));
    await flush();
    const bobs = early.loadDashboardEndpoints("bobs");
    expect(asked[1].token).toBe("Bearer bobs");
    asked[1].answer(list("bobs"));
    expect((await bobs).owned).toEqual([{ slug: "bobs" }]);
  });

  it("nobody, when another session's page finds it still on its way", async () => {
    await early.startEarlyReads();
    void early.loadDashboardEndpoints("newer");
    expect(asked[0].signal!.aborted).toBe(true);
  });

  it("nobody, once it is old", async () => {
    await early.startEarlyReads();
    asked[0].answer(list());
    await vi.advanceTimersByTimeAsync(10_000);
    void early.loadDashboardEndpoints("token");
    expect(asked).toHaveLength(2);
  });

  it.each([
    ["before the page asks", true],
    ["after", false],
  ])("a refused one is asked for again, when refused %s", async (_when, before) => {
    await early.startEarlyReads();
    if (before) asked[0].answer(refused(401, "unauthorized"));
    await flush();
    const own = early.loadDashboardEndpoints("token");
    if (!before) asked[0].answer(refused(503, "unavailable"));
    await flush();
    expect(asked).toHaveLength(2);
    // What the page is told is what its own read says.
    asked[1].answer(refused(401, "unauthorized"));
    await expect(own).rejects.toThrow("unauthorized");
  });
});

describe("a silent early read", () => {
  let own: Promise<{ owned: unknown[] }>;
  beforeEach(async () => {
    await early.startEarlyReads();
    own = early.loadDashboardEndpoints("token");
    await vi.advanceTimersByTimeAsync(1999);
    expect(asked).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(asked).toHaveLength(2);
  });

  it("is overtaken by the page's own", async () => {
    asked[1].answer(list("own"));
    expect((await own).owned).toEqual([{ slug: "own" }]);
    expect(asked[0].signal!.aborted).toBe(true);
  });

  it("still counts when it answers first", async () => {
    asked[0].answer(list("early"));
    expect((await own).owned).toEqual([{ slug: "early" }]);
  });

  it("still counts when the page's own fails", async () => {
    asked[1].answer(refused(503, "unavailable"));
    await flush();
    asked[0].answer(list("early"));
    expect((await own).owned).toEqual([{ slug: "early" }]);
  });

  it("fails as the page's own does when both do", async () => {
    asked[0].answer(refused(500, "early"));
    await flush();
    asked[1].answer(refused(503, "unavailable"));
    await expect(own).rejects.toThrow("unavailable");
  });
});

describe("who gets the requests", () => {
  beforeEach(() => early.rememberEndpoint("ada", "one"));

  it("the page that opens that endpoint with that session, once", async () => {
    early.startEarlyRequests("token", "ada");
    early.startEarlyRequests("token", "ada");
    expect(asked).toHaveLength(1);
    const read = early.takeEarlyRequests("token", "one")!(never, ignore);
    asked[0].answer(page());
    expect((await read).map((request) => request.path)).toEqual(["/first"]);
    expect(early.takeEarlyRequests("token", "one")).toBeNull();
    expect(asked).toHaveLength(1);
  });

  it("nobody, when another endpoint opens or the session changed", () => {
    early.startEarlyRequests("token", "ada");
    expect(early.takeEarlyRequests("token", "two")).toBeNull();
    early.startEarlyRequests("token", "ada");
    expect(early.takeEarlyRequests("newer", "one")).toBeNull();
    expect(asked.map((read) => read.signal!.aborted)).toEqual([true, true]);
  });

  it("nobody, once another account's read replaced it", () => {
    early.startEarlyRequests("token", "ada");
    early.startEarlyRequests("bobs", "bob");
    expect(asked[0].signal!.aborted).toBe(true);
    expect(early.takeEarlyRequests("bobs", "one")).toBeNull();
  });

  it("nobody, once it is old", async () => {
    early.startEarlyRequests("token", "ada");
    asked[0].answer(page());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(early.takeEarlyRequests("token", "one")).toBeNull();
  });

  it.each([
    [404, "not_found"],
    [503, "unavailable"],
  ])("the page's own read, when the early one was answered %s", async (status, error) => {
    early.startEarlyRequests("token", "ada");
    const read = early.takeEarlyRequests("token", "one")!(never, ignore);
    asked[0].answer(refused(status, error));
    await flush();
    expect(urls()).toEqual([PAGE, PAGE]);
    asked[1].answer(page("/own"));
    expect((await read)[0].path).toBe("/own");
  });

  it("ends with the page's signal and reports what is on its way", async () => {
    early.startEarlyRequests("token", "ada");
    let part!: ReadableStreamDefaultController<Uint8Array>;
    asked[0].answer(new Response(new ReadableStream({ start: (c) => void (part = c) })));
    await flush();
    const progress = vi.fn();
    const own = new AbortController();
    const read = early.takeEarlyRequests("token", "one")!(own.signal, progress);
    expect(progress.mock.calls).toEqual([[true]]);
    // Slow, but arriving: nothing is asked for beside it.
    await vi.advanceTimersByTimeAsync(5000);
    expect(asked).toHaveLength(1);
    part.enqueue(new TextEncoder().encode(JSON.stringify([ROW])));
    part.close();
    await read;
    expect(progress.mock.lastCall).toEqual([false]);
    own.abort();
    expect(asked[0].signal!.aborted).toBe(true);
  });

  it("asks for nothing more once the page has left the endpoint", async () => {
    early.startEarlyRequests("token", "ada");
    const own = new AbortController();
    const read = early.takeEarlyRequests("token", "one")!(own.signal, ignore);
    own.abort();
    await expect(read).rejects.toThrow("aborted");
    expect(asked).toHaveLength(1);
  });
});
