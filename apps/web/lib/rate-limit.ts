/**
 * Distributed rate limiter with Redis backend and in-memory fallback.
 *
 * When REDIS_URL is set, uses Redis sorted sets for a sliding window that
 * works across multiple instances. Falls back to in-memory when Redis is
 * unavailable or unset (development mode).
 */

import { isIPv4, isIPv6 } from "node:net";
import { getRedisClient, isRedisAvailable } from "./redis";
import { reportError } from "@/lib/observability";

/** In-memory fallback: request times per bucket, with the window each bucket was checked with. */
const store = new Map<string, { windowMs: number; timestamps: number[] }>();
let lastFallbackWarnAt = 0;

/** Metadata returned by the WithInfo rate limit variants. */
export interface RateLimitInfo {
  /** Whether the request is allowed (true) or rate-limited (false). */
  allowed: boolean;
  /** A 429 Response when rate-limited, or null when allowed. */
  response: Response | null;
  /** The maximum number of requests allowed in the window. */
  limit: number;
  /** How many requests remain in the current window. */
  remaining: number;
  /** Unix epoch seconds when the current window resets. */
  reset: number;
}

/**
 * Set standard rate limit headers on a response.
 * Returns the same response object for chaining convenience.
 */
export function applyRateLimitHeaders(response: Response, info: RateLimitInfo): Response {
  response.headers.set("X-RateLimit-Limit", String(info.limit));
  response.headers.set("X-RateLimit-Remaining", String(info.remaining));
  response.headers.set("X-RateLimit-Reset", String(info.reset));
  return response;
}

/**
 * Best-effort client IP for rate-limit keying and audit headers.
 *
 * Production traffic arrives via Cloudflare, which sets `CF-Connecting-IP` to
 * the real client and only *appends* to any `X-Forwarded-For` the client sent.
 * Keying on the first XFF hop therefore let an attacker pick a fresh bucket per
 * request by sending their own `X-Forwarded-For`. Prefer `CF-Connecting-IP`,
 * then the first XFF hop (dev/direct traffic), then `X-Real-IP`.
 */
export function getClientIp(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip")?.trim() ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    "unknown"
  );
}

/**
 * The part of a client IP that a rate limit counts: IPv4 addresses as they
 * are, IPv6 addresses by their /64, because one IPv6 client usually holds a
 * whole /64 and could otherwise use a fresh address per request.
 * IPv4-mapped IPv6 addresses count as their IPv4 address.
 */
