import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rows = vi.hoisted(() => ({
  current: [] as { id: string; network: string; surfaces: string[]; expires_at: string | null }[],
  reads: 0,
  fail: false,
  /** PostgREST's max_rows: a page is cut here whatever was asked. */
  maxRows: 1000,
  /** Runs after each page is answered, as another process changing rows mid-read. */
  afterPage: null as (() => void) | null,
  rpc: vi.fn<(name: string, args: unknown) => Promise<{ error: null }>>(async () => ({
    error: null,
  })),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => {
      // A query builder that pages like PostgREST after an id; a read is a
      // query without one.
      let after: string | null = null;
      const query = {
        select: () => query,
        is: () => query,
        or: () => query,
        order: () => query,
        gt: (_column: string, value: string) => {
          after = value;
          return query;
        },
        limit: async (count: number) => {
          if (after === null) rows.reads += 1;
          if (rows.fail) return { data: null, error: { message: "down" } };
          const start = after;
          const data = [...rows.current]
            .sort((a, b) => a.id.localeCompare(b.id))
            .filter((row) => start === null || row.id > start)
            .slice(0, Math.min(count, rows.maxRows));
          rows.afterPage?.();
          return { data, error: null };
        },
      };
      return query;
    },
    rpc: rows.rpc,
  }),
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));

import { STALE_MS } from "@/lib/live-list";
import {
  countHit,
  flushHits,
  matchBlock,
  networkBlockFor,
  networkBlockedResponse,
  resetNetworkBlocks,
  toLiveBlock,
  type LiveBlock,
} from "./index";

function request(ip: string): Request {
  return new Request("http://localhost/api/go/endpoint", {
    method: "POST",
    headers: { "cf-connecting-ip": ip, "x-forwarded-for": "203.0.113.250" },
  });
}

