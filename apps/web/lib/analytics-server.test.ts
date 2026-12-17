import { CaptureError } from "posthog-node";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reportError } from "@/lib/observability";
import {
  auditAnalyticsEvent,
  clientFromUserAgent,
  clientVersionFromUserAgent,
  deliverOrThrow,
  stableEventUuid,
} from "./analytics-server";

vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));

const row = {
  actor_type: "user" as const,
  actor_user_id: "user-1",
  via: "api_key" as const,
  user_agent: "whk-cli/1.7.0",
  action: "endpoint.created",
  outcome: "ok",
  team_id: null,
  target_id: "endpoint-1",
  metadata: { status: 201, kind: "email" },
};

describe("auditAnalyticsEvent", () => {
  it("leaves staff work in the operations center out", () => {
    expect(auditAnalyticsEvent({ ...row, action: "ops.account_viewed" })).toBeNull();
    expect(auditAnalyticsEvent({ ...row, action: "ops.ticket_replied" })).toBeNull();
  });

  it("sends the action as the event, with the client that made it", () => {
    expect(auditAnalyticsEvent(row)).toEqual({
      distinctId: "user-1",
      event: "endpoint.created",
      properties: {
        outcome: "ok",
        via: "api_key",
        client: "cli",
        client_version: "1.7.0",
        status: 201,
        kind: "email",
      },
      groups: undefined,
      personless: false,
    });
  });

  it("keeps addresses, domains, names and refusal messages out", () => {
    const event = auditAnalyticsEvent({
      ...row,
      action: "team.invite_sent",
      team_id: "team-1",
      metadata: {
        invited_email: "a@acme.test",
        verified_host: "mail.acme.test",
        name: "Acme",
        reason: "acme.test is already verified",
        destination: "https://hooks.acme.test/x",
        fields: ["name", "mock_response"],
        seats: 3,
      },
    });
    expect(event?.properties).toEqual({
      outcome: "ok",
      via: "api_key",
      client: "cli",
      client_version: "1.7.0",
      team_id: "team-1",
      fields: ["name", "mock_response"],
      seats: 3,
    });
    expect(event?.groups).toEqual({ team: "team-1" });
  });

  it("counts an agent without an account by its registration, with no person", () => {
    const event = auditAnalyticsEvent({
      ...row,
      actor_type: "agent",
      actor_user_id: null,
      via: null,
      action: "agent.registration.created",
      target_id: "reg-1",
    });
    expect(event?.distinctId).toBe("agent:reg-1");
    expect(event?.personless).toBe(true);
    expect(event?.properties?.client).toBe("cli");
  });

  it("leaves out refused anonymous agents and agent-chosen names", () => {
    const refused = { ...row, actor_type: "agent" as const, actor_user_id: null, via: null };
    expect(auditAnalyticsEvent({ ...refused, outcome: "refused", target_id: null })).toBeNull();
    const ok = auditAnalyticsEvent({ ...refused, metadata: { client_name: "Acme bot" } });
    expect(ok?.properties).not.toHaveProperty("client_name");
  });

  it("names an agent token's client when the client names itself, else counts it as an agent", () => {
    const agent = { ...row, via: "agent_token" as const };
    expect(
      auditAnalyticsEvent({
        ...agent,
        user_agent: "webhooks-cc-mcp-remote/0.58.2 webhooks-cc-sdk/1.20.0",
      })?.properties?.client
    ).toBe("mcp_remote");
    expect(auditAnalyticsEvent({ ...agent, user_agent: "whk-cli/1.7.0" })?.properties?.client).toBe(
      "cli"
    );
    expect(auditAnalyticsEvent({ ...agent, user_agent: "node" })?.properties?.client).toBe("agent");
    expect(auditAnalyticsEvent({ ...agent, user_agent: null })?.properties?.client).toBe("agent");
    expect(
      auditAnalyticsEvent({ ...agent, user_agent: "webhooks-cc-sdk/1.21.0" })?.properties?.client
    ).toBe("typescript_sdk");
  });

  it("removes the email from a deleted account's person", () => {
    const event = auditAnalyticsEvent({ ...row, action: "account.deleted" });
    expect(event?.properties?.$unset).toEqual(["email"]);
  });

  it("skips Polar and system rows", () => {
    expect(auditAnalyticsEvent({ ...row, actor_type: "polar", actor_user_id: null })).toBeNull();
    expect(auditAnalyticsEvent({ ...row, actor_type: "system" })).toBeNull();
  });
});

