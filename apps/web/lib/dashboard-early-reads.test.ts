import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  getSession: vi.fn(),
  mfa: { getAuthenticatorAssuranceLevel: vi.fn() },
}));
const createClient = vi.hoisted(() => vi.fn(() => ({ auth })));
vi.mock("@/lib/supabase/client", () => ({ createClient }));

import { fetchDashboardRecentRequests } from "./dashboard-api";
import { rememberDefaultEndpoint } from "./default-endpoint";
import { createReadQueue } from "./recent-requests";

type Module = typeof import("./dashboard-early-reads");
let early: Module;

interface Asked {
  url: string;
  token: string | null;
  signal: AbortSignal | null;
  cache?: RequestCache;
  since?: number;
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

function visit(search: string) {
  vi.stubGlobal("window", { location: { search } });
}
function signedIn(token: string | null, level = ["aal1", "aal1"]) {
  auth.getSession.mockResolvedValue({
    data: { session: token && { access_token: token } },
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
  visit("");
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

  it("the list and the requests of the endpoint the last visit opened", async () => {
    rememberDefaultEndpoint("one");
    await early.startEarlyReads();
    expect(urls()).toEqual([LIST, PAGE]);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(auth.getSession).toHaveBeenCalledTimes(1);
  });

  it("the address's endpoint before the remembered one", async () => {
    rememberDefaultEndpoint("one");
    visit("?endpoint=two&request=x");
    await early.startEarlyReads();
    expect(urls()).toEqual([LIST, "/api/endpoints/two/requests?limit=50"]);
  });

  it("no requests once the account has no endpoint, nor from a broken memory", async () => {
    rememberDefaultEndpoint("one");
    rememberDefaultEndpoint(undefined);
    early.startEarlyRequests("token");
    for (const broken of ["", "..", "a/b", '["ada","one"]', "x".repeat(51)]) {
      localStorage.setItem("dashboard_endpoint", broken);
      early.startEarlyRequests("token");
    }
    expect(asked).toEqual([]);
  });

  it.each(["..", "../..", "one/../..", "%2e%2e", "", "one?x="])(
    "nothing for the address's %j, which is no endpoint's name",
    async (named) => {
      visit(`?endpoint=${encodeURIComponent(named)}`);
      await early.startEarlyReads();
      expect(urls()).toEqual([LIST]);
    }
  );

  it.each([
    ["signed out", () => signedIn(null)],
    ["the second factor is owed", () => signedIn("token", ["aal1", "aal2"])],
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
    rememberDefaultEndpoint("one");
    given();
    expect(() => rememberDefaultEndpoint("one")).not.toThrow();
    await early.startEarlyReads();
    expect(asked).toEqual([]);
    const own = early.loadDashboardEndpoints("token");
    asked[0].answer(list());
    expect((await own).owned).toHaveLength(1);
    expect(urls()).toEqual([LIST]);
  });

  it("nothing more once the page has asked for itself", async () => {
    rememberDefaultEndpoint("one");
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
    if (!before) asked[0].answer(refused(401, "unauthorized"));
    await flush();
    expect(asked).toHaveLength(2);
    // What the page is told is what its own read says.
    asked[1].answer(refused(401, "ended"));
    await expect(own).rejects.toThrow("ended");
  });

  it.each([503, 500, 429])("the page, when it says %d: that is not asked twice", async (status) => {
    rememberDefaultEndpoint("one");
    await early.startEarlyReads();
    for (const read of asked) read.answer(refused(status, "unavailable"));
    await flush();
    await expect(early.loadDashboardEndpoints("token")).rejects.toThrow("unavailable");
    expect(urls()).toEqual([LIST, PAGE]);
    // Trying again asks for both again.
    early.startEarlyRequests("token");
    void early.loadDashboardEndpoints("token");
    expect(urls()).toEqual([LIST, PAGE, PAGE, LIST]);
  });
});

describe("a silent early list", () => {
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

  it("still counts when the page's own fails just before it answers", async () => {
    asked[1].answer(refused(503, "unavailable"));
    await vi.advanceTimersByTimeAsync(900);
    asked[0].answer(list("early"));
    expect((await own).owned).toEqual([{ slug: "early" }]);
  });

  it("does not hide that the page's own failed", async () => {
    own.catch(ignore);
    asked[1].answer(refused(503, "unavailable"));
    await vi.advanceTimersByTimeAsync(1000);
    await expect(own).rejects.toThrow("unavailable");
    expect(asked[0].signal!.aborted).toBe(true);
  });

  it("fails as the page's own does when both do", async () => {
    asked[0].answer(refused(500, "early"));
    await flush();
    asked[1].answer(refused(503, "unavailable"));
    await expect(own).rejects.toThrow("unavailable");
  });
});

describe("a list and requests asked for together", () => {
  beforeEach(async () => {
    rememberDefaultEndpoint("one");
    await early.startEarlyReads();
  });

  it("are both given up once the list shows their connection is dead", async () => {
    await vi.advanceTimersByTimeAsync(1000);
    const own = early.loadDashboardEndpoints("token");
    await vi.advanceTimersByTimeAsync(1000);
    expect(urls()).toEqual([LIST, PAGE, LIST]);
    asked[2].answer(list());
    await own;
    // The page reads for itself, at once.
    expect(early.takeEarlyRequests("token", "one")).toBeNull();
    expect(asked[1].signal!.aborted).toBe(true);
  });

  it("are not when the server is only slow", async () => {
    const own = early.loadDashboardEndpoints("token");
    await vi.advanceTimersByTimeAsync(4000);
    asked[0].answer(list());
    await own;
    const read = early.takeEarlyRequests("token", "one")!(never, ignore);
    asked[1].answer(page());
    expect(await read).toHaveLength(1);
    expect(urls()).toEqual([LIST, PAGE, LIST]);
  });

  it("leave a busy page time to find an answer that is there", async () => {
    // React has the page to itself for three seconds, and then again.
    vi.setSystemTime(Date.now() + 3000);
    const own = early.loadDashboardEndpoints("token");
    await vi.advanceTimersByTimeAsync(90);
    asked[0].answer(list());
    await own;
    expect(urls()).toEqual([LIST, PAGE]);
  });

  // As the page does it: its queue takes the early read, and a signal comes
  // once the live connection is up, or after three seconds without one.
  it.each([
    [1, 1],
    [2.5, 1],
    [4, 1],
    [7, 2],
    [12, 2],
  ])("ask for a whole page that takes %d s %d times", async (seconds, times) => {
    for (const joined of [500, 3000]) {
      vi.resetModules();
      early = await import("./dashboard-early-reads");
      asked = [];
      await early.startEarlyReads();
      const listed = early.loadDashboardEndpoints("token");
      await vi.advanceTimersByTimeAsync(300);
      asked[0].answer(list());
      await listed;

      let shown = false;
      const reads = createReadQueue(async (signal, _isCurrent, onProgress) => {
        if (shown) return;
        const own: ReturnType<Module["takeEarlyRequests"]> = () =>
          fetchDashboardRecentRequests("token", "one", 50, null, signal, onProgress) as never;
        await (early.takeEarlyRequests("token", "one") ?? own)!(signal, onProgress);
        shown = true;
      });
      reads.request();
      setTimeout(() => reads.catchUp(), joined);
      // A server that takes as long over every one of them.
      const answered = new Set<Asked>();
      for (let at = 300; at < 20_000 && !shown; at += 100) {
        await vi.advanceTimersByTimeAsync(100);
        for (const read of asked.slice(1)) {
          read.since ??= at;
          if (at - read.since >= seconds * 1000 && !answered.has(read)) {
            answered.add(read);
            read.answer(page());
          }
        }
      }
      await vi.advanceTimersByTimeAsync(5000);
      expect(shown).toBe(true);
      expect(urls().filter((url) => url === PAGE)).toHaveLength(times);
      reads.stop();
    }
  });
});

describe("who gets the requests", () => {
  beforeEach(() => rememberDefaultEndpoint("one"));

  it("the page that opens that endpoint with that session, once", async () => {
    early.startEarlyRequests("token");
    early.startEarlyRequests("token");
    expect(asked).toHaveLength(1);
    const read = early.takeEarlyRequests("token", "one")!(never, ignore);
    asked[0].answer(page());
    expect((await read).map((request) => request.path)).toEqual(["/first"]);
    expect(early.takeEarlyRequests("token", "one")).toBeNull();
    expect(asked).toHaveLength(1);
  });

  it("nobody, when another endpoint opens or the session changed", () => {
    early.startEarlyRequests("token");
    expect(early.takeEarlyRequests("token", "two")).toBeNull();
    early.startEarlyRequests("token");
    expect(early.takeEarlyRequests("newer", "one")).toBeNull();
    expect(asked.map((read) => read.signal!.aborted)).toEqual([true, true]);
  });

  it("nobody, once another account's read replaced it", async () => {
    early.startEarlyRequests("token");
    early.startEarlyRequests("bobs");
    expect(asked[0].signal!.aborted).toBe(true);
    const bobs = early.takeEarlyRequests("bobs", "one")!(never, ignore);
    // The first account's endpoint, which the API does not know him by.
    asked[1].answer(refused(404, "not_found"));
    await flush();
    asked[2].answer(refused(404, "not_found"));
    await expect(bobs).rejects.toThrow("not_found");
  });

  it("nobody, once it is old", async () => {
    early.startEarlyRequests("token");
    asked[0].answer(page());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(early.takeEarlyRequests("token", "one")).toBeNull();
  });

  it("the page's own read, when the early one was not found", async () => {
    early.startEarlyRequests("token");
    const read = early.takeEarlyRequests("token", "one")!(never, ignore);
    asked[0].answer(refused(404, "not_found"));
    await flush();
    expect(urls()).toEqual([PAGE, PAGE]);
    asked[1].answer(page("/own"));
    expect((await read)[0].path).toBe("/own");
  });

  it("the queue, which tries again later, when the server cannot answer", async () => {
    early.startEarlyRequests("token");
    const read = early.takeEarlyRequests("token", "one")!(never, ignore);
    asked[0].answer(refused(503, "unavailable"));
    await expect(read).rejects.toThrow("unavailable");
    expect(asked).toHaveLength(1);
  });

  it("ends with the page's signal and reports what is on its way", async () => {
    early.startEarlyRequests("token");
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
    early.startEarlyRequests("token");
    const own = new AbortController();
    const read = early.takeEarlyRequests("token", "one")!(own.signal, ignore);
    own.abort();
    await expect(read).rejects.toThrow("aborted");
    expect(asked).toHaveLength(1);
  });
});
