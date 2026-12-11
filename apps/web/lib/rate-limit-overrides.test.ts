import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: [] as {
    user_id: string;
    family: string;
    multiplier: number | string;
    expires_at: string | null;
  }[],
  reads: 0,
  fail: false,
  /** Never answers: a stalled database. */
  stall: false,
  /** PostgREST's max_rows: a page is cut here whatever was asked. */
  maxRows: 1000,
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => {
      // A query builder that pages like PostgREST, from an account on; a
      // read is a query without a starting account.
      let from: string | null = null;
      const query = {
        select: () => query,
        or: () => query,
        order: () => query,
        gte: (_column: string, value: string) => {
          from = value;
          return query;
        },
        limit: async (count: number) => {
          if (from === null) state.reads += 1;
          if (state.stall) return new Promise(() => {});
          if (state.fail) return { data: null, error: { message: "down" } };
          const sorted = [...state.rows].sort((a, b) =>
            a.user_id === b.user_id
              ? a.family.localeCompare(b.family)
              : a.user_id.localeCompare(b.user_id)
          );
          const start = from;
          return {
            data: sorted
              .filter((row) => start === null || row.user_id >= start)
              .slice(0, Math.min(count, state.maxRows)),
            error: null,
          };
        },
      };
      return query;
    },
  }),
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));
const countDaily = vi.hoisted(() => vi.fn());
vi.mock("@/lib/analytics-counts", () => ({ countDaily }));

import {
  accountMultiplier,
  checkAccountRateLimit,
  forgetRateLimitOverrides,
  resetRateLimitOverrides,
  scaledLimit,
} from "./rate-limit-overrides";
import { parseOverrideInput } from "./ops/rate-limits";

beforeEach(() => {
  resetRateLimitOverrides();
  state.rows = [];
  state.reads = 0;
  state.fail = false;
  state.stall = false;
  state.maxRows = 1000;
});

describe("scaledLimit", () => {
  it("rounds and never goes below one", () => {
    expect(scaledLimit(60, 2)).toBe(120);
    expect(scaledLimit(10, 0.25)).toBe(3);
    expect(scaledLimit(3, 0.1)).toBe(1);
    expect(scaledLimit(1, 0.5)).toBe(1);
  });
});