describe("clientFromUserAgent", () => {
  it.each([
    ["whk-cli/1.7.0", "cli"],
    ["webhooks-cc-python/0.4.0", "python_sdk"],
    ["webhooks-cc-go/0.4.0", "go_sdk"],
    ["webhooks-cc-sdk/1.20.0", "typescript_sdk"],
    ["acme-tool/2.0 webhooks-cc-sdk/1.20.0", "typescript_sdk"],
    ["notwebhooks-cc-sdk/1.21.0", "other"],
    ["webhooks-cc-mcp/1.16.0 webhooks-cc-sdk/1.20.0", "mcp"],
    ["webhooks-cc-mcp-remote/0.58.2 webhooks-cc-sdk/1.20.0", "mcp_remote"],
    ["Zapier", "zapier"],
    ["Make/production", "make"],
    ["Integromat/production", "make"],
    ["Mozilla/5.0 (X11; Linux x86_64)", "browser"],
    [
      "Mozilla/5.0 (Windows NT 10.0; Microsoft Windows 10.0.26100; en-US) PowerShell/7.5.0",
      "powershell",
    ],
    [
      "Mozilla/5.0 (Windows NT; Windows NT 10.0; en-US) WindowsPowerShell/5.1.26100.1",
      "powershell",
    ],
    ["node", "node"],
    ["axios/1.7.9", "node"],
    ["Bun/1.2.0", "bun"],
    ["Deno/2.1.4", "deno"],
    ["curl/8.5.0", "curl"],
    ["Wget/1.21.4", "wget"],
    ["wget2/2.1.0", "wget"],
    ["HTTPie/3.2.4", "httpie"],
    ["PostmanRuntime/7.43.0", "postman"],
    ["insomnia/10.3.0", "insomnia"],
    ["python-requests/2.32.3", "python"],
    ["python-httpx/0.28.1", "python"],
    ["Python-urllib/3.12", "python"],
    ["Python/3.12 aiohttp/3.11.11", "python"],
    ["Go-http-client/1.1", "go"],
    ["Java/21.0.5", "java"],
    ["Java-http-client/21.0.5", "java"],
    ["okhttp/4.12.0", "java"],
    ["Ruby", "ruby"],
    ["Faraday v2.12.2", "ruby"],
    ["GuzzleHttp/7", "php"],
    ["acme-poller/1.0", "other"],
    [null, "unknown"],
  ])("%s is %s", (userAgent, client) => {
    expect(clientFromUserAgent(userAgent)).toBe(client);
  });
});

describe("clientVersionFromUserAgent", () => {
  it.each([
    ["whk-cli/1.11.0", "1.11.0"],
    ["whk-cli/edge", null],
    ["webhooks-cc-python/0.6.0", "0.6.0"],
    ["webhooks-cc-go/0.6.0", "0.6.0"],
    ["acme-tool/2.0 webhooks-cc-sdk/1.22.0", "1.22.0"],
    ["webhooks-cc-mcp/1.18.0 webhooks-cc-sdk/1.22.0", "1.18.0"],
    ["webhooks-cc-mcp-remote/0.85.0 webhooks-cc-sdk/1.22.0", "0.85.0"],
    ["Mozilla/5.0 (X11; Linux x86_64)", null],
    ["curl/8.5.0", null],
    ["whk-cli/1.11.0 (linux; x86_64)", "1.11.0"],
    ["webhooks-cc-python/0.6.0rc1", "0.6.0rc1"],
    ["whk-cli/1.0.0@evil.example", null],
    ["whk-cli/1.0.0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", null],
    [null, null],
  ])("%s is %s", (userAgent, version) => {
    expect(clientVersionFromUserAgent(userAgent)).toBe(version);
  });
});

describe("stableEventUuid", () => {
  it("is a version 8 UUID that depends only on the name", () => {
    const id = stableEventUuid("daily:user-1:2026-11-01");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(stableEventUuid("daily:user-1:2026-11-01")).toBe(id);
    expect(stableEventUuid("daily:user-1:2026-11-02")).not.toBe(id);
  });
});

