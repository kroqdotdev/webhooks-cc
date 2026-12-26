import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  AgentAuthError,
  AgentCredentialStore,
  SandboxClient,
  SandboxError,
  WebhooksCC,
  type PendingConnection,
} from "@webhooks-cc/sdk";
import { TOOL_CATALOG } from "../catalog";
import { createServer } from "../index";

const BASE_URL = "https://webhooks.test";
const ALL_COUNT = Object.keys(TOOL_CATALOG).length;
const CORE_COUNT = Object.values(TOOL_CATALOG).filter((entry) => entry.group === "core").length;
const SANDBOX_TOOLS = [
  "about_sandbox",
  "connect_account",
  "create_endpoint",
  "delete_endpoint",
  "generate_payload_schema",
  "get_endpoint",
  "get_request",
  "list_endpoints",
  "list_requests",
  "wait_for_connection",
  "wait_for_request",
];

const attempt = {
  userCode: "123456",
  verificationUri: `${BASE_URL}/agent/claim?attempt=cat_x`,
  expiresAt: new Date(Date.now() + 15 * 60_000),
  interval: 5,
};

function fakeSandbox() {
  const endpoint = {
    id: "ep1",
    slug: "sbx1",
    url: "https://go.webhooks.test/w/sbx1",
    requestCount: 0,
    sandbox: { expiresAt: Date.now() + 86_400_000 },
  };
  const request = {
    id: "req1",
    endpointId: "ep1",
    method: "POST",
    path: "/",
    headers: {},
    body: "{}",
    queryParams: {},
    ip: "127.0.0.1",
    size: 2,
    receivedAt: Date.now(),
  };
  return {
    registration: { claimToken: "clm_sandbox" },
    expiresAt: new Date(Date.now() + 86_400_000),
    endpoints: {
      create: vi.fn().mockResolvedValue(endpoint),
      list: vi.fn().mockResolvedValue([endpoint]),
      get: vi.fn().mockResolvedValue(endpoint),
      delete: vi.fn().mockResolvedValue(undefined),
    },
    requests: {
      list: vi.fn().mockResolvedValue([request]),
      get: vi.fn().mockResolvedValue(request),
      waitFor: vi.fn().mockResolvedValue(request),
    },
    claim: vi.fn().mockResolvedValue({ ...attempt, movesEndpoints: true }),
    waitForClaim: vi.fn(),
  };
}

function fakePending(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    ...attempt,
    registrationId: "reg_sa",
    wait: vi.fn(),
    restart: vi.fn(),
    ...overrides,
  };
}

function accountClient(token = "whcc_claimed"): WebhooksCC {
  return new WebhooksCC({ baseUrl: BASE_URL, getAccessToken: async () => token });
}

async function connect(clientName = "test", credentialsFile?: string) {
  const server = createServer({ baseUrl: BASE_URL, credentialsFile });
  const client = new Client({ name: clientName, version: "1.0.0" }, { capabilities: {} });
  const changes: number[] = [];
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    changes.push(Date.now());
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    return { isError: result.isError === true, body: JSON.parse(result.content[0].text) };
  };
  const names = async () => (await client.listTools()).tools.map((tool) => tool.name).sort();
  return { server, client, call, names, changes };
}

/**
 * webhooks.cc's side of registering and claiming, for the real SDK: the rules
 * of start_agent_claim_attempt() and the claim grant. `log` names each
 * registration in order (sandbox 1, account 2) and what was collected.
 */
