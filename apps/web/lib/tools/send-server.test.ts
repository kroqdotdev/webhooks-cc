import { describe, expect, it, vi } from "vitest";
import type { SendOptions, SendResult } from "@/lib/forwarding/send";
import type { Outgoing } from "@/lib/forwarding/relay";
import type { RateLimitInfo } from "@/lib/rate-limit";
import { LIMITS, handleToolSend, isOwnAppUrl, targetKey, type ToolSendDeps } from "./send-server";
import { SENDER_USER_AGENT } from "./sender";

const SITE = "https://webhooks.cc";
const RECEIVER = "https://go.webhooks.cc";
const BROWSER =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";

function allowed(): RateLimitInfo {
  return { allowed: true, response: null, limit: 10, remaining: 9, reset: 0 };
}

function refusedInfo(reset = 1_030): RateLimitInfo {
  return { allowed: false, response: null, limit: 1, remaining: 0, reset };
}

/** A limiter that counts per key, in memory, like the real one (a peek counts nothing). */
function counter() {
  const counts = new Map<string, number>();
  const limit = vi.fn<ToolSendDeps["limit"]>(async (key, max, _windowMs, peek) => {
    const used = counts.get(key) ?? 0;
    if (used >= max) return refusedInfo();
    if (!peek) counts.set(key, used + 1);
    return {
      allowed: true,
      response: null,
      limit: max,
      remaining: max - used - (peek ? 0 : 1),
      reset: 1_030,
    };
  });
  return { counts, limit };
}

const SECRET = "target-key-secret";