describe("deliverOrThrow", () => {
  beforeEach(() => vi.mocked(reportError).mockClear());
  type Listener = (payload: unknown) => void;

  /**
   * A client that, on flush, settles the queued ids it is told to and reports
   * the given errors, as posthog-node 6 does.
   */
  function fakeClient(opts: { settle?: (queued: string[]) => string[]; errors?: unknown[] } = {}) {
    const listeners = new Map<string, Set<Listener>>();
    const queued: string[] = [];
    const emit = (event: string, payload: unknown) => {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    };
    return {
      queued,
      sendEarly: (sent: string[]) =>
        emit(
          "flush",
          sent.map((uuid) => ({ uuid }))
        ),
      listening: () => [...listeners.values()].reduce((n, set) => n + set.size, 0),
      on: (event: string, listener: Listener) => {
        const set = listeners.get(event) ?? new Set<Listener>();
        set.add(listener);
        listeners.set(event, set);
        return () => set.delete(listener);
      },
      flush: async () => {
        const settled = (opts.settle ?? ((ids) => ids))(queued);
        emit(
          "flush",
          settled.map((uuid) => ({ uuid, event: "x" }))
        );
        for (const error of opts.errors ?? []) emit("error", error);
      },
    };
  }

  const captureError = (fields: Partial<ConstructorParameters<typeof CaptureError>[0]>) =>
    new CaptureError({
      endpoint: "/i/v1/analytics/events",
      requestId: "req-1",
      drops: [],
      retryExhausted: [],
      ...fields,
    });

  const ids = ["a", "b"];

  it("resolves once every event was sent, and stops listening", async () => {
    const client = fakeClient();
    await expect(
      deliverOrThrow(client as never, ids, () => client.queued.push(...ids))
    ).resolves.toBeUndefined();
    expect(client.listening()).toBe(0);
  });

  it("rejects when a batch failed, though flush itself resolved", async () => {
    const client = fakeClient({
      errors: [captureError({ retryExhausted: ["a"], cause: new Error("HTTP 500") })],
    });
    await expect(
      deliverOrThrow(client as never, ids, () => client.queued.push(...ids))
    ).rejects.toThrow(/PostHog did not take 1 batch/);
    expect(client.listening()).toBe(0);
  });

  it("rejects when events went back into the queue without an error", async () => {
    // A request that got no answer: posthog-node keeps its events queued.
    const client = fakeClient({ settle: () => [] });
    await expect(
      deliverOrThrow(client as never, ids, () => client.queued.push(...ids))
    ).rejects.toThrow(/2 event\(s\) did not reach PostHog/);
  });

  it("counts events a batch sent on its own while they were queued", async () => {
    // flushAt was reached: "a" left in a batch of its own before flush.
    const client = fakeClient({ settle: () => ["b"] });
    await expect(
      deliverOrThrow(client as never, ids, () => {
        client.queued.push(...ids);
        client.sendEarly(["a"]);
      })
    ).resolves.toBeUndefined();
  });

  it("reports events PostHog refused one by one instead of sending them again", async () => {
    const client = fakeClient({
      settle: () => ["b"],
      errors: [captureError({ drops: [{ uuid: "a", details: "invalid_options" }] })],
    });
    await expect(
      deliverOrThrow(client as never, ids, () => client.queued.push(...ids))
    ).resolves.toBeUndefined();
    expect(reportError).toHaveBeenCalledWith("[analytics] PostHog refused events", undefined, {
      count: 1,
      reasons: "invalid_options",
    });
  });

  it("rejects when the SDK dropped one of ours itself, as with a full queue", async () => {
    const client = fakeClient({
      settle: () => ["b"],
      errors: [captureError({ requestId: "", drops: [{ uuid: "a", details: "queue full" }] })],
    });
    await expect(
      deliverOrThrow(client as never, ids, () => client.queued.push(...ids))
    ).rejects.toThrow(/PostHog did not take/);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("leaves failures of other callers' events on the shared client alone", async () => {
    const client = fakeClient({
      settle: () => ids,
      errors: [
        captureError({ retryExhausted: ["z"], cause: new Error("HTTP 500") }),
        captureError({ requestId: "", drops: [{ uuid: "y", details: "queue full" }] }),
        captureError({ drops: [{ uuid: "x", details: "invalid_options" }] }),
      ],
    });
    await expect(
      deliverOrThrow(client as never, ids, () => client.queued.push(...ids))
    ).resolves.toBeUndefined();
    expect(reportError).not.toHaveBeenCalled();
  });

  it("rejects when a copy of ours was dropped as a duplicate of one still queued", async () => {
    const client = fakeClient({
      errors: [captureError({ drops: [{ uuid: "a", details: "duplicate_event_uuid" }] })],
    });
    await expect(
      deliverOrThrow(client as never, ids, () => client.queued.push(...ids))
    ).rejects.toThrow(/PostHog did not take/);
    expect(reportError).not.toHaveBeenCalled();
  });
});
