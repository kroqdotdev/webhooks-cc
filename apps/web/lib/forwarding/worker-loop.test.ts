import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The loop itself, against a queue in memory: the claim hands out what
 * claim_email_deliveries() would (at most p_per_endpoint in flight for one
 * destination, p_limit in all, and no more to an account than it leaves free),
 * and each destination answers after its own time.
 */

type Row = {
  id: string;
  destination: string;
  /** The endpoint's owner; without one the destination counts for itself. */
  account?: string;
  attempts: number;
  /** When its lease runs out; 0 without one. */
  lockedUntil: number;
  dueAt: number;
  /** Fields of the claimed row that differ from the usual small message. */
  claim?: Record<string, unknown>;
  body?: string;
};

const queue = {
  rows: [] as Row[],
  answersIn: new Map<string, number>(),
  sent: [] as { id: string; at: number }[],
  mostPerDestination: 0,
  claims: 0,
  looks: 0,
  claimsRunning: 0,
  mostClaimsRunning: 0,
  claimMs: 5,
  failClaims: 0,
  largestClaim: 0,
  /** Claims that are made, but whose answer comes this much later (Infinity: never). */
  lateClaims: 0,
  lateMs: 0,
  failLoads: 0,
  sending: 0,
  mostSending: 0,
  /** Outcomes that fail to be recorded before one is. */
  failRecords: 0,
  /** Outcomes that are recorded, but whose answer is lost. */
  loseRecordAnswers: 0,
  records: 0,
  /** Destinations whose throttle's slot is taken. */
  slotsTaken: new Set<string>(),
  skipped: 0,
};

/** A claimed row, as claim_email_deliveries() returns it. */
const answered = (row: Row) => ({
  delivery_id: row.id,
  request_id: row.id,
  endpoint_id: row.destination,
  endpoint_slug: "shop-orders",
  endpoint_name: null,
  destination_id: row.destination,
  attempt: row.attempts,
  kind: "http",
  queued_at: new Date().toISOString(),
  forward_url: `https://${row.destination}.example/in`,
  forward_format: "chat",
  forward_retry_seconds: 86_400,
  throttle_seconds: 0,
  destination_filter: null,
  email_fields: null,
  bypass_filter: false,
  ...row.claim,
});

const accountOf = (row: Row) => row.account ?? row.destination;

