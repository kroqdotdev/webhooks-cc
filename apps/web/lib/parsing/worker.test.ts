import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Layout } from "@webhooks-cc/sdk/email";
import type { RequestRecord } from "@/lib/supabase/requests";
import type { Job } from "@/lib/thread-jobs";

/** What the parse worker reads, and what it did with a job. */
const db = vi.hoisted(() => ({
  request: null as unknown,
  layouts: [] as unknown[],
  completed: [] as { p_status: string; p_result: Record<string, unknown> | null }[],
  released: 0,
}));
/** How long the thread needs for others' jobs and for the email's; null runs the real one. */
const thread = vi.hoisted(() => ({ ms: null as { others: number; own: number } | null }));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: async (_name: string, args: (typeof db.completed)[number]) => {
      db.completed.push(args);
      return { error: null };
    },
    from: (table: string) => {
      const row = {
        endpoints: { layouts: db.layouts, email_fields: [], user_id: "owner" },
        requests: { team_id: null, user_id: "owner" },
        users: { plan: "business" },
      }[table];
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: async () => ({ data: row, error: null }),
        update: () => {
          db.released++;
          return { eq: () => ({ eq: async () => ({ error: null }) }) };
        },
      };
      return query;
    },
  }),
}));
vi.mock("@/lib/supabase/requests", () => ({
  getRequestsByIds: async () => [db.request],
  getRetainedRequestsByIds: async () => [db.request],
}));
vi.mock("@/lib/api-auth", () => ({
  authenticateRequestRequireUser: async () => ({ success: true, userId: "owner" }),
}));
vi.mock("@/lib/rate-limit-overrides", () => ({ checkAccountRateLimit: async () => ({}) }));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimitHeaders: (response: Response) => response,
  rateLimitedJson: () => (body: unknown, status?: number) => Response.json(body, { status }),
}));
vi.mock("@/lib/forwarding/destination-routes", () => ({
  jsonObject: (request: Request) => request.json(),
  ownedEndpoint: async () => ({ id: "e1", layouts: db.layouts, emailFields: [], layoutsCap: 50 }),
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));
vi.mock("node:worker_threads", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:worker_threads")>();
  const { EventEmitter } = await import("node:events");
  const { runJob } = await import("@/lib/thread-jobs");
  class Timed extends EventEmitter {
    ref() {}
    unref() {}
    terminate() {}
    postMessage(job: Job) {
      const ms = "text" in job && job.text === "other" ? thread.ms!.others : thread.ms!.own;
      setTimeout(() => this.emit("message", { result: runJob(job) }), ms);
    }
  }
  const Worker = function (...args: ConstructorParameters<typeof real.Worker>) {
    return thread.ms ? new Timed() : new real.Worker(...args);
  };
  return { ...real, default: { ...real, Worker }, Worker };
});

const filler = "Lorem ipsum dolor. ".repeat(3000);
/** A layout that takes this many searches of 50 ms or more to turn an email down. */
const slow = (id: string, count: number): Layout => ({
  id,
  name: id,
  match: {
    conditions: Array.from({ length: count }, () => ({
      field: "email",
      name: "text",
      op: "regex",
      value: "[a-z .]{40}[0-9]",
    })),
    logic: "or",
  },
});
const orders: Layout = {
  id: "orders",
  name: "Orders",
  match: {
    conditions: [{ field: "email", name: "text", op: "regex", value: "Order [A-Z]-\\d{4,9}" }],
  },
  fields: [{ name: "order", from: "text", pattern: "Order ([A-Z]-\\d{4,40})" }],
  lineItems: { from: "text", pattern: "(?P<sku>[A-Z]{2}-\\d+) x(?P<qty>\\d+)" },
};
const found = { fields: { order: "B-1001" }, lineItems: [{ sku: "AA-1", qty: "2" }] };

function email(text: string): RequestRecord {
  const address = { address: "shop@acme.example", name: null };
  return {
    id: crypto.randomUUID(),
    endpointId: "e1",
    method: "EMAIL",
    path: "acme@mailhooks.cc",
    headers: { subject: "Order" },
    queryParams: {},
    ip: "192.0.2.1",
    size: text.length,
    receivedAt: 0,
    kind: "email",
    email: { subject: "Order", from: [address], to: [], cc: [], text, html: null, attachments: [] },
  } as unknown as RequestRecord;
}
const order = () => email(`${filler}\nOrder B-1001\nAA-1 x2\n`);

const business = { userId: "owner", teamId: null, layoutsCap: 50 };

beforeEach(() => {
  vi.resetModules();
  Object.assign(db, { request: null, layouts: [], completed: [], released: 0 });
  thread.ms = null;
});
afterEach(() => vi.useRealTimers());

