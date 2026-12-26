/**
 * Comprehensive live tests for @webhooks-cc/sdk
 * Covers every client method and edge case against the production API.
 *
 * Run with: WHK_API_KEY=whcc_... pnpm test -- src/__tests__/live.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { WebhooksCC } from "../client";
import { WebhooksCCError, NotFoundError, TimeoutError } from "../errors";
import { matchMethod, matchHeader, matchAny } from "../matchers";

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
});
