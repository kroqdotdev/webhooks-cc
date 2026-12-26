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
  /** The text of an email, for a row that is one; rows with the same are the same email. */
  email?: string;
};

/** The queue as each test finds it. */
const emptyQueue = () => ({
  rows: [] as Row[],
  answersIn: new Map<string, number>(),
  /** Destinations that answer 500. */
  failing: new Set<string>(),
  /** How many calls that free a throttle's slot fail, and whether they hang. */
  failSlotReturns: 0,
  hangSlotReturns: false,
  /** Whether settling the files of a drop fails. */
  failDropRecords: false,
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
  /** A delivery whose outcome cannot be recorded. */
  refuseRecordOf: "",
  /** Outcomes that are recorded, but whose answer is lost. */
  loseRecordAnswers: 0,
  records: 0,
  /** Destinations whose throttle's slot is taken. */
  slotsTaken: new Set<string>(),
  skipped: 0,
  /** How long taking that slot takes. */
  slotMs: 0,
  /** Recorded outcomes. */
  recorded: [] as Record<string, unknown>[],
  /** How long a search on the thread takes. */
  searchMs: 0,
  /** Searches end the thread. */
  failSearches: false,
  /** Leases whose renewal fails. */
  failRenewals: 0,
  /** Deliveries put back in the queue. */
  released: 0,
  /** When a destination was changed. */
  changedAt: new Map<string, number>(),
  /** How many more Sheets batches asked for. */
  takenAlong: [] as number[],
  /** Whether those batches get the rest of their destination, and end. */
  batchesEnd: false,
  /** Rows appended to a sheet. */
  appended: [] as string[][],
  /** How long Google takes to give an access token. */
  tokenMs: 0,
  /** Deliveries put back while their throttle's slot was still taken. */
  releasedWithSlot: 0,
  /** The server of the file drops; without one, reading where they go does not come to an end. */
  drop: null as { open: () => Promise<void>; put: (nth: number) => Promise<void> } | null,
  dropsOpened: 0,
  filesTried: 0,
  filesWritten: [] as string[],
});
const queue = emptyQueue();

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

