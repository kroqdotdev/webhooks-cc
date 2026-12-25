import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  rememberEndpoint,
  startEarlyRequests,
  takeEarlyRequests,
} from "./dashboard-early-requests";

const asked: { url: string; token: string; signal: AbortSignal }[] = [];
let answer: () => Promise<Response>;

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
const page = async () => Response.json([ROW]);
const never = new AbortController().signal;

beforeEach(() => {
  asked.length = 0;
  answer = page;
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  });
  vi.stubGlobal("window", { location: { search: "" } });
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    const token = new Headers(init.headers).get("authorization")!;
    asked.push({ url, token, signal: init.signal! });
    return answer();
  });
});
afterEach(() => {
  takeEarlyRequests("", "");
  vi.unstubAllGlobals();
});

describe("which endpoint is read early", () => {
  it("none, when neither the address nor this browser names one", () => {
    startEarlyRequests("token", "ada");
    expect(asked).toEqual([]);
    expect(takeEarlyRequests("token", "one")).toBeNull();
  });

  it("the one this account opened last", () => {
    rememberEndpoint("ada", "one");
    startEarlyRequests("token", "ada");
    expect(asked.map((read) => read.url)).toEqual(["/api/endpoints/one/requests?limit=50"]);
    expect(asked[0].token).toBe("Bearer token");
  });

  it("the address's before the remembered one", () => {
    rememberEndpoint("ada", "one");
    vi.stubGlobal("window", { location: { search: "?endpoint=two&request=x" } });
    startEarlyRequests("token", "ada");
    expect(asked.map((read) => read.url)).toEqual(["/api/endpoints/two/requests?limit=50"]);
  });

  it("never the one another account opened here", () => {
    rememberEndpoint("ada", "one");
    startEarlyRequests("token", "bob");
    expect(asked).toEqual([]);
  });

  it("none once the account has no endpoint, nor from a broken memory", () => {
    rememberEndpoint("ada", "one");
    rememberEndpoint("ada", undefined);
    startEarlyRequests("token", "ada");
    for (const broken of ["{", '"one"', '["ada",7]', "null"]) {
      localStorage.setItem("dashboard_endpoint", broken);
      startEarlyRequests("token", "ada");
    }
    expect(asked).toEqual([]);
  });

  it("works without storage", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    });
    expect(() => rememberEndpoint("ada", "one")).not.toThrow();
    startEarlyRequests("token", "ada");
    expect(asked).toEqual([]);
  });
});

describe("who gets the answer", () => {
  beforeEach(() => rememberEndpoint("ada", "one"));

  it("the page that opens that endpoint with that session, once", async () => {
    startEarlyRequests("token", "ada");
    startEarlyRequests("token", "ada");
    expect(asked).toHaveLength(1);
    const read = takeEarlyRequests("token", "one")!;
    expect((await read(never, () => {}))!.map((request) => request.path)).toEqual(["/first"]);
    expect(takeEarlyRequests("token", "one")).toBeNull();
  });

  it("nobody, when another endpoint opens or the session changed", () => {
    startEarlyRequests("token", "ada");
    expect(takeEarlyRequests("token", "two")).toBeNull();
    startEarlyRequests("token", "ada");
    expect(takeEarlyRequests("newer", "one")).toBeNull();
    expect(asked.map((read) => read.signal.aborted)).toEqual([true, true]);
  });

  it("nobody, once another account's read replaced it", () => {
    startEarlyRequests("token", "ada");
    startEarlyRequests("bobs", "bob");
    expect(asked[0].signal.aborted).toBe(true);
    expect(takeEarlyRequests("bobs", "one")).toBeNull();
  });

  it("sends the page to read again when the endpoint was not there yet", async () => {
    answer = async () => Response.json({ error: "not_found" }, { status: 404 });
    startEarlyRequests("token", "ada");
    await expect(takeEarlyRequests("token", "one")!(never, () => {})).resolves.toBeNull();
  });

  it("fails as the page's own read would, which tries again", async () => {
    answer = async () => Response.json({ error: "unavailable" }, { status: 503 });
    startEarlyRequests("token", "ada");
    await expect(takeEarlyRequests("token", "one")!(never, () => {})).rejects.toThrow(
      "unavailable"
    );
  });

  it("ends with the page's signal and reports what is on its way", async () => {
    let send!: (response: Response) => void;
    answer = () => new Promise((resolve) => (send = resolve));
    startEarlyRequests("token", "ada");
    let part!: ReadableStreamDefaultController<Uint8Array>;
    send(new Response(new ReadableStream({ start: (controller) => void (part = controller) })));
    await vi.waitFor(() => expect(part).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 0));
    const progress = vi.fn();
    const own = new AbortController();
    const read = takeEarlyRequests("token", "one")!(own.signal, progress);
    expect(progress.mock.calls).toEqual([[true]]);
    part.enqueue(new TextEncoder().encode(JSON.stringify([ROW])));
    part.close();
    await read;
    expect(progress.mock.lastCall).toEqual([false]);
    own.abort();
    expect(asked[0].signal.aborted).toBe(true);
  });
});