describe("accountMultiplier", () => {
  it("answers the family's live multiplier, else 1", async () => {
    state.rows = [
      { user_id: "u1", family: "search", multiplier: "5.00", expires_at: null },
      {
        user_id: "u1",
        family: "teams",
        multiplier: 0.5,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    ];
    expect(await accountMultiplier("u1", "search")).toBe(5);
    expect(await accountMultiplier("u1", "teams")).toBe(0.5);
    expect(await accountMultiplier("u1", "endpoints")).toBe(1);
    expect(await accountMultiplier("u2", "search")).toBe(1);
    // One read serves every check while it is fresh.
    expect(state.reads).toBe(1);
  });

  it("stops applying at its end without a new read", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      state.rows = [
        {
          user_id: "u1",
          family: "search",
          multiplier: 5,
          expires_at: new Date(now + 1_000).toISOString(),
        },
      ];
      expect(await accountMultiplier("u1", "search")).toBe(5);
      vi.setSystemTime(now + 2_000);
      expect(await accountMultiplier("u1", "search")).toBe(1);
      expect(state.reads).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads again after a change in this process", async () => {
    expect(await accountMultiplier("u1", "search")).toBe(1);
    state.rows = [{ user_id: "u1", family: "search", multiplier: 2, expires_at: null }];
    forgetRateLimitOverrides();
    expect(await accountMultiplier("u1", "search")).toBe(2);
  });

  it("falls back to the usual limits when the table cannot be read", async () => {
    state.fail = true;
    expect(await accountMultiplier("u1", "search")).toBe(1);
  });

  it("reads every override past a page the database cut short", async () => {
    state.maxRows = 7;
    state.rows = Array.from({ length: 40 }, (_, i) => ({
      user_id: `u${String(Math.floor(i / 4)).padStart(2, "0")}`,
      family: ["ai", "search", "support", "teams"][i % 4],
      multiplier: 2,
      expires_at: null,
    }));
    expect(await accountMultiplier("u09", "teams")).toBe(2);
    expect(await accountMultiplier("u00", "ai")).toBe(2);
    expect(state.reads).toBe(1);
  });

  it("keeps the last overrides through a short outage, and only that long", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      state.rows = [{ user_id: "u1", family: "search", multiplier: 5, expires_at: null }];
      expect(await accountMultiplier("u1", "search")).toBe(5);
      state.fail = true;
      vi.setSystemTime(now + 60_000);
      expect(await accountMultiplier("u1", "search")).toBe(5);
      vi.setSystemTime(now + 121_000);
      expect(await accountMultiplier("u1", "search")).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers from the last read at once while a new read runs", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      state.rows = [{ user_id: "u1", family: "search", multiplier: 5, expires_at: null }];
      expect(await accountMultiplier("u1", "search")).toBe(5);
      state.stall = true;
      vi.setSystemTime(now + 31_000);
      // The new read never answers; the check does not wait on it.
      expect(await accountMultiplier("u1", "search")).toBe(5);
      expect(state.reads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on a stalled read and answers the plain limits", async () => {
    vi.useFakeTimers();
    try {
      state.stall = true;
      const answer = accountMultiplier("u1", "search");
      await vi.advanceTimersByTimeAsync(3_100);
      expect(await answer).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("checkAccountRateLimit", () => {
  it("scales the limit and keeps the key", async () => {
    state.rows = [{ user_id: "u-scale", family: "support", multiplier: 0.5, expires_at: null }];
    const key = `support:test:${Math.random()}`;
    const first = await checkAccountRateLimit("support", "u-scale", key, 4, 60_000);
    expect(first.limit).toBe(2);
    await checkAccountRateLimit("support", "u-scale", key, 4, 60_000);
    const third = await checkAccountRateLimit("support", "u-scale", key, 4, 60_000);
    expect(third.allowed).toBe(false);
    expect(third.response?.status).toBe(429);
  });

  it("counts a refusal for the account's analytics, and nothing while allowed", async () => {
    countDaily.mockClear();
    const key = `search:test:${Math.random()}`;
    await checkAccountRateLimit("search", "u-count", key, 1, 60_000);
    expect(countDaily).not.toHaveBeenCalled();
    await checkAccountRateLimit("search", "u-count", key, 1, 60_000);
    expect(countDaily).toHaveBeenCalledWith({
      userId: "u-count",
      metric: "rate_limited",
      client: "any",
      key: "search",
    });
  });
});

describe("parseOverrideInput", () => {
  it("takes a known family and a multiplier from 0.1 to 50 other than 1", () => {
    expect(parseOverrideInput({ family: "search", multiplier: 2 })).toEqual({
      family: "search",
      multiplier: 2,
      expiresAt: null,
    });
    expect(parseOverrideInput({ family: "search", multiplier: 0.333 })).toMatchObject({
      multiplier: 0.33,
    });
    expect(parseOverrideInput({ family: "billing", multiplier: 2 })).toHaveProperty("problem");
    expect(parseOverrideInput({ family: "search", multiplier: 1 })).toHaveProperty("problem");
    // Rounded as stored before the checks: 1.004 is 1.
    expect(parseOverrideInput({ family: "search", multiplier: 1.004 })).toHaveProperty("problem");
    expect(parseOverrideInput({ family: "search", multiplier: 0.05 })).toHaveProperty("problem");
    expect(parseOverrideInput({ family: "search", multiplier: 51 })).toHaveProperty("problem");
    expect(parseOverrideInput({ family: "search", multiplier: "2" })).toHaveProperty("problem");
    expect(
      parseOverrideInput({ family: "search", multiplier: 2, expiresAt: "2001-01-01T00:00:00Z" })
    ).toHaveProperty("problem");
  });
});