function deps(overrides: Partial<ToolSendDeps> = {}) {
  const sent: { outgoing: Outgoing; options: SendOptions }[] = [];
  const limits = counter();
  const reportError = vi.fn();
  const blocked = vi.fn<ToolSendDeps["networkBlocked"]>(async () => false);
  const isGuestEndpoint = vi.fn<ToolSendDeps["isGuestEndpoint"]>(async () => true);
  const result: SendResult = {
    status: 200,
    durationMs: 42,
    excerpt: "ok",
    error: null,
    answer: {
      headers: [
        ["content-type", "application/json"],
        ["location", "https://example.com/elsewhere"],
      ],
      body: '{"ok":true}',
      truncated: false,
    },
  };
  const d: ToolSendDeps = {
    send: async (outgoing, options) => {
      sent.push({ outgoing, options });
      return result;
    },
    sendOptions: () => ({ timeoutMs: 15_000, proxy: null, allowPrivate: false }),
    limit: limits.limit,
    clientIp: (request) => request.headers.get("cf-connecting-ip") ?? "unknown",
    networkBlocked: blocked,
    paused: async () => false,
    requireProxy: () => false,
    siteOrigins: () => [SITE, "https://mailhooks.cc"],
    receiverUrl: () => RECEIVER,
    isGuestEndpoint,
    targetKeySecret: () => SECRET,
    reportError,
    now: () => 1_000_000,
    ...overrides,
  };
  return { d, sent, limits, reportError, blocked, isGuestEndpoint };
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${SITE}/api/tools/send`, {
    method: "POST",
    headers: {
      origin: SITE,
      "user-agent": BROWSER,
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.7",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const send = {
  tool: "webhook-sender",
  method: "POST",
  url: "https://example.com/hook",
  headers: [
    ["content-type", "application/json"],
    ["X-Forwarded-For", "198.51.100.1"],
  ],
  body: '{"event":"test"}',
};

describe("handleToolSend", () => {
  it("sends through the forwarding path and returns the answer", async () => {
    const { d, sent } = deps();
    const response = await handleToolSend(post(send), d);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      sent: true,
      status: 200,
      durationMs: 42,
      headers: [
        ["content-type", "application/json"],
        ["location", "https://example.com/elsewhere"],
      ],
      body: '{"ok":true}',
      truncated: false,
      // Only a redirect reports where it points.
      location: null,
      dropped: ["x-forwarded-for"],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].outgoing).toMatchObject({
      method: "POST",
      url: "https://example.com/hook",
      mode: "relay",
      headers: [
        ["content-type", "application/json"],
        ["user-agent", SENDER_USER_AGENT],
      ],
    });
    expect(sent[0].outgoing.body?.toString("utf8")).toBe('{"event":"test"}');
    expect(sent[0].options).toMatchObject({
      timeoutMs: 10_000,
      answer: { maxBytes: 65_536 },
      allowOwnReceiver: true,
      proxy: null,
    });
  });

  it("keeps a user agent the visitor set", async () => {
    const { d, sent } = deps();
    await handleToolSend(post({ ...send, headers: [["User-Agent", "Stripe/1.0"]] }), d);
    expect(sent[0].outgoing.headers).toEqual([["User-Agent", "Stripe/1.0"]]);
  });

  it("reports where a redirect points without following it", async () => {
    const { d } = deps({
      send: async () => ({
        status: 302,
        durationMs: 5,
        excerpt: null,
        error: null,
        answer: { headers: [["Location", "/next"]], body: "", truncated: false },
      }),
    });
    const body = await (await handleToolSend(post(send), d)).json();
    expect(body).toMatchObject({ status: 302, location: "/next" });
  });

  it("refuses other origins, a missing origin, bots and a missing user agent", async () => {
    const { d, sent } = deps();
    const otherSite = await handleToolSend(post(send, { origin: "https://evil.example" }), d);
    expect(otherSite.status).toBe(403);
    expect(await otherSite.json()).toMatchObject({ code: "origin" });

    const request = post(send);
    request.headers.delete("origin");
    expect((await handleToolSend(request, d)).status).toBe(403);

    const bot = await handleToolSend(post(send, { "user-agent": "curl/8.5.0" }), d);
    expect(await bot.json()).toMatchObject({ code: "automated_client" });
    const crawler = await handleToolSend(post(send, { "user-agent": "Googlebot/2.1" }), d);
    expect(crawler.status).toBe(403);
    const noAgent = post(send);
    noAgent.headers.delete("user-agent");
    expect((await handleToolSend(noAgent, d)).status).toBe(403);
    expect(sent).toHaveLength(0);
  });

  it("refuses bad input before counting it", async () => {
    const { d, sent, limits } = deps();
    expect((await handleToolSend(post("{not json"), d)).status).toBe(400);
    const refused = await handleToolSend(post({ ...send, method: "TRACE" }), d);
    expect(await refused.json()).toMatchObject({ code: "invalid", field: "method" });
    // Looked at (peek), never counted.
    expect(limits.limit.mock.calls.filter((call) => call[3] === false)).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it("refuses a request body over the cap, but never one the parsed limits allow", async () => {
    const { d } = deps();
    const response = await handleToolSend(post("x".repeat(1100 * 1024)), d);
    expect(response.status).toBe(413);
    // 100 KB of control characters escapes to 600 KB of JSON: the body's own
    // limit decides, not the transport cap.
    const escaped = await handleToolSend(post({ ...send, body: "\u0001".repeat(100 * 1024) }), d);
    expect(escaped.status).toBe(200);
    const over = await handleToolSend(post({ ...send, body: "\u0001".repeat(100 * 1024 + 1) }), d);
    expect(await over.json()).toMatchObject({ code: "invalid", field: "body" });
  });

  it("answers 400 without reporting when the upload breaks off", async () => {
    const { d, reportError } = deps();
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"tool":'));
        controller.error(new Error("aborted"));
      },
    });
    const request = new Request(`${SITE}/api/tools/send`, {
      method: "POST",
      headers: { origin: SITE, "user-agent": BROWSER, "cf-connecting-ip": "203.0.113.7" },
      body: broken,
      duplex: "half",
    } as RequestInit);
    const response = await handleToolSend(request, d);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "invalid" });
    expect(reportError).not.toHaveBeenCalled();
  });

  it("answers 503 and sends nothing while staff have paused it", async () => {
    const { d, sent, limits } = deps({ paused: async () => true });
    const response = await handleToolSend(post(send), d);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      code: "paused",
      error: expect.stringMatching(/paused/),
    });
    expect(sent).toHaveLength(0);
    expect(limits.limit).not.toHaveBeenCalled();
  });

  it("refuses in production without the notify proxy, so the origin is never shown", async () => {
    const off = deps({ requireProxy: () => true });
    const response = await handleToolSend(post(send), off.d);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "unavailable" });
    expect(off.sent).toHaveLength(0);
    expect(off.reportError).toHaveBeenCalledTimes(1);

    const on = deps({
      requireProxy: () => true,
      sendOptions: () => ({
        timeoutMs: 15_000,
        proxy: { url: "https://proxy.example/", secret: "s" },
        allowPrivate: false,
      }),
    });
    expect((await handleToolSend(post(send), on.d)).status).toBe(200);
    expect(on.sent).toHaveLength(1);
  });

  it("refuses a blocked network, and one blocked from guest captures for capture URLs", async () => {
    const tools = deps();
    tools.blocked.mockImplementation(async (_request, surface) => surface === "tools_send");
    const refused = await handleToolSend(post(send), tools.d);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "network_blocked" });
    expect(tools.sent).toHaveLength(0);

    const guest = deps();
    guest.blocked.mockImplementation(async (_request, surface) => surface === "guest_captures");
    const capture = await handleToolSend(
      post({ ...send, url: "https://go.webhooks.cc/w/acme-test" }),
      guest.d
    );
    expect(capture.status).toBe(403);
    // Anywhere else, the guest-captures block does not apply.
    expect((await handleToolSend(post(send), guest.d)).status).toBe(200);
    expect(guest.blocked.mock.calls.map((call) => call[1])).toEqual([
      "tools_send",
      "guest_captures",
      "tools_send",
    ]);
    expect(guest.isGuestEndpoint).toHaveBeenCalledWith("acme-test");
  });

  it("lets a guest-captures block refuse only sends to guest endpoints", async () => {
    const owned = deps();
    owned.blocked.mockImplementation(async (_request, surface) => surface === "guest_captures");
    owned.isGuestEndpoint.mockResolvedValue(false);
    const capture = post({ ...send, url: "https://go.webhooks.cc/w/acme-owned" });
    expect((await handleToolSend(capture, owned.d)).status).toBe(200);

    // When the endpoint cannot be looked up, the block's refusal stands.
    const unknown = deps();
    unknown.blocked.mockImplementation(async (_request, surface) => surface === "guest_captures");
    unknown.isGuestEndpoint.mockRejectedValue(new Error("db down"));
    const refused = await handleToolSend(
      post({ ...send, url: "https://go.webhooks.cc/w/acme-owned" }),
      unknown.d
    );
    expect(refused.status).toBe(403);
    expect(unknown.sent).toHaveLength(0);

    // A slug the receiver's rule would not take as written is never looked
    // up, and the block applies.
    const odd = deps();
    odd.blocked.mockImplementation(async (_request, surface) => surface === "guest_captures");
    odd.isGuestEndpoint.mockResolvedValue(false);
    for (const url of ["https://go.webhooks.cc/w/acme%2Downed", "https://go.webhooks.cc/w/"]) {
      expect((await handleToolSend(post({ ...send, url }), odd.d)).status, url).toBe(403);
    }
    expect(odd.isGuestEndpoint).not.toHaveBeenCalled();
  });

  it("refuses private and plain-http targets, and our own app", async () => {
    const { d, sent } = deps();
    for (const url of [
      "http://example.com/hook",
      "https://127.0.0.1/hook",
      "https://localhost/hook",
      "https://example.com:22/hook",
      "https://webhooks.cc/api/tools/send",
      "https://www.webhooks.cc/x",
      "https://mailhooks.cc/x",
    ]) {
      const response = await handleToolSend(post({ ...send, url }), d);
      expect(response.status, url).toBe(400);
      expect(await response.json()).toMatchObject({ code: "invalid", field: "url" });
    }
    expect(sent).toHaveLength(0);
  });

  it("sends to a capture URL on our own receiver", async () => {
    const { d, sent } = deps();
    const response = await handleToolSend(
      post({ ...send, url: "https://go.webhooks.cc/w/acme-test/stripe" }),
      d
    );
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("limits each address to 10 a minute, with Retry-After", async () => {
    const { d, sent } = deps();
    for (let i = 0; i < LIMITS.perMinute.max; i++) {
      // Different hosts, so only the address limit can be hit.
      const ok = await handleToolSend(post({ ...send, url: `https://h${i}.example/` }), d);
      expect(ok.status).toBe(200);
    }
    const refused = await handleToolSend(post({ ...send, url: "https://h99.example/" }), d);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("30");
    expect(await refused.json()).toMatchObject({ code: "rate_limited", retryAfter: 30 });
    expect(sent).toHaveLength(LIMITS.perMinute.max);

    // Another address still sends.
    const other = await handleToolSend(post(send, { "cf-connecting-ip": "203.0.113.8" }), d);
    expect(other.status).toBe(200);
  });

  it("never counts a send that one limit refuses against the others", async () => {
    const { d, limits } = deps();
    for (let i = 0; i < LIMITS.perMinute.max; i++) {
      await handleToolSend(post({ ...send, url: `https://h${i}.example/` }), d);
    }
    const count = (prefix: string) =>
      [...limits.counts].filter(([key]) => key.startsWith(prefix)).reduce((n, [, v]) => n + v, 0);
    for (let i = 0; i < 5; i++) {
      expect((await handleToolSend(post(send), d)).status).toBe(429);
    }
    expect(count("tools-send-global")).toBe(LIMITS.perMinute.max);
    expect(count("ip:tools-send-day:")).toBe(LIMITS.perMinute.max);
    expect(count("tools-send-target:")).toBe(LIMITS.perMinute.max);
  });

  it("limits each target across visitors, keyed by a hash", async () => {
    const { d, limits } = deps();
    for (let i = 0; i < LIMITS.perTarget.max; i++) {
      const response = await handleToolSend(post(send, { "cf-connecting-ip": `198.51.${i}.1` }), d);
      expect(response.status).toBe(200);
    }
    const refused = await handleToolSend(post(send, { "cf-connecting-ip": "192.0.2.1" }), d);
    expect(refused.status).toBe(429);
    expect((await refused.json()).error).toMatch(/This site .*flood/);
    for (const key of limits.counts.keys()) expect(key).not.toContain("example.com");
  });

  it("never puts a webhook URL's parts into a limiter key", async () => {
    const { d, limits } = deps();
    const urls = [
      "https://go.webhooks.cc/w/acme-secret-slug/x",
      "https://hooks.zapier.com/hooks/catch/1234567/abcdef0/",
      "https://discord.com/api/webhooks/987654321/token-ABCdef",
      "https://hooks.slack.com/services/TAAAA/BBBBB/secretpart",
    ];
    for (const url of urls) {
      expect((await handleToolSend(post({ ...send, url }), d)).status, url).toBe(200);
    }
    const keys = limits.limit.mock.calls.map((call) => call[0]).join(" ");
    for (const part of [
      "acme-secret-slug",
      "1234567",
      "abcdef0",
      "987654321",
      "token-ABCdef",
      "secretpart",
      "discord",
      "slack",
      "zapier",
    ]) {
      expect(keys).not.toContain(part);
    }
  });

  it("counts each webhook on a shared host on its own", async () => {
    const { d } = deps();
    const hook = (i: number) => `https://hooks.slack.com/services/T0/B${i}/secret`;
    for (let i = 0; i < LIMITS.perTarget.max; i++) {
      await handleToolSend(
        post({ ...send, url: hook(1) }, { "cf-connecting-ip": `198.51.${i}.9` }),
        d
      );
    }
    const full = await handleToolSend(
      post({ ...send, url: hook(1) }, { "cf-connecting-ip": "192.0.2.9" }),
      d
    );
    expect(full.status).toBe(429);
    expect((await full.json()).error).toMatch(/^This webhook URL/);
    // Another workspace's hook on the same host still sends.
    const other = await handleToolSend(
      post({ ...send, url: hook(2) }, { "cf-connecting-ip": "192.0.2.9" }),
      d
    );
    expect(other.status).toBe(200);
  });

  it("limits a whole network by the day", async () => {
    const { d } = deps({
      limit: async (key) => (key.startsWith("ipwide:") ? refusedInfo() : allowed()),
    });
    const refused = await handleToolSend(post(send), d);
    expect(refused.status).toBe(429);
    expect((await refused.json()).error).toMatch(/Your network/);
  });

  it("looks at every limit, then counts each, in order", async () => {
    const { d, limits } = deps();
    await handleToolSend(post(send), d);
    const target = targetKey(new URL(send.url), RECEIVER, SECRET).key;
    const keys = [
      ["ip:tools-send-minute:203.0.113.7", 10, 60_000],
      ["ip:tools-send-day:203.0.113.7", 100, 86_400_000],
      ["ipwide:tools-send-day:203.0.113.0/24", 300, 86_400_000],
      [`tools-send-target:${target}`, 60, 3_600_000],
      ["tools-send-global", 2000, 3_600_000],
    ];
    expect(limits.limit.mock.calls).toEqual([
      // The address's own limits before the body is read, then all of them.
      ...keys.slice(0, 3).map((key) => [...key, true]),
      ...keys.map((key) => [...key, true]),
      ...keys.map((key) => [...key, false]),
    ]);
  });

  it("stops at the global ceiling", async () => {
    const { d } = deps({
      limit: async (key) => (key === "tools-send-global" ? refusedInfo(1_100) : allowed()),
    });
    const refused = await handleToolSend(post(send), d);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("100");
  });

  it("reports a timeout and an unreachable host as answers, not errors", async () => {
    const timeout = deps({
      send: async () => ({
        status: null,
        durationMs: 10_000,
        excerpt: null,
        error: "No answer within 10 s.",
      }),
    });
    const body = await (await handleToolSend(post(send), timeout.d)).json();
    expect(body).toMatchObject({ sent: false, code: "timeout" });
    expect(timeout.reportError).not.toHaveBeenCalled();

    const dns = deps({
      send: async () => ({
        status: null,
        durationMs: 3,
        excerpt: null,
        error: "The host name could not be resolved.",
      }),
    });
    expect(await (await handleToolSend(post(send), dns.d)).json()).toMatchObject({
      sent: false,
      code: "unreachable",
      error: "The host name could not be resolved.",
    });
  });

  it("reports a failure of our own path, without the request", async () => {
    const { d, reportError } = deps({
      send: async () => ({
        status: null,
        durationMs: 3,
        excerpt: null,
        error: "The forwarding proxy answered 500.",
      }),
    });
    const response = await handleToolSend(post(send), d);
    expect(response.status).toBe(503);
    expect(reportError).toHaveBeenCalledTimes(1);
    const reported = JSON.stringify(reportError.mock.calls[0], (_key, value) =>
      value instanceof Error ? value.message : value
    );
    expect(reported).not.toContain("example.com");
    expect(reported).not.toContain("event");
  });
});