/** The query that renews a delivery's lease, while the claim that asks still has it. */
function renewed(id: string, until: number) {
  const row = queue.rows.find((row) => row.id === id);
  let ours = row !== undefined && row.lockedUntil !== 0;
  const query = {
    eq: (column: string, value: unknown) => {
      if (column === "attempts") ours &&= row!.attempts === value;
      return query;
    },
    not: () => query,
    select: async () => {
      if (queue.failRenewals > 0) {
        queue.failRenewals--;
        return { data: null, error: new Error("connection reset") };
      }
      if (ours) row!.lockedUntil = until;
      return { data: ours ? [{ id }] : [], error: null };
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
        await wait(queue.slotMs);
        return { data: free, error: null };
      }
      if (name === "skip_email_delivery") {
        if (own >= 0) queue.rows.splice(own, 1);
        queue.skipped++;
        return { data: null, error: null };
      }
      if (name === "record_email_delivery_attempt") {
        if (args.p_delivery_id === queue.refuseRecordOf) {
          return { data: null, error: { message: "value out of range" }, status: 400 };
        }
        if (queue.failRecords > 0) {
          queue.failRecords--;
          return { data: null, error: { message: "upstream connect error" }, status: 503 };
        }
        queue.records++;
        queue.recorded.push(args);
        if (own >= 0) queue.rows.splice(own, 1);
        if (queue.loseRecordAnswers > 0) {
          queue.loseRecordAnswers--;
          return { data: null, error: { message: "upstream connect error" }, status: 503 };
        }
        return { data: null, error: null };
      }
      if (name === "release_email_delivery") {
        const row = queue.rows[own];
        queue.released++;
        if (row && queue.slotsTaken.has(row.destination)) queue.releasedWithSlot++;
        if (row) {
          row.attempts--;
          row.lockedUntil = 0;
          row.dueAt = Date.now() + (args.p_delay_ms as number);
        }
        return { data: null, error: null };
      }
      if (name === "file_drops_allowed") return { data: true, error: null };
      if (name === "record_drop_deliveries") {
        if (queue.failDropRecords) return { data: null, error: { message: "refused" } };
        const ids = args.p_delivery_ids as string[];
        queue.rows = queue.rows.filter((row) => !ids.includes(row.id));
        return { data: null, error: null };
      }
      // The rest of a batch, which may not come to an end.
      if (name === "claim_destination_deliveries") {
        queue.takenAlong.push(args.p_limit as number);
        if (!queue.batchesEnd) return new Promise(() => undefined);
        const rest = queue.rows.filter(
          (row) => row.destination === args.p_destination_id && !leased(row)
        );
        for (const row of rest) {
          row.attempts++;
          row.lockedUntil = Date.now() + (args.p_lease_seconds as number) * 1000;
        }
        return { data: rest.map(answered), error: null };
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
          // Sheets appends and file drops: one at a time, the oldest first.
          const first = queue.rows.find((row) => row.destination === other.destination);
          const format = other.claim?.forward_format;
          if ((format === "sheets" || format === "file_drop") && other !== first) continue;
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
        eq: (_column: string, id: string) =>
          table === "email_deliveries"
            ? renewed(id, Date.parse(values.locked_until as string))
            : (async () => {
                if (queue.hangSlotReturns) await new Promise(() => undefined);
                if (queue.failSlotReturns > 0) {
                  queue.failSlotReturns--;
                  return { error: { message: "upstream connect error" }, status: 503 };
                }
                if (values.last_queued_at === null) queue.slotsTaken.delete(id);
                return { error: null };
              })(),
      }),
      select: (columns: string) =>
        table === "endpoints"
          ? {
              eq: () => ({
                maybeSingle: async () => ({ data: { user_id: "owner" }, error: null }),
              }),
              in: async (_column: string, ids: string[]) => ({
                data: ids.map((id) => ({
                  id,
                  user_id:
                    queue.rows.find((row) => row.destination === id)?.account ?? `owner-of-${id}`,
                  disabled_at: null,
                })),
                error: null,
                status: 200,
              }),
            }
          : {
              eq: (_column: string, value: string) => ({
                maybeSingle: async () => {
                  if (columns.includes("drop_secret")) {
                    if (!queue.drop) return new Promise(() => undefined);
                    const data = {
                      config: ftp,
                      format: "file_drop",
                      drop_secret_encrypted: "\\x00",
                    };
                    return { data, error: null };
                  }
                  if (table === "endpoint_destinations") {
                    const changed = new Date(queue.changedAt.get(value) ?? 0);
                    return { data: { updated_at: changed.toISOString() }, error: null };
                  }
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

vi.mock("@/lib/supabase/requests", () => {
  const getRequestsByIds = async (ids: string[]) => {
    if (queue.failLoads > 0) {
      queue.failLoads--;
      throw new Error("connection reset");
    }
    return ids.map((id) => {
      const text = queue.rows.find((row) => (row.claim?.request_id ?? row.id) === id)?.email;
      if (text === undefined) return captured(id);
      const email = { subject: "", from: [], to: [], cc: [], text, html: null, attachments: [] };
      return { ...captured(id), kind: "email", email };
    });
  };
  return {
    getRequestsByIds,
    getRequestsInPieces: async function* (ids: string[]) {
      if (ids.length > 0) yield { ids, requests: await getRequestsByIds(ids) };
    },
  };
});

const captured = (id: string) => ({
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
});

// lib/thread.ts as it is, with a thread that takes its time.
vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  class Worker extends EventEmitter {
    ref() {}
    unref() {}
    terminate() {}
    postMessage({ kind }: { kind: string }) {
      const fails = queue.failSearches;
      setTimeout(() => {
        if (fails) this.emit("exit", 1);
        else this.emit("message", { result: kind === "find" ? "found" : true });
      }, queue.searchMs);
    }
  }
  return { Worker, parentPort: null, workerData: null };
});

vi.mock("@/lib/integrations/google", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/integrations/google")>()),
  googleConfig: () => ({}),
  accessToken: async () => (await wait(queue.tokenMs), "token"),
  appendBody: async (rows: string[][]) => rows,
  appendRows: async (_token: string, _id: string, _sheet: string, rows: string[][]) =>
    void queue.appended.push(...rows),
}));

const ftp = {
  protocol: "ftp",
  host: "files.acme.example",
  port: 21,
  username: "acme",
  folder: "",
  file: "csv",
  rows: "email",
  columns: [{ header: "Id", value: "{{id}}" }],
  prefix: "",
  batch: false,
};

vi.mock("@/lib/drops/target", () => ({
  decryptDropSecret: () => ({ password: "x" }),
  openDropTarget: async () => {
    queue.dropsOpened++;
    await queue.drop!.open();
    return {
      hostKey: null,
      close: async () => undefined,
      put: async (name: string) => {
        await queue.drop!.put(++queue.filesTried);
        queue.filesWritten.push(name);
      },
    };
  },
}));

vi.mock("@/lib/supabase/google-connections", () => ({
  googleRefreshTokenById: async () => "refresh",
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
    const status = queue.failing.has(destination) ? 500 : 200;
    return { status, durationMs: ms, excerpt: null, error: null };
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
    Object.assign(queue, emptyQueue());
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

  it("shares the places of large sends between accounts", async () => {
    queue.answersIn.set("*", 14_000);
    for (let i = 0; i < 10; i++) enqueue(`hang${i}`, 4, { ...large, account: "hang" });
    await start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(queue.sending).toBe(4);
    for (let i = 0; i < 10; i++) {
      const shop = `shop${i}`;
      queue.answersIn.set(shop, 20);
      const queued = Date.now();
      enqueue(shop, 1, large);
      await vi.advanceTimersByTimeAsync(1000);
      expect(sentTo(shop)).toHaveLength(1);
      expect(sentTo(shop)[0]!.at - queued).toBeLessThan(500);
    }
    // What waited for a place is sent in its turn, on its first try.
    const rows = queue.rows.filter((row) => row.destination.startsWith("hang"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(queue.sent.filter((send) => send.id.startsWith("hang")).length).toBeGreaterThan(8);
    expect(Math.max(...rows.map((row) => row.attempts))).toBe(1);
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

  /** A pattern that may take half a second in the body below, and one that takes 20 ms. */
  const slow = "[a-z ]{190}";
  const quick = "paid";

  /** A delivery whose filter makes this many searches on the thread, all of which match. */
  const searched = (searches: number, throttle = 0, value = slow) => ({
    body: "paid ".repeat(20_000),
    claim: {
      throttle_seconds: throttle,
      destination_filter: {
        logic: "and",
        conditions: Array.from({ length: searches }, () => ({
          field: "body",
          op: "regex",
          value,
        })),
      },
    },
  });

  describe("a filter that takes longer than a lease", () => {
    it("keeps the delivery, which is sent once and on its first try", async () => {
      queue.searchMs = 25_000;
      // One after the other: over eight minutes.
      enqueue("shop", 1, searched(10));
      enqueue("other", 1, searched(10));
      const rows = [...queue.rows];
      await start();
      await vi.advanceTimersByTimeAsync(240_000);
      for (const row of rows) expect(row.lockedUntil).toBeGreaterThan(Date.now() + 30_000);
      expect(queue.sent).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(240_000);
      expect(queue.rows[0]!.lockedUntil).toBeGreaterThan(Date.now() + 30_000);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sentTo("shop")).toHaveLength(1);
      expect(sentTo("other")).toHaveLength(1);
      expect(rows.map((row) => row.attempts)).toEqual([1, 1]);
      expect(queue.rows).toHaveLength(0);
    });

    it("leaves a delivery alone that another claim has by then", async () => {
      queue.searchMs = 25_000;
      enqueue("shop", 1, searched(1));
      const [row] = queue.rows;
      await start();
      await vi.advanceTimersByTimeAsync(10_000);
      Object.assign(row!, { attempts: 2, lockedUntil: Date.now() + 60_000 });
      const taken = row!.lockedUntil;
      await vi.advanceTimersByTimeAsync(25_000);
      expect(sentTo("shop")).toHaveLength(0);
      expect(row!.lockedUntil).toBe(taken);
      expect(queue.rows).toHaveLength(1);
    });

    it("is not waited for without end when something hangs after it", async () => {
      queue.slotMs = 60 * 60_000;
      enqueue("shop", 1, searched(1, 60));
      const [row] = queue.rows;
      await start();
      await vi.advanceTimersByTimeAsync(7 * 60_000);
      expect(row!.attempts).toBe(2);
    });

    it("gives the throttle's slot back when another claim has the delivery by the send", async () => {
      queue.slotMs = 25_000;
      enqueue("shop", 1, searched(1, 60));
      const [row] = queue.rows;
      await start();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(queue.slotsTaken).toEqual(new Set(["shop"]));
      Object.assign(row!, { attempts: 2, lockedUntil: Date.now() + 60_000 });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sentTo("shop")).toHaveLength(0);
      expect(queue.slotsTaken).toEqual(new Set());
    });
  });

  it("claims a delivery again whose search cannot be done, and only then lets it fail", async () => {
    queue.failSearches = true;
    const once = searched(1);
    enqueue("shop", 1, { ...once, claim: { ...once.claim, forward_retry_seconds: 0 } });
    const [row] = queue.rows;
    await start();
    // Its lease ends each time.
    await vi.advanceTimersByTimeAsync(170_000);
    expect(row!.attempts).toBe(3);
    expect(queue.recorded).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(queue.recorded).toEqual([
      expect.objectContaining({ p_error: "The delivery failed.", p_retry_in_seconds: null }),
    ]);
  });

  it("sends a delivery that never retries once its search can be done again", async () => {
    queue.failSearches = true;
    const once = searched(1);
    enqueue("shop", 1, { ...once, claim: { ...once.claim, forward_retry_seconds: 0 } });
    await start();
    await vi.advanceTimersByTimeAsync(1000);
    queue.failSearches = false;
    await vi.advanceTimersByTimeAsync(70_000);
    expect(sentTo("shop")).toHaveLength(1);
    expect(queue.recorded).toEqual([expect.objectContaining({ p_error: null })]);
  });

  it("keeps slots for the others while many accounts' filters take long", async () => {
    queue.searchMs = 1500;
    for (let i = 0; i < 40; i++) enqueue(`busy${i}`, 1, searched(10));
    const busy = [...queue.rows];
    await start();
    for (let minute = 0; minute < 15; minute++) {
      await vi.advanceTimersByTimeAsync(60_000);
      const queued = Date.now();
      enqueue("shop", 1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(sentTo("shop")).toHaveLength(minute + 1);
      expect(sentTo("shop").at(-1)!.at - queued).toBeLessThan(500);
    }
    expect(queue.sent).toHaveLength(40 + 15);
    expect(busy.map((row) => row.attempts)).toEqual(busy.map(() => 1));
  });

  it("keeps slots for the others while many accounts' short filters wait for the thread", async () => {
    queue.searchMs = 250;
    for (let i = 0; i < 40; i++) enqueue(`busy${i}`, 20, searched(1, 0, "[a-z ]{100}"));
    await start();
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(4000);
      const queued = Date.now();
      enqueue(`shop${i}`, 1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(sentTo(`shop${i}`)[0]!.at - queued).toBeLessThan(500);
    }
    expect(queue.rows.filter((row) => row.attempts > 1)).toEqual([]);
  });

  it("leaves room for other accounts' long filters beside one with many", async () => {
    queue.searchMs = 1500;
    for (let i = 0; i < 20; i++) enqueue(`busy${i}`, 5, { ...searched(10), account: "busy" });
    await start();
    // Between two of its deliveries, which take 15 s each.
    await vi.advanceTimersByTimeAsync(32_000);
    const queued = Date.now();
    enqueue("shop", 1, searched(2));
    await vi.advanceTimersByTimeAsync(30_000);
    // It waits for the delivery under way, not for the hundred, and its own two take 3 s.
    expect(sentTo("shop")[0]!.at - queued).toBeLessThan(18_000);
  });

  it.each([
    ["a short", quick],
    ["an ordinary", "[a-z ]{100}"],
    ["a longer", slow],
  ])("waits seconds for %s filter, however many accounts' take long", async (_what, pattern) => {
    queue.searchMs = 1500;
    const long = { ...searched(10), body: "paid ".repeat(50_000) };
    for (let i = 0; i < 40; i++) enqueue(`busy${i}`, 5, long);
    await start();
    await vi.advanceTimersByTimeAsync(20_000);
    const claims = queue.claims;
    for (let i = 0; i < 20; i++) {
      const queued = Date.now();
      queue.searchMs = 1500;
      enqueue(`shop${i}`, 1, searched(1, 0, pattern));
      await vi.advanceTimersByTimeAsync(5000);
      // The search under way, and its own, which takes as long here.
      expect(sentTo(`shop${i}`)[0]!.at - queued).toBeLessThan(3500);
    }
    // Those that wait keep their claim: nothing is claimed and put back again and again.
    expect(queue.claims - claims).toBeLessThan(200);
    expect(queue.released).toBe(0);
    expect(queue.rows.filter((row) => row.attempts > 1)).toEqual([]);
  });

  it("sends to the others while many deliveries wait for one email's fields", async () => {
    queue.searchMs = 1500;
    const email = "lorem ipsum ".repeat(5000);
    const fields = [1, 2, 3].map((i) => ({ name: `f${i}`, from: "text", pattern: slow }));
    for (let i = 0; i < 7; i++) enqueue(`busy${i}`, 5, { ...searched(10), account: "busy" });
    for (let i = 0; i < 10; i++) {
      enqueue(`copy${i}`, 1, { account: "busy", email, claim: { email_fields: fields } });
      queue.rows.at(-1)!.claim!.request_id = "the-email";
    }
    await start();
    for (let i = 0; i < 40; i++) {
      const queued = Date.now();
      enqueue(`shop${i}`, 1);
      await vi.advanceTimersByTimeAsync(500);
      expect(sentTo(`shop${i}`)[0]!.at - queued).toBeLessThan(400);
    }
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(queue.sent.filter(({ id }) => id.startsWith("copy"))).toHaveLength(10);
  });

  it("claims a delivery again whose destination was changed while it waited", async () => {
    queue.searchMs = 1500;
    for (let i = 0; i < 10; i++) enqueue(`busy${i}`, 1, searched(10));
    await start();
    await vi.advanceTimersByTimeAsync(10_000);
    const [first, last] = [queue.rows[0]!, queue.rows.at(-1)!];
    for (const row of [first, last]) {
      row.claim = { ...row.claim, forward_url: "https://moved.example/in" };
      queue.changedAt.set(row.destination, Date.now());
    }
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(queue.rows).toEqual([]);
    // One that is searched already goes where it was to go; one that waits does not.
    expect(sentTo("moved")).toHaveLength(1);
    expect(sentTo("busy9")).toHaveLength(0);
    expect(queue.released).toBe(1);
  });

  it("asks for the next claim when all of the last one is built", async () => {
    queue.answersIn.set("*", 20);
    const condition = { field: "method", op: "eq", value: "POST" };
    const claim = { destination_filter: { conditions: [condition, condition, condition] } };
    for (let i = 0; i < 40; i++) enqueue(`shop${i}`, 20, { claim });
    // The clock moves by itself while something is searched.
    let at = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (at += 4));
    await start();
    await vi.advanceTimersByTimeAsync(3000);
    expect(queue.rows).toHaveLength(0);
    expect(queue.claims).toBeLessThan(150);
  });

  it("gives the throttle's slot back when nobody can say who has the delivery", async () => {
    queue.slotMs = 25_000;
    // The one the timer makes, and the one before the send.
    queue.failRenewals = 2;
    enqueue("shop", 1, searched(1, 60, quick));
    await start();
    await vi.advanceTimersByTimeAsync(27_000);
    expect(sentTo("shop")).toHaveLength(0);
    expect(queue.slotsTaken).toEqual(new Set());
  });

  const sheets = {
    forward_format: "sheets",
    destination_config: {
      connectionId: "00000000-0000-4000-8000-000000000001",
      spreadsheetId: "sheet_id_1234567890abcdef",
      spreadsheetName: "Orders",
      sheet: "Orders",
      rows: "email",
      columns: [{ header: "Id", value: "{{id}}" }],
    },
  };

  it("takes along in a batch what is searched in ten seconds, by its first", async () => {
    enqueue("plain", 1, { claim: sheets });
    const long = searched(4);
    enqueue("long", 1, { ...long, claim: { ...long.claim, ...sheets } });
    await start();
    await vi.advanceTimersByTimeAsync(1000);
    // Four searches of just under half a second each.
    expect(queue.takenAlong).toEqual([49, 6]);
  });

  describe("a Sheets batch whose searches wait long for their turn", () => {
    const begin = async (throttle = 0) => {
      queue.searchMs = 25_000;
      queue.batchesEnd = true;
      const waits = searched(5, throttle);
      enqueue("sheet", 2, { ...waits, claim: { ...waits.claim, ...sheets } });
      const rows = [...queue.rows];
      await start();
      // Its first is searched, and the other one nearly.
      await vi.advanceTimersByTimeAsync(245_000);
      expect(queue.appended).toEqual([]);
      return rows;
    };

    it("is appended with new leases, on its first try", async () => {
      const [first] = await begin(600);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(queue.appended).toEqual([[first!.id]]);
      // The other one, put back, leaves it the throttle's slot.
      expect(queue.slotsTaken).toEqual(new Set(["sheet"]));
      expect(queue.recorded).toEqual([
        expect.objectContaining({ p_delivery_id: first!.id, p_attempt: 1, p_error: null }),
      ]);
    });

    it("leaves out what another claim has by then", async () => {
      const [first] = await begin();
      Object.assign(first!, { attempts: 2, lockedUntil: Date.now() + 60_000 });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(queue.appended).toEqual([]);
      expect(queue.recorded).toEqual([]);
    });

    it.each([
      ["another claim has it", (row: Row) => Object.assign(row, { attempts: 2 })],
      ["nobody can say who has it", () => (queue.failRenewals = Infinity)],
    ])("gives the throttle's slot back when %s", async (_when, happens) => {
      const [first] = await begin(600);
      expect(queue.slotsTaken).toEqual(new Set(["sheet"]));
      happens(first!);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(queue.appended).toEqual([]);
      expect(queue.slotsTaken).toEqual(new Set());
    });
  });

  it("adds a batch's rows once when the outcome of one of them cannot be recorded", async () => {
    queue.batchesEnd = true;
    queue.refuseRecordOf = "sheet-1-1";
    enqueue("sheet", 3, { claim: sheets });
    const ids = queue.rows.map((row) => row.id);
    await start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(queue.appended).toEqual(ids.map((id) => [id]));
    expect(queue.recorded.map((outcome) => [outcome.p_delivery_id, outcome.p_succeeded])).toEqual([
      [ids[0], true],
      [ids[2], true],
    ]);
  });

  it("puts a Sheets batch back when the process stops before its append", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    queue.batchesEnd = true;
    queue.tokenMs = 1000;
    enqueue("sheet", 3, { claim: sheets });
    const rows = [...queue.rows];
    await start();
    await vi.advanceTimersByTimeAsync(500);
    expect(rows.map((row) => row.attempts)).toEqual([1, 1, 1]);
    process.emit("SIGTERM");
    process.exit(0);
    await vi.advanceTimersByTimeAsync(4000);
    expect(exit).toHaveBeenCalled();
    expect(queue.appended).toEqual([]);
    expect(queue.recorded).toEqual([]);
    expect(rows.map((row) => [row.attempts, row.lockedUntil])).toEqual(Array(3).fill([0, 0]));
  });

  describe("a delivery with its throttle's slot, when the process stops", () => {
    const stopped = async (format: Record<string, unknown>) => {
      vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      queue.batchesEnd = true;
      const filtered = searched(1, 600, quick);
      enqueue("shop", 1, { ...filtered, claim: { ...filtered.claim, ...format } });
      const [row] = queue.rows;
      await start();
      await vi.advanceTimersByTimeAsync(500);
      expect(queue.slotsTaken).toEqual(new Set(["shop"]));
      process.emit("SIGTERM");
      await vi.advanceTimersByTimeAsync(4000);
      expect(queue.releasedWithSlot).toBe(0);
      expect(queue.slotsTaken).toEqual(new Set());
      expect([row!.attempts, row!.lockedUntil]).toEqual([0, 0]);
    };

    it("goes back without it before its append", async () => {
      queue.tokenMs = 1000;
      await stopped(sheets);
      expect(queue.appended).toEqual([]);
    });

    it("goes back without it before its file is written", async () => {
      queue.drop = { open: () => wait(1000).then(() => undefined), put: async () => undefined };
      await stopped({ forward_format: "file_drop" });
      expect(queue.filesWritten).toEqual([]);
    });
  });

  describe("the files of a drop after one that failed", () => {
    const works = async () => undefined;
    const failsIn = (ms: number) => async () => {
      await wait(ms);
      throw new Error("The connection closed.");
    };
    const drop = async (server: NonNullable<typeof queue.drop>) => {
      queue.batchesEnd = true;
      queue.drop = server;
      enqueue("drop", 6, { claim: { forward_format: "file_drop" } });
      await start();
      await vi.advanceTimersByTimeAsync(25_000);
    };

    it("go out over a new connection", async () => {
      await drop({ open: works, put: (nth) => (nth === 1 ? failsIn(0) : works)() });
      expect(queue.filesWritten).toHaveLength(5);
      expect(queue.recorded).toHaveLength(1);
      expect(queue.dropsOpened).toBe(2);
    });

    it("fail together when the server is gone", async () => {
      const open = () => (queue.dropsOpened === 1 ? works : failsIn(10_000))();
      await drop({ open, put: failsIn(0) });
      expect(queue.recorded).toHaveLength(6);
      expect(queue.dropsOpened).toBe(2);
    });

    it("go out when that one took long", async () => {
      await drop({ open: works, put: (nth) => (nth === 1 ? failsIn(20_000) : works)() });
      expect(queue.filesWritten).toHaveLength(5);
      expect(queue.recorded).toHaveLength(1);
    });

    it("keep the throttle's slot once written, recorded or not", async () => {
      queue.failDropRecords = true;
      const { claim } = searched(1, 60, quick);
      enqueue("throttled", 1, { body: "paid", claim: { ...claim, forward_format: "file_drop" } });
      await drop({ open: works, put: works });
      expect(queue.filesWritten).toHaveLength(7);
      expect(queue.slotsTaken).toEqual(new Set(["throttled"]));
    });

    it("go back untried when the second takes long as well", async () => {
      await drop({ open: works, put: failsIn(10_000) });
      expect(queue.recorded).toHaveLength(2);
      expect(queue.released).toBe(4);
    });
  });

  it.each([
    ["an account has many Sheets destinations", () => "busy"],
    ["many accounts have one each", (i: number) => `busy${i}`],
  ])("sends to the others while %s", async (_what, accountOf) => {
    for (let i = 0; i < 20; i++) enqueue(`sheet${i}`, 5, { account: accountOf(i), claim: sheets });
    await start();
    await vi.advanceTimersByTimeAsync(10_000);
    queue.answersIn.set("shop", 20);
    enqueue("shop", 200);
    await vi.advanceTimersByTimeAsync(2000);
    // The appends under way leave it at least four of the eight a tick may start.
    expect(sentTo("shop").length).toBeGreaterThan(80);
  });

  it("sends to the others while many accounts have Sheets and file drops", async () => {
    for (let i = 0; i < 20; i++) enqueue(`sheet${i}`, 1, { claim: sheets });
    for (let i = 0; i < 20; i++) enqueue(`drop${i}`, 1, { claim: { forward_format: "file_drop" } });
    await start();
    await vi.advanceTimersByTimeAsync(20_000);
    queue.answersIn.set("shop", 20);
    enqueue("shop", 10);
    await vi.advanceTimersByTimeAsync(2000);
    // They leave two of the eight places.
    expect(sentTo("shop")).toHaveLength(10);
  });

  describe("large sends whose filters take long", () => {
    it("leave their places to others meanwhile", async () => {
      queue.searchMs = 25_000;
      for (let i = 0; i < 10; i++) enqueue(`busy${i}`, 4, { ...searched(2), account: "busy" });
      await start();
      await vi.advanceTimersByTimeAsync(2000);
      for (let i = 0; i < 20; i++) {
        const queued = Date.now();
        enqueue(`shop${i}`, 1);
        await vi.advanceTimersByTimeAsync(1000);
        expect(sentTo(`shop${i}`)).toHaveLength(1);
        expect(sentTo(`shop${i}`)[0]!.at - queued).toBeLessThan(300);
      }
      expect(sentTo("busy0")).toHaveLength(0);
    });

    it("are still eight at most once their filters are done, each on its first try", async () => {
      queue.searchMs = 300;
      queue.answersIn.set("*", 5000);
      for (let i = 0; i < 24; i++) enqueue(`large${i}`, 1, searched(1));
      const rows = [...queue.rows];
      await start();
      await vi.advanceTimersByTimeAsync(4000);
      expect(queue.sending).toBe(8);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(queue.mostSending).toBe(8);
      expect(queue.sent).toHaveLength(24);
      expect(rows.map((row) => row.attempts)).toEqual(rows.map(() => 1));
    });

    it("go back to the queue when the process stops before they have a place", async () => {
      const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      queue.searchMs = 300;
      queue.answersIn.set("*", 5000);
      for (let i = 0; i < 12; i++) enqueue(`large${i}`, 1, searched(1));
      await start();
      await vi.advanceTimersByTimeAsync(4000);
      expect(queue.sending).toBe(8);
      process.emit("SIGTERM");
      process.exit(0);
      await vi.advanceTimersByTimeAsync(4000);
      expect(queue.sent).toHaveLength(8);
      const waiting = queue.rows.filter((row) => row.lockedUntil === 0);
      expect(waiting.map((row) => row.attempts)).toEqual([0, 0, 0, 0]);
      expect(exit).toHaveBeenCalled();
    });

    it("go back at once when the process stops while they are searched", async () => {
      const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      queue.searchMs = 20_000;
      for (let i = 0; i < 4; i++) enqueue(`large${i}`, 1, searched(2));
      await start();
      await vi.advanceTimersByTimeAsync(5000);
      process.emit("SIGTERM");
      process.exit(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(exit).toHaveBeenCalled();
      expect(queue.rows.map((row) => [row.attempts, row.lockedUntil])).toEqual(
        Array(4).fill([0, 0])
      );
    });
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

  it("keeps the throttle's slot of a delivery that went out, and frees that of one that failed", async () => {
    enqueue("works", 1, searched(1, 60, quick));
    enqueue("fails", 1, searched(1, 60, quick));
    // Its outcome is not recorded, so it is claimed again when its lease ends.
    enqueue("fails-unrecorded", 1, searched(1, 60, quick));
    queue.refuseRecordOf = queue.rows[2]!.id;
    queue.failing.add("fails").add("fails-unrecorded");
    await start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(queue.sent.map((sent) => sent.id).sort()).toEqual([
      "fails",
      "fails-unrecorded",
      "works",
    ]);
    expect(queue.slotsTaken).toEqual(new Set(["works"]));
  });

  it("frees that slot when the database was briefly away", async () => {
    queue.failSlotReturns = 2;
    queue.failing.add("fails");
    enqueue("fails", 1, searched(1, 60, quick));
    await start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(queue.recorded).toHaveLength(1);
    expect(queue.slotsTaken).toEqual(new Set());
  });

  it("records the outcome when freeing that slot does not come to an end", async () => {
    queue.hangSlotReturns = true;
    queue.failing.add("fails");
    enqueue("fails", 1, searched(1, 60, quick));
    await start();
    await vi.advanceTimersByTimeAsync(13_000);
    expect(queue.recorded).toHaveLength(1);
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