function fakeAgentApi() {
  const day = 86_400_000;
  const registrations: { state: "open" | "approved" | "collected" | "revoked"; slugs: string[] }[] =
    [];
  const log: string[] = [];
  /** What the next call to a path gets instead: an error code, or "lost" after it was handled. */
  const faults = new Map<string, string>();
  const refuse = (status: number, error: string) => Response.json({ error }, { status });
  const token = (id: number) => ({ access_token: `whcc_${id}`, expires_in: 3600, scope: "" });
  const until = () => new Date(Date.now() + day).toISOString();
  const code = (id: number) => ({
    user_code: "123456",
    verification_uri: `${BASE_URL}/agent/claim?attempt=${id}`,
    expires_in: 900,
    interval: 0,
  });

  function answer(path: string, method: string, body: Record<string, string>, bearer: string) {
    if (path === "/api/agent/identity/challenge") {
      const algorithm = "sha256-zero-bits";
      return Response.json({ challenge: "c", algorithm, difficulty: 0, count: 1, expires_in: 300 });
    }
    if (path === "/api/agent/identity") {
      const id = registrations.push({ state: "open", slugs: [] });
      const sandbox = body.type === "anonymous";
      log.push(`${sandbox ? "sandbox" : "account"} ${id}`);
      return Response.json({
        registration_id: `reg_${id}`,
        claim_token: `clm_${id}`,
        claim_token_expires: until(),
        ...(sandbox
          ? { identity_assertion: `ey.${id}`, assertion_expires: until() }
          : { claim: code(id) }),
      });
    }
    const id = Number(/\d+$/.exec(body.claim_token ?? body.assertion ?? bearer)?.[0]);
    const registration = registrations[id - 1];
    const { state } = registration;
    if (path === "/api/agent/identity/claim") {
      if (state === "revoked") return refuse(401, "invalid_claim_token");
      if (state !== "open") return refuse(409, "claimed_or_in_flight");
      return Response.json({ registration_id: `reg_${id}`, claim_attempt: code(id) });
    }
    if (path === "/api/oauth2/token" && body.claim_token) {
      if (state === "open") return refuse(400, "authorization_pending");
      if (state !== "approved") return refuse(400, "invalid_grant");
      registration.state = "collected";
      log.push(`collected ${id}`);
      const assertion = { identity_assertion: `ey.claimed.${id}`, assertion_expires: until() };
      return Response.json({ ...token(id), ...assertion });
    }
    if (path === "/api/oauth2/token") {
      return state === "open" ? Response.json(token(id)) : refuse(400, "invalid_grant");
    }
    if (state === "revoked") return refuse(401, "unauthorized");
    if (state !== "open") return refuse(403, "sandbox_closed");
    if (method === "POST") registration.slugs.push(`sbx${id}`);
    const endpoints = registration.slugs.map((slug) => ({ slug }));
    return Response.json(method === "POST" ? endpoints[0] : { endpoints });
  }

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    const fault = faults.get(path);
    faults.delete(path);
    if (fault && fault !== "lost") return refuse(500, fault);
    const raw = String(init?.body ?? "");
    const body = raw.startsWith("{")
      ? JSON.parse(raw)
      : Object.fromEntries(new URLSearchParams(raw));
    const bearer = new Headers(init?.headers).get("authorization") ?? "";
    const response = answer(path, init?.method ?? "GET", body, bearer);
    if (fault) throw new TypeError("fetch failed");
    return response;
  });
  return { registrations, log, faults };
}