describe("targetKey", () => {
  const key = (url: string) => targetKey(new URL(url), RECEIVER, SECRET);

  it("counts our capture URLs per endpoint and Zapier per hook, as hashes", () => {
    expect(key("https://go.webhooks.cc/w/abc/x")).toEqual({
      scope: "url",
      key: expect.stringMatching(/^url:[0-9a-f]{32}$/),
    });
    expect(key("https://go.webhooks.cc/w/abc/x").key).toBe(
      key("https://go.webhooks.cc/w/abc/y").key
    );
    expect(key("https://go.webhooks.cc/w/abc/x").key).not.toBe(
      key("https://go.webhooks.cc/w/abd/x").key
    );
    expect(key("https://hooks.zapier.com/hooks/catch/12/ab/").key).toBe(
      key("https://hooks.zapier.com/hooks/catch/12/ab/silent").key
    );
    expect(key("https://hooks.zapier.com/hooks/catch/12/ab/").scope).toBe("url");
  });

  it("counts other sites by host", () => {
    expect(key("https://API.Example.com./a/b")).toEqual({
      scope: "host",
      key: expect.stringMatching(/^host:[0-9a-f]{32}$/),
    });
    expect(key("https://API.Example.com./a/b").key).toBe(key("https://api.example.com/c").key);
    expect(key("https://example.com/w/abc").scope).toBe("host");
  });

  it("counts shared webhook hosts by path, ignoring the query", () => {
    for (const url of [
      "https://discord.com/api/webhooks/1/a",
      "https://hooks.slack.com/services/T/B/X",
      "https://chat.googleapis.com/v1/spaces/AAA/messages",
      "https://api.telegram.org/bot123:abc/sendMessage",
      "https://webhook.site/0b0c9a1e",
      "https://acme.webhook.office.com/webhookb2/x",
      "https://hook.eu1.make.com/abc",
    ]) {
      expect(key(url).scope, url).toBe("url");
    }
    expect(key("https://discord.com/api/webhooks/1/a").key).not.toBe(
      key("https://discord.com/api/webhooks/2/b").key
    );
    expect(key("https://chat.googleapis.com/v1/spaces/AAA/messages?key=1").key).toBe(
      key("https://chat.googleapis.com/v1/spaces/AAA/messages?key=2").key
    );
  });

  it("folds other spellings of the same webhook into one target", () => {
    const same = (a: string, b: string) => expect(key(a).key, `${a} ~ ${b}`).toBe(key(b).key);
    same(
      "https://hooks.zapier.com/hooks/catch/12/ab/",
      "https://hooks.zapier.com/hooks/catch/12/ab,ab"
    );
    same(
      "https://hooks.zapier.com/hooks/catch/12/ab,cd",
      "https://hooks.zapier.com/hooks/catch/12/cd,ab"
    );
    same("https://discord.com/api/webhooks/1/a", "https://discord.com/api/v10/webhooks/1/a");
    same("https://discord.com/api/webhooks/1/a", "https://discord.com/api/webhooks/1/a/slack");
    same(
      "https://api.telegram.org/bot123:abc/sendMessage",
      "https://api.telegram.org/bot123:abc/getMe"
    );
    same("https://webhook.site/0b0c9a1e", "https://webhook.site/0b0c9a1e/any/path");
    same("https://acme.m.pipedream.net/", "https://acme.m.pipedream.net/x/y");
    same("https://hooks.slack.com/services/T/B/X", "https://hooks.slack.com//services/T/B/X/");
    expect(key("https://hooks.zapier.com/hooks/catch/12/ab").key).not.toBe(
      key("https://hooks.zapier.com/hooks/catch/13/ab").key
    );
  });

  it("keys the hashes with the secret", () => {
    const url = new URL("https://hooks.zapier.com/hooks/catch/12/ab");
    expect(targetKey(url, RECEIVER, "one").key).not.toBe(targetKey(url, RECEIVER, "two").key);
  });
});

describe("isOwnAppUrl", () => {
  const origins = [SITE, "https://mailhooks.cc"];
  it("matches the app hosts and their subdomains, not the receiver", () => {
    expect(isOwnAppUrl(new URL("https://webhooks.cc/x"), origins, RECEIVER)).toBe(true);
    expect(isOwnAppUrl(new URL("https://f.webhooks.cc/x"), origins, RECEIVER)).toBe(true);
    expect(isOwnAppUrl(new URL("https://go.webhooks.cc/w/a"), origins, RECEIVER)).toBe(false);
    expect(isOwnAppUrl(new URL("https://notwebhooks.cc/x"), origins, RECEIVER)).toBe(false);
  });

  it("compares the port for a local app", () => {
    const local = ["http://localhost:3000"];
    expect(isOwnAppUrl(new URL("http://localhost:3000/x"), local, "http://localhost:3001")).toBe(
      true
    );
    expect(isOwnAppUrl(new URL("http://localhost:3001/w/a"), local, "http://localhost:3001")).toBe(
      false
    );
  });
});