const leased = (row: Row) => row.lockedUntil > Date.now();

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The query for what came due since a claim that found no room. */
function newlyDue(since: string) {
  let known = "";
  const query = {
    lte: () => query,
    not: (_column: string, _in: string, ids: string) => ((known = ids), query),
    limit: async () => {
      queue.looks++;
      const rows = queue.rows.filter(
        (row) =>
          row.lockedUntil === 0 &&
          row.dueAt > Date.parse(since) &&
          row.dueAt <= Date.now() &&
          !known.slice(1, -1).split(",").includes(row.destination)
      );
      return {
        data: rows.map((row) => ({ destination_id: row.destination })),
        error: null,
        status: 200,
      };
    },
  };
  return query;
}

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      const own = queue.rows.findIndex(
        (row) => row.id === args.p_delivery_id && row.attempts === args.p_attempt
      );
      if (name === "take_destination_slot") {
        const destination = args.p_destination_id as string;
        const free = !queue.slotsTaken.has(destination);
        queue.slotsTaken.add(destination);
        return { data: free, error: null };
      }
      if (name === "skip_email_delivery") {
        if (own >= 0) queue.rows.splice(own, 1);
        queue.skipped++;
        return { data: null, error: null };
      }
      if (name === "record_email_delivery_attempt") {
        if (queue.failRecords > 0) {
          queue.failRecords--;
          return { data: null, error: { message: "upstream connect error" }, status: 503 };
        }
        queue.records++;
        if (own >= 0) queue.rows.splice(own, 1);
        if (queue.loseRecordAnswers > 0) {
          queue.loseRecordAnswers--;
          return { data: null, error: { message: "upstream connect error" }, status: 503 };
        }
        return { data: null, error: null };
      }
      if (name === "release_email_delivery") {
        const row = queue.rows[own];
        if (row) {
          row.attempts--;
          row.lockedUntil = 0;
          row.dueAt = Date.now() + (args.p_delay_ms as number);
        }
        return { data: null, error: null };
      }
      if (name !== "claim_email_deliveries") throw new Error(`unexpected rpc ${name}`);
      queue.claims++;
      queue.claimsRunning++;
      queue.mostClaimsRunning = Math.max(queue.mostClaimsRunning, queue.claimsRunning);
      await wait(queue.claimMs);
      queue.claimsRunning--;
      if (queue.failClaims > 0) {
        queue.failClaims--;
        return { data: null, error: { message: "connection reset", code: "08006" }, status: 503 };
      }
      const claimed: Row[] = [];
      const under = { all: 0, destination: new Map<string, number>(), account: new Map() };
      const count = (row: Row) => {
        under.all++;
        under.destination.set(row.destination, busy(row) + 1);
        under.account.set(accountOf(row), holds(row) + 1);
      };
      const busy = (row: Row): number => under.destination.get(row.destination) ?? 0;
      const holds = (row: Row): number => under.account.get(accountOf(row)) ?? 0;
      queue.rows.filter(leased).forEach(count);
      const due = queue.rows.filter((row) => !leased(row) && row.dueAt <= Date.now());
      due.sort((a, b) => a.dueAt - b.dueAt);
      while (claimed.length < (args.p_limit as number)) {
        let row: Row | undefined;
        for (const other of due) {
          if (leased(other) || busy(other) >= (args.p_per_endpoint as number)) continue;
          if (holds(other) + 1 > Math.max(32 - under.all - 1, 1)) continue;
          const less = row && (holds(other) - holds(row) || busy(other) - busy(row));
          if (less === undefined || less < 0) row = other;
        }
        if (!row) break;
        count(row);
        row.attempts++;
        row.lockedUntil = Date.now() + (args.p_lease_seconds as number) * 1000;
        queue.mostPerDestination = Math.max(queue.mostPerDestination, busy(row));
        claimed.push(row);
      }
      queue.largestClaim = Math.max(queue.largestClaim, claimed.length);
      const data = claimed.map(answered);
      if (queue.lateClaims > 0) {
        queue.lateClaims--;
        if (queue.lateMs === Infinity) await new Promise(() => undefined);
        await wait(queue.lateMs);
      }
      return { data, error: null, status: 200 };
    },
    from: (table: string) => ({
      update: (values: Record<string, unknown>) => ({
        eq: async (_column: string, id: string) => {
          if (values.last_queued_at === null) queue.slotsTaken.delete(id);
          return { error: null };
        },
      }),
      select: () =>
        table === "endpoints"
          ? { in: () => ({ not: async () => ({ data: [], error: null, status: 200 }) }) }
          : {
              eq: (_column: string, value: string) => ({
                maybeSingle: async () => {
                  const row = queue.rows.find(({ id }) => id === value);
                  return {
                    data: row && {
                      status: "pending",
                      attempts: row.attempts,
                      locked_until: row.lockedUntil
                        ? new Date(row.lockedUntil).toISOString()
                        : null,
                    },
                    error: null,
                  };
                },
                is: () => ({ gt: (_column: string, since: string) => newlyDue(since) }),
                lte: (_column: string, until: string) => ({
                  limit: async () => ({
                    data: queue.rows
                      .filter((row) => row.lockedUntil > 0 && row.lockedUntil <= Date.parse(until))
                      .map((row) => ({
                        id: row.id,
                        attempts: row.attempts,
                        locked_until: new Date(row.lockedUntil).toISOString(),
                      })),
                    error: null,
                    status: 200,
                  }),
                }),
              }),
            },
    }),
  }),
}));

vi.mock("@/lib/supabase/requests", () => ({
  getRequestsByIds: async (ids: string[]) => {
    if (queue.failLoads > 0) {
      queue.failLoads--;
      throw new Error("connection reset");
    }
    return ids.map((id) => ({
      id,
      method: "POST",
      path: "/",
      headers: {},
      body: queue.rows.find((row) => row.id === id)?.body ?? "{}",
      queryParams: {},
      ip: "203.0.113.9",
      size: 2,
      receivedAt: Date.now(),
      kind: "http",
    }));
  },
}));

vi.mock("@/lib/env", () => ({
  serverEnv: () => ({ FORWARDING_ALLOW_PRIVATE_TARGETS: false }),
}));

vi.mock("@/lib/crypto", () => ({ decryptSigningSecret: () => "whsec_c2VjcmV0" }));

vi.mock("@/lib/status/heartbeat", () => ({ startHeartbeat: () => undefined }));

