import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { answerStats } from "./answers";
import { decodeWaitCursor, encodeWaitCursor, startCursor } from "./cursor";
import type { AnswerView } from "./respond";

const mocks = vi.hoisted(() => ({
  validateApiKeyWithMetadata: vi.fn(),
  validateBearerTokenWithPlan: vi.fn(),
  authenticateRequestRequireUser: vi.fn(),
  requestScope: vi.fn(),
  listArrivals: vi.fn(),
  readArrivals: vi.fn(),
  takeWaitSlot: vi.fn(),
  isStopping: vi.fn(),
  reportError: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => mocks);
vi.mock("@/lib/supabase/api-keys", () => mocks);
vi.mock("@/lib/observability", () => mocks);
vi.mock("@/lib/supabase/requests", () => ({
  ...mocks,
  withEmailExtracts: async (records: object[]) =>
    records.map((record) => ({ ...record, extracted: true })),
}));
vi.mock("@/lib/supabase/call-timeout", () => ({
  withSupabaseCallTimeout: (_ms: number, call: () => unknown) => call(),
}));
vi.mock("@/lib/waits/slots", () => mocks);
vi.mock("@/lib/waits/signals", () => ({
  subscribeToArrivals: () => ({ live: () => true, close: () => {} }),
}));

const { answerWait, parseWaitParam, WAIT_CURSOR_HEADER } = await import("./respond");

const record = (id: string, receivedAt = Date.now()) => ({ id, receivedAt });
const ID = "3f0c1c58-6f0e-4d5b-9b0a-2f5a7c1e9d10";
const arrived = (id = ID, at = Date.now()) => ({
  id,
  at: at * 1000,
  size: 2,
  sizeWithoutBody: 0,
});
const signalsOf = () => ({
  stopping: new AbortController().signal,
  off: new AbortController().signal,
});

function ask(options: Partial<Parameters<typeof answerWait>[0]> = {}, token = "whcc_k") {
  return answerWait({
    request: new Request("https://webhooks.test/", {
      headers: { authorization: `Bearer ${token}` },
    }),
    userId: "u1",
    slug: "acme",
    since: 1000,
    limit: undefined,
    kind: undefined,
    view: { bodies: true, extracts: false },
    waitMs: 60,
    cursor: null,
    ...options,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requestScope.mockResolvedValue({ endpoint: { id: "e1" } });
  mocks.validateApiKeyWithMetadata.mockResolvedValue({ userId: "u1" });
  mocks.validateBearerTokenWithPlan.mockResolvedValue({ userId: "u1" });
  mocks.listArrivals.mockResolvedValue([]);
  mocks.readArrivals.mockImplementation(async (_scope: unknown, { ids }: { ids: string[] }) =>
    ids.map((id) => record(id))
  );
  mocks.isStopping.mockReturnValue(false);
  mocks.takeWaitSlot.mockImplementation(() => ({
    ...signalsOf(),
    release: vi.fn(),
  }));
});

describe("parseWaitParam", () => {
  it("reads seconds, capped, and refuses anything else", () => {
    expect(parseWaitParam(null)).toBeNull();
    expect(parseWaitParam("0")).toBe(0);
    expect(parseWaitParam("1.25")).toBe(1250);
    expect(parseWaitParam("3600")).toBe(25_000);
    for (const value of ["", " ", "-1", "soon", "Infinity"]) {
      expect(parseWaitParam(value)).toBeNaN();
    }
  });
});

describe("answerWait", () => {
  it("answers what came since then at once, oldest first", async () => {
    mocks.listArrivals.mockResolvedValue([arrived()]);
    const response = await ask({ waitMs: 20_000 });
    expect(await response.json()).toEqual([expect.objectContaining({ id: ID })]);
    expect(response.headers.get(WAIT_CURSOR_HEADER)).toBeTruthy();
    expect(mocks.listArrivals.mock.calls[0]![1]).toMatchObject({ from: 1_000_000, limit: 100 });
  });

  it("answers the newest at once without since, and goes on from there", async () => {
    const other = "4a0c1c58-6f0e-4d5b-9b0a-2f5a7c1e9d10";
    const newest = [arrived(), arrived(other, Date.now() - 60_000)];
    mocks.listArrivals.mockResolvedValue(newest);
    const response = await ask({ since: undefined, limit: 2 });
    expect((await response.json()).map(({ id }: { id: string }) => id)).toEqual([ID, other]);
    expect(mocks.listArrivals.mock.calls[0]![1]).toEqual({ kind: undefined, limit: 2 });
    const cursor = decodeWaitCursor(response.headers.get(WAIT_CURSOR_HEADER))!;
    // Never the older ones that were left out.
    expect(cursor.from).toBeGreaterThanOrEqual(newest[1]!.at);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("connection")).toBeNull();
    expect(mocks.takeWaitSlot).not.toHaveBeenCalled();
  });

  it("gives the newest that fit without since, and the older ones with its cursor", async () => {
    const MB = 1024 * 1024;
    const now = Date.now();
    // Newest first, 600 of them: more than a cursor names, and more bytes than an answer has.
    const all = Array.from({ length: 600 }, (_, i) => ({
      ...arrived(randomUUID(), now - i * 10),
      size: i < 10 ? MB : 2,
    }));
    mocks.listArrivals.mockImplementation(async (_scope, { from, limit }) =>
      from === undefined
        ? all.slice(0, limit)
        : all
            .toReversed()
            .filter(({ at }) => at >= from)
            .slice(0, limit)
    );
    const given = async (response: Response) =>
      ((await response.json()) as { id: string }[]).map(({ id }) => id);
    const first = await ask({ since: undefined, limit: 590 });
    const got = await given(first);
    expect(got).toEqual(all.slice(0, 4).map(({ id }) => id));
    let cursor = first.headers.get(WAIT_CURSOR_HEADER);
    for (let i = 0; i < 40 && got.length < 590; i += 1) {
      const next = await ask({ cursor });
      got.push(...(await given(next)));
      cursor = next.headers.get(WAIT_CURSOR_HEADER);
    }
    // Each once, and never the ten older ones that were not asked for.
    expect(got.toSorted()).toEqual(
      all
        .slice(0, 590)
        .map(({ id }) => id)
        .toSorted()
    );

    // Without their bodies the large ones are small.
    const bodiless = await ask({
      since: undefined,
      limit: 14,
      view: { bodies: false, extracts: false },
    });
    expect(await given(bodiless)).toHaveLength(14);
    expect(mocks.readArrivals.mock.lastCall![1]).toMatchObject({ bodies: false });

    // The read is what tells how large the headers are.
    mocks.readArrivals.mockImplementation(async (_scope, { ids }: { ids: string[] }) =>
      ids.map((id) => ({ id, headers: "x".repeat(200 * 1024) }))
    );
    for (const arrival of all) arrival.size = 2;
    const few = await ask({ since: undefined, limit: 3 });
    const one = await given(few);
    expect(one).toEqual([all[0]!.id]);
    const rest = await ask({ cursor: few.headers.get(WAIT_CURSOR_HEADER) });
    expect(await given(rest)).toEqual([all[2]!.id]);
    mocks.readArrivals.mockImplementation(async (_scope, { ids }: { ids: string[] }) =>
      ids.map((id) => record(id))
    );

    // Without large ones the cursor is what ends the answer.
    const many = await ask({ since: undefined, limit: 590 });
    expect(await given(many)).toHaveLength(480);
  });

  it("takes part of a request for none, as the plain list does", async () => {
    const newest = [arrived(), arrived(randomUUID(), Date.now() - 1_000)];
    mocks.listArrivals.mockResolvedValue(newest);
    await ask({ since: undefined, limit: 2.5 });
    expect(mocks.listArrivals.mock.calls[0]![1]).toEqual({ kind: undefined, limit: 2 });
    mocks.listArrivals.mockResolvedValue([...newest, arrived(randomUUID())]);
    expect(await (await ask({ limit: 2.5 })).json()).toHaveLength(2);
  });

  it("answers an empty array with a cursor when the time is up, and gives the slot back", async () => {
    const release = vi.fn();
    mocks.takeWaitSlot.mockReturnValue({ ...signalsOf(), release });
    const started = Date.now();
    const response = await ask();
    expect(await response.json()).toEqual([]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    expect(response.headers.get(WAIT_CURSOR_HEADER)).toBeTruthy();
    expect(release).toHaveBeenCalledOnce();
  });

  it("answers at once when no slot is free, with a cursor", async () => {
    mocks.takeWaitSlot.mockReturnValue(null);
    const started = Date.now();
    const response = await ask({ waitMs: 20_000 });
    expect(await response.json()).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(response.headers.get(WAIT_CURSOR_HEADER)).toBeTruthy();
  });

  it("closes the connection of whatever it answers while the process stops", async () => {
    // Its client would ask again on it, and the server never run out of requests.
    mocks.isStopping.mockReturnValue(true);
    mocks.takeWaitSlot.mockReturnValue(null);
    expect((await ask({ waitMs: 20_000 })).headers.get("connection")).toBe("close");
    mocks.requestScope.mockResolvedValue(null);
    expect((await ask()).headers.get("connection")).toBe("close");
  });

  it("starts over from since when the cursor cannot be read", async () => {
    mocks.listArrivals.mockResolvedValue([arrived()]);
    expect(await (await ask({ cursor: "nonsense" })).json()).toHaveLength(1);
    expect(mocks.listArrivals.mock.calls[0]![1]).toMatchObject({ from: 1_000_000 });
  });

  it("answers without a cursor once staff turn holding off", async () => {
    const off = new AbortController();
    mocks.takeWaitSlot.mockReturnValue({ ...signalsOf(), off: off.signal, release: vi.fn() });
    const pending = ask({ waitMs: 20_000 });
    setTimeout(() => off.abort(), 20);
    const response = await pending;
    expect(await response.json()).toEqual([]);
    expect(response.headers.get(WAIT_CURSOR_HEADER)).toBeNull();
  });

  it("looks and reads once for calls that wake together, once more with extracts", async () => {
    mocks.listArrivals.mockResolvedValue([arrived()]);
    const cursor = encodeWaitCursor(startCursor(1000));
    const answers = await Promise.all([
      ask({ cursor }),
      ask({ cursor, view: { bodies: true, extracts: true } }),
      ask({ cursor }),
    ]);
    const bodies = await Promise.all(answers.map((answer) => answer.json()));
    expect(bodies.map(([first]) => first.extracted ?? false)).toEqual([false, true, false]);
    expect(mocks.listArrivals).toHaveBeenCalledOnce();
    expect(mocks.readArrivals).toHaveBeenCalledTimes(2);
    expect(answerStats()).toEqual({ used: 0, waiting: 0, bodies: 0 });
  });

  it("shares neither an answer nor a list between calls that differ in anything", async () => {
    // Whatever the route takes one day: nobody has to remember these keys.
    mocks.listArrivals.mockResolvedValue([arrived()]);
    mocks.readArrivals.mockImplementation(async (_scope, asked) => [{ id: ID, asked }]);
    const cursor = encodeWaitCursor(startCursor(1000));
    const view = (later: string) => ({ bodies: true, extracts: false, later }) as AnswerView;
    const answers = await Promise.all([
      ask({ cursor, view: view("one") }),
      ask({ cursor, view: view("other") }),
      ask({ cursor, view: view("one"), kind: "email" }),
    ]);
    const bodies = await Promise.all(answers.map((answer) => answer.json()));
    expect(bodies.map(([{ asked }]) => asked.later)).toEqual(["one", "other", "one"]);
    expect(mocks.listArrivals.mock.calls.map(([, query]) => query.kind)).toEqual([
      undefined,
      "email",
    ]);
  });

  it("is not found for an endpoint the caller cannot read, from the start or later", async () => {
    mocks.requestScope.mockResolvedValueOnce(null);
    expect((await ask()).status).toBe(404);

    // Checked again beside an answer: the share was withdrawn meanwhile.
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    try {
      mocks.requestScope.mockResolvedValueOnce({ endpoint: { id: "e1" } }).mockResolvedValue(null);
      mocks.listArrivals.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + 300);
        return [arrived()];
      });
      const response = await ask({ cursor: encodeWaitCursor(startCursor(1000)), waitMs: 5_000 });
      expect(response.status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks the token again beside an answer: 401 when it is refused, 503 when nobody could say", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    try {
      mocks.listArrivals.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + 300);
        return [arrived()];
      });
      const refused = { success: false, response: new Response(null, { status: 401 }) };
      const wait = () => ({ cursor: encodeWaitCursor(startCursor(1000)), waitMs: 5_000 });

      mocks.authenticateRequestRequireUser.mockResolvedValue(refused);
      mocks.validateApiKeyWithMetadata.mockResolvedValueOnce(null);
      expect((await ask(wait())).status).toBe(401);
      // Within one call, so not another use of the key.
      expect(mocks.validateApiKeyWithMetadata).toHaveBeenCalledWith("whcc_k", {
        recordUse: false,
      });
      for (const cause of [new TypeError("fetch failed"), new Error("The answer was empty")]) {
        mocks.validateApiKeyWithMetadata.mockRejectedValueOnce(cause);
        expect((await ask(wait())).status).toBe(503);
      }

      // A session that could not be checked: the ordinary check decides.
      mocks.validateBearerTokenWithPlan.mockRejectedValueOnce(new Error("GoTrue is away"));
      expect((await ask(wait(), "a.session.token")).status).toBe(401);
      mocks.validateBearerTokenWithPlan.mockResolvedValueOnce({ userId: "u1" });
      expect((await ask(wait(), "a.session.token")).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks the client back when the database is away, and reports only what is not that", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.requestScope.mockRejectedValueOnce(new TypeError("fetch failed"));
    const away = await ask();
    expect(away.status).toBe(503);
    expect(away.headers.get("retry-after")).toBe("1");
    expect(mocks.reportError).not.toHaveBeenCalled();

    mocks.requestScope.mockRejectedValueOnce(new Error("a bug"));
    expect((await ask()).status).toBe(500);
    expect(mocks.reportError).toHaveBeenCalledOnce();
  });
});
