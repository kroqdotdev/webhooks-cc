import { describe, it, expect, expectTypeOf, vi, beforeEach, afterEach } from "vitest";
import { RecentIdSet, WebhooksCC } from "../client";
import { WebhooksCCError, UnauthorizedError, NotFoundError, TimeoutError } from "../errors";
import { captureDuring } from "../testing";
import { TEMPLATE_METADATA } from "../index";
import type { ListRequestsOptions, PaginatedResult, Request, RequestWithoutBody } from "../types";

const API_KEY = "whcc_testkey123";
const BASE_URL = "https://test.webhooks.cc";
const WEBHOOK_URL = "https://go.test.webhooks.cc";

function createClient(opts?: {
  timeout?: number;
  webhookUrl?: string;
  retry?: {
    maxAttempts?: number;
    backoffMs?: number;
    retryOn?: number[];
  };
  longPoll?: boolean;
  apiKey?: undefined;
  getAccessToken?: () => Promise<string>;
}) {
  return new WebhooksCC({
    apiKey: API_KEY,
    baseUrl: BASE_URL,
    webhookUrl: WEBHOOK_URL,
    ...opts,
  });
}

async function hmacSha1Base64(secret: string, payload: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("crypto.subtle is required for this test");
  }
  const key = await subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const signature = await subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return Buffer.from(new Uint8Array(signature)).toString("base64");
}

function mockFetch(response: {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}) {
  const status = response.status ?? 200;
  const headers = new Headers({
    "content-type": "application/json",
    ...response.headers,
  });

  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    headers,
    json: () => Promise.resolve(response.body),
    text: () => Promise.resolve(JSON.stringify(response.body)),
  });
}

function mockSSEStream(...frames: string[]) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });

  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "text/event-stream" }),
    body,
    text: () => Promise.resolve(frames.join("")),
  };
}

