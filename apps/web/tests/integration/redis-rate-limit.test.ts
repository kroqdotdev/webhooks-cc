/**
 * Integration tests for Redis-backed rate limiting.
 *
 * Requires:
 * - Redis running on REDIS_URL (default redis://127.0.0.1:6379)
 * - Web app running on localhost:3000
 *
 * Tests verify that rate limit state is stored in Redis (not just in-memory).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Redis from "ioredis";

const REDIS_URL = process.env.REDIS_URL;
const WEB_URL = process.env.WEB_URL ?? "http://localhost:3000";

/** Keys are scoped per limit and carry the window: whcc:rate:ip:<scope>:<ip>:<windowMs>. */
const rateKey = (scope: string, ip: string, windowMs: number | "*") =>
  `whcc:rate:ip:${scope}:${ip}:${windowMs}`;
/** The guest endpoint route's limit window (app/api/go/endpoint/route.ts). */
const GUEST_WINDOW_MS = 10 * 60_000;
const guestKey = (ip: string) => rateKey("guest-endpoint", ip, GUEST_WINDOW_MS);
/** The guest endpoint route refuses automated user agents before it rate-limits. */
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

describe.skipIf(!REDIS_URL)("Redis rate limiting integration", () => {
  let redis: Redis;

  beforeAll(async () => {
    redis = new Redis(REDIS_URL!);
    await redis.ping();
  }, 15000);

  afterAll(async () => {
    await redis.del(
      guestKey("10.99.99.1"),
      rateKey("device-code", "10.88.88.88", 60_000),
      rateKey("device-code", "10.88.88.99", 60_000),
      guestKey("10.77.77.77"),
      guestKey("10.77.77.99")
    );
    await redis.quit();
  }, 15000);

  // =========================================================================
  // Web rate limiter: verify Redis sorted sets are created
  // =========================================================================

  describe("web API rate limiter uses Redis", () => {
    it("creates whcc:rate:* sorted set keys on rate-limited endpoints", async () => {
      const testIp = "10.99.99.1";
      await redis.del(guestKey(testIp));

      // First request warms up the Redis connection (may fall back to in-memory)
      await fetch(`${WEB_URL}/api/go/endpoint`, {
        method: "POST",
        headers: {
          "User-Agent": BROWSER_UA,
          "Content-Type": "application/json",
          "X-Forwarded-For": testIp,
        },
        body: JSON.stringify({}),
      });
      await new Promise((r) => setTimeout(r, 500));

      // Second request should use Redis
      const resp = await fetch(`${WEB_URL}/api/go/endpoint`, {
        method: "POST",
        headers: {
          "User-Agent": BROWSER_UA,
          "Content-Type": "application/json",
          "X-Forwarded-For": testIp,
        },
        body: JSON.stringify({}),
      });
      expect(resp.status).toBeLessThan(500);

      // Check Redis for the rate key
      const keys = await redis.keys(guestKey(testIp));
      expect(keys.length).toBe(1);

      // Verify it's a sorted set
      const type = await redis.type(keys[0]);
      expect(type).toBe("zset");

      // Verify it has a TTL
      const ttl = await redis.pttl(keys[0]);
      expect(ttl).toBeGreaterThan(0);

      // Cleanup
      await redis.del(keys[0]);
    });

    it("enforces rate limits via Redis across requests", async () => {
      const testIp = "10.88.88.88";

      // Clean any prior state
      await redis.del(rateKey("device-code", testIp, 60_000));

      // Warmup request to ensure Redis connection is ready
      await fetch(`${WEB_URL}/api/auth/device-code`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.88.88.99" },
        body: JSON.stringify({}),
      });
      await new Promise((r) => setTimeout(r, 500));
      await redis.del(rateKey("device-code", "10.88.88.99", 60_000));

      // Hit device-code endpoint (limit: 10 per 60s) repeatedly
      const responses: { status: number; retryAfter: string | null }[] = [];
      for (let i = 0; i < 12; i++) {
        const resp = await fetch(`${WEB_URL}/api/auth/device-code`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Forwarded-For": testIp },
          body: JSON.stringify({}),
        });
        responses.push({
          status: resp.status,
          retryAfter: resp.headers.get("Retry-After"),
        });
      }

      // First 10 should succeed (2xx), last 2 should be exactly 429
      for (let i = 0; i < 10; i++) {
        expect(responses[i].status).toBeGreaterThanOrEqual(200);
        expect(responses[i].status).toBeLessThan(300);
      }
      for (let i = 10; i < 12; i++) {
        expect(responses[i].status).toBe(429);
        expect(responses[i].retryAfter).toBeDefined();
      }

      // Verify the sorted set has exactly 10 members
      const count = await redis.zcard(rateKey("device-code", testIp, 60_000));
      expect(count).toBe(10);

      // Cleanup
      await redis.del(rateKey("device-code", testIp, 60_000));
    });
  });

  // =========================================================================
  // Redis dies mid-operation: verify graceful fallback and recovery
  // =========================================================================

  describe("Redis failure mid-operation", () => {
    it("rate limiter recovers after Redis error is resolved", async () => {
      const testIp = "10.77.77.77";
      const poisonKey = guestKey(testIp);

      // Warmup
      await fetch(`${WEB_URL}/api/go/endpoint`, {
        method: "POST",
        headers: {
          "User-Agent": BROWSER_UA,
          "Content-Type": "application/json",
          "X-Forwarded-For": "10.77.77.99",
        },
        body: JSON.stringify({}),
      });
      await new Promise((r) => setTimeout(r, 500));
      await redis.del(guestKey("10.77.77.99"));

      // 1. Poison key
      await redis.set(poisonKey, "broken");

      // 2. Request falls back to in-memory
      const resp1 = await fetch(`${WEB_URL}/api/go/endpoint`, {
        method: "POST",
        headers: {
          "User-Agent": BROWSER_UA,
          "Content-Type": "application/json",
          "X-Forwarded-For": testIp,
        },
        body: JSON.stringify({}),
      });
      expect(resp1.status).toBeLessThan(500);

      // Key should still be the poisoned string (Lua script failed, didn't overwrite)
      const type1 = await redis.type(poisonKey);
      expect(type1).toBe("string");

      // 3. Fix the key — delete the poison
      await redis.del(poisonKey);

      // 4. Next request should use Redis again (creates a sorted set)
      const resp2 = await fetch(`${WEB_URL}/api/go/endpoint`, {
        method: "POST",
        headers: {
          "User-Agent": BROWSER_UA,
          "Content-Type": "application/json",
          "X-Forwarded-For": testIp,
        },
        body: JSON.stringify({}),
      });
      expect(resp2.status).toBeLessThan(500);

      const type2 = await redis.type(poisonKey);
      expect(type2).toBe("zset");

      // Cleanup
      await redis.del(poisonKey);
    });
  });
});