describe("sandbox tools (no API key)", () => {
  let savedKey: string | undefined;

  beforeEach(() => {
    savedKey = process.env.WHK_API_KEY;
    delete process.env.WHK_API_KEY;
  });

  afterEach(() => {
    if (savedKey) process.env.WHK_API_KEY = savedKey;
    vi.restoreAllMocks();
  });

  it("lists the sandbox tools, with the full tools' names and arguments", async () => {
    const { client, names } = await connect();
    expect(await names()).toEqual(SANDBOX_TOOLS);
    const tools = (await client.listTools()).tools;
    const create = tools.find((tool) => tool.name === "create_endpoint")!;
    expect(Object.keys(create.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(["name", "mockResponse", "notificationUrl"])
    );
    expect(create.description).toContain("up to 3 endpoints");
  });

  it("registers the sandbox on the first create_endpoint, once", async () => {
    const sandbox = fakeSandbox();
    const spy = vi
      .spyOn(WebhooksCC, "sandbox")
      .mockResolvedValue(sandbox as unknown as SandboxClient);
    const { call } = await connect();

    // Reads before any sandbox do not register one.
    expect((await call("list_endpoints")).body).toEqual([]);
    const read = await call("list_requests", { endpointSlug: "sbx1" });
    expect(read.isError).toBe(true);
    expect(read.body.message).toContain("No sandbox yet");
    expect(spy).not.toHaveBeenCalled();

    expect((await call("create_endpoint")).body.slug).toBe("sbx1");
    const named = await call("create_endpoint", { name: "x" });
    expect(named.body.note).toContain("no name");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: BASE_URL }));
    expect(sandbox.endpoints.create).toHaveBeenCalledTimes(2);

    const listed = (await call("list_requests", { endpointSlug: "sbx1" })).body[0];
    expect(listed.id).toBe("req1");
    expect(listed).not.toHaveProperty("body");
    expect(listed.bodyOmitted).toBe(true);
    const withBodies = await call("list_requests", { endpointSlug: "sbx1", bodies: true });
    expect(withBodies.body[0].body).toEqual(expect.any(String));
    expect((await call("get_request", { requestId: "req1" })).body.id).toBe("req1");
    expect((await call("wait_for_request", { endpointSlug: "sbx1" })).body.id).toBe("req1");
    expect((await call("list_requests", { endpointSlug: "sbx1", kind: "email" })).body).toEqual([]);
    const schema = await call("generate_payload_schema", { endpointSlug: "sbx1" });
    expect(schema.isError).toBe(false);
    expect(schema.body).toMatchObject({ format: "typescript", samples: 1 });
    expect(schema.body.code).toContain("export interface WebhookPayload {");
    expect((await call("delete_endpoint", { slug: "sbx1" })).body).toEqual({ deleted: "sbx1" });
  });

  it("parallel first calls share one sandbox", async () => {
    const sandbox = fakeSandbox();
    const spy = vi
      .spyOn(WebhooksCC, "sandbox")
      .mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve(sandbox as unknown as SandboxClient), 20)
          )
      );
    const { call } = await connect();
    const created = await Promise.all([
      call("create_endpoint"),
      call("create_endpoint"),
      call("create_endpoint"),
    ]);
    expect(created.every((result) => !result.isError)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(sandbox.endpoints.create).toHaveBeenCalledTimes(3);
  });

  it("replaces an expired sandbox once, however many calls notice", async () => {
    const expired = { ...fakeSandbox(), expiresAt: new Date(Date.now() - 1000) };
    const fresh = fakeSandbox();
    const spy = vi
      .spyOn(WebhooksCC, "sandbox")
      .mockResolvedValueOnce(expired as unknown as SandboxClient)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => setTimeout(() => resolve(fresh as unknown as SandboxClient), 20))
      );
    const { call } = await connect();
    await call("create_endpoint");
    await Promise.all([call("create_endpoint"), call("create_endpoint")]);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(fresh.endpoints.create).toHaveBeenCalledTimes(2);
  });

  it("parallel calls share a failed registration's error; the next call retries", async () => {
    const sandbox = fakeSandbox();
    const spy = vi
      .spyOn(WebhooksCC, "sandbox")
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) =>
            setTimeout(() => reject(new AgentAuthError("rate_limited", 429, "Wait.")), 20)
          )
      )
      .mockResolvedValueOnce(sandbox as unknown as SandboxClient);
    const { call } = await connect();
    const failed = await Promise.all([
      call("create_endpoint"),
      call("create_endpoint"),
      call("create_endpoint"),
    ]);
    expect(failed.every((result) => result.isError)).toBe(true);
    expect(failed[2].body.message).toContain("rate_limited");
    expect(spy).toHaveBeenCalledTimes(1);

    expect((await call("create_endpoint")).isError).toBe(false);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("answers a request larger than the output as valid JSON, its body cut", async () => {
    const sandbox = fakeSandbox();
    const big = { ...(await sandbox.requests.get()), body: "x".repeat(40_000) };
    sandbox.requests.get.mockResolvedValue(big);
    sandbox.requests.waitFor.mockResolvedValue(big);
    vi.spyOn(WebhooksCC, "sandbox").mockResolvedValue(sandbox as unknown as SandboxClient);
    const { call } = await connect();
    await call("create_endpoint");
    const cut = { id: "req1", bodyTruncated: true, bodySize: 40_000 };
    const { body: answer } = await call("get_request", { requestId: "req1" });
    expect(answer).toMatchObject(cut);
    // The account's routes and commands refuse an agent without an account.
    expect(answer.note).toContain("GET /api/agent/sandbox/requests/{id}");
    expect(answer.note).toContain("whk sandbox request <id>");
    expect(answer.note).not.toContain("/api/requests/");
    const { body: waited } = await call("wait_for_request", { endpointSlug: "sbx1" });
    expect(waited).toMatchObject(cut);
    expect(waited.note).toBe(answer.note);
  });

  it.each([
    [
      "JSON",
      JSON.stringify(Array.from({ length: 6_000 }, (_, id) => ({ id, type: "a.b", ok: true }))),
    ],
    ["quotes", '"'.repeat(300_000)],
  ])("shows as much of a large body of %s as fits", async (_, body) => {
    const sandbox = fakeSandbox();
    sandbox.requests.get.mockResolvedValue({ ...(await sandbox.requests.get()), body });
    vi.spyOn(WebhooksCC, "sandbox").mockResolvedValue(sandbox as unknown as SandboxClient);
    const { call } = await connect();
    await call("create_endpoint");
    const { body: answer } = await call("get_request", { requestId: "req1" });
    expect(answer).toMatchObject({ bodyTruncated: true, bodySize: body.length });
    expect(body.startsWith(answer.body)).toBe(true);
    // Escaped as it is sent, the body fills what the other fields leave.
    const size = JSON.stringify(answer, null, 2).length;
    expect(size).toBeLessThanOrEqual(32_768);
    expect(size).toBeGreaterThan(32_760);
  });

  // Steps are tools ("!": answers an error) and what happens meanwhile. A
  // sandbox and the connection asked for end apart, each by the server's word.
  const CLAIM = "/api/agent/identity/claim";
  const TOKEN = "/api/oauth2/token";
  const SANDBOX = "/api/agent/sandbox/endpoints";
  it.each<[string, (string | [string, string])[], string, string]>([
    [
      "a revoked sandbox is replaced",
      ["create", "revoke 1", "create!", "create", "create"],
      "sandbox 1, sandbox 2",
      "sbx2",
    ],
    [
      "a passing failure keeps the sandbox and its claim",
      ["create", [SANDBOX, "server_error"], "list!", "connect"],
      "sandbox 1",
      "endpoints move into",
    ],
    [
      "an approval is collected after a new sandbox was made",
      ["create", "connect", "approve 1", "create!", "create", "connect!", "wait"],
      "sandbox 1, sandbox 2, collected 1",
      "did not move",
    ],
    [
      "an approval asked for without a sandbox is collected after one was made",
      ["connect", "approve 1", "create", "connect!", "wait"],
      "account 1, sandbox 2, collected 1",
      "did not move",
    ],
    [
      "a sandbox made after an unapproved connection moves",
      ["connect", "create", "connect", "approve 2", "wait"],
      "account 1, sandbox 2, collected 2",
      "now belong to that account",
    ],
    [
      "a sandbox found revoked by connecting is passed over",
      ["create", "revoke 1", "connect"],
      "sandbox 1, account 2",
      "as jo@example.com",
    ],
    [
      "an approval survives being asked for another email",
      ["connect", "approve 1", "connect! other@example.com", "wait"],
      "account 1, collected 1",
      "account of jo@example.com",
    ],
    [
      "an approval survives failures to ask for a new code",
      [
        "connect",
        "approve 1",
        [CLAIM, "rate_limited"],
        "connect!",
        [CLAIM, "x"],
        "connect!",
        "wait",
      ],
      "account 1, collected 1",
      "Connected",
    ],
    [
      "an approval survives the end of a sandbox from an earlier session",
      ["create", "restart", "+1430", "connect", "+11", "approve 2", "list", "connect!", "wait"],
      "sandbox 1, account 2, collected 2",
      "Connected",
    ],
    [
      "a revoked claim leads to a registration of its own, which is then kept",
      ["create", "connect", "revoke 1", "connect", "list!", "approve 2", "connect!", "wait"],
      "sandbox 1, account 2, collected 2",
      "Connected",
    ],
    [
      "a claim found revoked by waiting starts over",
      ["create", "connect", "revoke 1", "wait!", "connect", "approve 2", "wait"],
      "sandbox 1, account 2, collected 2",
      "Connected",
    ],
    [
      "a new sandbox is connected once the old one's claim is over",
      ["create", "connect", "revoke 1", "create!", "create", "connect", "approve 2", "wait"],
      "sandbox 1, sandbox 2, collected 2",
      "now belong to that account",
    ],
    [
      "a lost answer to an approval starts over",
      [
        "create",
        "connect",
        "approve 1",
        [TOKEN, "lost"],
        "wait",
        "wait!",
        "connect",
        "approve 2",
        "wait",
      ],
      "sandbox 1, collected 1, account 2, collected 2",
      "Connected",
    ],
    [
      "so it does for a sandbox from an earlier session, which goes on",
      ["create", "restart", "connect", "approve 2", [TOKEN, "lost"], "wait!", "connect", "list"],
      "sandbox 1, account 2, collected 2, account 3",
      "sbx1",
    ],
    [
      "a revoked claim leaves a sandbox from an earlier session alone",
      ["create", "restart", "connect", "revoke 2", "connect", "list"],
      "sandbox 1, account 2, account 3",
      "sbx1",
    ],
    ...["claim_expired", "too_many_attempts"].map(
      (over): [string, (string | [string, string])[], string, string] => [
        `${over} leads to a registration of its own, and the sandbox goes on`,
        ["create", "connect", [CLAIM, over], "connect", "connect", "list"],
        "sandbox 1, account 2",
        "sbx1",
      ]
    ),
    [
      "another email takes over a sandbox's claim",
      ["create", "connect", "connect other@example.com", "approve 1", "wait"],
      "sandbox 1, collected 1",
      "account of other@example.com",
    ],
    [
      "another email needs a registration of its own without a sandbox",
      ["connect", "connect other@example.com", "connect other@example.com"],
      "account 1, account 2",
      "as other@example.com",
    ],
  ])("%s", async (_, steps, log, last) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const file = join(mkdtempSync(join(tmpdir(), "mcp-sandbox-")), "agent.json");
    const tools: Record<string, string> = {
      create: "create_endpoint",
      list: "list_endpoints",
      connect: "connect_account",
      wait: "wait_for_connection",
    };
    try {
      const api = fakeAgentApi();
      let { call } = await connect("test", file);
      let answer = "";
      for (const step of steps) {
        if (typeof step !== "string") {
          api.faults.set(...step);
          continue;
        }
        const [word, argument] = step.split(" ");
        const tool = tools[word.replace("!", "")];
        if (tool) {
          const args = {
            ...(tool === "connect_account" && { email: argument ?? "jo@example.com" }),
            ...(tool === "wait_for_connection" && { timeoutSeconds: 1 }),
          };
          const result = await call(tool, args);
          answer = JSON.stringify(result.body);
          expect(result.isError, `${step}: ${answer}`).toBe(word.endsWith("!"));
        } else if (word === "restart") ({ call } = await connect("test", file));
        else if (word === "approve") api.registrations[Number(argument) - 1].state = "approved";
        else if (word === "revoke") api.registrations[Number(argument) - 1].state = "revoked";
        else vi.setSystemTime(Date.now() + Number(word) * 60_000);
      }
      expect(api.log.join(", ")).toBe(log);
      expect(answer).toContain(last);
    } finally {
      vi.useRealTimers();
      rmSync(dirname(file), { recursive: true });
    }
  });

  it("connect_account called twice at once registers once", async () => {
    const api = fakeAgentApi();
    const { call } = await connect();
    const ask = () => call("connect_account", { email: "jo@example.com" });
    const answers = await Promise.all([ask(), ask()]);
    expect(answers.map((answer) => answer.isError)).toEqual([false, false]);
    expect(api.log).toEqual(["account 1"]);
    api.registrations[0].state = "approved";
    expect((await ask()).body.message).toContain("call wait_for_connection");
    // One that failed does not hold up the next.
    api.registrations[0].state = "revoked";
    expect((await ask()).isError).toBe(false);
  });

  it("a call that fails late does not take the next sandbox with it", async () => {
    const old = fakeSandbox();
    const register = vi
      .spyOn(WebhooksCC, "sandbox")
      .mockResolvedValueOnce(old as unknown as SandboxClient)
      .mockResolvedValueOnce(fakeSandbox() as unknown as SandboxClient);
    const closed = new SandboxError("sandbox_closed", 403, "Claimed.");
    let fail: (error: Error) => void = () => {};
    old.requests.waitFor.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const { call } = await connect();
    await call("create_endpoint");
    const late = call("wait_for_request", { endpointSlug: "sbx1" });
    old.endpoints.create.mockRejectedValue(closed);
    await call("create_endpoint");
    await call("create_endpoint");
    fail(closed);
    await late;
    await call("create_endpoint");
    expect(register).toHaveBeenCalledTimes(2);
  });

  it("refuses what needs an account", async () => {
    vi.spyOn(WebhooksCC, "sandbox").mockResolvedValue(fakeSandbox() as unknown as SandboxClient);
    const { call } = await connect();
    const mock = await call("create_endpoint", { mockResponse: { status: 201, body: "" } });
    expect(mock.isError).toBe(true);
    expect(mock.body.message).toContain("mockResponse need an account");
    const team = await call("list_endpoints", { team: "acme" });
    expect(team.isError).toBe(true);
    expect(team.body.message).toContain("Teams need an account");
  });

  it("connect_account claims the sandbox, or registers for the human without one", async () => {
    const sandbox = fakeSandbox();
    vi.spyOn(WebhooksCC, "sandbox").mockResolvedValue(sandbox as unknown as SandboxClient);
    const restarted = fakePending({ userCode: "654321" });
    const pending = fakePending({ restart: vi.fn().mockResolvedValue(restarted) });
    const connectSpy = vi
      .spyOn(WebhooksCC, "connect")
      .mockResolvedValue(pending as unknown as PendingConnection);

    // Without a sandbox: a service_auth registration, then a new code for it.
    const first = await connect();
    const started = await first.call("connect_account", { email: "Dev@Example.com" });
    expect(started.body).toMatchObject({
      userCode: "123456",
      verificationUri: attempt.verificationUri,
    });
    expect(started.body.tellTheHuman).toContain("sign in or sign up as dev@example.com");
    expect(connectSpy).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: BASE_URL, email: "dev@example.com" })
    );
    const again = await first.call("connect_account", { email: "dev@example.com" });
    expect(again.body.userCode).toBe("654321");
    expect(pending.restart).toHaveBeenCalledTimes(1);
    expect(connectSpy).toHaveBeenCalledTimes(1);

    // With a sandbox: its own registration is claimed.
    const second = await connect();
    await second.call("create_endpoint");
    const claimed = await second.call("connect_account", { email: "dev@example.com" });
    expect(sandbox.claim).toHaveBeenCalledWith({ email: "dev@example.com" });
    expect(claimed.body.endpoints).toContain("move into that account");
    expect(connectSpy).toHaveBeenCalledTimes(1);
  });

  it("a sandbox from an earlier session is reused, and connecting leaves it in place", async () => {
    const sandbox = { ...fakeSandbox(), registration: { claimToken: null } };
    vi.spyOn(WebhooksCC, "connect").mockResolvedValue(
      fakePending() as unknown as PendingConnection
    );
    const resume = vi
      .spyOn(SandboxClient, "resume")
      .mockResolvedValue(sandbox as unknown as SandboxClient);
    const register = vi.spyOn(WebhooksCC, "sandbox");
    const { call } = await connect();

    expect((await call("list_endpoints")).body[0].slug).toBe("sbx1");
    const claimed = await call("connect_account", { email: "dev@example.com" });
    expect(claimed.body.endpoints).toContain("stay in the sandbox");
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: BASE_URL }));
    expect(register).not.toHaveBeenCalled();
  });

  it("wait_for_connection reports waiting, expiry and refusal", async () => {
    const pending = fakePending();
    vi.spyOn(WebhooksCC, "connect").mockResolvedValue(pending as unknown as PendingConnection);
    const { call, names } = await connect();

    const early = await call("wait_for_connection");
    expect(early.isError).toBe(true);
    expect(early.body.message).toContain("call connect_account first");

    await call("connect_account", { email: "dev@example.com" });
    for (const [code, status] of [
      ["timeout", "waiting"],
      ["expired_token", "expired"],
      ["access_denied", "declined"],
    ] as const) {
      pending.wait.mockRejectedValueOnce(new AgentAuthError(code, 400));
      const result = await call("wait_for_connection", { timeoutSeconds: 1 });
      expect(result.body).toMatchObject({ connected: false, status });
    }
    expect(pending.wait).toHaveBeenCalledWith({ timeout: 1000 });
    expect(await names()).toEqual(SANDBOX_TOOLS);
  });

  it("swaps in the full tools for the account once the human connects", async () => {
    const sandbox = fakeSandbox();
    sandbox.waitForClaim.mockResolvedValue(accountClient());
    vi.spyOn(WebhooksCC, "sandbox").mockResolvedValue(sandbox as unknown as SandboxClient);
    const { call, names, changes } = await connect();
    await call("create_endpoint");
    await call("connect_account", { email: "dev@example.com" });

    const connected = await call("wait_for_connection");
    expect(connected.body).toMatchObject({ connected: true, email: "dev@example.com" });
    expect(connected.body.message).toContain("now belong to that account");
    expect(connected.body.message).not.toContain("did not move");

    const after = await names();
    // The core tools and enable_tools, for a client that is not known to take long lists.
    expect(after).toHaveLength(CORE_COUNT + 1);
    expect(after).toEqual(expect.arrayContaining(["send_webhook", "describe", "enable_tools"]));
    expect(after).not.toContain("list_teams");
    expect(after).not.toContain("connect_account");
    expect(after).not.toContain("about_sandbox");
    expect(connected.body.message).toContain("enable_tools");
    // Debounced: removing eleven tools and adding the account's is one notification.
    await vi.waitFor(() => expect(changes.length).toBeGreaterThan(0));
    expect(changes).toHaveLength(1);

    // The full tools act for the account with the claimed token.
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json([{ id: "ep1", slug: "sbx1", isEphemeral: false }]));
    const listed = await call("list_endpoints");
    expect(listed.isError).toBe(false);
    const [, init] = fetchSpy.mock.calls[0];
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer whcc_claimed");
  });

  it("gives a client that takes long lists every group once the human connects", async () => {
    const sandbox = fakeSandbox();
    sandbox.waitForClaim.mockResolvedValue(accountClient());
    vi.spyOn(WebhooksCC, "sandbox").mockResolvedValue(sandbox as unknown as SandboxClient);
    const { call, names, changes } = await connect("claude-code");
    // Before an account: the sandbox tools, whatever the client.
    expect(await names()).toEqual(SANDBOX_TOOLS);
    await call("create_endpoint");
    await call("connect_account", { email: "dev@example.com" });
    const connected = await call("wait_for_connection");
    expect(connected.body.message).not.toContain("enable_tools");

    const after = await names();
    expect(after).toHaveLength(ALL_COUNT);
    expect(after).toEqual(expect.arrayContaining(["list_teams", "add_domain", "list_names"]));
    expect(after).not.toContain("enable_tools");
    await vi.waitFor(() => expect(changes.length).toBeGreaterThan(0));
    expect(changes).toHaveLength(1);
  });

  it("keeps only the tools that change nothing in read-only mode, and the connect tools", async () => {
    process.env.WHK_MCP_READ_ONLY = "1";
    try {
      const { names, client } = await connect();
      expect(await names()).toEqual(
        [
          "about_sandbox",
          "connect_account",
          "get_endpoint",
          "get_request",
          "list_endpoints",
          "list_requests",
          "wait_for_connection",
          "wait_for_request",
          "generate_payload_schema",
        ].sort()
      );
      for (const tool of (await client.listTools()).tools) {
        expect(tool.annotations, tool.name).toBeDefined();
      }
    } finally {
      delete process.env.WHK_MCP_READ_ONLY;
    }
  });

  it("starts with the account's tools when WHK_API_KEY is set", async () => {
    process.env.WHK_API_KEY = "whcc_envtest";
    const names = await (await connect()).names();
    expect(names).toContain("send_webhook");
    expect(names).not.toContain("connect_account");
  });

  it("starts with the full tools for a saved connection, and falls back when it is revoked", async () => {
    const file = process.env.WHK_AGENT_FILE!;
    const store = new AgentCredentialStore(file);
    store.save(BASE_URL, "claimed", {
      registration_id: "reg_claimed",
      identity_assertion: "ey.claimed.assertion",
      assertion_expires: new Date(Date.now() + 86_400_000).toISOString(),
      access_token: "whcc_saved",
      access_token_expires: new Date(Date.now() + 3_600_000).toISOString(),
    });
    try {
      const { call, names } = await connect();
      expect(await names()).toHaveLength(CORE_COUNT + 1);

      // The human disconnects the agent: the token dies and the assertion is refused.
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/oauth2/token") {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({ error: "Invalid token" }, { status: 401 });
      });
      const refused = await call("list_endpoints");
      expect(refused.isError).toBe(true);
      await vi.waitFor(async () => expect(await names()).toEqual(SANDBOX_TOOLS));
      expect(store.load(BASE_URL).claimed).toBeNull();
    } finally {
      store.remove(BASE_URL, "claimed");
    }
  });
});
