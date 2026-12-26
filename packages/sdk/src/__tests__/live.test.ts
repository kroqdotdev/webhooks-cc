/**
 * Comprehensive live tests for @webhooks-cc/sdk
 * Covers every client method and edge case against the production API.
 *
 * Run with: WHK_API_KEY=whcc_... pnpm test -- src/__tests__/live.test.ts
 * and not together with live-verification.test.ts: an account may make 30
 * endpoints in ten minutes, and the two need more.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { WebhooksCC } from "../client";
import { WebhooksCCError, NotFoundError, TimeoutError } from "../errors";
import { matchAll, matchMethod, matchHeader, matchAny } from "../matchers";

const API_KEY = process.env.WHK_API_KEY;
const BASE_URL = process.env.WHK_BASE_URL ?? "https://webhooks.cc";
const WEBHOOK_URL = process.env.WHK_WEBHOOK_URL ?? "https://go.webhooks.cc";

// Track all endpoints for cleanup
const createdSlugs: string[] = [];

describe.skipIf(!API_KEY)("Live SDK tests", () => {
  let client: WebhooksCC;

  beforeAll(() => {
    client = new WebhooksCC({
      apiKey: API_KEY!,
      baseUrl: BASE_URL,
      webhookUrl: WEBHOOK_URL,
    });
  });

  afterAll(async () => {
    // Cleanup any leftover endpoints
    for (const slug of createdSlugs) {
      try {
        await client.endpoints.delete(slug);
      } catch {
        // Already deleted
      }
    }
  });

  // ── Endpoint CRUD ────────────────────────────────────────────────

  describe("endpoints", () => {
    it("create: with name", async () => {
      const ep = await client.endpoints.create({ name: "Live Test EP" });
      createdSlugs.push(ep.slug);

      expect(ep.id).toBeTruthy();
      expect(ep.slug).toMatch(/^[a-zA-Z0-9_-]+$/);
      expect(ep.name).toBe("Live Test EP");
      expect(ep.url).toContain(ep.slug);
      expect(ep.createdAt).toBeTypeOf("number");
      expect(ep.createdAt).toBeGreaterThan(0);

      await client.endpoints.delete(ep.slug);
      createdSlugs.pop();
    });

    it("create: without name", async () => {
      const ep = await client.endpoints.create();
      createdSlugs.push(ep.slug);

      expect(ep.slug).toBeTruthy();

      await client.endpoints.delete(ep.slug);
      createdSlugs.pop();
    });

    it("get: returns endpoint details", async () => {
      const ep = await client.endpoints.create({ name: "Get Test" });
      createdSlugs.push(ep.slug);

      const fetched = await client.endpoints.get(ep.slug);
      expect(fetched.slug).toBe(ep.slug);
      expect(fetched.id).toBe(ep.id);

      await client.endpoints.delete(ep.slug);
      createdSlugs.pop();
    });

    it("update: set mock response then verify it works", async () => {
      const ep = await client.endpoints.create({ name: "Mock EP" });
      createdSlugs.push(ep.slug);

      await client.endpoints.update(ep.slug, {
        mockResponse: {
          status: 418,
          body: '{"im":"a teapot"}',
          headers: { "X-Teapot": "yes" },
        },
      });

      // Wait a moment for cache invalidation to propagate
      await new Promise((r) => setTimeout(r, 1500));

      const res = await client.endpoints.send(ep.slug, {
        method: "POST",
        body: { test: true },
      });
      expect(res.status).toBe(418);
      const resBody = await res.text();
      expect(resBody).toContain("teapot");

      await client.endpoints.delete(ep.slug);
      createdSlugs.pop();
    }, 20000);

    it("delete: removes endpoint", async () => {
      const ep = await client.endpoints.create({ name: "Delete Me" });

      await client.endpoints.delete(ep.slug);

      try {
        await client.endpoints.get(ep.slug);
        expect.fail("Should have thrown 404");
      } catch (error) {
        expect(error).toBeInstanceOf(NotFoundError);
      }
    });
  });

  // ── Send ─────────────────────────────────────────────────────────

  describe("endpoints.send", () => {
    it("GET request (no body)", async () => {
      const ep = await client.endpoints.create({ name: "Send GET" });
      createdSlugs.push(ep.slug);

      const res = await client.endpoints.send(ep.slug, { method: "GET" });
      expect(res.ok).toBe(true);

      await client.endpoints.delete(ep.slug);
      createdSlugs.pop();
    });

    it("PUT with custom headers", async () => {
      const ep = await client.endpoints.create({ name: "Send PUT" });
      createdSlugs.push(ep.slug);

      const res = await client.endpoints.send(ep.slug, {
        method: "PUT",
        headers: {
          "X-Custom": "live-test",
          "X-Request-Id": "req-123",
        },
        body: { updated: true },
      });
      expect(res.ok).toBe(true);

      await client.endpoints.delete(ep.slug);
      createdSlugs.pop();
    });
  });

  // ── Requests ─────────────────────────────────────────────────────

  describe("requests", () => {
    it("list: returns captured requests", async () => {
      const ep = await client.endpoints.create({ name: "List Requests" });
      createdSlugs.push(ep.slug);

      await client.endpoints.send(ep.slug, {
        method: "POST",
        body: { n: 1 },
      });
      await client.endpoints.send(ep.slug, {
        method: "POST",
        body: { n: 2 },
      });

      // Wait for both to be captured
      await new Promise((r) => setTimeout(r, 3000));

      const requests = await client.requests.list(ep.slug);
      expect(requests.length).toBeGreaterThanOrEqual(2);
      expect(requests[0].method).toBe("POST");

      await client.endpoints.delete(ep.slug);
      createdSlugs.pop();
    }, 20000);

    it("list: limit parameter", async () => {
      const ep = await client.endpoints.create({ name: "List Limit" });
      createdSlugs.push(ep.slug);

      // Send 3 requests
      for (let i = 0; i < 3; i++) {
        await client.endpoints.send(ep.slug, {
          method: "POST",
          body: { i },
        });
      }

      await new Promise((r) => setTimeout(r, 3000));

      const limited = await client.requests.list(ep.slug, { limit: 1 });
      expect(limited.length).toBe(1);

      await client.endpoints.delete(ep.slug);
      createdSlugs.pop();
    }, 20000);

    it("get: returns full request details", async () => {
      const ep = await client.endpoints.create({ name: "Get Request" });
      createdSlugs.push(ep.slug);

      await client.endpoints.send(ep.slug, {
        method: "POST",
        headers: { "x-detail-test": "yes" },
        body: { detail: true },
      });

      const captured = await client.requests.waitFor(ep.slug, {
        timeout: "20s",
      });

      const full = await client.requests.get(captured.id);
      expect(full.id).toBe(captured.id);
      expect(full.method).toBe("POST");
      expect(full.headers).toBeDefined();
      expect(full.headers["x-detail-test"]).toBe("yes");
      expect(full.body).toContain("detail");
      expect(full.ip).toBeTruthy();
      expect(full.size).toBeGreaterThan(0);
      expect(full.receivedAt).toBeTypeOf("number");

      await client.endpoints.delete(ep.slug);
      createdSlugs.pop();
    }, 15000);

    it("waitFor: times out when no match", async () => {
      const ep = await client.endpoints.create({ name: "WaitFor Timeout" });
      createdSlugs.push(ep.slug);

      try {
        await client.requests.waitFor(ep.slug, {
          timeout: "2s",
          pollInterval: "500ms",
          match: matchHeader("x-will-never-exist"),
        });
        expect.fail("Should have thrown TimeoutError");
      } catch (error) {
        expect(error).toBeInstanceOf(TimeoutError);
      }

      await client.endpoints.delete(ep.slug);
      createdSlugs.pop();
    }, 10000);

    it("replay: forwards request to target endpoint", async () => {
      const source = await client.endpoints.create({ name: "Replay Source" });
      const target = await client.endpoints.create({ name: "Replay Target" });
      createdSlugs.push(source.slug, target.slug);

      // Send to source
      await client.endpoints.send(source.slug, {
        method: "POST",
        headers: {
          "x-replay-verify": "live-test",
          "content-type": "application/json",
        },
        body: { action: "replay-me", data: [1, 2, 3] },
      });

      // Wait for capture
      const captured = await client.requests.waitFor(source.slug, {
        timeout: "20s",
        match: matchHeader("x-replay-verify"),
      });

      // Replay to target
      const targetUrl = `${WEBHOOK_URL}/w/${target.slug}`;
      const res = await client.requests.replay(captured.id, targetUrl);
      expect(res.ok).toBe(true);

      // Verify replayed request arrived
      const replayed = await client.requests.waitFor(target.slug, {
        timeout: "20s",
      });
      expect(replayed.method).toBe("POST");
      expect(replayed.headers["x-replay-verify"]).toBe("live-test");
      const body = JSON.parse(replayed.body!);
      expect(body.action).toBe("replay-me");
      expect(body.data).toEqual([1, 2, 3]);

      await client.endpoints.delete(source.slug);
      await client.endpoints.delete(target.slug);
      createdSlugs.splice(createdSlugs.indexOf(source.slug), 1);
      createdSlugs.splice(createdSlugs.indexOf(target.slug), 1);
    }, 30000);
  });

  // ── SSE Subscribe ────────────────────────────────────────────────

  describe("requests.subscribe", () => {
    it("streams incoming requests in real time", async () => {
      const ep = await client.endpoints.create({ name: "SSE Test" });
      createdSlugs.push(ep.slug);

      const received: unknown[] = [];
      const controller = new AbortController();

      // Start subscribing in background
      const subscribePromise = (async () => {
        try {
          for await (const request of client.requests.subscribe(ep.slug, {
            signal: controller.signal,
            timeout: "15s",
          })) {
            received.push(request);
            if (received.length >= 2) {
              controller.abort();
              break;
            }
          }
        } catch (e: unknown) {
          // Abort errors are expected
          const err = e as { name?: string; code?: string };
          if (err?.name !== "AbortError" && err?.code !== "ERR_INVALID_STATE") {
            throw e;
          }
        }
      })();

      // Give SSE connection time to establish
      await new Promise((r) => setTimeout(r, 2000));

      // Send 2 webhooks
      await client.endpoints.send(ep.slug, {
        method: "POST",
        headers: { "x-seq": "1" },
        body: { seq: 1 },
      });

      await new Promise((r) => setTimeout(r, 500));

      await client.endpoints.send(ep.slug, {
        method: "POST",
        headers: { "x-seq": "2" },
        body: { seq: 2 },
      });

      // Wait for subscribe to finish (either 2 received or timeout)
      await subscribePromise.catch(() => {});

      expect(received.length).toBeGreaterThanOrEqual(1);
      expect((received[0] as { method: string }).method).toBe("POST");

      await client.endpoints.delete(ep.slug);
      createdSlugs.pop();
    }, 30000);

    it("aborts cleanly with AbortController", async () => {
      const ep = await client.endpoints.create({ name: "SSE Abort" });
      createdSlugs.push(ep.slug);

      const controller = new AbortController();

      const subscribePromise = (async () => {
        const received: unknown[] = [];
        try {
          for await (const request of client.requests.subscribe(ep.slug, {
            signal: controller.signal,
          })) {
            received.push(request);
          }
        } catch (e: unknown) {
          // Abort errors are expected
          const err = e as { name?: string; code?: string };
          if (err?.name !== "AbortError" && err?.code !== "ERR_INVALID_STATE") {
            throw e;
          }
        }
        return received;
      })();

      // Abort after 2 seconds
      await new Promise((r) => setTimeout(r, 2000));
      controller.abort();

      // Should resolve without throwing
      const result = await subscribePromise;
      expect(Array.isArray(result)).toBe(true);

      await client.endpoints.delete(ep.slug);
      createdSlugs.pop();
    }, 10000);
  });

  // ── Matchers (live) ──────────────────────────────────────────────

  describe("matchers (live)", () => {
    it("matchAny: OR logic on live request", async () => {
      const ep = await client.endpoints.create({ name: "matchAny" });
      createdSlugs.push(ep.slug);

      await client.endpoints.send(ep.slug, {
        method: "PUT",
        body: { action: "update" },
      });

      const req = await client.requests.waitFor(ep.slug, {
        timeout: "20s",
        match: matchAny(matchMethod("GET"), matchMethod("PUT")),
      });
      expect(req.method).toBe("PUT");

      await client.endpoints.delete(ep.slug);
      createdSlugs.pop();
    }, 15000);
  });

  // ── Error handling ───────────────────────────────────────────────

  describe("error handling", () => {
    it("error on non-existent request ID", async () => {
      try {
        await client.requests.get("nonexistent-request-id");
        expect.fail("Should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(WebhooksCCError);
        expect((error as WebhooksCCError).statusCode).toBeGreaterThanOrEqual(400);
      }
    });

    it("validates slug format (path traversal protection)", async () => {
      await expect(client.endpoints.get("../../../etc/passwd")).rejects.toThrow();
    });

    it("validates mock response status range", async () => {
      const ep = await client.endpoints.create({ name: "Bad Mock" });
      createdSlugs.push(ep.slug);

      await expect(
        client.endpoints.update(ep.slug, {
          mockResponse: { status: 999, body: "", headers: {} },
        })
      ).rejects.toThrow();

      await client.endpoints.delete(ep.slug);
      createdSlugs.pop();
    });
  });

  // ── Lifecycle hooks ──────────────────────────────────────────────

  describe("lifecycle hooks", () => {
    it("onRequest and onResponse are called", async () => {
      const hookLog: string[] = [];

      const hookedClient = new WebhooksCC({
        apiKey: API_KEY!,
        baseUrl: BASE_URL,
        webhookUrl: WEBHOOK_URL,
        hooks: {
          onRequest: (info) => {
            hookLog.push(`request:${info.method}:${info.url}`);
          },
          onResponse: (info) => {
            hookLog.push(`response:${info.status}:${info.durationMs}ms`);
          },
        },
      });

      const ep = await hookedClient.endpoints.create({ name: "Hooks Test" });
      createdSlugs.push(ep.slug);

      await hookedClient.endpoints.list();
      await hookedClient.endpoints.delete(ep.slug);
      createdSlugs.pop();

      // Should have logged multiple request/response pairs
      expect(hookLog.some((l) => l.startsWith("request:"))).toBe(true);
      expect(hookLog.some((l) => l.startsWith("response:"))).toBe(true);
      expect(hookLog.filter((l) => l.startsWith("request:")).length).toBeGreaterThanOrEqual(3);
    });

    it("onError is called on failure", async () => {
      let errorCaught = false;

      const hookedClient = new WebhooksCC({
        apiKey: "whcc_bad_key",
        baseUrl: BASE_URL,
        hooks: {
          onError: (info) => {
            errorCaught = true;
            expect(info.error).toBeInstanceOf(Error);
            expect(info.durationMs).toBeTypeOf("number");
          },
        },
      });

      try {
        await hookedClient.endpoints.list();
      } catch {
        // Expected
      }

      expect(errorCaught).toBe(true);
    });
  });

  // ── Whole flows ──────────────────────────────────────────────────

  async function waitForRetainedSearch(
    fn: () => Promise<boolean>,
    options: { timeoutMs?: number; intervalMs?: number } = {}
  ): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 10000;
    const intervalMs = options.intervalMs ?? 250;
    const start = Date.now();

    while (Date.now() - start < timeoutMs) {
      if (await fn()) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }

    throw new Error(`Timed out waiting for retained search after ${timeoutMs}ms`);
  }

  it("full round-trip: create, send webhook, waitFor, delete", async () => {
    // Create endpoint
    const endpoint = await client.endpoints.create({ name: "Integration Test" });
    expect(endpoint.slug).toBeTruthy();
    expect(endpoint.url).toBeDefined();
    expect(endpoint.url).toContain(endpoint.slug);

    try {
      // Send a webhook to the endpoint
      const webhookUrl = `${WEBHOOK_URL}/w/${endpoint.slug}`;
      await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ test: true, timestamp: Date.now() }),
      });

      // Wait for the request to arrive
      const request = await client.requests.waitFor(endpoint.slug, {
        timeout: 10000,
        pollInterval: 200,
        match: (r) => r.method === "POST",
      });

      expect(request.method).toBe("POST");
      expect(request.body).toBeTruthy();
      const body = JSON.parse(request.body!);
      expect(body.test).toBe(true);

      // Verify list works
      const requests = await client.requests.list(endpoint.slug);
      expect(requests.length).toBeGreaterThanOrEqual(1);

      // Verify get by slug works
      const fetched = await client.endpoints.get(endpoint.slug);
      expect(fetched.slug).toBe(endpoint.slug);

      // Verify list endpoints works
      const endpoints = await client.endpoints.list();
      expect(endpoints.some((e) => e.slug === endpoint.slug)).toBe(true);
    } finally {
      // Cleanup
      await client.endpoints.delete(endpoint.slug);
    }

    // Verify deletion
    try {
      await client.endpoints.get(endpoint.slug);
      expect.fail("Should have thrown 404");
    } catch (error) {
      expect(error).toBeInstanceOf(WebhooksCCError);
      expect((error as WebhooksCCError).statusCode).toBe(404);
    }
  }, 30000);

  it("endpoints.update: rename an endpoint", async () => {
    const endpoint = await client.endpoints.create({ name: "Before Update" });
    try {
      const updated = await client.endpoints.update(endpoint.slug, { name: "After Update" });
      expect(updated.name).toBe("After Update");
      expect(updated.slug).toBe(endpoint.slug);
    } finally {
      await client.endpoints.delete(endpoint.slug);
    }
  }, 15000);

  it("endpoints.update: set and clear mock response", async () => {
    const endpoint = await client.endpoints.create({ name: "Mock Test" });
    try {
      // Set mock
      const withMock = await client.endpoints.update(endpoint.slug, {
        mockResponse: { status: 201, body: '{"ok":true}', headers: {} },
      });
      expect(withMock.slug).toBe(endpoint.slug);

      // Send a request and verify mock response
      const res = await client.endpoints.send(endpoint.slug, {
        method: "POST",
        body: { check: "mock" },
      });
      expect(res.status).toBe(201);

      // Clear mock
      const cleared = await client.endpoints.update(endpoint.slug, { mockResponse: null });
      expect(cleared.slug).toBe(endpoint.slug);
    } finally {
      await client.endpoints.delete(endpoint.slug);
    }
  }, 15000);

  it("endpoints.create: supports ephemeral metadata and create-time mock response", async () => {
    const startedAt = Date.now();
    const endpoint = await client.endpoints.create({
      name: "Ephemeral Create Test",
      expiresIn: "1h",
      mockResponse: {
        status: 202,
        body: '{"queued":true}',
        headers: { "x-created-mock": "yes" },
      },
    });

    try {
      expect(endpoint.isEphemeral).toBe(true);
      expect(endpoint.expiresAt).toBeGreaterThan(startedAt + 55 * 60 * 1000);

      const fetched = await client.endpoints.get(endpoint.slug);
      expect(fetched.isEphemeral).toBe(true);
      expect(fetched.expiresAt).toBeGreaterThan(startedAt + 55 * 60 * 1000);

      const endpoints = await client.endpoints.list();
      const listed = endpoints.find((e) => e.slug === endpoint.slug);
      expect(listed?.isEphemeral).toBe(true);
      expect(listed?.expiresAt).toBeGreaterThan(startedAt + 55 * 60 * 1000);

      const res = await client.endpoints.send(endpoint.slug, {
        method: "POST",
        body: { source: "create-mock" },
      });
      expect(res.status).toBe(202);
    } finally {
      await client.endpoints.delete(endpoint.slug);
    }
  }, 15000);

  it("requests.search and requests.count: find retained requests via local search API", async () => {
    const endpoint = await client.endpoints.create({ name: "Search Integration Test" });
    const marker = `sdk-search-${Date.now()}`;

    try {
      await client.endpoints.send(endpoint.slug, {
        method: "POST",
        headers: { "x-search-marker": marker },
        body: { marker, source: "search-integration" },
      });

      await client.requests.waitFor(endpoint.slug, {
        timeout: "10s",
        pollInterval: "200ms",
        match: matchHeader("x-search-marker", marker),
      });

      let searchResults = await client.requests.search({
        slug: endpoint.slug,
        q: marker,
        from: "5m",
        limit: 10,
      });
      let count = await client.requests.count({
        slug: endpoint.slug,
        q: marker,
        from: "5m",
      });

      if (searchResults.length === 0 || count === 0) {
        await waitForRetainedSearch(async () => {
          searchResults = await client.requests.search({
            slug: endpoint.slug,
            q: marker,
            from: "5m",
            limit: 10,
          });
          count = await client.requests.count({
            slug: endpoint.slug,
            q: marker,
            from: "5m",
          });
          return searchResults.length > 0 && count > 0;
        });
      }

      expect(count).toBeGreaterThanOrEqual(1);
      expect(searchResults.length).toBeGreaterThanOrEqual(1);
      expect(searchResults[0].slug).toBe(endpoint.slug);
      expect(searchResults.some((result) => result.body?.includes(marker))).toBe(true);
    } finally {
      await client.endpoints.delete(endpoint.slug);
    }
  }, 30000);

  it("requests.clear: clears older requests selectively, then clears remaining requests", async () => {
    const endpoint = await client.endpoints.create({ name: "Clear Requests Test" });

    try {
      await client.endpoints.send(endpoint.slug, {
        method: "POST",
        headers: { "x-clear-marker": "old" },
        body: { marker: "old" },
      });
      await client.requests.waitFor(endpoint.slug, {
        timeout: "10s",
        pollInterval: "200ms",
        match: matchHeader("x-clear-marker", "old"),
      });

      await new Promise((resolve) => setTimeout(resolve, 1200));

      await client.endpoints.send(endpoint.slug, {
        method: "POST",
        headers: { "x-clear-marker": "new" },
        body: { marker: "new" },
      });
      await client.requests.waitFor(endpoint.slug, {
        timeout: "10s",
        pollInterval: "200ms",
        match: matchHeader("x-clear-marker", "new"),
      });

      await client.requests.clear(endpoint.slug, { before: "1s" });
      const afterSelectiveClear = await client.requests.list(endpoint.slug);
      expect(
        afterSelectiveClear.some((request) => request.headers["x-clear-marker"] === "old")
      ).toBe(false);
      expect(
        afterSelectiveClear.some((request) => request.headers["x-clear-marker"] === "new")
      ).toBe(true);

      await client.requests.clear(endpoint.slug);
      const afterFullClear = await client.requests.list(endpoint.slug);
      expect(afterFullClear).toHaveLength(0);
    } finally {
      await client.endpoints.delete(endpoint.slug);
    }
  }, 30000);

  it("usage: returns aggregate quota information", async () => {
    const usage = await client.usage();

    expect(usage.limit).toBeGreaterThan(0);
    expect(usage.used).toBeGreaterThanOrEqual(0);
    expect(usage.remaining).toBe(Math.max(0, usage.limit - usage.used));
    expect(["free", "pro", "business"]).toContain(usage.plan);
  });

  it("requests.listPaginated: pages through captured requests with a cursor", async () => {
    const endpoint = await client.endpoints.create({ name: "Pagination Test" });
    const markers = [`page-${Date.now()}-1`, `page-${Date.now()}-2`, `page-${Date.now()}-3`];

    try {
      for (const marker of markers) {
        await client.endpoints.send(endpoint.slug, {
          method: "POST",
          headers: { "x-page-marker": marker },
          body: { marker },
        });
      }

      let combined: Array<{ id: string; body?: string }> = [];
      const startedAt = Date.now();

      while (Date.now() - startedAt < 10000) {
        const page1 = await client.requests.listPaginated(endpoint.slug, { limit: 2 });
        const page2 =
          page1.hasMore && page1.cursor
            ? await client.requests.listPaginated(endpoint.slug, {
                limit: 2,
                cursor: page1.cursor,
              })
            : { items: [], hasMore: false };

        combined = [...page1.items, ...page2.items];
        if (new Set(combined.map((item) => item.id)).size >= 3) {
          expect(page1.items).toHaveLength(2);
          expect(page1.cursor).toBeTruthy();
          expect(page1.hasMore).toBe(true);
          break;
        }

        await new Promise((resolve) => setTimeout(resolve, 200));
      }

      const bodies = combined
        .map((item) => item.body)
        .filter((body): body is string => typeof body === "string");

      expect(new Set(combined.map((item) => item.id)).size).toBeGreaterThanOrEqual(3);
      for (const marker of markers) {
        expect(bodies.some((body) => body.includes(marker))).toBe(true);
      }
    } finally {
      await client.endpoints.delete(endpoint.slug);
    }
  }, 20000);

  it("requests.waitForAll and requests.export: collect multiple requests and export them", async () => {
    const endpoint = await client.endpoints.create({ name: "waitForAll Export Test" });
    const markers = [`multi-${Date.now()}-1`, `multi-${Date.now()}-2`];

    try {
      for (const marker of markers) {
        await client.endpoints.send(endpoint.slug, {
          method: "POST",
          headers: { "x-multi-marker": marker },
          body: { marker },
        });
      }

      const requests = await client.requests.waitForAll(endpoint.slug, {
        count: 2,
        timeout: "10s",
        match: matchHeader("x-multi-marker"),
      });

      expect(requests).toHaveLength(2);
      expect(new Set(requests.map((request) => request.id)).size).toBe(2);

      const curlExport = await client.requests.export(endpoint.slug, {
        format: "curl",
        limit: 2,
      });
      expect(Array.isArray(curlExport)).toBe(true);
      if (!Array.isArray(curlExport)) {
        throw new Error("Expected cURL export output");
      }
      expect(curlExport).toHaveLength(2);
      expect(curlExport[0]).toContain(endpoint.slug);

      const harExport = await client.requests.export(endpoint.slug, {
        format: "har",
        limit: 2,
      });
      expect(Array.isArray(harExport)).toBe(false);
      if (Array.isArray(harExport)) {
        throw new Error("Expected HAR export output");
      }
      expect(harExport.log.entries).toHaveLength(2);
    } finally {
      await client.endpoints.delete(endpoint.slug);
    }
  }, 20000);

  it("flow: captures, verifies, replays, and cleans up in one run", async () => {
    const replayTarget = await client.endpoints.create({ name: "Flow Replay Target" });

    try {
      const result = await client
        .flow()
        .createEndpoint({ name: "Flow Builder Test", ephemeral: true })
        .sendTemplate({
          provider: "stripe",
          secret: "whsec_flow_test",
          timestamp: 1700000000,
        })
        .waitForCapture({ timeout: "10s" })
        .verifySignature({ provider: "stripe", secret: "whsec_flow_test" })
        .replayTo(`${WEBHOOK_URL}/w/${replayTarget.slug}`)
        .cleanup()
        .run();

      expect(result.verification?.valid).toBe(true);
      expect(result.cleanedUp).toBe(true);
      expect(result.replayResponse?.status).toBe(200);

      const replayed = await client.requests.waitFor(replayTarget.slug, {
        timeout: "10s",
        match: matchMethod("POST"),
      });
      expect(replayed.body).toContain('"type":"payment_intent.succeeded"');

      await expect(client.endpoints.get(result.endpoint.slug)).rejects.toBeInstanceOf(
        WebhooksCCError
      );
    } finally {
      await client.endpoints.delete(replayTarget.slug);
    }
  }, 30000);

  it("matchers: composable request matching", async () => {
    const endpoint = await client.endpoints.create({ name: "Matcher Test" });
    try {
      // Send request with specific headers and body
      await client.endpoints.send(endpoint.slug, {
        method: "POST",
        headers: { "x-event-type": "payment.success" },
        body: { event: "payment.success", amount: 4999 },
      });

      // Use composed matchers
      const request = await client.requests.waitFor(endpoint.slug, {
        timeout: "30s",
        match: matchAll(matchMethod("POST"), matchHeader("x-event-type", "payment.success")),
      });

      expect(request.method).toBe("POST");
      const body = JSON.parse(request.body!);
      expect(body.amount).toBe(4999);
    } finally {
      await client.endpoints.delete(endpoint.slug);
    }
  }, 20000);

  it("actionable error: 401 includes recovery hint", async () => {
    const badClient = new WebhooksCC({
      apiKey: "whcc_bad",
      baseUrl: BASE_URL,
    });

    try {
      await badClient.endpoints.list();
      expect.fail("Should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(WebhooksCCError);
      const err = error as WebhooksCCError;
      expect(err.statusCode).toBe(401);
      // Actionable hint should mention getting an API key
      expect(err.message.toLowerCase()).toMatch(/api.key|unauthorized/i);
    }
  });
});