export function rateLimitIpBucket(ip: string): string {
  const address = ip.split("%")[0].trim().toLowerCase();
  if (isIPv4(address) || !isIPv6(address)) return address;
  // The URL parser writes every IPv6 form (an IPv4 tail, uppercase, zero
  // runs) in one canonical form of hex groups.
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const [head, tail] = canonical.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? headGroups
      : [
          ...headGroups,
          ...Array(8 - headGroups.length - tailGroups.length).fill("0"),
          ...tailGroups,
        ];
  if (groups.slice(0, 5).every((group) => /^0+$/.test(group)) && groups[5] === "ffff") {
    const high = parseInt(groups[6], 16);
    const low = parseInt(groups[7], 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.padStart(4, "0"))
    .join(":")}::/64`;
}

/**
 * A coarser bucket for limits that should also hold against a client moving
 * between nearby addresses: IPv4 by its /24, IPv6 by its /48.
 */
export function rateLimitWideIpBucket(ip: string): string {
  const bucket = rateLimitIpBucket(ip);
  if (bucket.endsWith("::/64")) {
    return `${bucket.split(":").slice(0, 3).join(":")}::/48`;
  }
  if (isIPv4(bucket)) {
    return `${bucket.split(".").slice(0, 3).join(".")}.0/24`;
  }
  return bucket;
}

/**
 * The storage key of a limit. The window is part of it, so two limits that
 * happen to share a key never trim each other's history: each check trims
 * its bucket to its own window.
 */
function bucketKey(key: string, windowMs: number): string {
  return `${key}:${windowMs}`;
}

// Lua script for atomic sliding window rate limiting via sorted set.
// Returns [count_before_add, earliest_score]. ARGV[5] = "1" only looks: it
// counts nothing (peekRateLimitByKey).
const SLIDING_WINDOW_SCRIPT = `
local key = KEYS[1]
local window = tonumber(ARGV[1])
local max = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local member = ARGV[4]
local peek = ARGV[5] == '1'
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local count = redis.call('ZCARD', key)
local earliest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
if count < max and not peek then
  redis.call('ZADD', key, now, member)
end
redis.call('PEXPIRE', key, window + 1000)
local score = 0
if earliest[2] then score = tonumber(earliest[2]) else score = now end
return {count, score}
`;

/** How long a Redis call may take before the in-memory limit answers instead. */
const REDIS_EVAL_TIMEOUT_MS = 100;
/**
 * Redis is reported as a problem, not a blip, once timeouts have come in a
 * row for this long, and at least this many of them: one stall times out
 * every check waiting on it at once, so a count alone would report a blip.
 */
const REDIS_TIMEOUTS_BEFORE_REPORT = 5;
const REDIS_TIMEOUT_RUN_BEFORE_REPORT_MS = 5_000;
let consecutiveRedisTimeouts = 0;
let redisTimeoutRunStartedAt = 0;
let lastTimeoutWarnAt = 0;

class RedisEvalTimeout extends Error {
  constructor() {
    super("Redis eval timeout");
    this.name = "RedisEvalTimeout";
  }
}

/**
 * Settles with `promise`, or rejects with {@link RedisEvalTimeout} once `ms`
 * have passed without an answer. The timer is cleared as soon as the promise
 * settles, so a fast answer leaves nothing behind.
 *
 * When the timer fires, the rejection waits for `setImmediate`: Node runs
 * expired timers before it reads sockets, so after the event loop was busy
 * for longer than `ms` (a long synchronous render, a GC pause) the timer
 * would otherwise win against a reply that already sits in the socket. The
 * poll phase runs between the timer and the immediate and reads that reply
 * first.
 */
function withRedisTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      setImmediate(() => {
        if (settled) return;
        settled = true;
        reject(new RedisEvalTimeout());
      });
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(err);
      }
    );
  });
}

/**
 * A slow answer is not a fault: the in-memory limit covers those requests.
 * Only timeouts that keep coming, with no answer between them, go to StatOSS.
 */
function noteRedisTimeout(err: RedisEvalTimeout): void {
  const now = Date.now();
  if (consecutiveRedisTimeouts === 0) redisTimeoutRunStartedAt = now;
  consecutiveRedisTimeouts += 1;
  const runMs = now - redisTimeoutRunStartedAt;
  if (
    consecutiveRedisTimeouts >= REDIS_TIMEOUTS_BEFORE_REPORT &&
    runMs >= REDIS_TIMEOUT_RUN_BEFORE_REPORT_MS
  ) {
    reportError("[rate-limit] Redis eval keeps timing out", err, {
      consecutive: consecutiveRedisTimeouts,
      runMs,
    });
    return;
  }
  if (now - lastTimeoutWarnAt > 30_000) {
    lastTimeoutWarnAt = now;
    console.warn(
      `[rate-limit] Redis eval took over ${REDIS_EVAL_TIMEOUT_MS}ms, using the in-memory limit`
    );
  }
}

/**
 * Try Redis-backed sliding window. Returns RateLimitInfo on success, null on failure.
 */
async function tryRedisRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number,
  peek = false
): Promise<RateLimitInfo | null> {
  if (!isRedisAvailable()) return null;
  const redis = getRedisClient();
  if (!redis) return null;

  try {
    const now = Date.now();
    const member = `${now}:${Math.random().toString(36).slice(2, 8)}`;
    // ioredis .eval() executes a Redis EVAL command (Lua script), not JS eval.
    // Short timeout: if Redis on the private network does not answer, fall back fast.
    const evalPromise = redis["eval"](
      SLIDING_WINDOW_SCRIPT,
      1,
      `whcc:rate:${bucketKey(key, windowMs)}`,
      String(windowMs),
      String(maxRequests),
      String(now),
      member,
      peek ? "1" : "0"
    ) as Promise<[number, number]>;
    const result = await withRedisTimeout(evalPromise, REDIS_EVAL_TIMEOUT_MS);
    consecutiveRedisTimeouts = 0;

    const count = result[0];
    const earliest = result[1];
    const reset = Math.ceil((earliest + windowMs) / 1000);

    if (count >= maxRequests) {
      const remaining = 0;
      const retryAfter = Math.max(1, reset - Math.floor(now / 1000));
      return {
        allowed: false,
        response: new Response(JSON.stringify({ error: "Too many requests" }), {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": String(retryAfter),
            "X-RateLimit-Limit": String(maxRequests),
            "X-RateLimit-Remaining": String(remaining),
            "X-RateLimit-Reset": String(reset),
          },
        }),
        limit: maxRequests,
        remaining,
        reset,
      };
    }

    return {
      allowed: true,
      response: null,
      limit: maxRequests,
      remaining: maxRequests - count - (peek ? 0 : 1),
      reset,
    };
  } catch (err) {
    if (err instanceof RedisEvalTimeout) {
      noteRedisTimeout(err);
    } else {
      reportError("[rate-limit] Redis eval failed", err);
    }
    return null;
  }
}

/**
 * In-memory sliding window fallback, used when Redis is unset or down.
 */
function inMemoryRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number,
  peek = false
): RateLimitInfo {
  const now = Date.now();
  const storeKey = bucketKey(key, windowMs);

  // Lazy cleanup (every ~100 calls), each bucket by its own window.
  if (Math.random() < 0.01) {
    for (const [k, bucket] of store) {
      const valid = bucket.timestamps.filter((t) => now - t < bucket.windowMs);
      if (valid.length === 0) {
        store.delete(k);
      } else {
        store.set(k, { windowMs: bucket.windowMs, timestamps: valid });
      }
    }
  }

  const timestamps = store.get(storeKey)?.timestamps ?? [];
  const valid = timestamps.filter((t) => now - t < windowMs);

  // Calculate reset: earliest timestamp in window + windowMs, as Unix seconds
  const earliest = valid.length > 0 ? valid[0] : now;
  const reset = Math.ceil((earliest + windowMs) / 1000);

  if (valid.length >= maxRequests) {
    const remaining = 0;
    const retryAfter = Math.max(1, reset - Math.floor(now / 1000));
    return {
      allowed: false,
      response: new Response(JSON.stringify({ error: "Too many requests" }), {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": String(retryAfter),
          "X-RateLimit-Limit": String(maxRequests),
          "X-RateLimit-Remaining": String(remaining),
          "X-RateLimit-Reset": String(reset),
        },
      }),
      limit: maxRequests,
      remaining,
      reset,
    };
  }

  if (peek) {
    return {
      allowed: true,
      response: null,
      limit: maxRequests,
      remaining: maxRequests - valid.length,
      reset,
    };
  }
  valid.push(now);
  store.set(storeKey, { windowMs, timestamps: valid });

  return {
    allowed: true,
    response: null,
    limit: maxRequests,
    remaining: maxRequests - valid.length,
    reset,
  };
}

/**
 * Check if a request is rate-limited by its client IP, returning full metadata.
 * @param request - The incoming request (IP extracted from headers)
 * @param scope - Names the limit (usually the route), so each limit counts on its own
 * @param maxRequests - Max requests allowed in the window
 * @param windowMs - Window size in milliseconds
 * @returns RateLimitInfo with allowed status, response, and metadata
 */
export async function checkRateLimitWithInfo(
  request: Request,
  scope: string,
  maxRequests: number,
  windowMs: number = 60_000
): Promise<RateLimitInfo> {
  const bucket = rateLimitIpBucket(getClientIp(request));
  return checkRateLimitByKeyWithInfo(`ip:${scope}:${bucket}`, maxRequests, windowMs);
}

/** Like {@link checkRateLimitWithInfo}, counted per IPv4 /24 or IPv6 /48. */
export async function checkWideRateLimitWithInfo(
  request: Request,
  scope: string,
  maxRequests: number,
  windowMs: number = 60_000
): Promise<RateLimitInfo> {
  const bucket = rateLimitWideIpBucket(getClientIp(request));
  return checkRateLimitByKeyWithInfo(`ipwide:${scope}:${bucket}`, maxRequests, windowMs);
}

/**
 * Check if a key is rate-limited, returning full metadata.
 * Uses Redis when available, falls back to in-memory.
 * @param key - The rate limit key (e.g. IP address, user ID)
 * @param maxRequests - Max requests allowed in the window
 * @param windowMs - Window size in milliseconds
 * @returns RateLimitInfo with allowed status, response, and metadata
 */
export async function checkRateLimitByKeyWithInfo(
  key: string,
  maxRequests: number,
  windowMs: number = 60_000
): Promise<RateLimitInfo> {
  return limitByKey(key, maxRequests, windowMs, false);
}

/**
 * Whether a key's limit would allow one more request now, without counting
 * it. For a route with several limits: look at every one first, so a
 * request refused by one never uses up the others, then count each with
 * {@link checkRateLimitByKeyWithInfo}. Two requests can both look before
 * either counts; the count still refuses past the limit.
 */
export async function peekRateLimitByKey(
  key: string,
  maxRequests: number,
  windowMs: number = 60_000
): Promise<RateLimitInfo> {
  return limitByKey(key, maxRequests, windowMs, true);
}

async function limitByKey(
  key: string,
  maxRequests: number,
  windowMs: number,
  peek: boolean
): Promise<RateLimitInfo> {
  const redisResult = await tryRedisRateLimit(key, maxRequests, windowMs, peek);
  if (redisResult) return redisResult;
  if (getRedisClient()) {
    const now = Date.now();
    if (now - lastFallbackWarnAt > 30_000) {
      lastFallbackWarnAt = now;
      console.warn("[rate-limit] Redis unavailable, falling back to in-memory");
    }
  }
  return inMemoryRateLimit(key, maxRequests, windowMs, peek);
}

/**
 * Check if a request is rate-limited by its client IP.
 * @param request - The incoming request
 * @param scope - Names the limit (usually the route), so each limit counts on its own
 * @param maxRequests - Max requests allowed in the window
 * @param windowMs - Window size in milliseconds
 * @returns Response if rate-limited, null if allowed
 */
export async function checkRateLimit(
  request: Request,
  scope: string,
  maxRequests: number,
  windowMs: number = 60_000
): Promise<Response | null> {
  return (await checkRateLimitWithInfo(request, scope, maxRequests, windowMs)).response;
}

export async function checkRateLimitByKey(
  key: string,
  maxRequests: number,
  windowMs: number = 60_000
): Promise<Response | null> {
  return (await checkRateLimitByKeyWithInfo(key, maxRequests, windowMs)).response;
}