vi.mock("./send", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./send")>()),
  sendForward: async (outgoing: { url: string }) => {
    const destination = new URL(outgoing.url).hostname.split(".")[0]!;
    queue.sent.push({ id: destination, at: Date.now() });
    const ms = queue.answersIn.get(destination) ?? queue.answersIn.get("*") ?? 150;
    queue.mostSending = Math.max(queue.mostSending, ++queue.sending);
    await wait(ms);
    queue.sending--;
    return { status: 200, durationMs: ms, excerpt: null, error: null };
  },
}));

const holder = globalThis as unknown as { __emailForwardingWorker?: NodeJS.Timeout };

function enqueue(destination: string, count: number, more: Partial<Row> = {}): void {
  for (let i = 0; i < count; i++) {
    queue.rows.push({
      id: `${destination}-${i}-${queue.rows.length}`,
      destination,
      attempts: 0,
      lockedUntil: 0,
      dueAt: Date.now(),
      ...more,
    });
  }
}

const sentTo = (destination: string) => queue.sent.filter((send) => send.id === destination);

async function start(): Promise<void> {
  const { startForwardingWorker } = await import("./worker");
  startForwardingWorker();
}

describe("the forwarding loop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // A new worker each time: its stop and its chat slots are the module's.
    vi.resetModules();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    Object.assign(queue, {
      rows: [],
      answersIn: new Map(),
      sent: [],
      mostPerDestination: 0,
      claims: 0,
      looks: 0,
      claimsRunning: 0,
      mostClaimsRunning: 0,
      claimMs: 5,
      failClaims: 0,
      largestClaim: 0,
      lateClaims: 0,
      lateMs: 0,
      failLoads: 0,
      sending: 0,
      mostSending: 0,
      failRecords: 0,
      loseRecordAnswers: 0,
      records: 0,
      slotsTaken: new Set(),
      skipped: 0,
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    delete holder.__emailForwardingWorker;
    process.removeAllListeners("SIGTERM");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("refills a slot when a delivery finishes, two at a time to one destination", async () => {
    queue.answersIn.set("fast", 20);
    enqueue("fast", 200);
    await start();
    await vi.advanceTimersByTimeAsync(2000);
    // On a 200 ms tick alone, 2 s would be 20.
    expect(sentTo("fast").length).toBeGreaterThan(100);
    expect(queue.mostPerDestination).toBe(2);
    expect(queue.mostClaimsRunning).toBe(1);
  });

  it("keeps sending to the others while eight destinations hang", async () => {
    for (let i = 0; i < 8; i++) {
      queue.answersIn.set(`hangs${i}`, 15_000);
      enqueue(`hangs${i}`, 50);
    }
    await start();
    await vi.advanceTimersByTimeAsync(1000);
    enqueue("healthy", 1);
    const queued = Date.now();
    await vi.advanceTimersByTimeAsync(2000);
    expect(sentTo("healthy")).toHaveLength(1);
    expect(sentTo("healthy")[0]!.at - queued).toBeLessThan(300);
  });

  it("fills every slot from claims of eight", async () => {
    const { CONCURRENCY } = await import("./worker");
    for (let i = 0; i < 40; i++) enqueue(`shop${i}`, 40);
    await start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(queue.mostSending).toBe(CONCURRENCY);
    expect(queue.largestClaim).toBe(8);
  });

  it("has as many slots as the claim shares out between accounts", async () => {
    const { CONCURRENCY } = await import("./worker");
    const folder = join(import.meta.dirname, "../../../../supabase/migrations");
    const claim = readdirSync(folder)
      .sort()
      .map((name) => readFileSync(join(folder, name), "utf8"))
      .findLast((sql) => sql.includes("function public.claim_due_email_deliveries("));
    expect(claim).toContain(`${CONCURRENCY} - coalesce((select sum(h.n) from held h), 0)`);
  });

  it("sends what a late claim brings while its lease allows, once", async () => {
    Object.assign(queue, { lateClaims: 1, lateMs: 25_000 });
    enqueue("shop", 2);
    await start();
    await vi.advanceTimersByTimeAsync(19_000);
    expect(queue.claims).toBe(1);
    // Claims go on without it.
    enqueue("other", 1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(sentTo("other")).toHaveLength(1);
    expect(sentTo("shop")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sentTo("shop")).toHaveLength(2);
    expect(queue.rows).toHaveLength(0);
  });

  it("hands back what a claim brings too late to send, its try returned", async () => {
    Object.assign(queue, { lateClaims: 1, lateMs: 40_000 });
    enqueue("shop", 1);
    const [row] = queue.rows;
    await start();
    await vi.advanceTimersByTimeAsync(41_000);
    expect(sentTo("shop")).toHaveLength(1);
    expect(row!.attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sentTo("shop")).toHaveLength(1);
  });

  it("uses up no try of a delivery however many claims' answers are lost", async () => {
    Object.assign(queue, { lateClaims: 30, lateMs: Infinity });
    enqueue("shop", 1);
    const [row] = queue.rows;
    await start();
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(queue.claims).toBeGreaterThan(30);
    expect(row!.attempts).toBe(1);
    expect(sentTo("shop")).toHaveLength(1);
  });

  it("uses up no try when the requests of a claim could not be loaded", async () => {
    queue.failLoads = 3;
    enqueue("shop", 1);
    const [row] = queue.rows;
    await start();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(row!.attempts).toBe(1);
    expect(sentTo("shop")).toHaveLength(1);
  });

  /** Every one repeats a 64 KB request, so none is small. */
  const large = { body: "x".repeat(64 * 1024) };

  it("has at most eight large sends under way, claiming no more than may be large", async () => {
    queue.answersIn.set("*", 5000);
    for (let i = 0; i < 20; i++) enqueue(`large${i}`, 1, large);
    const rows = [...queue.rows];
    await start();
    await vi.advanceTimersByTimeAsync(4000);
    expect(queue.sending).toBe(8);
    expect(queue.claims).toBe(1);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(queue.mostSending).toBe(8);
    expect(queue.sent).toHaveLength(20);
    // None was claimed and put back.
    expect(rows.map((row) => row.attempts)).toEqual(rows.map(() => 1));
  });

  it("starts large sends only on the tick, eight at most, however fast they are answered", async () => {
    queue.answersIn.set("*", 1);
    for (let i = 0; i < 40; i++) enqueue(`large${i}`, 10, large);
    await start();
    await vi.advanceTimersByTimeAsync(1990);
    expect(queue.sent.length).toBeGreaterThan(70);
    expect(queue.sent.length).toBeLessThanOrEqual(80);
  });

  it("fills the other slots with small ones while seven large sends hang", async () => {
    queue.answersIn.set("*", 14_000);
    for (let i = 0; i < 7; i++) enqueue(`large${i}`, 1, large);
    await start();
    await vi.advanceTimersByTimeAsync(300);
    for (let i = 0; i < 30; i++) enqueue(`small${i}`, 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(queue.sending).toBe(32);
  });

  /** Within the 64 KB a small send may read, but JSON writes each character as six. */
  const grows = {
    body: "\u0001".repeat(60 * 1024),
    claim: { forward_format: "json", forward_secret_encrypted: "x" },
  };

  it("keeps a send whose body comes out large among the eight", async () => {
    queue.answersIn.set("*", 5000);
    for (let i = 0; i < 20; i++) enqueue(`grows${i}`, 1, grows);
    const rows = [...queue.rows];
    await start();
    await vi.advanceTimersByTimeAsync(4000);
    expect(queue.sending).toBe(8);
    expect(queue.claims).toBe(1);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(queue.mostSending).toBe(8);
    // None was claimed and put back.
    expect(rows.map((row) => row.attempts)).toEqual(rows.map(() => 1));
  });

  it("starts those only on the tick too, and what fails while its body is built", async () => {
    queue.answersIn.set("*", 1);
    const fails = { claim: { forward_format: "template", forward_secret_encrypted: "x" } };
    for (let i = 0; i < 20; i++) {
      enqueue(`grows${i}`, 10, grows);
      enqueue(`fails${i}`, 10, fails);
    }
    await start();
    await vi.advanceTimersByTimeAsync(1990);
    const settled = 400 - queue.rows.length;
    expect(settled).toBeGreaterThan(70);
    expect(settled).toBeLessThanOrEqual(80);
  });

  it("frees the place of what a filter turns down at once", async () => {
    const claim = {
      destination_filter: {
        logic: "and",
        conditions: [{ field: "method", op: "eq", value: "GET" }],
      },
    };
    for (let i = 0; i < 20; i++) enqueue(`shop${i}`, 10, { claim });
    await start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(queue.skipped).toBe(200);
  });

  it("does not record an outcome again when only the answer was lost", async () => {
    queue.loseRecordAnswers = 1;
    enqueue("shop", 1);
    await start();
    await vi.advanceTimersByTimeAsync(2500);
    expect(queue.rows).toHaveLength(0);
    expect(queue.records).toBe(1);
  });

  it("records an outcome again when the database was briefly away", async () => {
    queue.failRecords = 2;
    enqueue("shop", 1);
    await start();
    await vi.advanceTimersByTimeAsync(2500);
    expect(queue.rows).toHaveLength(0);
    expect(sentTo("shop")).toHaveLength(1);
  });

  it("returns the throttle's slot of a chat message that waits when the process stops", async () => {
    vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const claim = {
      forward_url: "https://hooks.slack.com/services/T0/B0/x",
      throttle_seconds: 60,
      destination_filter: {
        logic: "and",
        conditions: [{ field: "method", op: "eq", value: "POST" }],
      },
    };
    // Two destinations on one channel: the second message waits its second.
    enqueue("first", 1, { claim });
    enqueue("second", 1, { claim });
    const second = queue.rows[1]!;
    await start();
    await vi.advanceTimersByTimeAsync(500);
    expect(queue.sent).toHaveLength(1);
    expect(queue.slotsTaken).toEqual(new Set(["first", "second"]));
    process.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(100);
    expect(queue.slotsTaken).toEqual(new Set(["first"]));
    expect(queue.skipped).toBe(0);
    expect(second.attempts).toBe(0);
    expect(second.lockedUntil).toBe(0);
  });

  it("claims once a second while an account is at its share, and at once for others", async () => {
    for (let i = 0; i < 20; i++) {
      queue.answersIn.set(`hangs${i}`, 15_000);
      enqueue(`hangs${i}`, 50, { account: "hangs" });
    }
    await start();
    await vi.advanceTimersByTimeAsync(3000);
    expect(queue.sending).toBe(16);
    Object.assign(queue, { claims: 0, looks: 0 });
    // More for the account itself changes that no more than once a destination.
    for (let i = 0; i < 10; i++) {
      enqueue("hangs0", 1, { account: "hangs" });
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(queue.claims).toBeLessThanOrEqual(12);
    expect(queue.looks).toBeGreaterThan(30);
    enqueue("other", 1);
    const queued = Date.now();
    await vi.advanceTimersByTimeAsync(300);
    expect(sentTo("other")[0]!.at - queued).toBeLessThan(250);
  });

  it("refills a slot at once for an account at its share", async () => {
    for (let i = 0; i < 20; i++) {
      queue.answersIn.set(`shop${i}`, 1000);
      enqueue(`shop${i}`, 50, { account: "shop" });
    }
    await start();
    await vi.advanceTimersByTimeAsync(10_500);
    // 16 at a time, a second each.
    expect(queue.sent.length).toBeGreaterThan(150);
    expect(queue.mostSending).toBe(16);
  });

  it("stops claiming on SIGTERM, hands back what waits and exits once sends are done", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    queue.answersIn.set("shop", 2000);
    enqueue("shop", 3);
    await start();
    await vi.advanceTimersByTimeAsync(500);
    expect(queue.sending).toBe(2);
    process.emit("SIGTERM");
    process.exit(143);
    await vi.advanceTimersByTimeAsync(1000);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(exit).toHaveBeenCalledWith(143);
    expect(queue.sent).toHaveLength(2);
    expect(queue.rows.map((row) => row.attempts)).toEqual([0]);
  });

  it("does not wait for a send that has been out for 3 s, and at most 3 s for a later one", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    queue.answersIn.set("shop", 15_000);
    enqueue("shop", 1);
    await start();
    await vi.advanceTimersByTimeAsync(2000);
    process.emit("SIGTERM");
    process.exit(143);
    await vi.advanceTimersByTimeAsync(900);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(exit).toHaveBeenCalledWith(143);
  });

  it("does not claim again and again while the queue is empty", async () => {
    await start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(queue.claims).toBeLessThanOrEqual(51);
  });

  it("keeps going after claims fail, on the tick and not in a tight loop", async () => {
    queue.failClaims = 3;
    enqueue("shop", 2);
    await start();
    await vi.advanceTimersByTimeAsync(4500);
    expect(sentTo("shop")).toHaveLength(2);
    expect(queue.claims).toBeLessThanOrEqual(30);
  });
});