describe("WebhooksCC", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("endpoints.create", () => {
    it("sends POST /api/endpoints with auth header", async () => {
      const endpoint = {
        id: "ep1",
        slug: "abc123",
        url: "https://r.webhooks.cc/w/abc123",
        createdAt: Date.now(),
      };
      const fetchMock = mockFetch({ body: endpoint });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const result = await client.endpoints.create({ name: "Test" });

      expect(result).toEqual(endpoint);
      expect(fetchMock).toHaveBeenCalledOnce();

      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/endpoints`);
      expect(opts.method).toBe("POST");
      expect(opts.headers.Authorization).toBe(`Bearer ${API_KEY}`);
      expect(JSON.parse(opts.body)).toEqual({ name: "Test" });
    });

    it("sends POST with empty options when none provided", async () => {
      const endpoint = {
        id: "ep1",
        slug: "abc123",
        url: "https://r.webhooks.cc/w/abc123",
        createdAt: Date.now(),
      };
      const fetchMock = mockFetch({ body: endpoint });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.endpoints.create();

      const [, opts] = fetchMock.mock.calls[0];
      expect(JSON.parse(opts.body)).toEqual({});
    });

    it("maps ephemeral create options to API fields", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-03-09T12:00:00.000Z"));

      const endpoint = {
        id: "ep1",
        slug: "abc123",
        url: "https://r.webhooks.cc/w/abc123",
        isEphemeral: true,
        expiresAt: Date.now() + 3600000,
        createdAt: Date.now(),
      };
      const fetchMock = mockFetch({ body: endpoint });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.endpoints.create({
        name: "Temp",
        ephemeral: false,
        expiresIn: "1h",
        mockResponse: { status: 202, body: "queued", headers: { "x-mock": "true" } },
      });

      const [, opts] = fetchMock.mock.calls[0];
      expect(JSON.parse(opts.body)).toEqual({
        name: "Temp",
        isEphemeral: true,
        expiresAt: Date.now() + 3600000,
        mockResponse: { status: 202, body: "queued", headers: { "x-mock": "true" } },
      });
    });
  });

  describe("endpoints.create with site", () => {
    it("sends the site when given and leaves it out otherwise", async () => {
      const fetchMock = mockFetch({
        body: { id: "ep1", slug: "abc123", site: "mailhooks", createdAt: Date.now() },
      });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const result = await client.endpoints.create({ name: "Orders", site: "mailhooks" });
      expect(result.site).toBe("mailhooks");
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).site).toBe("mailhooks");

      await client.endpoints.create({ name: "Hooks" });
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty("site");
    });
  });

  describe("endpoints.create with notificationUrl", () => {
    it("includes notificationUrl in POST body when provided", async () => {
      const endpoint = {
        id: "ep1",
        slug: "abc123",
        url: "https://r.webhooks.cc/w/abc123",
        notificationUrl: "https://hooks.slack.com/services/T00/B00/xxx",
        createdAt: Date.now(),
      };
      const fetchMock = mockFetch({ body: endpoint });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const result = await client.endpoints.create({
        name: "With Notification",
        notificationUrl: "https://hooks.slack.com/services/T00/B00/xxx",
      });

      expect(result.notificationUrl).toBe("https://hooks.slack.com/services/T00/B00/xxx");

      const [, opts] = fetchMock.mock.calls[0];
      const body = JSON.parse(opts.body);
      expect(body.notificationUrl).toBe("https://hooks.slack.com/services/T00/B00/xxx");
      expect(body.name).toBe("With Notification");
    });

    it("omits notificationUrl from body when not provided", async () => {
      const endpoint = { id: "ep1", slug: "abc", createdAt: Date.now() };
      const fetchMock = mockFetch({ body: endpoint });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.endpoints.create({ name: "No Notification" });

      const [, opts] = fetchMock.mock.calls[0];
      const body = JSON.parse(opts.body);
      expect(body).not.toHaveProperty("notificationUrl");
    });
  });

  describe("destinations", () => {
    it("creates a destination with a filter and a template", async () => {
      const destination = { id: "d1", url: "https://api.example.com/in", format: "template" };
      const fetchMock = mockFetch({ body: destination });
      globalThis.fetch = fetchMock;
      const client = createClient();
      const input = {
        url: "https://api.example.com/in",
        format: "template" as const,
        bodyTemplate: { event: "{{ json.type }}" },
        filter: {
          conditions: [
            { field: "body_path" as const, op: "eq" as const, path: "type", value: "x" },
          ],
        },
      };
      await client.destinations.create("abc123", input);
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/endpoints/abc123/destinations`);
      expect(opts.method).toBe("POST");
      expect(JSON.parse(opts.body)).toEqual(input);
    });

    it("refuses a filter condition the API would refuse", async () => {
      const fetchMock = mockFetch({ body: {} });
      globalThis.fetch = fetchMock;
      await expect(
        createClient().destinations.update("abc123", "d1", {
          filter: { conditions: [{ field: "spam_score", op: "eq", value: "1" }] },
        })
      ).rejects.toThrow('op "eq" is not valid for field "spam_score"');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("waits up to 90 seconds for a test, past the client's timeout", async () => {
      vi.useFakeTimers();
      // A server that answers after 61 seconds, unless the call gives up first.
      const slowFetch = vi.fn(
        (_url: string, opts: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(
              () =>
                resolve(
                  new Response(JSON.stringify({ delivered: true }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  })
                ),
              61_000
            );
            opts.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            });
          })
      );
      globalThis.fetch = slowFetch as unknown as typeof fetch;
      const client = createClient({ timeout: 30_000, retry: { maxAttempts: 1 } });

      const test = client.destinations.test("abc123", "d1");
      await vi.advanceTimersByTimeAsync(61_000);
      await expect(test).resolves.toEqual({ delivered: true });

      // Other calls keep the client's timeout.
      const preview = client.destinations.preview("abc123", { destinationId: "d1" });
      const rejected = expect(preview).rejects.toBeInstanceOf(TimeoutError);
      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;

      // A test gives up after 90 seconds.
      const stuck = vi.fn(
        (_url: string, opts: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            opts.signal?.addEventListener("abort", () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            });
          })
      );
      globalThis.fetch = stuck as unknown as typeof fetch;
      const late = client.destinations.test("abc123", "d1");
      let settled = false;
      void late.catch(() => {}).finally(() => (settled = true));
      const timedOut = expect(late).rejects.toBeInstanceOf(TimeoutError);
      await vi.advanceTimersByTimeAsync(89_000);
      expect(settled).toBe(false);
      expect(stuck).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await timedOut;
    });

    it("previews and tests a destination, and filters the log by it", async () => {
      const fetchMock = mockFetch({ body: {} });
      globalThis.fetch = fetchMock;
      const client = createClient();
      await client.destinations.preview("abc123", { destinationId: "d1", requestId: "r1" });
      await client.destinations.test("abc123", "d1", { kind: "email" });
      await client.forwarding.deliveries("abc123", { destinationId: "d1", status: "skipped" });
      await client.forwarding.redeliver("r1", { destinationId: "d1" });
      const calls = fetchMock.mock.calls.map(([url, opts]) => [url, opts.method, opts.body]);
      expect(calls).toEqual([
        [
          `${BASE_URL}/api/endpoints/abc123/destinations/preview`,
          "POST",
          JSON.stringify({ destinationId: "d1", requestId: "r1" }),
        ],
        [
          `${BASE_URL}/api/endpoints/abc123/destinations/d1/test`,
          "POST",
          JSON.stringify({ kind: "email" }),
        ],
        [
          `${BASE_URL}/api/endpoints/abc123/deliveries?status=skipped&destination=d1`,
          "GET",
          undefined,
        ],
        [`${BASE_URL}/api/requests/r1/deliveries`, "POST", JSON.stringify({ destinationId: "d1" })],
      ]);
    });
  });

  describe("email fields and inbound shapes", () => {
    it("sends emailFields, refusing a bad list before the request", async () => {
      const fetchMock = mockFetch({ body: { slug: "abc123" } });
      globalThis.fetch = fetchMock;
      const client = createClient();
      const emailFields = [{ name: "invoice", from: "subject" as const, pattern: "(INV-\\d+)" }];
      await client.endpoints.update("abc123", { emailFields });
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ emailFields });
      await expect(
        client.endpoints.update("abc123", {
          emailFields: [{ name: "1x", from: "subject", pattern: "x" }],
        })
      ).rejects.toThrow(/emailFields: field 1: name/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("renders an email through the API and locally", async () => {
      const fetchMock = mockFetch({
        body: { format: "postmark", method: "POST", headers: {}, body: "{}" },
      });
      globalThis.fetch = fetchMock;
      const client = createClient();
      await client.emails.render("r1", { format: "mailgun", mailgunSigningKey: "key-x" });
      expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/api/requests/r1/render`);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
        format: "mailgun",
        mailgunSigningKey: "key-x",
      });
      await client.emails.render("r1", { format: "sendgrid", bodyEncoding: "base64" });
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
        format: "sendgrid",
        bodyEncoding: "base64",
      });
      await expect(client.emails.render("r1", { format: "resend" as never })).rejects.toThrow(
        /Unknown inbound format/
      );
    });
  });

  describe("endpoints.previewResponse", () => {
    it("posts unsaved rules and returns the preview", async () => {
      const preview = {
        rule: { index: 0, name: "Failed" },
        response: { status: 422, headers: {}, body: '{"id":"evt_1"}', delay: 0 },
        unknownPlaceholders: [],
        email: false,
        request: { id: "r1", method: "POST", path: "/", receivedAt: 1, sample: false },
      };
      const fetchMock = mockFetch({ body: preview });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const rules = [
        {
          conditions: [
            { field: "body_path" as const, op: "eq" as const, path: "type", value: "x" },
          ],
          response: { status: 422, body: '{"id":"{{ json.id }}"}', headers: {} },
        },
      ];
      const result = await client.endpoints.previewResponse("abc123", {
        requestId: "r1",
        responseRules: rules,
      });

      expect(result.rule?.index).toBe(0);
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/endpoints/abc123/responses/preview`);
      expect(opts.method).toBe("POST");
      expect(JSON.parse(opts.body)).toEqual({ requestId: "r1", responseRules: rules });
    });

    it("refuses invalid rules before sending", async () => {
      const fetchMock = mockFetch({ body: {} });
      globalThis.fetch = fetchMock;
      const client = createClient();
      await expect(
        client.endpoints.previewResponse("abc123", {
          responseRules: [
            {
              conditions: [{ field: "size", op: "gt", value: "big" }],
              response: { status: 200, body: "", headers: {} },
            },
          ],
        })
      ).rejects.toThrow("must be a number");
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("endpoints.update", () => {
    it("sends PATCH /api/endpoints/:slug with notificationUrl", async () => {
      const endpoint = {
        id: "ep1",
        slug: "abc123",
        notificationUrl: "https://hooks.slack.com/services/T00/B00/new",
        createdAt: Date.now(),
      };
      const fetchMock = mockFetch({ body: endpoint });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const result = await client.endpoints.update("abc123", {
        notificationUrl: "https://hooks.slack.com/services/T00/B00/new",
      });

      expect(result.notificationUrl).toBe("https://hooks.slack.com/services/T00/B00/new");

      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/endpoints/abc123`);
      expect(opts.method).toBe("PATCH");
      expect(JSON.parse(opts.body)).toEqual({
        notificationUrl: "https://hooks.slack.com/services/T00/B00/new",
      });
    });

    it("sends null to clear notificationUrl", async () => {
      const endpoint = { id: "ep1", slug: "abc123", notificationUrl: null, createdAt: Date.now() };
      const fetchMock = mockFetch({ body: endpoint });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.endpoints.update("abc123", { notificationUrl: null });

      const [, opts] = fetchMock.mock.calls[0];
      expect(JSON.parse(opts.body)).toEqual({ notificationUrl: null });
    });

    it("sends name and mockResponse without notificationUrl", async () => {
      const endpoint = { id: "ep1", slug: "abc123", createdAt: Date.now() };
      const fetchMock = mockFetch({ body: endpoint });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.endpoints.update("abc123", {
        name: "Renamed",
        mockResponse: { status: 200, body: "ok", headers: {} },
      });

      const [, opts] = fetchMock.mock.calls[0];
      const body = JSON.parse(opts.body);
      expect(body.name).toBe("Renamed");
      expect(body.mockResponse).toBeDefined();
      expect(body).not.toHaveProperty("notificationUrl");
    });

    it("sets and clears the agent repository", async () => {
      const fetchMock = mockFetch({
        body: { id: "ep1", slug: "abc123", agentRepo: "acme/api", createdAt: Date.now() },
      });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const result = await client.endpoints.update("abc123", { agentRepo: "acme/api" });
      expect(result.agentRepo).toBe("acme/api");
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ agentRepo: "acme/api" });

      await client.endpoints.update("abc123", { agentRepo: null });
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ agentRepo: null });
    });

    it("refuses an agent repository that is not owner/name before sending", async () => {
      const fetchMock = mockFetch({ body: {} });
      globalThis.fetch = fetchMock;

      const client = createClient();
      for (const agentRepo of ["acme", "https://github.com/acme/api", "-acme/api", "acme/.."]) {
        await expect(client.endpoints.update("abc123", { agentRepo })).rejects.toThrow(
          "agentRepo must be"
        );
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("endpoints.list", () => {
    it("sends GET /api/endpoints and flattens owned + shared", async () => {
      const owned = [
        { id: "ep1", slug: "abc", url: "https://r.webhooks.cc/w/abc", createdAt: Date.now() },
      ];
      const shared = [
        {
          id: "ep2",
          slug: "def",
          url: "https://r.webhooks.cc/w/def",
          createdAt: Date.now(),
          fromTeam: { teamId: "t1", teamName: "Team A" },
        },
      ];
      const fetchMock = mockFetch({ body: { owned, shared } });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const result = await client.endpoints.list();

      expect(result).toHaveLength(2);
      expect(result[0].id).toBe("ep1");
      expect(result[1].id).toBe("ep2");
      expect(result[1].fromTeam).toEqual({ teamId: "t1", teamName: "Team A" });
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/endpoints`);
      expect(opts.method).toBe("GET");
    });

    it("returns empty array when no endpoints", async () => {
      const fetchMock = mockFetch({ body: { owned: [], shared: [] } });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const result = await client.endpoints.list();

      expect(result).toEqual([]);
    });

    describe("team filter", () => {
      const owned = [
        { id: "ep1", slug: "mine", createdAt: 1, sharedWith: [] },
        {
          id: "ep2",
          slug: "mine-shared",
          createdAt: 1,
          sharedWith: [{ teamId: "t1", teamName: "Team A" }],
        },
      ];
      const shared = [
        {
          id: "ep3",
          slug: "theirs",
          createdAt: 1,
          fromTeam: { teamId: "t2", teamName: "Team B" },
        },
        {
          id: "ep4",
          slug: "both",
          createdAt: 1,
          fromTeam: { teamId: "t1", teamName: "Team A" },
          fromTeams: [
            { teamId: "t1", teamName: "Team A" },
            { teamId: "t2", teamName: "Team B" },
          ],
        },
      ];
      const teams = [
        { id: "t1", name: "Team A" },
        { id: "t2", name: "Team B" },
        { id: "t3", name: "Dup" },
        { id: "t4", name: "dup" },
      ];

      // The filter resolves the team through GET /api/teams, so route by URL.
      function mockRoutes() {
        return vi.fn(async (url: string) => {
          const body = url.endsWith("/api/teams") ? teams : { owned, shared };
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            json: () => Promise.resolve(body),
            text: () => Promise.resolve(JSON.stringify(body)),
          };
        });
      }

      it("matches a team id against fromTeams, fromTeam, and sharedWith", async () => {
        const fetchMock = mockRoutes();
        globalThis.fetch = fetchMock as unknown as typeof fetch;

        const byId = await createClient().endpoints.list({ team: "t1" });
        expect(byId.map((e) => e.slug)).toEqual(["mine-shared", "both"]);
        expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
          `${BASE_URL}/api/endpoints`,
          `${BASE_URL}/api/teams`,
        ]);

        const byOtherId = await createClient().endpoints.list({ team: "t2" });
        expect(byOtherId.map((e) => e.slug)).toEqual(["theirs", "both"]);
      });

      it("matches a unique team name case-insensitively", async () => {
        globalThis.fetch = mockRoutes() as unknown as typeof fetch;

        const result = await createClient().endpoints.list({ team: "team b" });
        expect(result.map((e) => e.slug)).toEqual(["theirs", "both"]);
      });

      it("rejects unknown, ambiguous, and blank team selectors", async () => {
        globalThis.fetch = mockRoutes() as unknown as typeof fetch;

        await expect(createClient().endpoints.list({ team: "nope" })).rejects.toThrow(
          'No team named or with id "nope"'
        );
        await expect(createClient().endpoints.list({ team: "DUP" })).rejects.toThrow(
          "2 teams are named"
        );
        await expect(createClient().endpoints.list({ team: "  " })).rejects.toThrow(
          "team must be a team id or name"
        );
      });

      it("does not call the teams route without a filter", async () => {
        const fetchMock = mockRoutes();
        globalThis.fetch = fetchMock as unknown as typeof fetch;

        const all = await createClient().endpoints.list();
        expect(all).toHaveLength(4);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe("teams", () => {
    it("lists teams with GET /api/teams", async () => {
      const teams = [
        {
          id: "t1",
          name: "Team A",
          role: "owner",
          seats: 3,
          requestsUsed: 10,
          requestLimit: 300000,
        },
      ];
      const fetchMock = mockFetch({ body: teams });
      globalThis.fetch = fetchMock;

      const result = await createClient().teams.list();

      expect(result).toEqual(teams);
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/teams`);
      expect(opts.method).toBe("GET");
    });

    it("lists members with GET /api/teams/{id}/members", async () => {
      const body = { members: [{ userId: "u1", role: "owner" }], pendingInvites: [] };
      const fetchMock = mockFetch({ body });
      globalThis.fetch = fetchMock;

      const result = await createClient().teams.members("t1");

      expect(result).toEqual(body);
      expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/api/teams/t1/members`);
    });

    it("share resolves the slug to an endpoint id, then POSTs it", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: () => Promise.resolve({ id: "ep9", slug: "abc", createdAt: 1 }),
          text: () => Promise.resolve(""),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: () => Promise.resolve({ success: true }),
          text: () => Promise.resolve(""),
        });
      globalThis.fetch = fetchMock;

      await createClient().teams.share("t1", "abc");

      expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/api/endpoints/abc`);
      const [url, opts] = fetchMock.mock.calls[1];
      expect(url).toBe(`${BASE_URL}/api/teams/t1/endpoints`);
      expect(opts.method).toBe("POST");
      expect(JSON.parse(opts.body)).toEqual({ endpointId: "ep9" });
    });

    it("unshare resolves the slug, then DELETEs the share", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: () => Promise.resolve({ id: "ep9", slug: "abc", createdAt: 1 }),
          text: () => Promise.resolve(""),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 204,
          headers: new Headers(),
          json: () => Promise.resolve(undefined),
          text: () => Promise.resolve(""),
        });
      globalThis.fetch = fetchMock;

      await createClient().teams.unshare("t1", "abc");

      const [url, opts] = fetchMock.mock.calls[1];
      expect(url).toBe(`${BASE_URL}/api/teams/t1/endpoints/ep9`);
      expect(opts.method).toBe("DELETE");
    });

    it("rejects unsafe team ids before any request", async () => {
      const fetchMock = mockFetch({ body: {} });
      globalThis.fetch = fetchMock;

      await expect(createClient().teams.members("../admin")).rejects.toThrow("Invalid teamId");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("invite POSTs the email and validates it locally", async () => {
      const invite = { id: "inv1", teamId: "t1", invitedEmail: "a@b.co", status: "pending" };
      const fetchMock = mockFetch({ body: invite });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await expect(client.teams.invite("t1", "not-an-email")).rejects.toThrow(
        "valid email address"
      );
      expect(fetchMock).not.toHaveBeenCalled();

      // A signed-in session gets the invite at once; a key gets an approval to wait on.
      const result = await client.teams.invite("t1", "a@b.co");
      expect(result.status).toBe("completed");
      expect(await result.wait()).toEqual(invite);
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/teams/t1/invite`);
      expect(JSON.parse(opts.body)).toEqual({ email: "a@b.co" });
    });

    it("invites.list, accept, and decline hit the invite routes", async () => {
      const fetchMock = mockFetch({ body: [] });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.teams.invites.list();
      await client.teams.invites.accept("inv1");
      await client.teams.invites.decline("inv2");

      expect(fetchMock.mock.calls.map((call) => [call[0], call[1].method])).toEqual([
        [`${BASE_URL}/api/invites`, "GET"],
        [`${BASE_URL}/api/invites/inv1/accept`, "POST"],
        [`${BASE_URL}/api/invites/inv2/decline`, "POST"],
      ]);
    });
  });

  describe("templates", () => {
    it("lists supported template providers in a stable order", () => {
      const providers = createClient().templates.listProviders();

      expect(providers).toEqual([
        "stripe",
        "github",
        "shopify",
        "twilio",
        "slack",
        "paddle",
        "linear",
        "sendgrid",
        "clerk",
        "discord",
        "vercel",
        "gitlab",
        "typeform",
        "standard-webhooks",
        "meta",
        "lemonsqueezy",
        "coinbase-commerce",
        "razorpay",
        "cal",
        "intercom",
        "telegram",
        "square",
        "hubspot",
        "mailgun",
        "calendly",
        "mux",
        "sentry",
        "bitbucket",
        "docusign",
        "adyen",
        "paypal",
        "plaid",
        "resend",
        "workos",
      ]);
    });

    it("returns static provider metadata", () => {
      const info = createClient().templates.get("stripe");

      expect(info).toEqual({
        provider: "stripe",
        templates: [
          "payment_intent.succeeded",
          "checkout.session.completed",
          "invoice.paid",
          "v1.billing.meter.error_report_triggered",
        ],
        defaultTemplate: "payment_intent.succeeded",
        secretRequired: true,
        signatureHeader: "stripe-signature",
        signatureAlgorithm: "hmac-sha256",
      });
      expect(TEMPLATE_METADATA["slack"]).toEqual({
        provider: "slack",
        templates: ["event_callback", "slash_command", "url_verification"],
        defaultTemplate: "event_callback",
        secretRequired: true,
        signatureHeader: "x-slack-signature",
        signatureAlgorithm: "hmac-sha256",
      });
      expect(TEMPLATE_METADATA["standard-webhooks"]).toEqual({
        provider: "standard-webhooks",
        templates: [],
        secretRequired: true,
        signatureHeader: "webhook-signature",
        signatureAlgorithm: "hmac-sha256",
      });
      expect(TEMPLATE_METADATA["typeform"]).toEqual({
        provider: "typeform",
        templates: ["form_response", "form_response_partial", "payment"],
        defaultTemplate: "form_response",
        secretRequired: true,
        signatureHeader: "typeform-signature",
        signatureAlgorithm: "hmac-sha256",
      });
    });
  });

  describe("endpoints.sendTemplate", () => {
    it("sends a Stripe template webhook with signed stripe-signature header", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.endpoints.sendTemplate("abc123", {
        provider: "stripe",
        secret: "whsec_test_123",
        timestamp: 1700000000,
      });

      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(`${WEBHOOK_URL}/w/abc123`);
      expect(opts.method).toBe("POST");
      expect(opts.headers["content-type"] ?? opts.headers["Content-Type"]).toContain(
        "application/json"
      );
      expect(opts.headers["stripe-signature"]).toMatch(/^t=1700000000,v1=[a-f0-9]+$/);
      expect(opts.headers["x-webhooks-cc-template-template"]).toBe("payment_intent.succeeded");
      expect(opts.body).toContain('"type":"payment_intent.succeeded"');
    });

    it("sends a GitHub pull_request template webhook with signature and event headers", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.endpoints.sendTemplate("abc123", {
        provider: "github",
        template: "pull_request.opened",
        secret: "github_secret",
      });

      const [, opts] = fetchMock.mock.calls[0];
      expect(opts.headers["x-github-event"]).toBe("pull_request");
      expect(opts.headers["x-hub-signature-256"]).toMatch(/^sha256=[a-f0-9]+$/);
      expect(opts.headers["x-github-delivery"]).toBeTruthy();
      expect(opts.body).toContain('"action":"opened"');
      expect(opts.body).toContain('"pull_request"');
    });

    it("sends a Shopify template with topic and HMAC headers", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.endpoints.sendTemplate("abc123", {
        provider: "shopify",
        template: "products/update",
        secret: "shopify_secret",
      });

      const [, opts] = fetchMock.mock.calls[0];
      expect(opts.headers["x-shopify-topic"]).toBe("products/update");
      expect(opts.headers["x-shopify-hmac-sha256"]).toMatch(/^[A-Za-z0-9+/=]+$/);
      expect(opts.headers["x-shopify-shop-domain"]).toBeTruthy();
      expect(opts.body).toContain('"title":"Webhook Tester Hoodie"');
    });

    it("sends a Twilio template webhook as form-encoded body", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.endpoints.sendTemplate("abc123", {
        provider: "twilio",
        template: "messaging.status_callback",
        secret: "twilio_auth_token",
      });

      const [, opts] = fetchMock.mock.calls[0];
      expect(opts.headers["content-type"] ?? opts.headers["Content-Type"]).toContain(
        "application/x-www-form-urlencoded"
      );
      expect(opts.headers["x-twilio-signature"]).toMatch(/^[A-Za-z0-9+/=]+$/);
      expect(opts.body).toContain("MessageSid=");
      expect(opts.body).toContain("MessageStatus=delivered");
    });

    it("sends a Slack template webhook with signed headers", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      await createClient().endpoints.sendTemplate("abc123", {
        provider: "slack",
        secret: "slack_secret",
        template: "slash_command",
        timestamp: 1700000000,
      });

      const [, opts] = fetchMock.mock.calls[0];
      expect(opts.headers["x-slack-request-timestamp"]).toBe("1700000000");
      expect(opts.headers["x-slack-signature"]).toMatch(/^v0=[a-f0-9]+$/);
      expect(opts.body).toContain("command=%2Fwebhook-test");
    });

    it("sends a Paddle template webhook with paddle-signature", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      await createClient().endpoints.sendTemplate("abc123", {
        provider: "paddle",
        secret: "paddle_secret",
        timestamp: 1700000000,
      });

      const [, opts] = fetchMock.mock.calls[0];
      expect(opts.headers["paddle-signature"]).toMatch(/^ts=1700000000;h1=[a-f0-9]+$/);
      expect(opts.body).toContain('"event_type":"transaction.completed"');
    });

    it("sends a Linear template webhook with linear-signature", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      await createClient().endpoints.sendTemplate("abc123", {
        provider: "linear",
        secret: "linear_secret",
        template: "issue.update",
      });

      const [, opts] = fetchMock.mock.calls[0];
      expect(opts.headers["linear-signature"]).toMatch(/^[a-f0-9]{64}$/);
      expect(opts.body).toContain('"type":"Issue"');
      expect(opts.body).toContain('"action":"update"');
    });

    it("signs Twilio string body override using URL + sorted params", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const bodyOverride =
        "MessageStatus=delivered&To=%2B14155559876&From=%2B14155550123&MessageSid=SM123";
      const client = createClient();
      await client.endpoints.sendTemplate("abc123", {
        provider: "twilio",
        secret: "twilio_auth_token",
        body: bodyOverride,
      });

      const [, opts] = fetchMock.mock.calls[0];
      const endpointUrl = `${WEBHOOK_URL}/w/abc123`;
      const sorted = Array.from(new URLSearchParams(bodyOverride).entries()).sort(([a], [b]) =>
        a.localeCompare(b)
      );
      const signaturePayload = `${endpointUrl}${sorted.map(([k, v]) => `${k}${v}`).join("")}`;
      const expectedSignature = await hmacSha1Base64("twilio_auth_token", signaturePayload);

      expect(opts.body).toBe(bodyOverride);
      expect(opts.headers["x-twilio-signature"]).toBe(expectedSignature);
    });

    it("throws on unsupported provider template", async () => {
      const client = createClient();
      await expect(
        client.endpoints.sendTemplate("abc123", {
          provider: "stripe",
          template: "not-a-template",
          secret: "whsec_test_123",
        })
      ).rejects.toThrow(/Unsupported template/i);
    });

    it("sends secretless provider templates (plaid) without a secret", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.endpoints.sendTemplate("abc123", { provider: "plaid" });

      const [, opts] = fetchMock.mock.calls[0];
      expect(opts.headers["plaid-verification"]).toBeTruthy();
      expect(opts.body).toContain('"webhook_type":"TRANSACTIONS"');
    });

    it("throws when secret is missing", async () => {
      const client = createClient();
      await expect(
        client.endpoints.sendTemplate("abc123", {
          provider: "stripe",
          secret: "",
        })
      ).rejects.toThrow(/non-empty secret/i);
    });

    it("sends a Standard Webhooks template with webhook-id, webhook-timestamp, webhook-signature headers", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      // base64-encode a test secret
      const rawSecret = "test-secret-bytes";
      const b64Secret = Buffer.from(rawSecret).toString("base64");

      const client = createClient();
      await client.endpoints.sendTemplate("abc123", {
        provider: "standard-webhooks",
        secret: b64Secret,
        body: { type: "subscription.created", data: { id: "sub_123" } },
        timestamp: 1700000000,
      });

      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(`${WEBHOOK_URL}/w/abc123`);
      expect(opts.method).toBe("POST");
      expect(opts.headers["webhook-id"]).toMatch(/^msg_[a-f0-9]+$/);
      expect(opts.headers["webhook-timestamp"]).toBe("1700000000");
      expect(opts.headers["webhook-signature"]).toMatch(/^v1,[A-Za-z0-9+/=]+$/);
      expect(opts.headers["content-type"]).toBe("application/json");
      expect(opts.body).toContain('"type":"subscription.created"');
    });

    it("strips whsec_ prefix from Standard Webhooks secret", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const rawSecret = "test-secret-bytes";
      const b64Secret = Buffer.from(rawSecret).toString("base64");

      const client = createClient();

      // Send with whsec_ prefix
      await client.endpoints.sendTemplate("abc123", {
        provider: "standard-webhooks",
        secret: `whsec_${b64Secret}`,
        body: { test: true },
        timestamp: 1700000000,
      });

      const [, optsWithPrefix] = fetchMock.mock.calls[0];

      // Send without prefix (same base64 secret)
      await client.endpoints.sendTemplate("abc123", {
        provider: "standard-webhooks",
        secret: b64Secret,
        body: { test: true },
        timestamp: 1700000000,
      });

      const [, optsWithout] = fetchMock.mock.calls[1];

      // Both should produce signatures with the same format (content differs due to random msgId)
      expect(optsWithPrefix.headers["webhook-signature"]).toMatch(/^v1,[A-Za-z0-9+/=]+$/);
      expect(optsWithout.headers["webhook-signature"]).toMatch(/^v1,[A-Za-z0-9+/=]+$/);
    });

    it("verifies Standard Webhooks signature is correct", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const rawSecretBytes = new Uint8Array([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
      ]);
      const b64Secret = Buffer.from(rawSecretBytes).toString("base64");
      const body = { type: "test.event" };
      const bodyStr = JSON.stringify(body);

      const client = createClient();
      await client.endpoints.sendTemplate("abc123", {
        provider: "standard-webhooks",
        secret: b64Secret,
        body,
        timestamp: 1700000000,
      });

      const [, opts] = fetchMock.mock.calls[0];
      const msgId = opts.headers["webhook-id"];
      const timestamp = opts.headers["webhook-timestamp"];
      const sigHeader = opts.headers["webhook-signature"];

      // Verify signature manually
      const signingInput = `${msgId}.${timestamp}.${bodyStr}`;
      const key = await globalThis.crypto.subtle.importKey(
        "raw",
        rawSecretBytes.buffer as ArrayBuffer,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );
      const expectedSig = await globalThis.crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(signingInput)
      );
      const expectedB64 = Buffer.from(new Uint8Array(expectedSig)).toString("base64");

      expect(sigHeader).toBe(`v1,${expectedB64}`);
    });

    it("includes event prefix in Standard Webhooks message ID when event provided", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const b64Secret = Buffer.from("secret").toString("base64");
      const client = createClient();
      await client.endpoints.sendTemplate("abc123", {
        provider: "standard-webhooks",
        secret: b64Secret,
        event: "subscription.created",
        body: { type: "subscription.created" },
      });

      const [, opts] = fetchMock.mock.calls[0];
      expect(opts.headers["webhook-id"]).toMatch(/^msg_subscription\.created_[a-f0-9]+$/);
    });

    it("Standard Webhooks works without body override (defaults to empty object)", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const b64Secret = Buffer.from("secret").toString("base64");
      const client = createClient();
      await client.endpoints.sendTemplate("abc123", {
        provider: "standard-webhooks",
        secret: b64Secret,
      });

      const [, opts] = fetchMock.mock.calls[0];
      expect(opts.body).toBe("{}");
      expect(opts.headers["webhook-id"]).toBeTruthy();
      expect(opts.headers["webhook-timestamp"]).toBeTruthy();
      expect(opts.headers["webhook-signature"]).toMatch(/^v1,/);
    });
  });

  describe("endpoints.get", () => {
    it("sends GET /api/endpoints/{slug}", async () => {
      const endpoint = {
        id: "ep1",
        slug: "abc123",
        url: "https://r.webhooks.cc/w/abc123",
        createdAt: Date.now(),
      };
      const fetchMock = mockFetch({ body: endpoint });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const result = await client.endpoints.get("abc123");

      expect(result).toEqual(endpoint);
      const [url] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/endpoints/abc123`);
    });

    it("rejects invalid slug characters", async () => {
      const client = createClient();
      await expect(client.endpoints.get("../admin")).rejects.toThrow("Invalid slug");
    });

    it("rejects slugs with slashes", async () => {
      const client = createClient();
      await expect(client.endpoints.get("foo/bar")).rejects.toThrow("Invalid slug");
    });
  });

  describe("endpoints.delete", () => {
    it("sends DELETE /api/endpoints/{slug}", async () => {
      const fetchMock = mockFetch({
        status: 204,
        body: undefined,
        headers: { "content-length": "0" },
      });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.endpoints.delete("abc123");

      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/endpoints/abc123`);
      expect(opts.method).toBe("DELETE");
    });
  });

  describe("endpoints.favorite and unfavorite", () => {
    it("sends PUT /api/endpoints/{slug}/favorite and returns the result", async () => {
      const fetchMock = mockFetch({ body: { favorite: true } });
      globalThis.fetch = fetchMock;

      const result = await createClient().endpoints.favorite("abc123");

      expect(result).toEqual({ favorite: true });
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/endpoints/abc123/favorite`);
      expect(opts.method).toBe("PUT");
      expect(opts.body).toBeUndefined();
    });

    it("sends DELETE /api/endpoints/{slug}/favorite and returns the result", async () => {
      const fetchMock = mockFetch({ body: { favorite: false } });
      globalThis.fetch = fetchMock;

      const result = await createClient().endpoints.unfavorite("abc123");

      expect(result).toEqual({ favorite: false });
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/endpoints/abc123/favorite`);
      expect(opts.method).toBe("DELETE");
    });

    it("rejects an invalid slug without calling the API", async () => {
      const fetchMock = mockFetch({ body: { favorite: true } });
      globalThis.fetch = fetchMock;

      await expect(createClient().endpoints.favorite("../teams")).rejects.toThrow(/slug/);
      await expect(createClient().endpoints.unfavorite("")).rejects.toThrow(/slug/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("surfaces a 404 for an endpoint the caller cannot open", async () => {
      globalThis.fetch = mockFetch({ status: 404, body: { error: "Endpoint not found" } });

      await expect(createClient().endpoints.favorite("missing")).rejects.toBeInstanceOf(
        NotFoundError
      );
    });
  });

  describe("sendTo", () => {
    it("sends a plain POST to an arbitrary URL", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.sendTo("http://localhost:3000/webhooks", {
        body: { event: "test" },
      });

      // First call is to the target URL (not the API)
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe("http://localhost:3000/webhooks");
      expect(opts.method).toBe("POST");
      expect(opts.headers["Content-Type"]).toBe("application/json");
      expect(JSON.parse(opts.body)).toEqual({ event: "test" });
    });

    it("sends with Standard Webhooks signing to an arbitrary URL", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const b64Secret = Buffer.from("test-secret").toString("base64");
      const client = createClient();
      await client.sendTo("http://localhost:3000/api/webhooks/polar", {
        provider: "standard-webhooks",
        secret: b64Secret,
        body: { type: "subscription.created", data: { id: "sub_123" } },
      });

      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe("http://localhost:3000/api/webhooks/polar");
      expect(opts.method).toBe("POST");
      expect(opts.headers["webhook-id"]).toBeTruthy();
      expect(opts.headers["webhook-timestamp"]).toBeTruthy();
      expect(opts.headers["webhook-signature"]).toMatch(/^v1,/);
      expect(opts.headers["content-type"]).toBe("application/json");
    });

    it("sends with Stripe signing to an arbitrary URL", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.sendTo("http://localhost:3000/webhooks/stripe", {
        provider: "stripe",
        secret: "whsec_test",
        timestamp: 1700000000,
      });

      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe("http://localhost:3000/webhooks/stripe");
      expect(opts.headers["stripe-signature"]).toMatch(/^t=1700000000,v1=/);
    });

    it("sends without body or signing", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.sendTo("http://localhost:3000/health", { method: "GET" });

      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe("http://localhost:3000/health");
      expect(opts.method).toBe("GET");
      expect(opts.body).toBeUndefined();
    });

    it("merges custom headers", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: () => Promise.resolve("ok"),
      });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.sendTo("http://localhost:3000/webhooks", {
        headers: { "x-custom": "value" },
        body: { test: true },
      });

      const [, opts] = fetchMock.mock.calls[0];
      expect(opts.headers["x-custom"]).toBe("value");
      expect(opts.headers["Content-Type"]).toBe("application/json");
    });

    it("rejects invalid URLs", async () => {
      const client = createClient();
      await expect(client.sendTo("not-a-url")).rejects.toThrow(/not a valid URL/);
    });

    it("rejects non-http protocols", async () => {
      const client = createClient();
      await expect(client.sendTo("ftp://example.com/file")).rejects.toThrow(/only http and https/);
    });

    it("throws when provider set without secret", async () => {
      const client = createClient();
      await expect(
        client.sendTo("http://localhost:3000/webhooks", {
          provider: "standard-webhooks",
        })
      ).rejects.toThrow(/non-empty secret/);
    });
  });

  describe("requests.list", () => {
    it("sends GET /api/endpoints/{slug}/requests with query params", async () => {
      const requests = [{ id: "r1", method: "POST", receivedAt: Date.now() }];
      const fetchMock = mockFetch({ body: requests });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const result = await client.requests.list("abc123", { limit: 10, since: 1000 });

      expect(result).toEqual(requests);
      const [url] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/endpoints/abc123/requests?limit=10&since=1000`);

      await client.requests.list("abc123", { limit: 10, bodies: false });
      expect(fetchMock.mock.calls[1][0]).toBe(
        `${BASE_URL}/api/endpoints/abc123/requests?limit=10&bodies=false`
      );
    });

    it("types a list by whether it has bodies", () => {
      const { list, listPaginated } = createClient().requests;
      const calls = (options: ListRequestsOptions, bodies: boolean) => [
        expectTypeOf(list("a")).resolves.toEqualTypeOf<Request[]>(),
        expectTypeOf(list("a", options)).resolves.toEqualTypeOf<Request[]>(),
        expectTypeOf(list("a", { bodies: true })).resolves.toEqualTypeOf<Request[]>(),
        expectTypeOf(list("a", { bodies: false })).resolves.toEqualTypeOf<RequestWithoutBody[]>(),
        expectTypeOf(list("a", { bodies })).resolves.toEqualTypeOf<
          (Request | RequestWithoutBody)[]
        >(),
        expectTypeOf(listPaginated("a", { bodies: false })).resolves.toEqualTypeOf<
          PaginatedResult<RequestWithoutBody>
        >(),
      ];
      expect(calls).toBeTypeOf("function");
    });

    it("sends GET without query params when none provided", async () => {
      const fetchMock = mockFetch({ body: [] });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.requests.list("abc123");

      const [url] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/endpoints/abc123/requests`);
    });
  });

  describe("usage", () => {
    it("sends GET /api/usage", async () => {
      const usage = {
        used: 42,
        limit: 50,
        remaining: 8,
        plan: "free" as const,
        periodEnd: 1710460800000,
        parsedPages: {
          used: 3,
          limit: 20,
          creditPages: 0,
          overage: { active: false, used: 0, max: 0 },
          resetsAt: null,
        },
        previewData: {
          bytes: 1024,
          limitBytes: 1073741824,
          over: false,
          resetsAt: "2026-12-01T00:00:00.000Z",
        },
        aiAssists: { used: 1, allowed: 5, nextAt: "2026-12-05T10:00:00.000Z" },
      };
      const fetchMock = mockFetch({ body: usage });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const result = await client.usage();

      expect(result).toEqual(usage);
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/usage`);
      expect(opts.method).toBe("GET");
    });
  });

  describe("requests.listPaginated", () => {
    it("sends GET /api/endpoints/{slug}/requests/paginated with cursor params", async () => {
      const page = {
        items: [{ id: "r1", method: "POST", receivedAt: Date.now() }],
        cursor: "cursor-1",
        hasMore: true,
      };
      const fetchMock = mockFetch({ body: page });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const result = await client.requests.listPaginated("abc123", {
        limit: 10,
        cursor: "cursor-0",
      });

      expect(result).toEqual(page);
      const [url] = fetchMock.mock.calls[0];
      expect(url).toBe(
        `${BASE_URL}/api/endpoints/abc123/requests/paginated?limit=10&cursor=cursor-0`
      );
    });
  });

  describe("requests.get", () => {
    it("sends GET /api/requests/{id}", async () => {
      const request = { id: "r1", method: "POST" };
      const fetchMock = mockFetch({ body: request });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const result = await client.requests.get("r1");

      expect(result).toEqual(request);
      const [url] = fetchMock.mock.calls[0];
      expect(url).toBe(`${BASE_URL}/api/requests/r1`);
    });
  });

  describe("requests.waitForAll", () => {
    it("collects multiple matching requests in chronological order", async () => {
      const req1 = { id: "r1", method: "POST", receivedAt: 1000 };
      const req2 = { id: "r2", method: "POST", receivedAt: 1001 };

      let callCount = 0;
      globalThis.fetch = vi.fn().mockImplementation(() => {
        callCount++;
        const body = callCount === 1 ? [] : [req2, req1];
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: () => Promise.resolve(body),
          text: () => Promise.resolve(JSON.stringify(body)),
        });
      });

      const result = await createClient().requests.waitForAll("abc123", {
        count: 2,
        timeout: 5000,
        pollInterval: 10,
        match: (request) => request.method === "POST",
      });

      expect(result.map((request) => request.id)).toEqual(["r1", "r2"]);
    });
  });

  describe("requests.search", () => {
    it("sends GET /api/search/requests with normalized filters", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-03-09T12:00:00.000Z"));

      const results = [
        {
          id: "abc:1741514400000:deadbeef",
          slug: "abc",
          method: "POST",
          path: "/hooks/stripe",
          headers: { "content-type": "application/json" },
          body: '{"type":"payment_intent.succeeded"}',
          queryParams: { test: "1" },
          contentType: "application/json",
          ip: "127.0.0.1",
          size: 42,
          receivedAt: 1741514400000,
        },
      ];
      const fetchMock = mockFetch({ body: results });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const result = await client.requests.search({
        slug: "abc",
        method: "POST",
        q: "payment_intent",
        from: "1h",
        to: "15m",
        limit: 25,
        offset: 5,
        order: "asc",
      });

      expect(result).toEqual(results);

      const [rawUrl, opts] = fetchMock.mock.calls[0];
      const url = new URL(rawUrl);
      expect(url.pathname).toBe("/api/search/requests");
      expect(url.searchParams.get("slug")).toBe("abc");
      expect(url.searchParams.get("method")).toBe("POST");
      expect(url.searchParams.get("q")).toBe("payment_intent");
      expect(url.searchParams.get("from")).toBe(String(Date.now() - 3600000));
      expect(url.searchParams.get("to")).toBe(String(Date.now() - 900000));
      expect(url.searchParams.get("limit")).toBe("25");
      expect(url.searchParams.get("offset")).toBe("5");
      expect(url.searchParams.get("order")).toBe("asc");
      expect(opts.method).toBe("GET");
    });

    it("rejects invalid slug filters", async () => {
      const client = createClient();
      await expect(client.requests.search({ slug: "../admin" })).rejects.toThrow("Invalid slug");
    });
  });

  describe("requests.count", () => {
    it("sends GET /api/search/requests/count and returns count", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-03-09T12:00:00.000Z"));

      const fetchMock = mockFetch({ body: { count: 7 } });
      globalThis.fetch = fetchMock;

      const client = createClient();
      const count = await client.requests.count({
        slug: "abc",
        q: "payment_intent",
        from: "7d",
        to: 1741521600000,
        limit: 99,
        offset: 10,
        order: "desc",
      });

      expect(count).toBe(7);

      const [rawUrl, opts] = fetchMock.mock.calls[0];
      const url = new URL(rawUrl);
      expect(url.pathname).toBe("/api/search/requests/count");
      expect(url.searchParams.get("slug")).toBe("abc");
      expect(url.searchParams.get("q")).toBe("payment_intent");
      expect(url.searchParams.get("from")).toBe(String(Date.now() - 604800000));
      expect(url.searchParams.get("to")).toBe("1741521600000");
      expect(url.searchParams.get("limit")).toBeNull();
      expect(url.searchParams.get("offset")).toBeNull();
      expect(url.searchParams.get("order")).toBeNull();
      expect(opts.method).toBe("GET");
    });
  });

  describe("requests.clear", () => {
    it("sends DELETE /api/endpoints/{slug}/requests with normalized before cutoff", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-03-09T12:00:00.000Z"));

      const fetchMock = mockFetch({ body: { deleted: 1, complete: true } });
      globalThis.fetch = fetchMock;

      const client = createClient();
      await client.requests.clear("abc123", { before: "1h" });

      const [rawUrl, opts] = fetchMock.mock.calls[0];
      const url = new URL(rawUrl);
      expect(url.pathname).toBe("/api/endpoints/abc123/requests");
      expect(url.searchParams.get("before")).toBe(String(Date.now() - 3600000));
      expect(opts.method).toBe("DELETE");
    });
  });

  describe("requests.export", () => {
    it("exports captured requests as cURL commands", async () => {
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: () =>
            Promise.resolve({
              id: "ep1",
              slug: "abc123",
              url: "https://go.test.webhooks.cc/w/abc123",
              createdAt: Date.now(),
            }),
          text: () =>
            Promise.resolve(
              '{"id":"ep1","slug":"abc123","url":"https://go.test.webhooks.cc/w/abc123","createdAt":0}'
            ),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: () =>
            Promise.resolve({
              items: [
                {
                  id: "r1",
                  endpointId: "ep1",
                  method: "POST",
                  path: "/webhook",
                  headers: {
                    host: "localhost",
                    "content-type": "application/json",
                    authorization: "Bearer secret",
                    "x-test": "yes",
                  },
                  body: '{"ok":true}',
                  queryParams: { foo: "bar" },
                  contentType: "application/json",
                  ip: "127.0.0.1",
                  size: 11,
                  receivedAt: 1000,
                },
              ],
              hasMore: false,
            }),
          text: () => Promise.resolve("[]"),
        });

      const result = await createClient().requests.export("abc123", { format: "curl" });

      expect(Array.isArray(result)).toBe(true);
      if (!Array.isArray(result)) {
        throw new Error("Expected cURL export");
      }
      expect(result).toHaveLength(1);
      expect(result[0]).toContain("curl -X POST");
      expect(result[0]).toContain('-H "content-type: application/json"');
      expect(result[0]).toContain('-H "x-test: yes"');
      expect(result[0]).not.toContain("authorization");
      expect(result[0]).toContain("https://go.test.webhooks.cc/w/abc123/webhook?foo=bar");
    });

    it("exports captured requests as HAR", async () => {
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: () =>
            Promise.resolve({
              id: "ep1",
              slug: "abc123",
              url: "https://go.test.webhooks.cc/w/abc123",
              createdAt: Date.now(),
            }),
          text: () =>
            Promise.resolve(
              '{"id":"ep1","slug":"abc123","url":"https://go.test.webhooks.cc/w/abc123","createdAt":0}'
            ),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: () =>
            Promise.resolve({
              items: [
                {
                  id: "r1",
                  endpointId: "ep1",
                  method: "POST",
                  path: "/hooks",
                  headers: { "content-type": "application/json" },
                  body: '{"ok":true}',
                  queryParams: {},
                  contentType: "application/json",
                  ip: "127.0.0.1",
                  size: 11,
                  receivedAt: 1000,
                },
              ],
              hasMore: false,
            }),
          text: () => Promise.resolve("[]"),
        });

      const result = await createClient().requests.export("abc123", { format: "har" });

      expect(Array.isArray(result)).toBe(false);
      if (Array.isArray(result)) {
        throw new Error("Expected HAR export");
      }
      expect(result.log.entries).toHaveLength(1);
      expect(result.log.creator.name).toBe("@webhooks-cc/sdk");
      expect(result.log.entries[0].request.url).toBe("https://go.test.webhooks.cc/w/abc123/hooks");
      expect(result.log.entries[0].request.postData?.text).toBe('{"ok":true}');
    });
  });

  describe("describe", () => {
    it("includes flow, export, waitForAll, and retained search operations", () => {
      const description = createClient().describe();

      // The build embeds the package.json version via the PKG_VERSION define;
      // assert it is a semver-shaped string rather than a hardcoded value so the
      // test does not need touching on every release.
      expect(description.version).toMatch(/^\d+\.\d+\.\d+(-dev)?$/);
      expect(description.registration).toBeDefined();
      expect(description.usage).toBeDefined();
      expect(description.flow).toBeDefined();
      expect(description.templates.listProviders).toBeDefined();
      expect(description.templates.get).toBeDefined();
      expect(Object.keys(description.templates)).toHaveLength(2);
      expect(description.requests.listPaginated).toBeDefined();
      expect(description.requests.waitForAll).toBeDefined();
      expect(description.requests.export).toBeDefined();
      expect(description.requests.search).toBeDefined();
      expect(description.requests.searchPage.params.cursor).toBe("string?");
      expect(description.requests.countPage.params.cursor).toBe("string?");
      expect(description.requests.count).toBeDefined();
      expect(description.requests.clear).toBeDefined();
      expect(description.requests.subscribe.params.reconnect).toBe("boolean?");
      expect(Object.keys(description.requests)).toHaveLength(16);
      expect(description.requests.redeliver.params).toEqual({ requestId: "string" });
      expect(description.requests.attachment.params).toEqual({
        requestId: "string",
        index: "number",
      });
      expect(Object.keys(description.alerts)).toEqual(["get", "update"]);
      expect(description.endpoints.redeliver).toBeDefined();
      expect(description.endpoints.favorite.params).toEqual({ slug: "string" });
      expect(description.endpoints.unfavorite.params).toEqual({ slug: "string" });
      expect(description.endpoints.previewLayouts.params.requestId).toContain("newest");
      expect(description.endpoints.update.params.layouts).toContain("Layout[]");
      expect(description.endpoints.list.params.team).toContain("team id or unique name");
      expect(Object.keys(description.teams)).toHaveLength(14);
      expect(description.teams.share.params).toEqual({ teamId: "string", slug: "string" });
      expect(Object.keys(description.emails)).toHaveLength(10);
      expect(Object.keys(description.forwarding)).toHaveLength(9);
      expect(Object.keys(description.destinations)).toHaveLength(10);
      expect(description.requests.list.params.kind).toBe('"http"|"email"?');
    });
  });

  describe("requests.subscribe", () => {
    it("reconnects from the last received timestamp and deduplicates replayed events", async () => {
      const request1 = {
        _id: "r1",
        endpointId: "ep1",
        method: "POST",
        path: "/hook",
        headers: { "content-type": "application/json" },
        body: '{"step":1}',
        queryParams: {},
        contentType: "application/json",
        ip: "127.0.0.1",
        size: 10,
        receivedAt: 1000,
      };
      const request2 = {
        ...request1,
        _id: "r2",
        body: '{"step":2}',
        receivedAt: 1001,
      };
      const onReconnect = vi.fn();
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          mockSSEStream(`event: request\ndata: ${JSON.stringify(request1)}\n\n`)
        )
        .mockResolvedValueOnce(
          mockSSEStream(
            `event: request\ndata: ${JSON.stringify(request1)}\n\n`,
            `event: request\ndata: ${JSON.stringify(request2)}\n\n`,
            "event: endpoint_deleted\ndata: {}\n\n"
          )
        );

      const iterator = createClient()
        .requests.subscribe("abc123", {
          reconnect: true,
          maxReconnectAttempts: 2,
          reconnectBackoffMs: 0,
          onReconnect,
        })
        [Symbol.asyncIterator]();

      const first = await iterator.next();
      const second = await iterator.next();
      const done = await iterator.next();

      expect(first.value?.id).toBe("r1");
      expect(second.value?.id).toBe("r2");
      expect(done.done).toBe(true);
      expect(onReconnect).toHaveBeenCalledWith(1);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      expect(globalThis.fetch).toHaveBeenNthCalledWith(
        2,
        `${BASE_URL}/api/stream/abc123?since=999`,
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: `Bearer ${API_KEY}`,
            "User-Agent": expect.stringMatching(/^webhooks-cc-sdk\//),
          }),
        })
      );
    });

    function requestFrame(id: string, receivedAt: number) {
      return `event: request\ndata: ${JSON.stringify({
        _id: id,
        endpointId: "ep1",
        method: "POST",
        path: "/hook",
        headers: { "content-type": "application/json" },
        body: `{"id":"${id}"}`,
        queryParams: {},
        contentType: "application/json",
        ip: "127.0.0.1",
        size: 10,
        receivedAt,
      })}\n\n`;
    }

    const CONNECTED_FRAME = 'event: connected\ndata: {"slug":"abc123","endpointId":"ep1"}\n\n';
    const TIMEOUT_FRAME = 'event: timeout\ndata: {"reason":"max_duration"}\n\n';
    const DELETED_FRAME = 'event: endpoint_deleted\ndata: {"slug":"abc123"}\n\n';
    const KEEPALIVE_FRAME = ": keepalive\n\n";

    /** An SSE response whose body stays open (like a live server) until cancelled. */
    function hangingSSEStream(...frames: string[]) {
      const encoder = new TextEncoder();
      let streamController!: ReadableStreamDefaultController<Uint8Array>;
      const state = { cancelled: false };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          for (const frame of frames) {
            controller.enqueue(encoder.encode(frame));
          }
        },
        cancel() {
          state.cancelled = true;
        },
      });
      return {
        response: {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "text/event-stream" }),
          body,
          text: () => Promise.resolve(""),
        },
        push: (frame: string) => streamController.enqueue(encoder.encode(frame)),
        state,
      };
    }

    it("follows the server's timeout rotation without consuming a reconnect attempt", async () => {
      const onReconnect = vi.fn();
      globalThis.fetch = vi
        .fn()
        // First connection: one request, then the server's 30-minute rotation
        .mockResolvedValueOnce(
          mockSSEStream(CONNECTED_FRAME, requestFrame("r1", 1000), TIMEOUT_FRAME)
        )
        // Second connection closes without any frame (unexpected close)
        .mockResolvedValueOnce(mockSSEStream())
        // Third connection delivers the next request and ends the stream
        .mockResolvedValueOnce(
          mockSSEStream(CONNECTED_FRAME, requestFrame("r2", 1001), DELETED_FRAME)
        );

      const iterator = createClient()
        .requests.subscribe("abc123", {
          reconnect: true,
          maxReconnectAttempts: 1,
          reconnectBackoffMs: 0,
          onReconnect,
        })
        [Symbol.asyncIterator]();

      const first = await iterator.next();
      const second = await iterator.next();
      const done = await iterator.next();

      expect(first.value?.id).toBe("r1");
      expect(second.value?.id).toBe("r2");
      expect(done.done).toBe(true);
      // With maxReconnectAttempts=1 the third connection only happens if the rotation
      // did not count as an attempt; onReconnect fires for the unexpected close only.
      expect(onReconnect).toHaveBeenCalledTimes(1);
      expect(onReconnect).toHaveBeenCalledWith(1);
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      expect(globalThis.fetch).toHaveBeenNthCalledWith(
        2,
        `${BASE_URL}/api/stream/abc123?since=999`,
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: `Bearer ${API_KEY}`,
            "User-Agent": expect.stringMatching(/^webhooks-cc-sdk\//),
          }),
        })
      );
      expect(globalThis.fetch).toHaveBeenNthCalledWith(
        3,
        `${BASE_URL}/api/stream/abc123?since=999`,
        expect.anything()
      );
    });

    it("resumes from the first connection's server time when it drops before any request", async () => {
      const serverDate = "Sat, 22 Aug 2026 10:00:00 GMT";
      const floor = Date.parse(serverDate);
      globalThis.fetch = vi
        .fn()
        // First connection: accepted (Date header present), then closes before
        // delivering anything.
        .mockResolvedValueOnce({
          ...mockSSEStream(CONNECTED_FRAME),
          headers: new Headers({ "content-type": "text/event-stream", date: serverDate }),
        })
        // Second connection replays from the floor and delivers the missed request
        .mockResolvedValueOnce(
          mockSSEStream(CONNECTED_FRAME, requestFrame("r1", floor + 500), DELETED_FRAME)
        );

      const iterator = createClient()
        .requests.subscribe("abc123", { reconnect: true, reconnectBackoffMs: 0 })
        [Symbol.asyncIterator]();

      const first = await iterator.next();
      const done = await iterator.next();

      expect(first.value?.id).toBe("r1");
      expect(done.done).toBe(true);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      // The very first connection sends no `since` (server default = its start time)
      expect(globalThis.fetch).toHaveBeenNthCalledWith(
        1,
        `${BASE_URL}/api/stream/abc123`,
        expect.anything()
      );
      // The reconnect resumes from the server's clock at the first connection
      expect(globalThis.fetch).toHaveBeenNthCalledWith(
        2,
        `${BASE_URL}/api/stream/abc123?since=${floor}`,
        expect.anything()
      );
    });

    it("routes back-to-back rapid rotations through backoff instead of a tight loop", async () => {
      const onReconnect = vi.fn();
      globalThis.fetch = vi
        .fn()
        // Two rotations within seconds of connecting, then a healthy connection
        .mockResolvedValueOnce(mockSSEStream(CONNECTED_FRAME, TIMEOUT_FRAME))
        .mockResolvedValueOnce(mockSSEStream(CONNECTED_FRAME, TIMEOUT_FRAME))
        .mockResolvedValueOnce(
          mockSSEStream(CONNECTED_FRAME, requestFrame("r1", 1000), DELETED_FRAME)
        );

      const iterator = createClient()
        .requests.subscribe("abc123", {
          reconnect: true,
          reconnectBackoffMs: 5,
          onReconnect,
        })
        [Symbol.asyncIterator]();

      const first = await iterator.next();
      const done = await iterator.next();

      expect(first.value?.id).toBe("r1");
      expect(done.done).toBe(true);
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      // First rapid rotation reconnects immediately; the second one is treated as
      // a failure and consumes a backoff attempt.
      expect(onReconnect).toHaveBeenCalledTimes(1);
      expect(onReconnect).toHaveBeenCalledWith(1);
    });

    it("keeps the resume cursor monotonic when requests arrive out of order", async () => {
      globalThis.fetch = vi
        .fn()
        // r2 arrives after r1 but carries an older receivedAt
        .mockResolvedValueOnce(
          mockSSEStream(
            CONNECTED_FRAME,
            requestFrame("r1", 2000),
            requestFrame("r2", 1500),
            TIMEOUT_FRAME
          )
        )
        .mockResolvedValueOnce(
          mockSSEStream(CONNECTED_FRAME, requestFrame("r3", 2001), DELETED_FRAME)
        );

      const iterator = createClient()
        .requests.subscribe("abc123", { reconnect: true, reconnectBackoffMs: 0 })
        [Symbol.asyncIterator]();

      expect((await iterator.next()).value?.id).toBe("r1");
      expect((await iterator.next()).value?.id).toBe("r2");
      expect((await iterator.next()).value?.id).toBe("r3");
      expect((await iterator.next()).done).toBe(true);
      // Resume from the newest timestamp seen (2000 - 1), not the last delivered (1500 - 1)
      expect(globalThis.fetch).toHaveBeenNthCalledWith(
        2,
        `${BASE_URL}/api/stream/abc123?since=1999`,
        expect.anything()
      );
    });

    it("stops at maxReconnectAttempts when every replacement stream is connected-then-closed", async () => {
      const onReconnect = vi.fn();
      // The server accepts every connection (sends `connected`) and then closes
      // without delivering anything: that must not reset the attempt counter.
      globalThis.fetch = vi
        .fn()
        .mockImplementation(() => Promise.resolve(mockSSEStream(CONNECTED_FRAME)));

      const iterator = createClient()
        .requests.subscribe("abc123", {
          reconnect: true,
          maxReconnectAttempts: 2,
          reconnectBackoffMs: 0,
          onReconnect,
        })
        [Symbol.asyncIterator]();

      const done = await iterator.next();

      expect(done.done).toBe(true);
      // Initial connection + exactly two recovery attempts
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      expect(onReconnect).toHaveBeenCalledTimes(2);
      expect(onReconnect).toHaveBeenNthCalledWith(1, 1);
      expect(onReconnect).toHaveBeenNthCalledWith(2, 2);
    });

    it("resets the attempt counter on a keepalive, not on connected", async () => {
      const onReconnect = vi.fn();
      globalThis.fetch = vi
        .fn()
        // closes right after connected: attempt 1
        .mockResolvedValueOnce(mockSSEStream(CONNECTED_FRAME))
        // proves itself alive with a keepalive, then closes: the keepalive reset
        // the counter, so this close is attempt 1 again rather than attempt 2
        .mockResolvedValueOnce(mockSSEStream(CONNECTED_FRAME, KEEPALIVE_FRAME))
        .mockResolvedValueOnce(
          mockSSEStream(CONNECTED_FRAME, requestFrame("r1", 1000), DELETED_FRAME)
        );

      const iterator = createClient()
        .requests.subscribe("abc123", {
          reconnect: true,
          maxReconnectAttempts: 1,
          reconnectBackoffMs: 0,
          onReconnect,
        })
        [Symbol.asyncIterator]();

      expect((await iterator.next()).value?.id).toBe("r1");
      expect((await iterator.next()).done).toBe(true);
      // With maxReconnectAttempts=1 the third connection only happens because the
      // keepalive on the second connection reset the counter; `connected` alone
      // (first connection) did not.
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      expect(onReconnect.mock.calls.map(([attempt]) => attempt)).toEqual([1, 1]);
    });

    it("bounds the reconnect dedup window (RecentIdSet evicts FIFO)", () => {
      const recent = new RecentIdSet(3);
      recent.add("a");
      recent.add("b");
      recent.add("c");
      expect(recent.has("a")).toBe(true);
      recent.add("d"); // evicts "a"
      expect(recent.has("a")).toBe(false);
      expect(recent.has("b")).toBe(true);
      expect(recent.has("d")).toBe(true);
      recent.add("b"); // already present: no eviction, no duplicate slot
      expect(recent.size).toBe(3);
      recent.add("e"); // evicts "b" (oldest slot), not "c"
      expect(recent.has("b")).toBe(false);
      expect(recent.has("c")).toBe(true);
      expect(recent.size).toBe(3);
    });

    it("completes on the server's timeout event when reconnect is disabled", async () => {
      globalThis.fetch = vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(mockSSEStream(CONNECTED_FRAME, requestFrame("r1", 1000), TIMEOUT_FRAME))
        );

      const iterator = createClient().requests.subscribe("abc123")[Symbol.asyncIterator]();

      expect((await iterator.next()).value?.id).toBe("r1");
      expect((await iterator.next()).done).toBe(true);
      expect((await iterator.next()).done).toBe(true);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it("treats endpoint_deleted as terminal even with reconnect enabled", async () => {
      const onReconnect = vi.fn();
      globalThis.fetch = vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(mockSSEStream(requestFrame("r1", 1000), DELETED_FRAME))
        );

      const iterator = createClient()
        .requests.subscribe("abc123", { reconnect: true, reconnectBackoffMs: 0, onReconnect })
        [Symbol.asyncIterator]();

      expect((await iterator.next()).value?.id).toBe("r1");
      expect((await iterator.next()).done).toBe(true);
      expect(onReconnect).not.toHaveBeenCalled();
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it("drops an idle connection and reconnects when reconnect is enabled", async () => {
      vi.useFakeTimers();
      const onReconnect = vi.fn();
      const hanging = hangingSSEStream(CONNECTED_FRAME);
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(hanging.response)
        .mockResolvedValueOnce(mockSSEStream(CONNECTED_FRAME, requestFrame("r1", 1000)));

      const iterator = createClient()
        .requests.subscribe("abc123", {
          reconnect: true,
          reconnectBackoffMs: 100,
          idleTimeout: "5s",
          onReconnect,
        })
        [Symbol.asyncIterator]();

      const pending = iterator.next();
      await vi.advanceTimersByTimeAsync(4999);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(hanging.state.cancelled).toBe(false);
      expect(onReconnect).not.toHaveBeenCalled();

      // Idle watchdog trips: the dead connection is dropped and a backoff starts
      await vi.advanceTimersByTimeAsync(1);
      expect(hanging.state.cancelled).toBe(true);
      expect(onReconnect).toHaveBeenCalledTimes(1);
      expect(onReconnect).toHaveBeenCalledWith(1);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      // Backoff elapses: reconnect and receive from the new connection
      await vi.advanceTimersByTimeAsync(200);
      const first = await pending;

      expect(first.value?.id).toBe("r1");
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      await iterator.return?.();
    });

    it("throws TimeoutError when the stream goes idle and reconnect is disabled", async () => {
      vi.useFakeTimers();
      const hanging = hangingSSEStream(CONNECTED_FRAME);
      globalThis.fetch = vi.fn().mockResolvedValueOnce(hanging.response);

      const iterator = createClient()
        .requests.subscribe("abc123", { idleTimeout: 5000 })
        [Symbol.asyncIterator]();

      const pending = iterator.next();
      let settled = false;
      const assertion = expect(pending).rejects.toBeInstanceOf(TimeoutError);
      pending.then(
        () => (settled = true),
        () => (settled = true)
      );

      // A keepalive comment resets the watchdog
      await vi.advanceTimersByTimeAsync(4000);
      hanging.push(KEEPALIVE_FRAME);
      await vi.advanceTimersByTimeAsync(4999);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await assertion;
      expect(settled).toBe(true);
      expect(hanging.state.cancelled).toBe(true);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      // The subscription is finished: no reconnect, no further fetch
      expect((await iterator.next()).done).toBe(true);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it("releases the connection when the consumer breaks out of the loop", async () => {
      const hanging = hangingSSEStream(CONNECTED_FRAME, requestFrame("r1", 1000));
      globalThis.fetch = vi.fn().mockResolvedValueOnce(hanging.response);

      const seen: string[] = [];
      for await (const request of createClient().requests.subscribe("abc123", {
        reconnect: true,
      })) {
        seen.push(request.id);
        break;
      }

      expect(seen).toEqual(["r1"]);
      expect(hanging.state.cancelled).toBe(true);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("requests.waitFor", () => {
    it("returns first matching request", async () => {
      const req1 = { id: "r1", method: "GET", receivedAt: 1000 };
      const req2 = { id: "r2", method: "POST", receivedAt: 2000 };

      let callCount = 0;
      globalThis.fetch = vi.fn().mockImplementation(() => {
        callCount++;
        const body = callCount === 1 ? [] : [req1, req2];
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: () => Promise.resolve(body),
          text: () => Promise.resolve(JSON.stringify(body)),
        });
      });

      const client = createClient();
      const result = await client.requests.waitFor("abc123", {
        timeout: 5000,
        pollInterval: 10,
        match: (r) => r.method === "POST",
      });

      expect(result.id).toBe("r2");
    });

    it("returns first request when no match filter", async () => {
      const req = { id: "r1", method: "POST", receivedAt: Date.now() };

      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => Promise.resolve([req]),
        text: () => Promise.resolve(JSON.stringify([req])),
      });

      const client = createClient();
      const result = await client.requests.waitFor("abc123", {
        timeout: 5000,
        pollInterval: 10,
      });

      expect(result.id).toBe("r1");
    });

    it("throws on timeout", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => Promise.resolve([]),
        text: () => Promise.resolve("[]"),
      });

      const client = createClient();
      await expect(
        client.requests.waitFor("abc123", { timeout: 50, pollInterval: 10 })
      ).rejects.toThrow(/timed out/i);
    });

    it("throws on 401 instead of retrying", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => Promise.resolve({ error: "unauthorized" }),
        text: () => Promise.resolve('{"error":"unauthorized"}'),
      });

      const client = createClient();
      await expect(
        client.requests.waitFor("abc123", { timeout: 5000, pollInterval: 10 })
      ).rejects.toBeInstanceOf(UnauthorizedError);
    });

    it("throws on 404 instead of retrying", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => Promise.resolve({ error: "not_found" }),
        text: () => Promise.resolve('{"error":"not_found"}'),
      });

      const client = createClient();
      await expect(
        client.requests.waitFor("abc123", { timeout: 5000, pollInterval: 10 })
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it("continues polling on 5xx errors", async () => {
      const req = { id: "r1", method: "POST", receivedAt: Date.now() };
      let callCount = 0;

      globalThis.fetch = vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve({
            ok: false,
            status: 500,
            headers: new Headers({ "content-type": "application/json" }),
            json: () => Promise.resolve({ error: "internal" }),
            text: () => Promise.resolve('{"error":"internal"}'),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: () => Promise.resolve([req]),
          text: () => Promise.resolve(JSON.stringify([req])),
        });
      });

      const client = createClient();
      const result = await client.requests.waitFor("abc123", {
        timeout: 5000,
        pollInterval: 10,
      });

      expect(result.id).toBe("r1");
      expect(callCount).toBeGreaterThanOrEqual(2);
    });

    it("says so when a wait ends while its checks were failing", async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
      await expect(
        createClient().requests.waitFor("abc123", { timeout: 30, pollInterval: 10 })
      ).rejects.toThrow(/none arrived\)\. The last check failed.*: fetch failed$/);
    });

    // A stand-in for the requests route: newest first, filtered by `since`.
    function serveRequests(requests: () => { id: string; method: string; receivedAt: number }[]) {
      const sinces: number[] = [];
      globalThis.fetch = vi.fn().mockImplementation((url: string) => {
        const since = Number(new URL(url).searchParams.get("since"));
        sinces.push(since);
        const body = requests()
          .filter((request) => request.receivedAt > since)
          .sort((a, b) => b.receivedAt - a.receivedAt);
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: () => Promise.resolve(body),
          text: () => Promise.resolve(JSON.stringify(body)),
        });
      });
      return sinces;
    }

    it("finds a request when the local clock runs ahead of the server's", async () => {
      // The server's clock is a minute behind: what arrives after the first
      // poll still carries a receivedAt before the local time of that poll.
      const serverNow = () => Date.now() - 60_000;
      const arrived: { id: string; method: string; receivedAt: number }[] = [];
      let polls = 0;
      serveRequests(() => {
        polls++;
        if (polls === 2) arrived.push({ id: "r1", method: "POST", receivedAt: serverNow() });
        return arrived;
      });

      const result = await createClient().requests.waitFor("abc123", {
        timeout: 2000,
        pollInterval: 10,
      });

      expect(result.id).toBe("r1");
    });

    it("keeps polling after a poll times out", async () => {
      const req = { id: "r1", method: "POST", receivedAt: Date.now() };
      let calls = 0;
      globalThis.fetch = vi
        .fn()
        .mockImplementation((_url: string, init: { signal: AbortSignal }) => {
          calls++;
          if (calls === 1) {
            return new Promise((_resolve, reject) => {
              init.signal.addEventListener("abort", () =>
                reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
              );
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            json: () => Promise.resolve([req]),
            text: () => Promise.resolve(JSON.stringify([req])),
          });
        });

      const result = await createClient({ timeout: 20 }).requests.waitFor("abc123", {
        timeout: 2000,
        pollInterval: 10,
      });

      expect(result.id).toBe("r1");
      expect(calls).toBe(2);
    });

    describe("against a server that holds calls", () => {
      interface Held {
        body?: unknown[];
        cursor?: string;
        afterMs?: number;
        fail?: "network" | 401 | 404 | 503;
      }

      /** Serves the answers in turn, then empty holds, and records each call's query and time. */
      function serveHeld(answers: Held[]) {
        const calls: { query: URLSearchParams; at: number }[] = [];
        globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
          const query = new URL(url).searchParams;
          calls.push({ query, at: Date.now() });
          const answer = answers.shift() ?? {
            cursor: query.get("cursor") ?? "c0",
            afterMs: Number(query.get("wait")) * 1000,
          };
          if (answer.afterMs) await new Promise((r) => setTimeout(r, answer.afterMs));
          if (answer.fail === "network") throw new TypeError("fetch failed");
          return new Response(JSON.stringify(answer.body ?? []), {
            status: answer.fail ?? 200,
            headers: {
              "content-type": "application/json",
              ...(answer.cursor ? { "X-Wait-Cursor": answer.cursor } : {}),
            },
          });
        });
        return calls;
      }
      const captured = (id: string, method = "POST") => ({ id, method, receivedAt: Date.now() });

      it("asks to be held, hands the cursor back and asks again at once", async () => {
        const calls = serveHeld([
          { body: [captured("r1", "GET")], cursor: "c1" },
          { cursor: "c2", afterMs: 40, body: [captured("r2")] },
        ]);
        const started = Date.now();
        const result = await createClient().requests.waitFor("abc123", {
          timeout: 60_000,
          pollInterval: 5_000,
          match: (request) => request.method === "POST",
        });
        expect(result.id).toBe("r2");
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(calls.map((call) => call.query.get("cursor"))).toEqual([null, "c1"]);
        expect(calls[0].query.get("wait")).toBe("20");
      });

      it("keeps the hold inside the client's request timeout and the wait's own", async () => {
        const calls = serveHeld([{ body: [captured("r1")], cursor: "c1" }]);
        await createClient({ timeout: 5_000 }).requests.waitFor("abc123", { timeout: 60_000 });
        expect(calls[0].query.get("wait")).toBe("2.5");

        const short = serveHeld([]);
        const started = Date.now();
        await expect(
          createClient().requests.waitFor("abc123", { timeout: 150, pollInterval: 10 })
        ).rejects.toBeInstanceOf(TimeoutError);
        expect(Date.now() - started).toBeLessThan(400);
        expect(Number(short[0].query.get("wait"))).toBeLessThanOrEqual(0.15);
        expect(short.length).toBeLessThanOrEqual(3);
      });

      it("paces itself by the poll interval when a call was not held", async () => {
        // At its cap, or stopping: an empty answer, at once.
        const calls = serveHeld([{ cursor: "c1" }, { cursor: "c1" }, { cursor: "c1" }]);
        await expect(
          createClient().requests.waitFor("abc123", { timeout: 250, pollInterval: 60 })
        ).rejects.toBeInstanceOf(TimeoutError);
        for (let i = 1; i < 4; i++) {
          expect(calls[i].at - calls[i - 1].at).toBeGreaterThanOrEqual(55);
        }
      });

      it("polls for the rest of the wait after a held call failed, and takes no request twice", async () => {
        const repeated = captured("r1");
        const calls = serveHeld([
          { body: [repeated], cursor: "c1" },
          { fail: "network" },
          { fail: 503 },
          { body: [repeated, captured("r2")], cursor: "c2" },
        ]);
        const result = await createClient().requests.waitForAll("abc123", {
          count: 2,
          timeout: 5_000,
          pollInterval: 10,
        });
        expect(result.map((request) => request.id)).toEqual(["r1", "r2"]);
        expect(calls.map((call) => call.query.get("cursor"))).toEqual([null, "c1", null, null]);
        expect(calls.map((call) => call.query.has("wait"))).toEqual([true, true, false, false]);
      });

      it("goes back to polling when the server stops holding calls", async () => {
        const calls = serveHeld([{ body: [captured("r1", "GET")], cursor: "c1" }, {}, {}, {}]);
        await expect(
          createClient().requests.waitFor("abc123", {
            timeout: 120,
            pollInterval: 30,
            match: (request) => request.method === "POST",
          })
        ).rejects.toBeInstanceOf(TimeoutError);
        expect(calls.slice(1, 4).map((call) => call.query.get("cursor"))).toEqual([
          "c1",
          null,
          null,
        ]);
        expect(calls[2].at - calls[1].at).toBeGreaterThanOrEqual(25);
      });

      it("gives a stalled call the room its answer needs, and one repeated with a new token what the wait has left", async () => {
        for (const [renews, timeout, expectedCalls] of [
          [false, 1_000, 1],
          [true, 4_000, 2],
        ] as const) {
          let calls = 0;
          globalThis.fetch = vi.fn((_url: string, init: { signal: AbortSignal }) => {
            if (++calls === 1 && renews) {
              return Promise.resolve(new Response('{"error":"Invalid token"}', { status: 401 }));
            }
            return new Promise((_resolve, reject) => {
              init.signal.addEventListener("abort", () =>
                reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
              );
            });
          }) as never;
          const client = createClient({
            timeout,
            ...(renews ? { apiKey: undefined, getAccessToken: async () => "whcc_a" } : {}),
          });
          const started = Date.now();
          const error = await client.requests
            .waitFor("abc123", { timeout: 100 })
            .then(() => new Error("no timeout"))
            .catch((caught: Error) => caught);
          expect(error).toBeInstanceOf(TimeoutError);
          // One the end of the wait cut short is no failed check.
          expect(error.message.includes("The last check failed")).toBe(!renews);
          // Held for 100 ms, and then 500 ms of room.
          expect(Date.now() - started).toBeLessThan(850);
          expect(calls).toBe(expectedCalls);
        }
      });

      it("says why the last check failed, also a held one, until one succeeds", async () => {
        for (const helper of [false, true]) {
          for (const [answers, reason] of [
            [
              [{ cursor: "c1" }, { fail: 503, afterMs: 130 }],
              /none arrived\)\. The last check failed.*: \[\]$/,
            ],
            [[{ fail: "network", afterMs: 130 }], /The last check failed.*: fetch failed$/],
            [[{ fail: 503 }], /none arrived\)$/],
            [[], /none arrived\)$/],
          ] as [Held[], RegExp][]) {
            serveHeld(answers);
            const client = createClient();
            const options = { timeout: 120, pollInterval: 10 };
            if (helper) {
              const endpoint = { id: "e1", slug: "abc123", createdAt: Date.now() };
              vi.spyOn(client.endpoints, "create").mockResolvedValue(endpoint);
              vi.spyOn(client.endpoints, "delete").mockResolvedValue(undefined);
            }
            await expect(
              helper
                ? captureDuring(client, async () => {}, options)
                : client.requests.waitFor("abc123", options)
            ).rejects.toThrow(reason);
          }
        }
      });

      it("names the failure before a call that only the end of the wait cut short", async () => {
        const aborted = (signal: AbortSignal) =>
          new Promise<never>((_resolve, reject) => {
            const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            if (signal.aborted) abort();
            signal.addEventListener("abort", abort);
          });
        const retry = { maxAttempts: 2, backoffMs: 5 };
        // What the calls answer in turn, the last one again and again. A token
        // that is renewed after a 401 comes at once, or never.
        type Answer = 200 | 401 | 503 | "stall";
        const cases: [Answer[], { retry?: typeof retry; slowToken?: true }, 503 | undefined][] = [
          [[503, "stall"], { retry }, 503],
          [[401, "stall"], {}, undefined],
          [[401, 200], { slowToken: true }, undefined],
          [[503, 401, 200], { retry, slowToken: true }, 503],
          [[200, 401, "stall"], {}, undefined],
        ];
        for (const helper of [false, true]) {
          for (const [answers, { retry, slowToken }, status] of cases) {
            const left = [...answers];
            globalThis.fetch = vi.fn((_url: string, { signal }: { signal: AbortSignal }) => {
              const answer = left.length > 1 ? left.shift()! : left[0];
              if (answer === "stall") return aborted(signal);
              const body = answer === 200 ? "[]" : '{"error":"busy"}';
              return Promise.resolve(
                new Response(body, {
                  status: answer,
                  headers: { "content-type": "application/json" },
                })
              );
            }) as never;
            const client = createClient({
              apiKey: undefined,
              getAccessToken: ({ forceRefresh }: { forceRefresh?: boolean } = {}) =>
                forceRefresh && slowToken ? new Promise(() => {}) : Promise.resolve("whcc_a"),
              longPoll: false,
              retry,
            });
            const endpoint = { id: "e1", slug: "abc123", createdAt: Date.now() };
            vi.spyOn(client.endpoints, "create").mockResolvedValue(endpoint);
            vi.spyOn(client.endpoints, "delete").mockResolvedValue(undefined);
            const options = { timeout: 120, pollInterval: 10 };
            const error: TimeoutError = await (
              helper
                ? captureDuring(client, async () => {}, options)
                : client.requests.waitFor("abc123", options)
            ).then(
              () => expect.unreachable(),
              (caught) => caught
            );
            const name = `${helper ? "capture" : "wait"}: ${answers.join(", ")}`;
            expect(error, name).toBeInstanceOf(TimeoutError);
            expect((error.cause as WebhooksCCError | undefined)?.statusCode, name).toBe(status);
            if (status) expect(error.message, name).toMatch(/The last check failed.*busy/);
            else expect(error.message, name).toMatch(/none arrived\)$/);
          }
        }
      });

      it("keeps the last check's failure when the next one is cut short", async () => {
        let calls = 0;
        globalThis.fetch = vi.fn(async () => {
          const status = ++calls === 1 ? 503 : 401;
          return new Response('{"error":"busy"}', { status });
        }) as never;
        const client = createClient({
          apiKey: undefined,
          getAccessToken: ({ forceRefresh }: { forceRefresh?: boolean } = {}) =>
            forceRefresh ? new Promise(() => {}) : Promise.resolve("whcc_a"),
          longPoll: false,
        });
        await expect(
          client.requests.waitFor("abc123", { timeout: 80, pollInterval: 10 })
        ).rejects.toMatchObject({ name: "TimeoutError", cause: { statusCode: 503 } });
        expect(calls).toBe(2);
      });

      it("leaves the query out of the path of a refused or failed check", async () => {
        const cursor = "c".repeat(4_000);
        for (const status of [401, 404, 503] as const) {
          const calls = serveHeld([
            { body: [captured("r1", "GET")], cursor },
            ...Array.from({ length: 40 }, () => ({ fail: status })),
          ]);
          const error = await createClient()
            .requests.waitFor("abc123", { timeout: 60, pollInterval: 10, match: () => false })
            .then(
              () => expect.unreachable(),
              (caught) => caught
            );
          expect(calls[1].query.get("cursor"), String(status)).toBe(cursor);
          const failed = status === 503 ? error.cause : error;
          expect(failed, String(status)).toMatchObject({
            statusCode: status,
            path: "/endpoints/abc123/requests",
          });
          expect(JSON.stringify(failed), String(status)).not.toContain("ccc");
        }
      });

      it("leaves the query of an address out of the reason", async () => {
        serveHeld([]);
        globalThis.fetch = vi.fn(async (url: string) => {
          throw new TypeError(`error sending request for url (${url})`);
        }) as never;
        const error: Error = await createClient()
          .requests.waitFor("abc123", { timeout: 30, pollInterval: 10 })
          .then(
            () => expect.unreachable(),
            (caught) => caught
          );
        expect(error.message).toMatch(/for url \(https:\/\/[^?]+\/endpoints\/abc123\/requests\)$/);
      });

      it("holds with longPoll: true, whatever the variable says", async () => {
        vi.stubEnv("WHK_LONG_POLL", "0");
        try {
          const calls = serveHeld([{ body: [captured("r1")] }]);
          await createClient({ longPoll: true }).requests.waitFor("abc123");
          expect(calls[0].query.has("wait")).toBe(true);
        } finally {
          vi.unstubAllEnvs();
        }
      });

      it("waits for emails the same way", async () => {
        const calls = serveHeld([{ cursor: "c1", afterMs: 20 }]);
        await expect(
          createClient().emails.waitFor("abc123", { timeout: 100, pollInterval: 10 })
        ).rejects.toBeInstanceOf(TimeoutError);
        expect(calls[0].query.get("kind")).toBe("email");
        expect(Number(calls[0].query.get("wait"))).toBeGreaterThan(0);
      });
    });

    it("needs no environment: reading it may throw, or there may be no process", async () => {
      const real = globalThis.process;
      const denied = new Proxy(
        {},
        {
          get() {
            throw new Error('Requires env access to "WHK_LONG_POLL"');
          },
        }
      );
      serveRequests(() => [{ id: "r1", method: "POST", receivedAt: Date.now() }]);
      try {
        for (const process of [{ ...real, env: denied }, {}, undefined]) {
          vi.stubGlobal("process", process);
          const client = createClient();
          expect(await client.requests.list("abc123")).toHaveLength(1);
          expect((await client.requests.waitFor("abc123")).id).toBe("r1");
        }
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it.each([
      ["WHK_LONG_POLL=0", "0", {}],
      ["longPoll: false", "", { longPoll: false }],
      ["longPoll: false, whatever the variable says", "1", { longPoll: false }],
    ])("polls with %s", async (_, setting, options) => {
      vi.stubEnv("WHK_LONG_POLL", setting);
      let polls = 0;
      serveRequests(() =>
        ++polls < 3 ? [] : [{ id: "r1", method: "POST", receivedAt: Date.now() }]
      );
      try {
        await createClient(options).requests.waitFor("abc123", { pollInterval: 10 });
      } finally {
        vi.unstubAllEnvs();
      }
      expect(polls).toBe(3);
      for (const [url] of vi.mocked(globalThis.fetch).mock.calls) {
        expect(new URL(String(url)).searchParams.has("wait")).toBe(false);
      }
    });

    it("sees what a replaced requests.list() answers, which gets the options alone", async () => {
      const client = createClient();
      const request = {
        id: "r1",
        method: "EMAIL",
        path: "abc123@mailhooks.cc",
        kind: "email",
        email: { to: [] },
        receivedAt: 1,
      } as never;
      const list = vi.spyOn(client.requests, "list");
      list.mockResolvedValueOnce([]).mockResolvedValue([request]);
      const options = { pollInterval: 10, since: 5 };
      await expect(client.requests.waitFor("abc123", options)).resolves.toBe(request);
      expect(list).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenLastCalledWith("abc123", { since: 5, limit: 100 });
      await client.emails.waitFor("abc123", options);
      expect(list).toHaveBeenLastCalledWith("abc123", { since: 5, limit: 100, kind: "email" });
    });

    it("gives a matcher a request again only when it changed", async () => {
      const verdicts: unknown[] = [];
      let polls = 0;
      serveRequests(() => {
        const late = ++polls < 5 ? {} : { signatureVerified: true };
        return [{ id: "r1", method: "POST", receivedAt: 1, ...late }];
      });
      await createClient().requests.waitFor("abc123", {
        pollInterval: 10,
        since: 0,
        match: (request) => {
          verdicts.push(request.signatureVerified);
          return request.signatureVerified === true;
        },
      });
      expect(verdicts).toEqual([undefined, true]);
    });

    it("polls from 30 seconds before the newest request seen", async () => {
      const receivedAt = Date.now() - 10_000;
      const sinces = serveRequests(() => [{ id: "r1", method: "GET", receivedAt }]);

      await expect(
        createClient().requests.waitFor("abc123", {
          timeout: 100,
          pollInterval: 10,
          match: (request) => request.method === "POST",
        })
      ).rejects.toBeInstanceOf(TimeoutError);

      expect(sinces.length).toBeGreaterThan(1);
      expect(sinces.slice(1).every((since) => since === receivedAt - 30_000)).toBe(true);
    });
  });

  describe("error handling", () => {
    it("throws WebhooksCCError with status code on non-ok response", async () => {
      const fetchMock = mockFetch({ status: 400, body: { error: "bad request" } });
      globalThis.fetch = fetchMock;

      const client = createClient();
      try {
        await client.endpoints.list();
        expect.fail("Should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(WebhooksCCError);
        expect((error as WebhooksCCError).statusCode).toBe(400);
      }
    });

    it("truncates long error messages", async () => {
      const longError = "x".repeat(500);
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => Promise.resolve({ error: longError }),
        text: () => Promise.resolve(longError),
      });

      const client = createClient();
      try {
        await client.endpoints.list();
        expect.fail("Should have thrown");
      } catch (error) {
        expect((error as WebhooksCCError).message.length).toBeLessThan(300);
      }
    });

    /** The error a call fails with when the API answers `status` with `text`. */
    async function failWith(status: number, text: string): Promise<WebhooksCCError> {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => Promise.resolve(JSON.parse(text)),
        text: () => Promise.resolve(text),
      });
      try {
        await createClient().endpoints.get("acme");
      } catch (error) {
        expect(error).toBeInstanceOf(WebhooksCCError);
        return error as WebhooksCCError;
      }
      throw new Error("Should have thrown");
    }

    it("takes the error of a JSON body as plain text", async () => {
      const error = await failWith(404, '{"error":"Endpoint not found"}');
      expect(error).toBeInstanceOf(NotFoundError);
      expect(error.apiMessage).toBe("Endpoint not found");
      expect(error.message).toBe(
        "Endpoint not found: Use client.endpoints.list() to see available endpoints."
      );
      expect(error.path).toBe("/endpoints/acme");
      expect(error.code).toBeUndefined();
    });

    // What the API said, in every case, is in conformance/errors.json
    // (conformance.test.ts); this pins the hint a bare code gets.
    it("says the status in words when the body names only a code", async () => {
      const error = await failWith(404, '{"error":"not_found"}');
      expect(error).toBeInstanceOf(NotFoundError);
      expect(error.apiMessage).toBe("Not found");
      expect(error.message).toBe(
        "Not found: Use client.endpoints.list() to see available endpoints."
      );
      expect(error.code).toBe("not_found");
    });

    it("names the stream's path on a refused stream", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response('{"error":"Endpoint not found"}', {
          status: 404,
          headers: { "content-type": "application/json" },
        })
      );
      const iterator = createClient().requests.subscribe("acme")[Symbol.asyncIterator]();
      const error = (await iterator.next().catch((caught: unknown) => caught)) as WebhooksCCError;
      expect(error).toBeInstanceOf(NotFoundError);
      expect(error.path).toBe("/stream/acme");
      expect(error.apiMessage).toBe("Endpoint not found");
    });
  });

  describe("retry", () => {
    it("retries configured transient responses with exponential backoff", async () => {
      vi.useFakeTimers();

      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 500,
          headers: new Headers({ "content-type": "application/json" }),
          json: () => Promise.resolve({ error: "internal" }),
          text: () => Promise.resolve('{"error":"internal"}'),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: () => Promise.resolve({ owned: [], shared: [] }),
          text: () => Promise.resolve('{"owned":[],"shared":[]}'),
        });

      const promise = createClient({
        retry: { maxAttempts: 2, backoffMs: 25, retryOn: [500] },
      }).endpoints.list();

      await vi.runAllTimersAsync();

      await expect(promise).resolves.toEqual([]);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it("honors Retry-After when retrying 429 responses", async () => {
      vi.useFakeTimers();

      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: new Headers({
            "content-type": "application/json",
            "retry-after": "2",
          }),
          json: () => Promise.resolve({ error: "rate_limited" }),
          text: () => Promise.resolve('{"error":"rate_limited"}'),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: () =>
            Promise.resolve({
              used: 1,
              limit: 50,
              remaining: 49,
              plan: "free",
              periodEnd: null,
            }),
          text: () =>
            Promise.resolve('{"used":1,"limit":50,"remaining":49,"plan":"free","periodEnd":null}'),
        });

      const promise = createClient({
        retry: { maxAttempts: 2, backoffMs: 10, retryOn: [429] },
      }).usage();

      await Promise.resolve();
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1999);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      await expect(promise).resolves.toMatchObject({ remaining: 49 });
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    function status(code: number) {
      return {
        ok: false,
        status: code,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => Promise.resolve({ error: "failed" }),
        text: () => Promise.resolve('{"error":"failed"}'),
      };
    }

    const created = {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: () => Promise.resolve({ id: "ep1", slug: "abc123", createdAt: 0 }),
      text: () => Promise.resolve('{"id":"ep1","slug":"abc123","createdAt":0}'),
    };

    it("does not repeat a POST after a 5xx, a network error or a timeout", async () => {
      const retry = { maxAttempts: 3, backoffMs: 0 };

      globalThis.fetch = vi.fn().mockResolvedValue(status(503));
      await expect(createClient({ retry }).endpoints.create()).rejects.toBeInstanceOf(
        WebhooksCCError
      );
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      globalThis.fetch = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
      await expect(createClient({ retry }).endpoints.create()).rejects.toThrow("fetch failed");
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      globalThis.fetch = vi.fn().mockImplementation(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () =>
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
            );
          })
      );
      await expect(createClient({ retry, timeout: 10 }).endpoints.create()).rejects.toBeInstanceOf(
        TimeoutError
      );
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it("repeats a POST after a 429", async () => {
      globalThis.fetch = vi.fn().mockResolvedValueOnce(status(429)).mockResolvedValueOnce(created);

      await expect(
        createClient({ retry: { maxAttempts: 2, backoffMs: 0 } }).endpoints.create()
      ).resolves.toMatchObject({ slug: "abc123" });
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it("repeats a GET or a DELETE after a network error", async () => {
      globalThis.fetch = vi
        .fn()
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValueOnce(created);
      await expect(
        createClient({ retry: { maxAttempts: 2, backoffMs: 0 } }).endpoints.get("abc123")
      ).resolves.toMatchObject({ slug: "abc123" });
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);

      globalThis.fetch = vi
        .fn()
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValueOnce({ ...created, status: 204, json: () => Promise.resolve(undefined) });
      await createClient({ retry: { maxAttempts: 2, backoffMs: 0 } }).endpoints.delete("abc123");
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it("repeats requests.clear() only with a before time", async () => {
      const cleared = {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => Promise.resolve({ deleted: 1, complete: true }),
        text: () => Promise.resolve('{"deleted":1,"complete":true}'),
      };
      const retry = { maxAttempts: 2, backoffMs: 0 };

      // Without `before` the server clears up to its own clock: a repeat would
      // delete what arrived after a clear that went through.
      globalThis.fetch = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
      await expect(createClient({ retry }).requests.clear("abc123")).rejects.toThrow(
        "fetch failed"
      );
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      globalThis.fetch = vi
        .fn()
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValueOnce(cleared);
      await createClient({ retry }).requests.clear("abc123", { before: 1000 });
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it("does not retry deterministic 4xx responses", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => Promise.resolve({ error: "bad_request" }),
        text: () => Promise.resolve('{"error":"bad_request"}'),
      });

      await expect(
        createClient({
          retry: { maxAttempts: 3, backoffMs: 10, retryOn: [429, 500] },
        }).endpoints.list()
      ).rejects.toBeInstanceOf(WebhooksCCError);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("path validation", () => {
    it("rejects path traversal in slug", async () => {
      const client = createClient();
      await expect(client.endpoints.get("..")).rejects.toThrow();
      await expect(client.endpoints.delete("../admin")).rejects.toThrow();
      await expect(client.requests.list("../admin")).rejects.toThrow();
      await expect(client.requests.get("../admin")).rejects.toThrow();
    });

    it("accepts valid slugs", async () => {
      const fetchMock = mockFetch({ body: {} });
      globalThis.fetch = fetchMock;

      const client = createClient();
      // These should not throw validation errors
      await client.endpoints.get("abc-123");
      await client.endpoints.get("test_slug");
      await client.endpoints.get("ABC123");
    });
  });
});