describe("a parse beside others' long ones", () => {
  it("goes on beside them, and so does a delivery's filter", async () => {
    const { forAccount } = await import("@/lib/thread");
    const { parseEmail } = await import("./worker");
    const { filterVerdict } = await import("@/lib/forwarding/worker");
    const done: string[] = [];
    const parse = (account: string, layouts: Layout[]) =>
      forAccount(account, () => parseEmail(order(), layouts, [], business)).then((parsed) => {
        done.push(account);
        return parsed;
      });
    const long = [parse("acme", [slow("a", 15)])];
    await new Promise((resolve) => setTimeout(resolve, 300));
    long.push(parse("globex", [slow("b", 30)]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const verdict = forAccount("umbrella", () =>
      filterVerdict({ conditions: orders.match!.conditions, logic: "and" } as never, order(), null)
    ).then((said) => {
      done.push("umbrella");
      return said;
    });
    const parsed = await parse("initech", [orders]);
    expect(await verdict).toBe("send");
    expect(parsed.result).toMatchObject({ status: "matched", ...found });
    // The long one that started before them still goes on (the first long one
    // had a head start and can be done by now).
    expect(done).toEqual(expect.arrayContaining(["initech", "umbrella"]));
    expect(done).not.toContain("globex");
    await Promise.all(long);
  }, 30_000);
});

/** Searches of so many other accounts, one each, which are all before the email's own. */
async function others(count: number, ms: { others: number; own: number }): Promise<void> {
  vi.useFakeTimers();
  thread.ms = ms;
  const { forAccount, runOnThread } = await import("@/lib/thread");
  for (let i = 0; i < count; i++) {
    const job = { kind: "test" as const, pattern: "a", text: "other" };
    void forAccount(`other${i}`, () => runOnThread(job, 1));
  }
}

describe("a parse's time", () => {
  const parse = async (attempts = 1) => {
    const { parseJob } = await import("./worker");
    db.request = order();
    const parsed = parseJob({ request_id: "r1", endpoint_id: "e1", attempts, claim: "c1" });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await parsed;
  };

  it("does not count what it waits for others", async () => {
    // 100 s: more than its own budget of 90.
    await others(4, { others: 25_000, own: 5 });
    db.layouts = [orders];
    await parse();
    expect(db.released).toBe(0);
    expect(db.completed).toMatchObject([
      { p_status: "done", p_result: { status: "matched", ...found } },
    ]);
    expect(db.completed[0]!.p_result).not.toHaveProperty("truncated");
  });

  it("is tried again when it waited too long, and never completed with parts missing", async () => {
    await others(6, { others: 25_000, own: 5 });
    db.layouts = [orders];
    await parse();
    expect(db.completed).toEqual([]);
    expect(db.released).toBe(1);
    // The last try lets the deliveries go, and says that there is no result.
    await others(6, { others: 25_000, own: 5 });
    await parse(5);
    expect(db.completed).toMatchObject([{ p_status: "failed", p_result: null }]);
  });

  it("leaves out what does not fit when its own searches take it all", async () => {
    await others(0, { others: 0, own: 20_000 });
    // 20 s each: the first layout's, then the condition, line items and field of the second.
    for (const count of [2, 3, 5]) {
      db.layouts = [slow("a", count), orders];
      await parse();
    }
    const results = db.completed.map(({ p_status, p_result }) => [
      p_status,
      p_result!.status,
      p_result!.fields,
      p_result!.truncated,
    ]);
    expect(results).toEqual([
      ["done", "matched", found.fields, true],
      ["done", "matched", {}, true],
      ["done", "no_layout", {}, undefined],
    ]);
  });
});

describe("a preview", () => {
  const preview = async () => {
    const { POST } = await import("@/app/api/endpoints/[slug]/layouts/preview/route");
    db.request = order();
    db.layouts = [orders];
    const request = new Request("https://webhooks.test/", {
      method: "POST",
      body: JSON.stringify({ requestId: crypto.randomUUID() }),
    });
    const answer = POST(request, { params: Promise.resolve({ slug: "acme" }) });
    await vi.advanceTimersByTimeAsync(60_000);
    const response = await answer;
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  it("shows what the layouts find", async () => {
    await others(3, { others: 1000, own: 1000 });
    const { status, body } = await preview();
    expect(status).toBe(200);
    expect(body.parsed).toMatchObject({ status: "matched", ...found });
  });

  it.each([
    ["its own searches take", { others: 1000, own: 3000 }],
    ["it waits for others", { others: 3000, own: 5 }],
  ])("says so when %s too long, and shows no values", async (_what, ms) => {
    await others(3, ms);
    const { status, body, headers } = await preview();
    expect(status).toBe(503);
    expect(body).toEqual({ error: expect.stringContaining("too long"), code: "preview_timeout" });
    expect(headers.get("retry-after")).toBe("5");
  });
});