beforeEach(() => {
  resetNetworkBlocks();
  rows.current = [];
  rows.reads = 0;
  rows.fail = false;
  rows.maxRows = 1000;
  rows.afterPage = null;
  rows.rpc.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("matchBlock", () => {
  const blocks = [
    {
      id: "wide",
      network: "192.0.2.0/24",
      surfaces: ["guest_endpoints", "reports"],
      expires_at: null,
    },
    { id: "narrow", network: "192.0.2.7/32", surfaces: ["guest_endpoints"], expires_at: null },
    {
      id: "ended",
      network: "198.51.100.0/24",
      surfaces: ["guest_endpoints"],
      expires_at: new Date(Date.now() - 1000).toISOString(),
    },
  ]
    .map((row) => toLiveBlock(row as Parameters<typeof toLiveBlock>[0]))
    .filter((block): block is LiveBlock => block !== null);

  it("answers the narrowest block for the surface", () => {
    expect(matchBlock(blocks, "192.0.2.7", "guest_endpoints")?.id).toBe("narrow");
    expect(matchBlock(blocks, "192.0.2.7", "reports")?.id).toBe("wide");
    expect(matchBlock(blocks, "192.0.2.8", "guest_endpoints")?.id).toBe("wide");
    expect(matchBlock(blocks, "192.0.2.8", "oauth_registration")).toBeNull();
  });

  it("ignores ended blocks and addresses that do not parse", () => {
    expect(matchBlock(blocks, "198.51.100.1", "guest_endpoints")).toBeNull();
    expect(matchBlock(blocks, "unknown", "guest_endpoints")).toBeNull();
    expect(matchBlock(blocks, "", "guest_endpoints")).toBeNull();
  });
});

describe("networkBlockFor", () => {
  it("reads the client address the rate limits use, and caches the list", async () => {
    rows.current = [
      { id: "b1", network: "192.0.2.0/24", surfaces: ["guest_endpoints"], expires_at: null },
    ];
    expect((await networkBlockFor(request("192.0.2.9"), "guest_endpoints"))?.id).toBe("b1");
    // X-Forwarded-For is the client's to write; CF-Connecting-IP wins.
    expect(await networkBlockFor(request("198.51.100.4"), "guest_endpoints")).toBeNull();
    expect(rows.reads).toBe(1);
  });

  it("reads every block, past one page of the database's answer", async () => {
    rows.current = Array.from({ length: 2_500 }, (_, i) => ({
      id: `b${i}`,
      network: `10.${Math.floor(i / 256)}.${i % 256}.0/24`,
      surfaces: ["guest_endpoints"],
      expires_at: null,
    }));
    expect((await networkBlockFor(request("10.9.195.7"), "guest_endpoints"))?.id).toBe("b2499");
  });

  it("keeps every live block when one before it is lifted mid-read", async () => {
    rows.maxRows = 10;
    rows.current = Array.from({ length: 25 }, (_, i) => ({
      id: `b${String(i).padStart(2, "0")}`,
      network: `10.0.${i}.0/24`,
      surfaces: ["guest_endpoints"],
      expires_at: null,
    }));
    // After the first page, another process lifts two blocks already read:
    // an offset would now skip two live ones.
    rows.afterPage = () => {
      rows.afterPage = null;
      rows.current = rows.current.filter((row) => row.id !== "b00" && row.id !== "b01");
    };
    for (const i of [10, 11, 24]) {
      expect((await networkBlockFor(request(`10.0.${i}.9`), "guest_endpoints"))?.id).toBe(
        `b${String(i).padStart(2, "0")}`
      );
    }
    expect(rows.reads).toBe(1);
  });

  it("lets requests through when the blocks cannot be read", async () => {
    rows.fail = true;
    expect(await networkBlockFor(request("192.0.2.9"), "guest_endpoints")).toBeNull();
  });

  it("keeps the last list through a short outage, and only that long", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    rows.current = [
      { id: "b1", network: "192.0.2.0/24", surfaces: ["guest_endpoints"], expires_at: null },
    ];
    expect((await networkBlockFor(request("192.0.2.9"), "guest_endpoints"))?.id).toBe("b1");
    rows.fail = true;
    vi.setSystemTime(now + 60_000);
    expect((await networkBlockFor(request("192.0.2.9"), "guest_endpoints"))?.id).toBe("b1");
    vi.setSystemTime(now + STALE_MS + 1_000);
    expect(await networkBlockFor(request("192.0.2.9"), "guest_endpoints")).toBeNull();
    // Once reads work again, the block applies again.
    rows.fail = false;
    vi.setSystemTime(now + STALE_MS + 10_000);
    expect((await networkBlockFor(request("192.0.2.9"), "guest_endpoints"))?.id).toBe("b1");
  });

  it("counts refusals and adds them in one write", async () => {
    rows.current = [{ id: "b1", network: "192.0.2.0/24", surfaces: ["reports"], expires_at: null }];
    await networkBlockFor(request("192.0.2.1"), "reports");
    await networkBlockFor(request("192.0.2.2"), "reports");
    await flushHits();
    expect(rows.rpc).toHaveBeenCalledTimes(1);
    const [name, args] = rows.rpc.mock.calls[0] as [string, { p_hits: { hits: number }[] }];
    expect(name).toBe("network_block_hits_add");
    expect(args.p_hits).toEqual([
      expect.objectContaining({ block_id: "b1", surface: "reports", hits: 2 }),
    ]);
    await flushHits();
    expect(rows.rpc).toHaveBeenCalledTimes(1);
  });

  it("keeps refusals on either side of midnight (UTC) apart", async () => {
    const midnight = Date.parse("2026-12-06T00:00:00Z");
    countHit("b1", "reports", midnight - 1_000);
    countHit("b1", "reports", midnight - 500);
    countHit("b1", "reports", midnight + 1_000);
    await flushHits();
    const [, args] = rows.rpc.mock.calls[0] as [
      string,
      { p_hits: { hits: number; last_hit_at: string }[] },
    ];
    expect(args.p_hits.map((entry) => [entry.last_hit_at.slice(0, 10), entry.hits]).sort()).toEqual(
      [
        ["2026-12-05", 2],
        ["2026-12-06", 1],
      ]
    );
  });
});

describe("networkBlockedResponse", () => {
  it("is a 403 with a stable code and the support address", async () => {
    const response = networkBlockedResponse();
    expect(response.status).toBe(403);
    const body = (await response.json()) as { code: string; error: string };
    expect(body.code).toBe("network_blocked");
    expect(body.error).toContain("support@webhooks.cc");
  });
});
