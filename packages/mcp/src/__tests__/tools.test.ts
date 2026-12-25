import { describe, it, expect, vi } from "vitest";
import { createHmac } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  ApprovalDeniedError,
  ApprovalExpiredError,
  NotFoundError,
  RateLimitError,
  TimeoutError,
  WebhooksCC,
  WebhooksCCError,
  buildEmailJson,
  type EmailCapture,
  type EmailRequest,
  type Request,
  type WaitForAllOptions,
} from "@webhooks-cc/sdk";
import { registerResources } from "../resources";
import {
  registerTools,
  signingFailure,
  summarizeResponse,
  toolWords,
  type ToolServer,
} from "../tools";

const EXPECTED_TOOLS = [
  "create_endpoint",
  "list_endpoints",
  "get_endpoint",
  "favorite_endpoint",
  "update_endpoint",
  "preview_layouts",
  "list_layout_templates",
  "add_layout_template",
  "preview_email_fields",
  "preview_response",
  "list_destinations",
  "add_destination",
  "update_destination",
  "remove_destination",
  "preview_destination",
  "delete_endpoint",
  "create_endpoints",
  "delete_endpoints",
  "send_webhook",
  "list_requests",
  "search_requests",
  "count_requests",
  "get_request",
  "wait_for_request",
  "wait_for_requests",
  "replay_request",
  "compare_requests",
  "generate_payload_schema",
  "extract_from_request",
  "verify_signature",
  "clear_requests",
  "send_to",
  "preview_webhook",
  "list_provider_templates",
  "get_usage",
  "test_webhook_flow",
  "describe",
  "list_teams",
  "list_team_members",
  "share_endpoint",
  "unshare_endpoint",
  "create_team",
  "rename_team",
  "delete_team",
  "remove_team_member",
  "leave_team",
  "withdraw_invite",
  "invite_to_team",
  "list_invites",
  "answer_invite",
  "quote_team_change",
  "list_emails",
  "get_email",
  "wait_for_email",
  "send_test_email",
  "render_email",
  "configure_forwarding",
  "get_forwarding_secret",
  "test_forwarding",
  "list_deliveries",
  "redeliver",
  "get_billing",
  "change_plan",
  "set_seats",
  "change_addons",
  "cancel_subscription",
  "resume_subscription",
  "get_agent_budget",
  "set_agent_budget",
  "list_api_keys",
  "create_api_key",
  "wait_for_approval",
  "create_checkout",
  "wait_for_checkout",
  "cancel_checkout",
  "revoke_api_key",
  "rename_account",
  "list_connected_agents",
  "disconnect_agent",
  "list_share_links",
  "create_share_link",
  "revoke_share_link",
  "list_domains",
  "add_domain",
  "verify_domain",
  "route_domain",
  "remove_domain",
  "list_google_connections",
  "connect_google",
  "pick_spreadsheet",
  "create_spreadsheet",
  "list_sheet_tabs",
  "disconnect_google",
  "ai_setup_status",
  "ai_setup",
  "share_port",
  "list_shares",
  "stop_share",
  "share_requests",
  "list_names",
  "reserve_name",
  "release_name",
  "set_name_password",
  "clear_name_password",
];

type RegisteredTool = {
  description: string;
  schema: unknown;
  handler: (args: unknown) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
  }>;
  meta?: Record<string, unknown>;
};

function makeRequest(overrides: Partial<Request> = {}): Request {
  return {
    id: "req_123",
    endpointId: "ep_123",
    method: "POST",
    path: "/webhooks/github",
    headers: { "content-type": "application/json" },
    body: '{"marker":"left","data":{"object":{"id":"a"}}}',
    queryParams: {},
    contentType: "application/json",
    ip: "127.0.0.1",
    size: 42,
    receivedAt: 1700000000000,
    ...overrides,
  };
}

function createMockClient(overrides: Partial<WebhooksCC> = {}): WebhooksCC {
  return {
    endpoints: {
      create: vi.fn(),
      list: vi.fn(),
      get: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      favorite: vi.fn(),
      unfavorite: vi.fn(),
      send: vi.fn(),
      sendTemplate: vi.fn(),
      ...(overrides.endpoints ?? {}),
    },
    requests: {
      list: vi.fn(),
      listPaginated: vi.fn(),
      get: vi.fn(),
      waitFor: vi.fn(),
      waitForAll: vi.fn(),
      subscribe: vi.fn(),
      replay: vi.fn(),
      search: vi.fn(),
      searchPage: vi.fn(),
      count: vi.fn(),
      countPage: vi.fn(),
      clear: vi.fn(),
      export: vi.fn(),
      ...(overrides.requests ?? {}),
    },
    templates: {
      listProviders: vi
        .fn()
        .mockReturnValue([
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
        ]),
      get: vi.fn((provider: string) => ({ provider, templates: [], secretRequired: true })),
      ...(overrides.templates ?? {}),
    },
    usage: vi.fn(),
    teams: {
      list: vi.fn(async () => []),
      members: vi.fn(),
      share: vi.fn(),
      unshare: vi.fn(),
      invite: vi.fn(),
      invites: { list: vi.fn(), accept: vi.fn(), decline: vi.fn() },
      ...(overrides.teams ?? {}),
    },
    shares: {
      list: vi.fn(),
      stop: vi.fn(),
      requests: vi.fn(),
      start: vi.fn(),
      ...(overrides.shares ?? {}),
    },
    names: {
      list: vi.fn(),
      reserve: vi.fn(),
      release: vi.fn(),
      setPassword: vi.fn(),
      clearPassword: vi.fn(),
      ...(overrides.names ?? {}),
    },
    emails: {
      address: vi.fn((slug: string, tag?: string) =>
        tag ? `${slug}+${tag}@mailhooks.cc` : `${slug}@mailhooks.cc`
      ),
      list: vi.fn(),
      get: vi.fn(),
      latest: vi.fn(),
      waitFor: vi.fn(),
      waitForAll: vi.fn(),
      sendTest: vi.fn(),
      toJson: vi.fn(),
      ...(overrides.emails ?? {}),
    },
    forwarding: {
      configure: vi.fn(),
      secret: vi.fn(),
      rotateSecret: vi.fn(),
      test: vi.fn(),
      deliveries: vi.fn(),
      emailDeliveries: vi.fn(),
      redeliver: vi.fn(),
      ...(overrides.forwarding ?? {}),
    },
    flow: vi.fn(),
    sendTo: vi.fn(),
    buildRequest: vi.fn(),
    describe: vi.fn(),
    ...(overrides as object),
  } as unknown as WebhooksCC;
}

function getRegisteredTools(
  client: WebhooksCC,
  options: { remote?: boolean } = {}
): Record<string, RegisteredTool> {
  const tools: Record<string, RegisteredTool> = {};
  const server: ToolServer = {
    tool(name, description, schema, handler, _annotations, meta) {
      tools[name] = { description, schema, handler: handler as RegisteredTool["handler"], meta };
      return { remove() {} };
    },
  };
  registerTools(server, client, options);
  return tools;
}

function parseJsonResult(result: { content: Array<{ text: string }> }) {
  expect(result.content).toHaveLength(1);
  return JSON.parse(result.content[0].text);
}

describe("summarizeResponse", () => {
  it("keeps a reason phrase the answer carried", async () => {
    const summary = await summarizeResponse(
      new Response("ok", { status: 202, statusText: "Accepted" })
    );
    expect(summary).toEqual({ status: 202, statusText: "Accepted", body: "ok" });
  });

  it("leaves statusText out when the answer had none, never making one up", async () => {
    const summary = await summarizeResponse(new Response("ok", { status: 200 }));
    expect(summary).toEqual({ status: 200, body: "ok" });
    expect(summary).not.toHaveProperty("statusText");
  });
});

describe("registerTools", () => {
  it("leaves out local-only tools on the hosted server and caps its waits", async () => {
    const waitFor = vi.fn().mockResolvedValue({ id: "req1", method: "POST", headers: {} });
    const client = createMockClient({ requests: { waitFor } as unknown as WebhooksCC["requests"] });
    const tools = getRegisteredTools(client, { remote: true });
    expect(Object.keys(tools)).toHaveLength(101);
    expect(tools).not.toHaveProperty("send_to");
    expect(tools).not.toHaveProperty("replay_request");
    expect(tools).not.toHaveProperty("share_port");
    // Everything else about sharing works from the hosted server too: an
    // agent never needs the dashboard for names, passwords or the log.
    for (const name of [
      "list_shares",
      "stop_share",
      "share_requests",
      "list_names",
      "reserve_name",
      "release_name",
      "set_name_password",
      "clear_name_password",
    ]) {
      expect(tools).toHaveProperty(name);
    }

    expect(tools.send_webhook.description).toContain("Cloudflare address");
    // targetUrl would post from webhooks.cc's network: the hosted server
    // never offers it, and the local server still does.
    const local = getRegisteredTools(createMockClient());
    for (const name of ["render_email", "test_webhook_flow"]) {
      expect(Object.keys(tools[name].schema as object), name).not.toContain("targetUrl");
      expect(tools[name].description, name).not.toContain("targetUrl");
      expect(Object.keys(local[name].schema as object), name).toContain("targetUrl");
      expect(local[name].description, name).toContain("targetUrl");
    }
    expect(local.send_webhook.description).not.toContain("Cloudflare");

    await tools.wait_for_request.handler({ endpointSlug: "abc", timeout: "10m" });
    expect(waitFor).toHaveBeenCalledWith("abc", expect.objectContaining({ timeout: 50_000 }));
    await tools.wait_for_request.handler({
      endpointSlug: "abc",
      timeout: "1.5h",
      pollInterval: "10ms",
    });
    expect(waitFor).toHaveBeenLastCalledWith(
      "abc",
      expect.objectContaining({ timeout: 50_000, pollInterval: 1_000 })
    );
    await tools.wait_for_request.handler({ endpointSlug: "abc", timeout: "20s" });
    expect(waitFor).toHaveBeenLastCalledWith(
      "abc",
      expect.objectContaining({ timeout: 20_000, pollInterval: 1_000 })
    );
    await tools.wait_for_request.handler({ endpointSlug: "abc", pollInterval: 1e12 });
    expect(waitFor).toHaveBeenLastCalledWith(
      "abc",
      expect.objectContaining({ pollInterval: 50_000 })
    );
    const bad = await tools.wait_for_request.handler({ endpointSlug: "abc", timeout: "soon" });
    expect(bad.isError).toBe(true);
  });

  it("registers all wrapper and legacy tools", () => {
    const tools = getRegisteredTools(createMockClient());

    expect(Object.keys(tools)).toHaveLength(104);
    for (const name of EXPECTED_TOOLS) {
      expect(tools).toHaveProperty(name);
    }
  });

  it("registers descriptions and schemas for every tool", () => {
    const tools = getRegisteredTools(createMockClient());

    for (const tool of Object.values(tools)) {
      expect(typeof tool.description).toBe("string");
      expect(tool.description.length).toBeGreaterThan(10);
      expect(typeof tool.schema).toBe("object");
      expect(tool.schema).not.toBeNull();
      expect(typeof tool.handler).toBe("function");
    }
  });

  it("returns structured not_found MCP errors", async () => {
    const tools = getRegisteredTools(
      createMockClient({
        endpoints: {
          get: vi.fn(async () => {
            const error = new NotFoundError(
              "Endpoint not found: Use client.endpoints.list() to see available endpoints."
            );
            error.apiMessage = "Endpoint not found";
            error.path = "/endpoints/missing";
            throw error;
          }),
        } as unknown as WebhooksCC["endpoints"],
      })
    );

    const result = await tools.get_endpoint.handler({ slug: "missing" });
    expect(result.isError).toBe(true);

    const error = parseJsonResult(result);
    expect(error).toEqual({
      error: true,
      code: "not_found",
      message: "Endpoint not found",
      hint: "list_endpoints lists your endpoints and their slugs.",
      retryAfter: null,
    });
  });

  it("previews a response with unsaved rules", async () => {
    const previewResponse = vi.fn().mockResolvedValue({ rule: { index: 0, name: null } });
    const tools = getRegisteredTools(
      createMockClient({ endpoints: { previewResponse } as unknown as WebhooksCC["endpoints"] })
    );
    const rules = [
      {
        conditions: [{ field: "path", op: "regex", value: "^/v[0-9]+/" }],
        response: { status: 202, body: '{"id": "{{ uuid }}"}', headers: {} },
      },
    ];
    await tools.preview_response.handler({ slug: "acme", responseRules: rules });
    expect(previewResponse).toHaveBeenCalledWith("acme", { responseRules: rules });
  });

  it("adds a destination with a filter and a template", async () => {
    const create = vi.fn().mockResolvedValue({ id: "d1" });
    const tools = getRegisteredTools(
      createMockClient({ destinations: { create } } as unknown as Partial<WebhooksCC>)
    );
    const schema = z.object(tools.add_destination.schema as z.ZodRawShape);
    const args = schema.parse({
      slug: "acme",
      url: "https://api.example.com/in",
      format: "template",
      bodyTemplate: { event: "{{ json.type }}" },
      filter: { conditions: [{ field: "email", op: "contains", name: "subject", value: "code" }] },
      throttleSeconds: 1,
    });
    await tools.add_destination.handler(args);
    expect(create).toHaveBeenCalledWith("acme", {
      url: "https://api.example.com/in",
      format: "template",
      bodyTemplate: { event: "{{ json.type }}" },
      filter: { conditions: [{ field: "email", op: "contains", name: "subject", value: "code" }] },
      throttleSeconds: 1,
    });
    expect(
      schema.safeParse({
        slug: "acme",
        url: "https://api.example.com/in",
        filter: { conditions: [{ field: "email", op: "contains", name: "body", value: "x" }] },
      }).success
    ).toBe(false);
  });

  describe("Google Sheets destinations", () => {
    const connectionId = "4b3a2f1e-0d9c-4b8a-9f7e-6d5c4b3a2f1e";
    const spreadsheetId = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
    const columns = [
      { header: "Received", value: "{{ receivedAt }}" },
      { header: "Subject", value: "{{ subject }}" },
    ];

    const savedSheets = {
      id: "d1",
      format: "sheets",
      url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
      config: { connectionId, spreadsheetId, sheet: "Orders", rows: "line_items", columns },
    };

    function sheetsTools(current: Record<string, unknown> = savedSheets) {
      const create = vi.fn().mockResolvedValue({ id: "d1", format: "sheets" });
      const update = vi.fn().mockResolvedValue({ id: "d1", format: "sheets" });
      const get = vi.fn().mockResolvedValue(current);
      const createSpreadsheet = vi.fn().mockResolvedValue({ id: spreadsheetId });
      const tools = getRegisteredTools(
        createMockClient({
          destinations: { create, update, get },
          google: { createSpreadsheet },
        } as unknown as Partial<WebhooksCC>)
      );
      return { tools, create, update, get, createSpreadsheet };
    }

    it("adds one with its config and the spreadsheet's URL", async () => {
      const { tools, create } = sheetsTools();
      const schema = z.object(tools.add_destination.schema as z.ZodRawShape);
      const args = schema.parse({
        slug: "acme",
        format: "sheets",
        email: true,
        http: false,
        config: { connectionId, spreadsheetId, columns },
      });
      const result = await tools.add_destination.handler(args);
      expect(result.isError).toBeUndefined();
      expect(create).toHaveBeenCalledWith("acme", {
        format: "sheets",
        email: true,
        http: false,
        config: { connectionId, spreadsheetId, sheet: "Sheet1", rows: "email", columns },
        url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
      });
    });

    it("refuses a Sheets destination without config, config without sheets, and a url", async () => {
      const { tools, create } = sheetsTools();
      const schema = z.object(tools.add_destination.schema as z.ZodRawShape);
      const config = { connectionId, spreadsheetId, columns };
      const cases = [
        { args: { slug: "acme", format: "sheets" }, message: 'format "sheets" needs config' },
        { args: { slug: "acme", config }, message: 'pass format: "sheets"' },
        {
          args: { slug: "acme", format: "json", url: "https://api.example.com/in", config },
          message: 'pass format: "sheets"',
        },
        {
          args: { slug: "acme", format: "sheets", url: "https://api.example.com/in", config },
          message: "leave url out",
        },
        { args: { slug: "acme", format: "json" }, message: "Pass the url" },
      ];
      for (const { args, message } of cases) {
        const result = await tools.add_destination.handler(schema.parse(args));
        expect(result.isError).toBe(true);
        expect(parseJsonResult(result).message).toContain(message);
      }
      expect(create).not.toHaveBeenCalled();
    });

    it("checks the config's ids and columns, and offers no file drops", () => {
      const { tools } = sheetsTools();
      const schema = z.object(tools.add_destination.schema as z.ZodRawShape);
      const parse = (config: unknown, format = "sheets") =>
        schema.safeParse({ slug: "acme", format, config }).success;
      expect(parse({ connectionId, spreadsheetId, columns })).toBe(true);
      expect(parse({ connectionId: "conn_1", spreadsheetId, columns })).toBe(false);
      expect(parse({ connectionId, spreadsheetId: "short", columns })).toBe(false);
      expect(parse({ connectionId, spreadsheetId, columns: [] })).toBe(false);
      expect(parse({ connectionId, spreadsheetId, columns: [{ header: " ", value: "x" }] })).toBe(
        false
      );
      expect(parse({ connectionId, spreadsheetId, rows: "attachments", columns })).toBe(false);
      expect(
        parse(
          {
            connectionId,
            spreadsheetId,
            columns: Array.from({ length: 51 }, (_, i) => ({ header: `c${i}`, value: "x" })),
          },
          "sheets"
        )
      ).toBe(false);
      expect(
        schema.safeParse({ slug: "acme", url: "https://api.example.com/in", format: "file_drop" })
          .success
      ).toBe(false);
      const preview = z.object(tools.preview_destination.schema as z.ZodRawShape);
      expect(
        preview.safeParse({ slug: "acme", destination: { format: "file_drop" } }).success
      ).toBe(false);
    });

    it("keeps a Sheets destination's tab and row mode when a change leaves them out", async () => {
      const { tools, update, get } = sheetsTools();
      const schema = z.object(tools.update_destination.schema as z.ZodRawShape);
      const newColumns = [{ header: "From", value: "{{ from.address }}" }];
      const result = await tools.update_destination.handler(
        schema.parse({
          slug: "acme",
          destinationId: "d1",
          format: "sheets",
          config: { connectionId, spreadsheetId, columns: newColumns },
        })
      );
      expect(result.isError).toBeUndefined();
      expect(get).toHaveBeenCalledWith("acme", "d1");
      expect(update).toHaveBeenCalledWith("acme", "d1", {
        format: "sheets",
        config: {
          connectionId,
          spreadsheetId,
          sheet: "Orders",
          rows: "line_items",
          columns: newColumns,
        },
        url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
      });
    });

    it("gives a destination that becomes a Sheets one the defaults", async () => {
      const { tools, update } = sheetsTools({
        id: "d1",
        format: "json",
        url: "https://api.example.com/in",
        config: null,
      });
      const schema = z.object(tools.update_destination.schema as z.ZodRawShape);
      await tools.update_destination.handler(
        schema.parse({
          slug: "acme",
          destinationId: "d1",
          format: "sheets",
          config: { connectionId, spreadsheetId, columns },
        })
      );
      expect(update).toHaveBeenCalledWith("acme", "d1", {
        format: "sheets",
        config: { connectionId, spreadsheetId, sheet: "Sheet1", rows: "email", columns },
        url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
      });
    });

    it("refuses a url for a destination that is or stays a Sheets one", async () => {
      const { tools, update } = sheetsTools();
      const schema = z.object(tools.update_destination.schema as z.ZodRawShape);
      const url = "https://api.example.com/in";
      for (const args of [
        { slug: "acme", destinationId: "d1", url },
        { slug: "acme", destinationId: "d1", url, format: "sheets" },
      ]) {
        const result = await tools.update_destination.handler(schema.parse(args));
        expect(result.isError).toBe(true);
        expect(parseJsonResult(result).message).toContain("leave url out");
      }
      expect(update).not.toHaveBeenCalled();
    });

    it("moves a Sheets destination to another format only with a url, clearing its config", async () => {
      const { tools, update, get } = sheetsTools();
      const schema = z.object(tools.update_destination.schema as z.ZodRawShape);
      const url = "https://api.example.com/in";

      const withoutUrl = await tools.update_destination.handler(
        schema.parse({ slug: "acme", destinationId: "d1", format: "json" })
      );
      expect(withoutUrl.isError).toBe(true);
      expect(parseJsonResult(withoutUrl).message).toContain("pass the url to send to");
      expect(update).not.toHaveBeenCalled();

      await tools.update_destination.handler(
        schema.parse({ slug: "acme", destinationId: "d1", url, format: "json" })
      );
      expect(get).toHaveBeenCalledWith("acme", "d1");
      expect(update).toHaveBeenCalledWith("acme", "d1", { url, format: "json", config: null });
    });

    it("needs config for format sheets unless the destination is a Sheets one", async () => {
      const json = sheetsTools({ id: "d1", format: "json", config: null });
      const jsonSchema = z.object(json.tools.update_destination.schema as z.ZodRawShape);
      const refused = await json.tools.update_destination.handler(
        jsonSchema.parse({ slug: "acme", destinationId: "d1", format: "sheets" })
      );
      expect(refused.isError).toBe(true);
      expect(parseJsonResult(refused).message).toContain('format "sheets" needs config');
      expect(json.update).not.toHaveBeenCalled();

      // Already a Sheets destination: format "sheets" alone changes nothing.
      const sheets = sheetsTools();
      const sheetsSchema = z.object(sheets.tools.update_destination.schema as z.ZodRawShape);
      await sheets.tools.update_destination.handler(
        sheetsSchema.parse({ slug: "acme", destinationId: "d1", format: "sheets", name: "Orders" })
      );
      expect(sheets.update).toHaveBeenCalledWith("acme", "d1", {
        format: "sheets",
        name: "Orders",
      });
    });

    it("leaves a file drop's target alone and changes its other settings", async () => {
      const { tools, update } = sheetsTools({
        id: "d1",
        format: "file_drop",
        url: "sftp://files.example.com/in",
        config: { protocol: "sftp", host: "files.example.com" },
      });
      const schema = z.object(tools.update_destination.schema as z.ZodRawShape);
      for (const change of [
        { format: "json" },
        { url: "https://api.example.com/in" },
        { format: "json", url: "https://api.example.com/in" },
        { format: "sheets", config: { connectionId, spreadsheetId, columns } },
      ]) {
        const result = await tools.update_destination.handler(
          schema.parse({ slug: "acme", destinationId: "d1", ...change })
        );
        expect(result.isError, JSON.stringify(change)).toBe(true);
        expect(parseJsonResult(result).message).toContain(
          "are changed in the dashboard, the SDK or the API"
        );
      }
      expect(update).not.toHaveBeenCalled();

      const settings = { name: "Nightly drop", enabled: false, delaySeconds: 60 };
      const result = await tools.update_destination.handler(
        schema.parse({ slug: "acme", destinationId: "d1", ...settings })
      );
      expect(result.isError).toBeUndefined();
      expect(update).toHaveBeenCalledWith("acme", "d1", settings);
    });

    it("keeps the tab only on the same spreadsheet", async () => {
      const { tools, update } = sheetsTools();
      const schema = z.object(tools.update_destination.schema as z.ZodRawShape);
      const otherSpreadsheet = "1ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210";
      await tools.update_destination.handler(
        schema.parse({
          slug: "acme",
          destinationId: "d1",
          format: "sheets",
          config: { connectionId, spreadsheetId: otherSpreadsheet, columns },
        })
      );
      expect(update).toHaveBeenCalledWith("acme", "d1", {
        format: "sheets",
        config: {
          connectionId,
          spreadsheetId: otherSpreadsheet,
          sheet: "Sheet1",
          rows: "line_items",
          columns,
        },
        url: `https://docs.google.com/spreadsheets/d/${otherSpreadsheet}/edit`,
      });
    });

    it("lets a url change on a destination that is not a Sheets one", async () => {
      const { tools, update } = sheetsTools({ id: "d1", format: "json", config: null });
      const schema = z.object(tools.update_destination.schema as z.ZodRawShape);
      const url = "https://api.example.com/v2";
      await tools.update_destination.handler(
        schema.parse({ slug: "acme", destinationId: "d1", url })
      );
      expect(update).toHaveBeenCalledWith("acme", "d1", { url });
    });

    it("replaces a Sheets destination's config only with format sheets", async () => {
      const { tools, update } = sheetsTools();
      const schema = z.object(tools.update_destination.schema as z.ZodRawShape);
      const config = { connectionId, spreadsheetId, sheet: "Orders", rows: "line_items", columns };
      await tools.update_destination.handler(
        schema.parse({ slug: "acme", destinationId: "d1", format: "sheets", config })
      );
      expect(update).toHaveBeenCalledWith("acme", "d1", {
        format: "sheets",
        config,
        url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
      });

      update.mockClear();
      const missingFormat = await tools.update_destination.handler(
        schema.parse({ slug: "acme", destinationId: "d1", config })
      );
      expect(missingFormat.isError).toBe(true);
      expect(update).not.toHaveBeenCalled();

      await tools.update_destination.handler(
        schema.parse({ slug: "acme", destinationId: "d1", name: "Orders sheet" })
      );
      expect(update).toHaveBeenCalledWith("acme", "d1", { name: "Orders sheet" });
    });

    it("writes the header row into a picked spreadsheet", async () => {
      const { tools, createSpreadsheet } = sheetsTools();
      const schema = z.object(tools.create_spreadsheet.schema as z.ZodRawShape);
      await tools.create_spreadsheet.handler(
        schema.parse({ connectionId, spreadsheetId, headers: ["Received", "Subject"] })
      );
      expect(createSpreadsheet).toHaveBeenCalledWith({
        connectionId,
        title: undefined,
        spreadsheetId,
        sheet: undefined,
        headers: ["Received", "Subject"],
      });
    });

    it("refuses an empty or malformed spreadsheetId, and a title with one", async () => {
      const { tools, createSpreadsheet } = sheetsTools();
      const schema = z.object(tools.create_spreadsheet.schema as z.ZodRawShape);
      const headers = ["Received"];
      expect(schema.safeParse({ connectionId, spreadsheetId: "", headers }).success).toBe(false);
      expect(schema.safeParse({ connectionId, spreadsheetId: "a/b", headers }).success).toBe(false);
      const result = await tools.create_spreadsheet.handler(
        schema.parse({ connectionId, spreadsheetId, title: "Orders", headers })
      );
      expect(result.isError).toBe(true);
      expect(parseJsonResult(result).message).toContain("leave it out with spreadsheetId");
      expect(createSpreadsheet).not.toHaveBeenCalled();

      await tools.create_spreadsheet.handler(
        schema.parse({ connectionId, title: "Orders", headers })
      );
      expect(createSpreadsheet).toHaveBeenCalledWith({
        connectionId,
        title: "Orders",
        sheet: undefined,
        headers,
      });
    });
  });

  it("sets and clears an endpoint's agent repository", async () => {
    const update = vi.fn().mockResolvedValue({ slug: "acme", agentRepo: "acme/api" });
    const tools = getRegisteredTools(
      createMockClient({ endpoints: { update } as unknown as WebhooksCC["endpoints"] })
    );
    const schema = z.object(tools.update_endpoint.schema as z.ZodRawShape);
    expect(schema.safeParse({ slug: "acme", agentRepo: "acme/api" }).success).toBe(true);
    expect(schema.safeParse({ slug: "acme", agentRepo: null }).success).toBe(true);
    // Read as the API reads it: trimmed, ".git" dropped, "" clears.
    for (const agentRepo of [" acme/api ", "acme/api.git", "", "  "]) {
      expect(schema.safeParse({ slug: "acme", agentRepo }).success).toBe(true);
    }
    for (const agentRepo of [
      "acme",
      "https://github.com/acme/api",
      "-acme/api",
      "acme/..",
      "acme/.",
      "acme/.git",
      "acme/api.",
      "acme/api.git.git",
    ]) {
      expect(schema.safeParse({ slug: "acme", agentRepo }).success).toBe(false);
    }
    await tools.update_endpoint.handler({ slug: "acme", agentRepo: "acme/api" });
    expect(update).toHaveBeenCalledWith("acme", expect.objectContaining({ agentRepo: "acme/api" }));
    await tools.update_endpoint.handler({ slug: "acme", agentRepo: " acme/api.git " });
    expect(update).toHaveBeenLastCalledWith(
      "acme",
      expect.objectContaining({ agentRepo: "acme/api" })
    );
    await tools.update_endpoint.handler({ slug: "acme", agentRepo: "" });
    expect(update).toHaveBeenLastCalledWith("acme", expect.objectContaining({ agentRepo: null }));
    await tools.update_endpoint.handler({ slug: "acme", agentRepo: null });
    expect(update).toHaveBeenLastCalledWith("acme", expect.objectContaining({ agentRepo: null }));
  });

  it("checks rule conditions with the SDK's rule language", () => {
    const tools = getRegisteredTools(createMockClient());
    const schema = z.object(tools.update_endpoint.schema as z.ZodRawShape);
    const ok = schema.safeParse({
      slug: "acme",
      responseRules: [
        {
          conditions: [{ field: "body_path", op: "gte", path: "data.amount", value: "100" }],
          response: { status: 200 },
        },
      ],
    });
    expect(ok.success).toBe(true);
    const filterOnly = schema.safeParse({
      slug: "acme",
      responseRules: [
        {
          conditions: [{ field: "signature", op: "eq", value: "verified" }],
          response: { status: 200 },
        },
      ],
    });
    expect(filterOnly.success).toBe(false);
    const notANumber = schema.safeParse({
      slug: "acme",
      responseRules: [
        { conditions: [{ field: "size", op: "gt", value: "big" }], response: { status: 200 } },
      ],
    });
    expect(notANumber.success).toBe(false);
  });

  it("returns structured rate limit errors with retryAfter", async () => {
    const tools = getRegisteredTools(
      createMockClient({
        usage: vi.fn(async () => {
          throw new RateLimitError(12);
        }),
      })
    );

    const result = await tools.get_usage.handler({});
    expect(result.isError).toBe(true);

    const error = parseJsonResult(result);
    expect(error.code).toBe("rate_limited");
    expect(error.retryAfter).toBe(12);
  });

  it("returns provider metadata from list_provider_templates", async () => {
    const tools = getRegisteredTools(createMockClient());
    const result = await tools.list_provider_templates.handler({ provider: "stripe" });

    expect(parseJsonResult(result)).toEqual([
      { provider: "stripe", templates: [], secretRequired: true },
    ]);
  });

  it("exposes Typeform in provider template listings", async () => {
    const tools = getRegisteredTools(createMockClient());
    const result = await tools.list_provider_templates.handler({});

    expect(
      parseJsonResult(result).map((provider: { provider: string }) => provider.provider)
    ).toEqual(expect.arrayContaining(["typeform"]));
  });

  it("exposes tier-1 providers in provider template listings", async () => {
    const tools = getRegisteredTools(createMockClient());
    const result = await tools.list_provider_templates.handler({});

    expect(
      parseJsonResult(result).map((provider: { provider: string }) => provider.provider)
    ).toEqual(
      expect.arrayContaining([
        "meta",
        "lemonsqueezy",
        "coinbase-commerce",
        "razorpay",
        "cal",
        "intercom",
        "telegram",
      ])
    );
  });

  it("exposes all tier-2 and tier-3 providers in provider template listings", async () => {
    const tools = getRegisteredTools(createMockClient());
    const result = await tools.list_provider_templates.handler({});

    const providers = parseJsonResult(result).map(
      (provider: { provider: string }) => provider.provider
    );
    expect(providers).toEqual(
      expect.arrayContaining([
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
      ])
    );
    // 21 tier-1 + 7 tier-2 + 4 tier-3 + Resend and WorkOS = 34 named providers.
    expect(providers).toHaveLength(34);
  });

  // verify_signature exercises the real SDK verification path through the MCP
  // tool — one case per tier-1 signature scheme family.
  describe("verify_signature for tier-1 providers", () => {
    const hmacCases = [
      {
        provider: "meta",
        header: "x-hub-signature-256",
        sign: (body: string, secret: string) =>
          `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
      },
      {
        provider: "coinbase-commerce",
        header: "x-cc-webhook-signature",
        sign: (body: string, secret: string) =>
          createHmac("sha256", secret).update(body).digest("hex"),
      },
      {
        provider: "intercom",
        header: "x-hub-signature",
        sign: (body: string, secret: string) =>
          `sha1=${createHmac("sha1", secret).update(body).digest("hex")}`,
      },
    ] as const;

    for (const { provider, header, sign } of hmacCases) {
      it(`verifies a valid ${provider} signature and rejects a wrong secret`, async () => {
        const body = '{"hello":"world"}';
        const secret = "tier1_secret";
        const request = makeRequest({ body, headers: { [header]: sign(body, secret) } });
        const tools = getRegisteredTools(
          createMockClient({
            requests: { get: vi.fn(async () => request) } as unknown as WebhooksCC["requests"],
          })
        );

        const ok = parseJsonResult(
          await tools.verify_signature.handler({ requestId: request.id, provider, secret })
        );
        expect(ok.valid).toBe(true);

        const bad = parseJsonResult(
          await tools.verify_signature.handler({
            requestId: request.id,
            provider,
            secret: "wrong_secret",
          })
        );
        expect(bad.valid).toBe(false);
      });
    }

    it("verifies a Telegram secret token (token-compare scheme)", async () => {
      const secret = "tg_token";
      const request = makeRequest({
        body: "{}",
        headers: { "x-telegram-bot-api-secret-token": secret },
      });
      const tools = getRegisteredTools(
        createMockClient({
          requests: { get: vi.fn(async () => request) } as unknown as WebhooksCC["requests"],
        })
      );

      const ok = parseJsonResult(
        await tools.verify_signature.handler({
          requestId: request.id,
          provider: "telegram",
          secret,
        })
      );
      expect(ok.valid).toBe(true);

      const bad = parseJsonResult(
        await tools.verify_signature.handler({
          requestId: request.id,
          provider: "telegram",
          secret: "nope",
        })
      );
      expect(bad.valid).toBe(false);
    });
  });

  // verify_signature for tier-2 — one provider per new scheme family, exercising
  // the real SDK verification path through the MCP tool (including url/method
  // plumbing for the request-context providers).
  describe("verify_signature for tier-2 providers", () => {
    // URL + body scheme (Square): base64(HMAC-SHA256(secret, url + body)).
    it("verifies a Square signature using the url option (URL+body scheme)", async () => {
      const url = "https://go.webhooks.cc/w/demo";
      const body = '{"type":"payment.created"}';
      const secret = "sq_signature_key";
      const sig = createHmac("sha256", secret).update(`${url}${body}`).digest("base64");
      const request = makeRequest({
        body,
        headers: { "x-square-hmacsha256-signature": sig },
      });
      const tools = getRegisteredTools(
        createMockClient({
          requests: { get: vi.fn(async () => request) } as unknown as WebhooksCC["requests"],
        })
      );

      const ok = parseJsonResult(
        await tools.verify_signature.handler({
          requestId: request.id,
          provider: "square",
          secret,
          url,
        })
      );
      expect(ok.valid).toBe(true);

      // Wrong url → false (Square binds the signature to the notification URL).
      const wrongUrl = parseJsonResult(
        await tools.verify_signature.handler({
          requestId: request.id,
          provider: "square",
          secret,
          url: "https://go.webhooks.cc/w/other",
        })
      );
      expect(wrongUrl.valid).toBe(false);
    });

    // method + uri + body + timestamp scheme (HubSpot v3): base64 HMAC-SHA256.
    it("verifies a HubSpot v3 signature using url+method options", async () => {
      const url = "https://go.webhooks.cc/w/demo";
      const method = "POST";
      const body = '[{"subscriptionType":"contact.creation"}]';
      const secret = "hs_app_client_secret";
      // HubSpot timestamps are milliseconds; keep it fresh so the 5-min window passes.
      const timestamp = String(Date.now());
      const sig = createHmac("sha256", secret)
        .update(`${method}${url}${body}${timestamp}`)
        .digest("base64");
      const request = makeRequest({
        body,
        headers: {
          "x-hubspot-signature-v3": sig,
          "x-hubspot-request-timestamp": timestamp,
        },
      });
      const tools = getRegisteredTools(
        createMockClient({
          requests: { get: vi.fn(async () => request) } as unknown as WebhooksCC["requests"],
        })
      );

      const ok = parseJsonResult(
        await tools.verify_signature.handler({
          requestId: request.id,
          provider: "hubspot",
          secret,
          url,
          method,
        })
      );
      expect(ok.valid).toBe(true);

      // Wrong method → false (HubSpot binds the signature to the HTTP method).
      const wrongMethod = parseJsonResult(
        await tools.verify_signature.handler({
          requestId: request.id,
          provider: "hubspot",
          secret,
          url,
          method: "GET",
        })
      );
      expect(wrongMethod.valid).toBe(false);
    });

    // Stripe-style t=,v1= scheme (Calendly): hex HMAC-SHA256 over "<t>.<body>".
    it("verifies a Calendly signature (Stripe-style t=,v1= scheme)", async () => {
      const body = '{"event":"invitee.created"}';
      const secret = "cal_signing_key";
      const t = Math.floor(Date.now() / 1000);
      const hex = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
      const request = makeRequest({
        body,
        headers: { "calendly-webhook-signature": `t=${t},v1=${hex}` },
      });
      const tools = getRegisteredTools(
        createMockClient({
          requests: { get: vi.fn(async () => request) } as unknown as WebhooksCC["requests"],
        })
      );

      const ok = parseJsonResult(
        await tools.verify_signature.handler({
          requestId: request.id,
          provider: "calendly",
          secret,
        })
      );
      expect(ok.valid).toBe(true);

      const bad = parseJsonResult(
        await tools.verify_signature.handler({
          requestId: request.id,
          provider: "calendly",
          secret: "wrong_secret",
        })
      );
      expect(bad.valid).toBe(false);
    });

    // Body-embedded signature scheme (Mailgun): hex HMAC-SHA256 over timestamp+token,
    // with the signature carried in the body (no signature header, no url).
    it("verifies a Mailgun signature from the body fields (no header)", async () => {
      const secret = "mg_signing_key";
      const timestamp = String(Math.floor(Date.now() / 1000));
      const token = "abc123token";
      const signature = createHmac("sha256", secret).update(`${timestamp}${token}`).digest("hex");
      const body = JSON.stringify({
        signature: { timestamp, token, signature },
        "event-data": { event: "delivered" },
      });
      const request = makeRequest({ body, headers: { "content-type": "application/json" } });
      const tools = getRegisteredTools(
        createMockClient({
          requests: { get: vi.fn(async () => request) } as unknown as WebhooksCC["requests"],
        })
      );

      const ok = parseJsonResult(
        await tools.verify_signature.handler({
          requestId: request.id,
          provider: "mailgun",
          secret,
        })
      );
      expect(ok.valid).toBe(true);

      const bad = parseJsonResult(
        await tools.verify_signature.handler({
          requestId: request.id,
          provider: "mailgun",
          secret: "wrong_secret",
        })
      );
      expect(bad.valid).toBe(false);
    });
  });

  describe("verify_signature for Resend and WorkOS", () => {
    async function verifyThroughTool(
      provider: string,
      body: string,
      headers: Record<string, string>,
      secret: string
    ) {
      const request = makeRequest({ body, headers });
      const tools = getRegisteredTools(
        createMockClient({
          requests: { get: vi.fn(async () => request) } as unknown as WebhooksCC["requests"],
        })
      );
      return parseJsonResult(
        await tools.verify_signature.handler({ requestId: request.id, provider, secret })
      );
    }

    it("verifies a Resend (Svix) signature from the published test vector", async () => {
      const body = '{"email":"test@example.com","username":"test_user"}';
      const headers = {
        "svix-id": "msg_27UH4WbU6Z5A5EzD8u03UvzRbpk",
        "svix-timestamp": "1649367553",
        "svix-signature": "v1,tZ1I4/hDygAJgO5TYxiSd6Sd0kDW6hPenDe+bTa3Kkw=",
      };
      const secret = "whsec_C2FVsBQIhrscChlQIMV+b5sSYspob7oD";
      expect((await verifyThroughTool("resend", body, headers, secret)).valid).toBe(true);
      expect(
        (await verifyThroughTool("resend", body, headers, "whsec_plJ3nmyCDGBKInavdOK15jsl")).valid
      ).toBe(false);
    });

    it("verifies a WorkOS t=<ms>, v1=<hex> signature", async () => {
      const body = '{"event":"user.created","id":"event_01","data":{}}';
      const secret = "whsec_0FWAiVGkEfGBqqsJH4aNAGBJ4";
      const signature = createHmac("sha256", secret).update(`1700000000000.${body}`).digest("hex");
      const headers = { "workos-signature": `t=1700000000000, v1=${signature}` };
      expect((await verifyThroughTool("workos", body, headers, secret)).valid).toBe(true);
      expect((await verifyThroughTool("workos", body, headers, "wrong_secret")).valid).toBe(false);
    });
  });

  describe("verify_signature for tier-3 providers", () => {
    it("verifies a DocuSign HMAC signature", async () => {
      const body = '{"event":"envelope-completed"}';
      const secret = "docusign_hmac_secret";
      const signature = createHmac("sha256", secret).update(body).digest("base64");
      const request = makeRequest({
        body,
        headers: { "x-docusign-signature-1": signature },
      });
      const tools = getRegisteredTools(
        createMockClient({
          requests: { get: vi.fn(async () => request) } as unknown as WebhooksCC["requests"],
        })
      );

      const ok = parseJsonResult(
        await tools.verify_signature.handler({
          requestId: request.id,
          provider: "docusign",
          secret,
        })
      );
      expect(ok.valid).toBe(true);

      const bad = parseJsonResult(
        await tools.verify_signature.handler({
          requestId: request.id,
          provider: "docusign",
          secret: "wrong_secret",
        })
      );
      expect(bad.valid).toBe(false);
    });

    it("verifies an Adyen body-embedded HMAC signature", async () => {
      const hmacKey = "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056";
      const body = JSON.stringify({
        notificationItems: [
          {
            NotificationRequestItem: {
              additionalData: {
                hmacSignature: "coqCmt/IZ4E3CzPvMY8zTjQVL5hYJUiBRg8UU+iCWo0=",
              },
              amount: { value: 1130, currency: "EUR" },
              pspReference: "7914073381342284",
              eventCode: "AUTHORISATION",
              merchantAccountCode: "TestMerchant",
              merchantReference: "TestPayment-1407325143704",
              success: "true",
            },
          },
        ],
      });
      const request = makeRequest({ body, headers: { "content-type": "application/json" } });
      const tools = getRegisteredTools(
        createMockClient({
          requests: { get: vi.fn(async () => request) } as unknown as WebhooksCC["requests"],
        })
      );

      const ok = parseJsonResult(
        await tools.verify_signature.handler({
          requestId: request.id,
          provider: "adyen",
          secret: hmacKey,
        })
      );
      expect(ok.valid).toBe(true);

      const bad = parseJsonResult(
        await tools.verify_signature.handler({
          requestId: request.id,
          provider: "adyen",
          secret: hmacKey.replace(/.$/, "0"),
        })
      );
      expect(bad.valid).toBe(false);
    });
  });

  it("send_webhook allows secretless provider templates (plaid) without a secret", async () => {
    const sendTemplate = vi.fn(async () => new Response("ok", { status: 200, statusText: "OK" }));
    const tools = getRegisteredTools(
      createMockClient({
        endpoints: { sendTemplate } as unknown as WebhooksCC["endpoints"],
      })
    );

    const result = parseJsonResult(
      await tools.send_webhook.handler({ slug: "abc123", provider: "plaid" })
    );

    expect(sendTemplate).toHaveBeenCalledWith(
      "abc123",
      expect.objectContaining({ provider: "plaid" })
    );
    expect(result.status).toBe(200);
  });

  it("send_webhook still rejects signed provider templates without a secret", async () => {
    const tools = getRegisteredTools(createMockClient({}));
    const result = await tools.send_webhook.handler({ slug: "abc123", provider: "stripe" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/secret/i);
  });

  it("returns preview_webhook output from buildRequest", async () => {
    const tools = getRegisteredTools(
      createMockClient({
        buildRequest: vi.fn(async () => ({
          url: "http://localhost:3001/webhooks",
          method: "POST",
          headers: { "x-hub-signature-256": "sha256=abc" },
          body: '{"ok":true}',
        })),
      })
    );

    const preview = parseJsonResult(
      await tools.preview_webhook.handler({
        url: "http://localhost:3001/webhooks",
        provider: "github",
        secret: "github_secret",
      })
    );

    expect(preview.headers["x-hub-signature-256"]).toBe("sha256=abc");
    expect(preview.body).toBe('{"ok":true}');
  });

  it("creates an endpoint with signing and returns it as updated", async () => {
    const create = vi
      .fn()
      .mockResolvedValue({ slug: "acme-1", url: "https://go.webhooks.cc/w/acme-1" });
    const update = vi.fn().mockResolvedValue({
      slug: "acme-1",
      url: "https://go.webhooks.cc/w/acme-1",
      signingProvider: "stripe",
      hasSigningSecret: true,
    });
    const tools = getRegisteredTools(
      createMockClient({ endpoints: { create, update } as unknown as WebhooksCC["endpoints"] })
    );
    const result = parseJsonResult(
      await tools.create_endpoint.handler({
        signingProvider: "stripe",
        signingSecret: "test_secret",
      })
    );
    expect(update).toHaveBeenCalledWith("acme-1", {
      signingProvider: "stripe",
      signingSecret: "test_secret",
      signingHeader: undefined,
    });
    expect(result).toMatchObject({ signingProvider: "stripe", hasSigningSecret: true });
  });

  it("refuses discord signing without its public key before creating anything", async () => {
    const create = vi.fn();
    const tools = getRegisteredTools(
      createMockClient({ endpoints: { create } as unknown as WebhooksCC["endpoints"] })
    );
    const result = await tools.create_endpoint.handler({ signingProvider: "discord" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("signingSecret is required");
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses a discord public key of the wrong form before creating anything", async () => {
    const create = vi.fn();
    const update = vi.fn();
    const tools = getRegisteredTools(
      createMockClient({ endpoints: { create, update } as unknown as WebhooksCC["endpoints"] })
    );
    for (const signingSecret of [
      "abc",
      "g".repeat(64),
      "a".repeat(63),
      ` ${"a".repeat(64)}`,
      `${"a".repeat(64)}\n`,
    ]) {
      const result = await tools.create_endpoint.handler({
        signingProvider: "discord",
        signingSecret,
      });
      expect(result.isError, JSON.stringify(signingSecret)).toBe(true);
      expect(result.content[0].text).toContain("64 hex characters");
    }
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("creates an endpoint with a discord public key of the right form", async () => {
    const key = "0123456789abcdefABCDEF0123456789abcdef0123456789abcdef0123456789";
    const create = vi
      .fn()
      .mockResolvedValue({ slug: "acme-3", url: "https://go.webhooks.cc/w/acme-3" });
    const update = vi.fn().mockResolvedValue({
      slug: "acme-3",
      url: "https://go.webhooks.cc/w/acme-3",
      signingProvider: "discord",
      hasSigningSecret: true,
    });
    const tools = getRegisteredTools(
      createMockClient({ endpoints: { create, update } as unknown as WebhooksCC["endpoints"] })
    );
    const result = parseJsonResult(
      await tools.create_endpoint.handler({ signingProvider: "discord", signingSecret: key })
    );
    expect(update).toHaveBeenCalledWith("acme-3", {
      signingProvider: "discord",
      signingSecret: key,
      signingHeader: undefined,
    });
    expect(result).toMatchObject({ signingProvider: "discord", hasSigningSecret: true });
  });

  it("deletes the endpoint again and answers the error when signing fails to save", async () => {
    const create = vi
      .fn()
      .mockResolvedValue({ slug: "acme-2", url: "https://go.webhooks.cc/w/acme-2" });
    const refused = new WebhooksCCError(400, "Invalid signing secret");
    refused.apiMessage = "Invalid signing secret";
    const update = vi.fn().mockRejectedValue(refused);
    const remove = vi.fn().mockResolvedValue(undefined);
    const tools = getRegisteredTools(
      createMockClient({
        endpoints: { create, update, delete: remove } as unknown as WebhooksCC["endpoints"],
      })
    );
    const result = await tools.create_endpoint.handler({
      signingProvider: "stripe",
      signingSecret: "abc",
    });
    expect(result.isError).toBe(true);
    const error = parseJsonResult(result);
    expect(error).toMatchObject({
      error: true,
      code: "validation_error",
      message:
        "Invalid signing secret The endpoint was deleted, so nothing was created: fix the signing options and call create_endpoint again.",
    });
    expect(error).not.toHaveProperty("warning");
    expect(remove).toHaveBeenCalledWith("acme-2");
  });

  it("says the endpoint was deleted on a plain error too, keeping its code", async () => {
    const create = vi
      .fn()
      .mockResolvedValue({ slug: "acme-4", url: "https://go.webhooks.cc/w/acme-4" });
    const update = vi.fn().mockRejectedValue(new Error("socket hang up"));
    const remove = vi.fn().mockResolvedValue(undefined);
    const tools = getRegisteredTools(
      createMockClient({
        endpoints: { create, update, delete: remove } as unknown as WebhooksCC["endpoints"],
      })
    );
    const error = parseJsonResult(
      await tools.create_endpoint.handler({ signingProvider: "stripe", signingSecret: "abc" })
    );
    expect(error.code).toBe("validation_error");
    // Not the options' fault: just try again.
    expect(error.message).toBe(
      "socket hang up The endpoint was deleted, so nothing was created: call create_endpoint again."
    );
    // A server error keeps its own code, and is not blamed on the options either.
    update.mockRejectedValue(new WebhooksCCError(503, "Service unavailable"));
    const server = parseJsonResult(
      await tools.create_endpoint.handler({ signingProvider: "stripe", signingSecret: "abc" })
    );
    expect(server.code).toBe("server_error");
    expect(server.message).toBe(
      "Service unavailable The endpoint was deleted, so nothing was created: call create_endpoint again."
    );
    // A rate limit keeps its code and retryAfter.
    update.mockRejectedValue(new RateLimitError(7));
    const limited = parseJsonResult(
      await tools.create_endpoint.handler({ signingProvider: "stripe", signingSecret: "abc" })
    );
    expect(limited).toMatchObject({ code: "rate_limited", retryAfter: 7 });
    expect(limited.message).toContain("call create_endpoint again.");
    expect(limited.message).not.toContain("fix the signing options");
  });

  it("keeps a plain error as the cause of the one it answers", async () => {
    const create = vi
      .fn()
      .mockResolvedValue({ slug: "acme-5", url: "https://go.webhooks.cc/w/acme-5" });
    const original = new Error("socket hang up");
    const update = vi.fn().mockRejectedValue(original);
    const remove = vi.fn().mockResolvedValue(undefined);
    const tools = getRegisteredTools(
      createMockClient({
        endpoints: { create, update, delete: remove } as unknown as WebhooksCC["endpoints"],
      })
    );
    await tools.create_endpoint.handler({ signingProvider: "stripe", signingSecret: "abc" });
    // The thrown error is a new one; the original keeps its own message.
    expect(original.message).toBe("socket hang up");
    const answered = signingFailure(original, "acme-5", true);
    expect(answered).not.toBe(original);
    expect((answered as Error & { cause?: unknown }).cause).toBe(original);
    expect(answered.message).toBe(
      "socket hang up The endpoint was deleted, so nothing was created: call create_endpoint again."
    );
  });

  it("names the endpoint left without signing when it cannot be deleted either", async () => {
    const create = vi
      .fn()
      .mockResolvedValue({ slug: "acme-3", url: "https://go.webhooks.cc/w/acme-3" });
    const update = vi.fn().mockRejectedValue(new WebhooksCCError(400, "Invalid signing secret"));
    const remove = vi.fn().mockRejectedValue(new WebhooksCCError(503, "Service unavailable"));
    const tools = getRegisteredTools(
      createMockClient({
        endpoints: { create, update, delete: remove } as unknown as WebhooksCC["endpoints"],
      })
    );
    const result = await tools.create_endpoint.handler({
      signingProvider: "stripe",
      signingSecret: "abc",
    });
    expect(result.isError).toBe(true);
    const error = parseJsonResult(result);
    // The signing error itself, its code kept, with what became of the endpoint.
    expect(error.code).toBe("validation_error");
    expect(error.message).toBe(
      'Invalid signing secret The endpoint "acme-3" could not be deleted: it exists without signing. Fix it with update_endpoint, or delete it with delete_endpoint.'
    );
    expect(error).not.toHaveProperty("warning");
  });

  it("counts an endpoint already gone as deleted, and blames the options only for their own 4xx", async () => {
    const create = vi
      .fn()
      .mockResolvedValue({ slug: "acme-7", url: "https://go.webhooks.cc/w/acme-7" });
    const update = vi.fn().mockRejectedValue(new WebhooksCCError(400, "Invalid signing secret"));
    const remove = vi.fn().mockRejectedValue(new NotFoundError("Endpoint not found"));
    const tools = getRegisteredTools(
      createMockClient({
        endpoints: { create, update, delete: remove } as unknown as WebhooksCC["endpoints"],
      })
    );
    const gone = parseJsonResult(
      await tools.create_endpoint.handler({ signingProvider: "stripe", signingSecret: "abc" })
    );
    expect(gone.message).toBe(
      "Invalid signing secret The endpoint was deleted, so nothing was created: fix the signing options and call create_endpoint again."
    );
    for (const status of [401, 404]) {
      const answered = signingFailure(new WebhooksCCError(status, "x"), "acme-7", true);
      expect((answered as WebhooksCCError).apiMessage, String(status)).toBe(
        "x The endpoint was deleted, so nothing was created: call create_endpoint again."
      );
    }
  });

  it("keeps a rate limit's retryAfter when the endpoint cannot be deleted either", async () => {
    const create = vi
      .fn()
      .mockResolvedValue({ slug: "acme-6", url: "https://go.webhooks.cc/w/acme-6" });
    const update = vi.fn().mockRejectedValue(new RateLimitError(9));
    const remove = vi.fn().mockRejectedValue(new WebhooksCCError(503, "Service unavailable"));
    const tools = getRegisteredTools(
      createMockClient({
        endpoints: { create, update, delete: remove } as unknown as WebhooksCC["endpoints"],
      })
    );
    const error = parseJsonResult(
      await tools.create_endpoint.handler({ signingProvider: "stripe", signingSecret: "abc" })
    );
    expect(error).toMatchObject({ code: "rate_limited", retryAfter: 9 });
    expect(error.message).toContain('"acme-6" could not be deleted');
  });

  it("refuses a signing provider it does not know before creating anything", () => {
    const tools = getRegisteredTools(createMockClient());
    for (const tool of [tools.create_endpoint, tools.update_endpoint]) {
      const parsed = z
        .object(tool.schema as z.ZodRawShape)
        .safeParse({ slug: "acme", signingProvider: "notaprovider", signingSecret: "abc" });
      expect(parsed.success).toBe(false);
    }
    const update = z.object(tools.update_endpoint.schema as z.ZodRawShape);
    expect(update.safeParse({ slug: "acme", signingProvider: null }).success).toBe(true);
    expect(update.safeParse({ slug: "acme", signingProvider: "generic-hmac" }).success).toBe(true);
  });

  it("creates multiple endpoints in one call", async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({ slug: "alpha-1", url: "https://go.webhooks.cc/w/alpha-1" })
      .mockResolvedValueOnce({ slug: "alpha-2", url: "https://go.webhooks.cc/w/alpha-2" });
    const tools = getRegisteredTools(
      createMockClient({
        endpoints: {
          create,
        } as unknown as WebhooksCC["endpoints"],
      })
    );

    const result = parseJsonResult(
      await tools.create_endpoints.handler({
        count: 2,
        namePrefix: "alpha",
      })
    );

    expect(create).toHaveBeenCalledTimes(2);
    expect(result.endpoints).toHaveLength(2);
  });

  it("deletes multiple endpoints and reports partial failures", async () => {
    const deleteEndpoint = vi.fn(async (slug: string) => {
      if (slug === "bad") {
        throw new Error("Endpoint not found");
      }
    });
    const tools = getRegisteredTools(
      createMockClient({
        endpoints: {
          delete: deleteEndpoint,
        } as unknown as WebhooksCC["endpoints"],
      })
    );

    const result = parseJsonResult(
      await tools.delete_endpoints.handler({
        slugs: ["good", "bad"],
      })
    );

    expect(result.deleted).toEqual(["good"]);
    expect(result.failed).toEqual([{ slug: "bad", message: "Endpoint not found" }]);
  });

  it("compares two requests with diffRequests", async () => {
    const left = makeRequest();
    const right = makeRequest({
      id: "req_456",
      body: '{"marker":"right","data":{"object":{"id":"b"}}}',
      receivedAt: 1700000001000,
    });

    const tools = getRegisteredTools(
      createMockClient({
        requests: {
          get: vi.fn(async (requestId: string) => (requestId === "left" ? left : right)),
        } as unknown as WebhooksCC["requests"],
      })
    );

    const diff = parseJsonResult(
      await tools.compare_requests.handler({
        leftRequestId: "left",
        rightRequestId: "right",
      })
    );

    expect(diff.matches).toBe(false);
    expect(diff.differences.body.type).toBe("json");
  });

  describe("generate_payload_schema", () => {
    const stripeRequest = (id: string, body: Record<string, unknown>) =>
      makeRequest({
        id,
        path: "/webhooks/stripe",
        headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=abc" },
        body: JSON.stringify(body),
      });
    const paid = stripeRequest("req_paid_1", {
      type: "invoice.paid",
      data: { object: { id: "in_1", amount_paid: 100, discount: null } },
    });
    const paidAgain = stripeRequest("req_paid_2", {
      type: "invoice.paid",
      data: { object: { id: "in_2", amount_paid: 250, discount: "SAVE10", note: "x" } },
    });
    const created = stripeRequest("req_customer", {
      type: "customer.created",
      data: { object: { id: "cus_1", email: "dev@acme.test" } },
    });

    it("learns one schema from the requests of one event", async () => {
      const list = vi.fn(async () => [paid, created, paidAgain]);
      const tools = getRegisteredTools(
        createMockClient({ requests: { list } as unknown as WebhooksCC["requests"] })
      );
      const result = parseJsonResult(
        await tools.generate_payload_schema.handler({
          endpointSlug: "acme",
          format: "zod",
          event: "invoice.paid",
          limit: 20,
        })
      );
      expect(list).toHaveBeenCalledWith("acme", { limit: 20, kind: "http" });
      expect(result).toMatchObject({
        format: "zod",
        name: "InvoicePaidEvent",
        samples: 2,
        skipped: 0,
        events: ["invoice.paid"],
      });
      expect(result.warning).toBeUndefined();
      expect(result.code).toContain("export const InvoicePaidEvent = z.object({");
      expect(result.code).toContain("note: z.string().optional(),");
      expect(result.code).toContain("discount: z.string().nullable(),");
    });

    it("warns when the samples mix events", async () => {
      const tools = getRegisteredTools(
        createMockClient({
          requests: {
            list: vi.fn(async () => [paid, created]),
          } as unknown as WebhooksCC["requests"],
        })
      );
      const result = parseJsonResult(
        await tools.generate_payload_schema.handler({ endpointSlug: "acme", format: "typescript" })
      );
      expect(result.name).toBe("WebhookPayload");
      expect(result.events).toEqual(["invoice.paid", "customer.created"]);
      expect(result.warning).toContain("mix 2 events");
    });

    it("uses exactly the requests asked for", async () => {
      const get = vi.fn(async (id: string) => (id === paid.id ? paid : paidAgain));
      const list = vi.fn();
      const tools = getRegisteredTools(
        createMockClient({ requests: { get, list } as unknown as WebhooksCC["requests"] })
      );
      const result = parseJsonResult(
        await tools.generate_payload_schema.handler({
          endpointSlug: "acme",
          format: "pydantic",
          name: "Invoice",
          requestIds: [paid.id, paidAgain.id],
        })
      );
      expect(list).not.toHaveBeenCalled();
      expect(get).toHaveBeenCalledTimes(2);
      expect(result.name).toBe("Invoice");
      expect(result.code).toContain("class Invoice(BaseModel):");
    });

    it("refuses a schema too big to return whole", async () => {
      // Many keys with quotes: the escaped JSON is much longer than the code.
      const body = Object.fromEntries(
        Array.from({ length: 900 }, (_, i) => [`field "${i}" with quotes`, i])
      );
      const tools = getRegisteredTools(
        createMockClient({
          requests: {
            list: vi.fn(async () => [makeRequest({ body: JSON.stringify(body) })]),
          } as unknown as WebhooksCC["requests"],
        })
      );
      const result = await tools.generate_payload_schema.handler({
        endpointSlug: "acme",
        format: "json-schema",
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("more than this tool can return");
    });

    it("explains when nothing can be learned", async () => {
      const tools = getRegisteredTools(
        createMockClient({
          requests: {
            list: vi.fn(async () => [
              makeRequest({ body: "plain", contentType: "text/plain", headers: {} }),
            ]),
          } as unknown as WebhooksCC["requests"],
        })
      );
      const noBody = await tools.generate_payload_schema.handler({
        endpointSlug: "acme",
        format: "typescript",
      });
      expect(noBody.isError).toBe(true);
      expect(noBody.content[0].text).toContain("has a JSON or form body");

      const noMatch = await tools.generate_payload_schema.handler({
        endpointSlug: "acme",
        format: "typescript",
        method: "PUT",
      });
      expect(noMatch.isError).toBe(true);
      expect(noMatch.content[0].text).toContain("None of the 1 requests read matched");
    });
  });

  it("formats usage periodEnd as ISO", async () => {
    const tools = getRegisteredTools(
      createMockClient({
        usage: vi.fn(async () => ({
          used: 10,
          limit: 100,
          remaining: 90,
          plan: "pro" as const,
          periodEnd: 1700000000000,
        })),
      })
    );

    const usage = parseJsonResult(await tools.get_usage.handler({}));
    expect(usage.periodEnd).toBe("2023-11-14T22:13:20.000Z");
    expect(usage.teams).toEqual([]);
  });

  it("adds the pooled quota of subscribed teams to get_usage", async () => {
    const tools = getRegisteredTools(
      createMockClient({
        usage: vi.fn(async () => ({
          used: 10,
          limit: 100,
          remaining: 90,
          plan: "free" as const,
          periodEnd: null,
        })),
        teams: {
          list: vi.fn(async () => [
            {
              id: "t1",
              name: "Team A",
              role: "member",
              suspended: false,
              seats: 2,
              requestsUsed: 150000,
              requestLimit: 200000,
              periodEnd: 1700000000000,
            },
            {
              id: "t2",
              name: "Lapsed",
              role: "owner",
              suspended: true,
              seats: 0,
              requestsUsed: 0,
              requestLimit: 0,
              periodEnd: null,
            },
          ]),
        } as unknown as WebhooksCC["teams"],
      })
    );

    const usage = parseJsonResult(await tools.get_usage.handler({}));
    expect(usage.teams).toEqual([
      {
        id: "t1",
        name: "Team A",
        role: "member",
        seats: 2,
        used: 150000,
        limit: 200000,
        remaining: 50000,
        periodEnd: "2023-11-14T22:13:20.000Z",
      },
    ]);
  });

  it("keeps personal usage and reports teamsError when the team list fails", async () => {
    const tools = getRegisteredTools(
      createMockClient({
        usage: vi.fn(async () => ({
          used: 1,
          limit: 50,
          remaining: 49,
          plan: "free" as const,
          periodEnd: null,
        })),
        teams: {
          list: vi.fn(async () => {
            throw new WebhooksCCError(500, "teams unavailable");
          }),
        } as unknown as WebhooksCC["teams"],
      })
    );

    const result = await tools.get_usage.handler({});
    expect(result.isError).toBeUndefined();
    const usage = parseJsonResult(result);
    expect(usage.used).toBe(1);
    expect(usage.teams).toEqual([]);
    expect(usage.teamsError).toBe("teams unavailable");
  });

  it("passes the team filter through list_endpoints", async () => {
    const list = vi.fn(async () => []);
    const tools = getRegisteredTools(
      createMockClient({ endpoints: { list } as unknown as WebhooksCC["endpoints"] })
    );

    await tools.list_endpoints.handler({});
    await tools.list_endpoints.handler({ team: "Team A" });

    expect(list.mock.calls).toEqual([[{}], [{ team: "Team A" }]]);
  });

  it("shares a port once per port and returns the link with its notes", async () => {
    let closeShare!: (value: { reason: string }) => void;
    const live = {
      url: "https://sample-preview-1234-free.sharehooks.cc",
      name: "sample-preview-1234-free",
      expiresAt: "2026-11-10T20:00:00Z",
      notice: true,
      password: false,
      port: 3000,
      stop: vi.fn(),
      closed: new Promise<{ reason: string }>((r) => (closeShare = r)),
    };
    const start = vi.fn(async () => live);
    const tools = getRegisteredTools(
      createMockClient({ shares: { start } as unknown as WebhooksCC["shares"] })
    );

    const first = parseJsonResult(await tools.share_port.handler({ port: 3000 }));
    expect(first.url).toBe(live.url);
    expect(first.notes).toContain("notice");
    expect(first.notes).toContain("2026-11-10T20:00:00Z");
    expect(start).toHaveBeenCalledWith({ port: 3000 });

    const again = parseJsonResult(await tools.share_port.handler({ port: 3000 }));
    expect(again.alreadyRunning).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);

    closeShare({ reason: "you stopped it" });
    await live.closed;
    await new Promise((r) => setTimeout(r, 0));
    await tools.share_port.handler({ port: 3000, name: "acme-demo", password: "correct-horse" });
    expect(start).toHaveBeenLastCalledWith({
      port: 3000,
      name: "acme-demo",
      password: "correct-horse",
    });

    await tools.share_port.handler({ path: "/work/mockups" });
    expect(start).toHaveBeenLastCalledWith({ path: "/work/mockups" });
  });

  it("stops the running share on a port before starting one with new options", async () => {
    const running = {
      url: "https://amber-otter-0042.sharehooks.cc",
      name: "amber-otter-0042",
      expiresAt: null,
      notice: false,
      password: false,
      port: 4000,
      stop: vi.fn(async () => undefined),
      closed: new Promise<{ reason: string }>(() => undefined),
    };
    const named = { ...running, name: "acme-demo", url: "https://acme-demo.sharehooks.cc" };
    const start = vi.fn().mockResolvedValueOnce(running).mockResolvedValueOnce(named);
    const tools = getRegisteredTools(
      createMockClient({ shares: { start } as unknown as WebhooksCC["shares"] })
    );

    await tools.share_port.handler({ port: 4000 });
    const second = parseJsonResult(
      await tools.share_port.handler({ port: 4000, name: "acme-demo" })
    );
    expect(running.stop).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(2);
    expect(second.name).toBe("acme-demo");
    expect(second.alreadyRunning).toBeUndefined();
    // The new share is the one tracked now.
    const third = parseJsonResult(await tools.share_port.handler({ port: 4000 }));
    expect(third.alreadyRunning).toBe(true);
    expect(third.name).toBe("acme-demo");
  });

  it("adds the next steps when the plan's slots or data run out", async () => {
    const full = {
      shares: [
        { id: "s1", kind: "share", endedAt: null },
        { id: "s2", kind: "live", endedAt: null },
      ],
      usage: { month: "2026-11", bytes: 2, limitBytes: 1, over: true, resetsAt: "2026-12-01" },
      limits: {
        plan: "free",
        shares: 1,
        reservedNames: 0,
        sessionMinutes: 120,
        dataGb: 1,
        passwords: false,
        notice: true,
      },
    };
    const list = vi.fn(async () => full);
    const tools = getRegisteredTools(
      createMockClient({ shares: { list } as unknown as WebhooksCC["shares"] })
    );
    const listed = parseJsonResult(await tools.list_shares.handler({}));
    const hints = (listed.hints as string[]).join(" ");
    expect(hints).toContain("paused until 2026-12-01");
    expect(hints).toContain("stop_share");
    expect(hints).toContain("120 minutes");
    expect(hints).toContain("Pro and Business");

    const quiet = vi.fn(async () => ({
      ...full,
      shares: [],
      usage: { ...full.usage, over: false },
      limits: { ...full.limits, sessionMinutes: null, passwords: true },
    }));
    const calm = getRegisteredTools(
      createMockClient({ shares: { list: quiet } as unknown as WebhooksCC["shares"] })
    );
    expect(parseJsonResult(await calm.list_shares.handler({})).hints).toBeUndefined();
  });

  it("never points the hosted server's agents at share_port, which it lacks", async () => {
    const list = vi.fn(async () => ({
      shares: [{ id: "s1", kind: "share", endedAt: null }],
      usage: { over: false },
      limits: { plan: "free", shares: 1, sessionMinutes: 120, passwords: false },
      suspended: true,
      hints: [
        "Start another with whk share <port> --password, or stop one with whk shares stop <id>.",
      ],
    }));
    const tools = getRegisteredTools(
      createMockClient({ shares: { list } as unknown as WebhooksCC["shares"] }),
      { remote: true }
    );
    for (const name of ["list_shares", "list_names", "reserve_name"])
      // share_port only ever as the local server's tool.
      expect(tools[name].description).not.toMatch(/with share_port|so share_port|, share_port\)/);
    expect(tools.list_names.description).toContain("whk share <port> --name <name>");
    expect(tools.reserve_name.description).toContain("whk share <port>");
    const listed = parseJsonResult(await tools.list_shares.handler({}));
    const hints = (listed.hints as string[]).join(" ");
    expect(hints).toContain("whk share <port>` on the person's computer");
    expect(hints).toContain("whk share <port> --password");
    expect(hints).toContain("stop_share");
    expect(hints).toContain("new previews are refused");
    expect(hints).not.toMatch(
      /(?:before|use|with) share_port|share_port (?:again|is refused|with a password)/
    );

    // The local server keeps naming its own tool.
    const local = getRegisteredTools(
      createMockClient({ shares: { list } as unknown as WebhooksCC["shares"] })
    );
    const localHints = (
      parseJsonResult(await local.list_shares.handler({})).hints as string[]
    ).join(" ");
    expect(localHints).toContain("share_port with a password");
    expect(localHints).toContain("before share_port");
    expect(local.list_names.description).toContain("share_port and its name");
  });

  it("returns the plan's limits with a new share, and next steps when whk refuses", async () => {
    const live = {
      url: "https://sample-preview-1234-free.sharehooks.cc",
      name: "sample-preview-1234-free",
      expiresAt: null,
      notice: true,
      password: false,
      port: 5000,
      stop: vi.fn(),
      closed: new Promise<{ reason: string }>(() => undefined),
    };
    const limits = { plan: "free", shares: 1, sessionMinutes: 120, passwords: false };
    const start = vi
      .fn()
      .mockResolvedValueOnce(live)
      .mockRejectedValueOnce(new Error("Free allows 1 live share at a time."));
    const list = vi.fn(async () => ({
      shares: [{ id: "s1", kind: "share", endedAt: null }],
      usage: { over: false },
      limits,
    }));
    const tools = getRegisteredTools(
      createMockClient({ shares: { start, list } as unknown as WebhooksCC["shares"] })
    );
    const shared = parseJsonResult(await tools.share_port.handler({ port: 5000 }));
    expect(shared.limits).toEqual(limits);
    expect((shared.hints as string[]).join(" ")).toContain("stop_share");

    const refused = await tools.share_port.handler({ port: 5001 });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("Free allows 1 live share at a time.");
    expect(refused.content[0].text).toContain("list_shares");
  });

  it("reads a share's request log and manages names without the dashboard", async () => {
    const requests = vi.fn(async () => ({ available: true, requests: [{ method: "GET" }] }));
    const nameList = { names: [{ name: "acme-demo", usable: true }], limit: 3, used: 1 };
    const names = {
      list: vi.fn(async () => nameList),
      reserve: vi.fn(async (name: string) => ({ name })),
      release: vi.fn(async () => undefined),
      setPassword: vi.fn(async () => undefined),
      clearPassword: vi.fn(async () => undefined),
    };
    const tools = getRegisteredTools(
      createMockClient({
        shares: { requests } as unknown as WebhooksCC["shares"],
        names: names as unknown as WebhooksCC["names"],
      })
    );
    expect(parseJsonResult(await tools.share_requests.handler({ id: "s1" })).available).toBe(true);
    expect(requests).toHaveBeenCalledWith("s1");
    expect(parseJsonResult(await tools.list_names.handler({}))).toEqual(nameList);
    await tools.reserve_name.handler({ name: "acme-demo" });
    expect(names.reserve).toHaveBeenLastCalledWith("acme-demo", {});
    await tools.reserve_name.handler({ name: "acme-team", team: "Acme" });
    expect(names.reserve).toHaveBeenLastCalledWith("acme-team", { team: "Acme" });
    expect(parseJsonResult(await tools.release_name.handler({ name: "acme-demo" }))).toEqual({
      released: "acme-demo",
    });
    const set = parseJsonResult(
      await tools.set_name_password.handler({ name: "acme-demo", password: "correct-horse" })
    );
    expect(set).toEqual({ name: "acme-demo", password: true });
    expect(JSON.stringify(set)).not.toContain("correct-horse");
    expect(names.setPassword).toHaveBeenCalledWith("acme-demo", "correct-horse");
    expect(parseJsonResult(await tools.clear_name_password.handler({ name: "acme-demo" }))).toEqual(
      { name: "acme-demo", password: false }
    );
  });

  it("lists and stops shares through the API", async () => {
    const list = vi.fn(async () => ({ shares: [], usage: {}, limits: {} }));
    const stop = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, stopped: true, edgeReached: true })
      .mockResolvedValueOnce({ ok: true, stopped: false, edgeReached: true });
    const tools = getRegisteredTools(
      createMockClient({ shares: { list, stop } as unknown as WebhooksCC["shares"] })
    );
    parseJsonResult(await tools.list_shares.handler({ state: "live" }));
    expect(list).toHaveBeenCalledWith({ state: "live" });
    parseJsonResult(await tools.list_shares.handler({}));
    expect(list).toHaveBeenLastCalledWith({});
    const stopped = parseJsonResult(await tools.stop_share.handler({ id: "s1" }));
    expect(stopped).toMatchObject({ id: "s1", stopped: true, edgeReached: true });
    expect(stop).toHaveBeenCalledWith("s1");
    // "Already ended" is told apart from "stopped".
    const again = parseJsonResult(await tools.stop_share.handler({ id: "s1" }));
    expect(again).toMatchObject({ id: "s1", stopped: false });
    expect(again.note).toContain("already ended");
  });

  it("counts only your own previews towards slots and keeps the server's hints", async () => {
    const list = vi.fn(async () => ({
      shares: [{ id: "t1", kind: "share", endedAt: null, mine: false }],
      usage: { over: false },
      limits: { plan: "pro", shares: 1, sessionMinutes: null, passwords: true },
      suspended: true,
      hints: [
        "Sharing is suspended on this account. Write to support@webhooks.cc if this is a mistake.",
        "Stop one with whk shares stop <id or name> to start another.",
      ],
    }));
    const tools = getRegisteredTools(
      createMockClient({ shares: { list } as unknown as WebhooksCC["shares"] })
    );
    const listed = parseJsonResult(await tools.list_shares.handler({}));
    const hints = listed.hints as string[];
    // A teammate's preview does not fill your slot.
    expect(hints.join(" ")).not.toContain("preview slots are in use");
    // The server's suspension hint stays, in tool words.
    expect(hints.join(" ")).toContain("suspended");
    expect(hints.join(" ")).toContain("stop_share");
    expect(hints.join(" ")).not.toContain("whk shares stop");
  });

  it("passes a live tunnel's answer through get_request", async () => {
    const liveResponse = {
      status: 201,
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
      bodyTruncated: false,
      bodyEncoding: "utf8" as const,
      ms: 12,
    };
    const tools = getRegisteredTools(
      createMockClient({
        requests: {
          get: vi.fn(async () => makeRequest({ id: "req1", liveResponse })),
        } as unknown as WebhooksCC["requests"],
      })
    );
    const request = parseJsonResult(await tools.get_request.handler({ requestId: "req1" }));
    expect(request.liveResponse).toEqual(liveResponse);
  });

  it("lists teams with ISO period ends", async () => {
    const tools = getRegisteredTools(
      createMockClient({
        teams: {
          list: vi.fn(async () => [
            { id: "t1", name: "Team A", role: "owner", periodEnd: 1700000000000 },
            { id: "t2", name: "Lapsed", role: "member", periodEnd: null },
          ]),
        } as unknown as WebhooksCC["teams"],
      })
    );

    const teams = parseJsonResult(await tools.list_teams.handler({}));
    expect(teams.map((t: { periodEnd: string | null }) => t.periodEnd)).toEqual([
      "2023-11-14T22:13:20.000Z",
      null,
    ]);
  });

  it("lists team members and shares or unshares by slug", async () => {
    const members = vi.fn(async () => ({
      members: [{ userId: "u1", role: "owner" }],
      pendingInvites: [],
    }));
    const share = vi.fn(async () => undefined);
    const unshare = vi.fn(async () => undefined);
    const tools = getRegisteredTools(
      createMockClient({
        teams: { members, share, unshare } as unknown as WebhooksCC["teams"],
      })
    );

    const listed = parseJsonResult(await tools.list_team_members.handler({ teamId: "t1" }));
    expect(listed.members).toHaveLength(1);
    expect(members).toHaveBeenCalledWith("t1");

    const shared = parseJsonResult(
      await tools.share_endpoint.handler({ slug: "abc", teamId: "t1" })
    );
    expect(shared).toEqual({ shared: true, slug: "abc", teamId: "t1" });
    expect(share).toHaveBeenCalledWith("t1", "abc");

    const unshared = parseJsonResult(
      await tools.unshare_endpoint.handler({ slug: "abc", teamId: "t1" })
    );
    expect(unshared).toEqual({ shared: false, slug: "abc", teamId: "t1" });
    expect(unshare).toHaveBeenCalledWith("t1", "abc");
  });

  it("asks the owner to approve a team deletion and reports it once approved", async () => {
    const pending = {
      id: "ap1",
      summary: 'Delete the team "Payments".',
      url: "https://webhooks.cc/approve?code=ABCD-EFGH",
      code: "ABCD-EFGH",
      expiresAt: "2026-11-14T12:15:00.000Z",
      wait: vi.fn(),
    };
    const remove = vi.fn(async () => pending);
    const wait = vi.fn(async () => ({ deleted: "Payments", teamId: "t1" }));
    const tools = getRegisteredTools(
      createMockClient({
        teams: { delete: remove } as unknown as WebhooksCC["teams"],
        approvals: { wait } as unknown as WebhooksCC["approvals"],
      })
    );

    const asked = await tools.delete_team.handler({ teamId: "t1" });
    expect(remove).toHaveBeenCalledWith("t1");
    expect(asked.content[0].text).toContain(pending.url);
    expect(asked.content[0].text).toContain("wait_for_approval with id ap1");

    const done = await tools.wait_for_approval.handler({ id: "ap1", timeout: "1s" });
    expect(done.content[0].text).toContain('The team "Payments" was deleted');
  });

  it("says when a budget raise was refused because the budget changed", async () => {
    const denied = new ApprovalDeniedError("ap9", "The agent budget changed");
    denied.code = "budget_changed";
    const wait = vi.fn(async () => {
      throw denied;
    });
    const tools = getRegisteredTools(
      createMockClient({ approvals: { wait } as unknown as WebhooksCC["approvals"] })
    );
    const done = await tools.wait_for_approval.handler({ id: "ap9", timeout: "1s" });
    expect(done.content[0].text).toContain("the agent budget changed");
    expect(done.content[0].text).toContain("get_agent_budget");
  });

  it("manages members and invites of a team by id", async () => {
    const create = vi.fn(async () => ({ id: "t2", name: "Ops" }));
    const rename = vi.fn(async () => undefined);
    const removeMember = vi.fn(async () => undefined);
    const leave = vi.fn(async () => undefined);
    const withdrawInvite = vi.fn(async () => undefined);
    const tools = getRegisteredTools(
      createMockClient({
        teams: {
          create,
          rename,
          removeMember,
          leave,
          withdrawInvite,
        } as unknown as WebhooksCC["teams"],
      })
    );

    expect(parseJsonResult(await tools.create_team.handler({ name: "Ops" }))).toEqual({
      id: "t2",
      name: "Ops",
    });
    expect(create).toHaveBeenCalledWith("Ops");
    await tools.rename_team.handler({ teamId: "t2", name: "Ops EU" });
    expect(rename).toHaveBeenCalledWith("t2", "Ops EU");
    await tools.remove_team_member.handler({ teamId: "t2", userId: "u2" });
    expect(removeMember).toHaveBeenCalledWith("t2", "u2");
    await tools.leave_team.handler({ teamId: "t3" });
    expect(leave).toHaveBeenCalledWith("t3");
    expect(
      parseJsonResult(await tools.withdraw_invite.handler({ teamId: "t2", inviteId: "i1" }))
    ).toEqual({ withdrawn: true, teamId: "t2", inviteId: "i1" });
    expect(withdrawInvite).toHaveBeenCalledWith("t2", "i1");
  });

  it("asks the owner to approve an invite, then lists and answers invites", async () => {
    const pending = {
      id: "ap2",
      summary: 'Invite dev@example.com to "Payments".',
      url: "https://webhooks.cc/approve?code=WXYZ-ABCD",
      code: "WXYZ-ABCD",
      expiresAt: "2026-11-14T12:15:00.000Z",
      wait: vi.fn(),
    };
    const invite = vi.fn(async () => pending);
    const list = vi.fn(async () => [{ id: "i9", teamName: "Ops", inviterEmail: "a@example.com" }]);
    const accept = vi.fn(async () => undefined);
    const decline = vi.fn(async () => undefined);
    const wait = vi.fn(async () => ({
      id: "i1",
      teamId: "t1",
      teamName: "Payments",
      invitedEmail: "dev@example.com",
      status: "pending",
    }));
    const tools = getRegisteredTools(
      createMockClient({
        teams: {
          invite,
          invites: { list, accept, decline },
        } as unknown as WebhooksCC["teams"],
        approvals: { wait } as unknown as WebhooksCC["approvals"],
      })
    );

    const asked = await tools.invite_to_team.handler({ teamId: "t1", email: "dev@example.com" });
    expect(invite).toHaveBeenCalledWith("t1", "dev@example.com");
    expect(asked.content[0].text).toContain(pending.url);
    expect(asked.content[0].text).toContain("wait_for_approval with id ap2");
    const done = await tools.wait_for_approval.handler({ id: "ap2", timeout: "1s" });
    expect(done.content[0].text).toContain('Invited dev@example.com to "Payments"');

    expect(parseJsonResult(await tools.list_invites.handler({}))[0].id).toBe("i9");
    expect(
      parseJsonResult(await tools.answer_invite.handler({ inviteId: "i9", answer: "accept" }))
    ).toEqual({ accepted: true, inviteId: "i9" });
    expect(accept).toHaveBeenCalledWith("i9");
    expect(
      parseJsonResult(await tools.answer_invite.handler({ inviteId: "i8", answer: "decline" }))
    ).toEqual({ declined: true, inviteId: "i8" });
    expect(decline).toHaveBeenCalledWith("i8");
  });

  it("quotes a seat or plan change, one at a time", async () => {
    const quoteTeamSeats = vi.fn(async () => ({ newSeats: 5, dueNowCents: 1500 }));
    const quoteTeamPlan = vi.fn(async () => ({ plan: "team_business", applies: "now" }));
    const tools = getRegisteredTools(
      createMockClient({
        billing: { quoteTeamSeats, quoteTeamPlan } as unknown as WebhooksCC["billing"],
      })
    );

    const seats = parseJsonResult(
      await tools.quote_team_change.handler({ teamId: "t1", seats: 5 })
    );
    expect(seats.dueNowCents).toBe(1500);
    expect(quoteTeamSeats).toHaveBeenCalledWith("t1", 5);
    await tools.quote_team_change.handler({
      teamId: "t1",
      plan: "team_business",
      interval: "year",
    });
    expect(quoteTeamPlan).toHaveBeenCalledWith("t1", "team_business", "year");

    expect((await tools.quote_team_change.handler({ teamId: "t1" })).isError).toBe(true);
    expect(
      (await tools.quote_team_change.handler({ teamId: "t1", seats: 2, plan: "team" })).isError
    ).toBe(true);
    expect(
      (await tools.quote_team_change.handler({ teamId: "t1", seats: 2, interval: "year" })).isError
    ).toBe(true);
  });

  it("lists and adds layout templates, and previews email fields", async () => {
    const layoutTemplates = vi.fn(async () => [
      { id: "shopify-order", sender: "Shopify", fields: ["order"], lineItems: true },
    ]);
    const addLayoutTemplate = vi.fn(async () => ({ layoutId: "shopify-order" }));
    const previewEmailFields = vi.fn(async () => ({
      problems: [],
      request: { id: "r1", subject: "Order #1001", receivedAt: 0 },
      values: { order: "1001" },
    }));
    const tools = getRegisteredTools(
      createMockClient({
        endpoints: {
          layoutTemplates,
          addLayoutTemplate,
          previewEmailFields,
        } as unknown as WebhooksCC["endpoints"],
      })
    );

    const listed = parseJsonResult(await tools.list_layout_templates.handler({ slug: "orders" }));
    expect(listed[0].id).toBe("shopify-order");
    const added = parseJsonResult(
      await tools.add_layout_template.handler({ slug: "orders", template: "shopify-order" })
    );
    expect(added).toEqual({ layoutId: "shopify-order" });
    expect(addLayoutTemplate).toHaveBeenCalledWith("orders", "shopify-order");

    const fields = [{ name: "order", from: "subject", pattern: "#(\\d+)" }];
    const preview = parseJsonResult(
      await tools.preview_email_fields.handler({ slug: "orders", emailFields: fields })
    );
    expect(preview.values).toEqual({ order: "1001" });
    expect(previewEmailFields).toHaveBeenCalledWith("orders", {
      requestId: undefined,
      emailFields: fields,
    });
  });

  it("marks and unmarks a favourite endpoint, marking by default", async () => {
    const favorite = vi.fn(async () => ({ favorite: true }));
    const unfavorite = vi.fn(async () => ({ favorite: false }));
    const tools = getRegisteredTools(
      createMockClient({
        endpoints: { favorite, unfavorite } as unknown as WebhooksCC["endpoints"],
      })
    );

    const marked = parseJsonResult(await tools.favorite_endpoint.handler({ slug: "abc" }));
    expect(marked).toEqual({ slug: "abc", favorite: true });
    expect(favorite).toHaveBeenCalledWith("abc");

    const again = parseJsonResult(
      await tools.favorite_endpoint.handler({ slug: "abc", favorite: true })
    );
    expect(again).toEqual({ slug: "abc", favorite: true });
    expect(favorite).toHaveBeenCalledTimes(2);

    const unmarked = parseJsonResult(
      await tools.favorite_endpoint.handler({ slug: "abc", favorite: false })
    );
    expect(unmarked).toEqual({ slug: "abc", favorite: false });
    expect(unfavorite).toHaveBeenCalledWith("abc");
    expect(favorite).toHaveBeenCalledTimes(2);
  });

  it("keeps favorite on listed and fetched endpoints", async () => {
    const tools = getRegisteredTools(
      createMockClient({
        endpoints: {
          list: vi.fn(async () => [
            { id: "ep1", slug: "abc", createdAt: 1, favorite: true },
            { id: "ep2", slug: "def", createdAt: 2, favorite: false },
          ]),
          get: vi.fn(async () => ({ id: "ep1", slug: "abc", createdAt: 1, favorite: true })),
        } as unknown as WebhooksCC["endpoints"],
      })
    );

    const listed = parseJsonResult(await tools.list_endpoints.handler({}));
    expect(listed.map((e: { favorite: boolean }) => e.favorite)).toEqual([true, false]);
    const fetched = parseJsonResult(await tools.get_endpoint.handler({ slug: "abc" }));
    expect(fetched.favorite).toBe(true);
  });

  it("returns not_found when favouriting an endpoint the caller cannot open", async () => {
    const tools = getRegisteredTools(
      createMockClient({
        endpoints: {
          favorite: vi.fn(async () => {
            throw new NotFoundError("Endpoint not found");
          }),
        } as unknown as WebhooksCC["endpoints"],
      })
    );

    const result = await tools.favorite_endpoint.handler({ slug: "missing" });
    expect(result.isError).toBe(true);
  });

  it("surfaces the API error when sharing with a suspended team", async () => {
    const tools = getRegisteredTools(
      createMockClient({
        teams: {
          share: vi.fn(async () => {
            throw new WebhooksCCError(400, "This team needs an active Teams subscription");
          }),
        } as unknown as WebhooksCC["teams"],
      })
    );

    const result = await tools.share_endpoint.handler({ slug: "abc", teamId: "t1" });
    expect(result.isError).toBe(true);
    expect(parseJsonResult(result).message).toContain("active Teams subscription");
  });

  it("runs the composite flow tool and summarizes replay output", async () => {
    const sendTemplate = vi.fn();
    const verify = vi.fn();
    const replayTo = vi.fn();
    const cleanup = vi.fn();
    const run = vi.fn(async () => ({
      endpoint: { slug: "flow-ep", url: "https://go.webhooks.cc/w/flow-ep" },
      request: { id: "req_flow" },
      verification: { valid: true },
      replayResponse: new Response("ok", { status: 200, statusText: "OK" }),
      cleanedUp: true,
    }));

    const builder = {
      createEndpoint: vi.fn().mockReturnThis(),
      waitForCapture: vi.fn().mockReturnThis(),
      setMock: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
      sendTemplate: sendTemplate.mockReturnThis(),
      verifySignature: verify.mockReturnThis(),
      replayTo: replayTo.mockReturnThis(),
      cleanup: cleanup.mockReturnThis(),
      run,
    };

    const tools = getRegisteredTools(
      createMockClient({
        flow: vi.fn(() => builder) as unknown as WebhooksCC["flow"],
      })
    );

    const result = parseJsonResult(
      await tools.test_webhook_flow.handler({
        provider: "github",
        secret: "github_secret",
        verifySignature: true,
        targetUrl: "http://localhost:3001/webhooks",
        cleanup: true,
      })
    );

    expect(sendTemplate).toHaveBeenCalled();
    expect(verify).toHaveBeenCalled();
    expect(replayTo).toHaveBeenCalledWith("http://localhost:3001/webhooks");
    expect(cleanup).toHaveBeenCalled();
    expect(result.replayResponse.status).toBe(200);
    expect(result.cleanedUp).toBe(true);
  });

  it("test_webhook_flow allows secretless provider templates (plaid) without a secret", async () => {
    const sendTemplate = vi.fn();
    const builder = {
      createEndpoint: vi.fn().mockReturnThis(),
      waitForCapture: vi.fn().mockReturnThis(),
      setMock: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
      sendTemplate: sendTemplate.mockReturnThis(),
      verifySignature: vi.fn().mockReturnThis(),
      replayTo: vi.fn().mockReturnThis(),
      cleanup: vi.fn().mockReturnThis(),
      run: vi.fn(async () => ({
        endpoint: { slug: "flow-ep", url: "https://go.webhooks.cc/w/flow-ep" },
        request: { id: "req_flow" },
        cleanedUp: true,
      })),
    };
    const tools = getRegisteredTools(
      createMockClient({
        flow: vi.fn(() => builder) as unknown as WebhooksCC["flow"],
      })
    );

    const result = parseJsonResult(
      await tools.test_webhook_flow.handler({ provider: "plaid", cleanup: true })
    );

    expect(sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ provider: "plaid" }));
    expect(result.cleanedUp).toBe(true);
  });
});

function makeEmail(id: string, overrides: Partial<EmailCapture> = {}): EmailRequest {
  const email: EmailCapture = {
    subject: "Confirm your email",
    from: [{ name: "Tidewater", address: "no-reply@tidewater.app" }],
    to: [{ name: null, address: "acme+run-1@mailhooks.cc" }],
    cc: [],
    replyTo: [],
    sender: [],
    date: null,
    messageId: null,
    inReplyTo: [],
    tag: "run-1",
    text: "Your code is 482913. Confirm: https://app.tidewater.app/confirm?t=1",
    html: "<p>Your code is 482913</p>",
    textFromHtml: false,
    attachments: [],
    auth: null,
    smtp: null,
    parseError: false,
    truncated: {
      raw: false,
      text: false,
      html: false,
      headers: false,
      addresses: false,
      attachments: false,
    },
    ...overrides,
  };
  return {
    ...makeRequest({ id, method: "EMAIL", path: "acme+run-1@mailhooks.cc", body: "raw mime" }),
    kind: "email",
    email,
  };
}

/** `requests.waitForAll` with these already captured: it times out when too few match. */
function waitingFor(captured: Request[]) {
  return vi.fn(async (_slug: string, options: WaitForAllOptions): Promise<Request[]> => {
    const matching = captured.filter((request) => options.match?.(request) ?? true);
    if (matching.length < options.count) throw new TimeoutError(1);
    return matching.slice(0, options.count);
  });
}

function emailClient(overrides: Partial<WebhooksCC> = {}, showEmailExtracts = true) {
  return createMockClient({
    endpoints: {
      get: vi.fn(async (slug: string) => ({
        id: "ep_1",
        slug,
        name: "Acme signups",
        createdAt: 1,
        showEmailExtracts,
      })),
    } as unknown as WebhooksCC["endpoints"],
    emails: {
      address: vi.fn((slug: string, tag?: string) =>
        tag ? `${slug}+${tag}@mailhooks.cc` : `${slug}@mailhooks.cc`
      ),
      toJson: vi.fn(
        (
          email: EmailRequest,
          options: {
            endpoint?: { slug: string; name?: string | null };
            includeExtracts?: boolean;
          } = {}
        ) =>
          buildEmailJson({ ...email, email: email.email }, options.endpoint ?? { slug: "acme" }, {
            ...options,
            // As the SDK's toJson: the request's parse rides along.
            parsed: email.parsed ?? null,
          })
      ),
      ...(overrides.emails ?? {}),
    } as unknown as WebhooksCC["emails"],
    ...(overrides.forwarding ? { forwarding: overrides.forwarding } : {}),
    ...(overrides.requests ? { requests: overrides.requests } : {}),
  });
}

describe("email and forwarding tools", () => {
  it("lists emails with their code and link", async () => {
    const list = vi.fn(async () => [makeEmail("e1")]);
    const tools = getRegisteredTools(emailClient({ emails: { list } as never }));
    const result = parseJsonResult(
      await tools.list_emails.handler({ endpointSlug: "acme", limit: 25, tag: "run-1" })
    );
    expect(list).toHaveBeenCalledWith(
      "acme",
      expect.objectContaining({ limit: 100, tag: "run-1" })
    );
    expect(result).toEqual([
      expect.objectContaining({
        id: "e1",
        address: "acme+run-1@mailhooks.cc",
        tag: "run-1",
        subject: "Confirm your email",
        from: "Tidewater <no-reply@tidewater.app>",
        code: "482913",
        link: "https://app.tidewater.app/confirm?t=1",
        attachments: 0,
      }),
    ]);
  });

  it("searches the newest 100 emails when filtering and returns at most limit", async () => {
    const list = vi.fn(async () => [makeEmail("e1"), makeEmail("e2"), makeEmail("e3")]);
    const tools = getRegisteredTools(emailClient({ emails: { list } as never }));
    const filtered = parseJsonResult(
      await tools.list_emails.handler({ endpointSlug: "acme", limit: 2, subject: "Confirm" })
    );
    expect(list).toHaveBeenLastCalledWith("acme", expect.objectContaining({ limit: 100 }));
    expect(filtered.map((email: { id: string }) => email.id)).toEqual(["e1", "e2"]);

    await tools.list_emails.handler({ endpointSlug: "acme", limit: 2 });
    expect(list).toHaveBeenLastCalledWith("acme", expect.objectContaining({ limit: 2 }));
  });

  it("leaves codes and links out when the endpoint turned them off", async () => {
    const list = vi.fn(async () => [makeEmail("e1")]);
    const tools = getRegisteredTools(emailClient({ emails: { list } as never }, false));
    const [summary] = parseJsonResult(
      await tools.list_emails.handler({ endpointSlug: "acme", limit: 25 })
    );
    expect(summary).not.toHaveProperty("code");
    expect(summary).not.toHaveProperty("link");
  });

  it("honours the endpoint's setting in get_email and wait_for_email", async () => {
    const get = vi.fn(async () => makeEmail("e1"));
    const waitFor = vi.fn(async () => makeEmail("e2"));
    const client = emailClient({ emails: { get, waitFor } as never }, false);
    const tools = getRegisteredTools(client);

    const byId = parseJsonResult(
      await tools.get_email.handler({ requestId: "e1", includeHtml: false })
    );
    // The slug comes from the capture address the email arrived at, without
    // its +tag (this client has no endpoints.list to call).
    expect(client.endpoints.get).toHaveBeenLastCalledWith("acme");
    const waited = parseJsonResult(
      await tools.wait_for_email.handler({
        endpointSlug: "acme",
        timeout: "30s",
        includeHtml: true,
      })
    );
    for (const detail of [byId, waited]) {
      expect(detail).not.toHaveProperty("code");
      expect(detail).not.toHaveProperty("link");
      expect(detail).not.toHaveProperty("codes");
      expect(detail).not.toHaveProperty("links");
      expect(detail.endpoint).toEqual({ slug: "acme", name: "Acme signups" });
    }
  });

  it("takes the endpoint the email names over its address", async () => {
    // An email read by id names its endpoint's slug, at a custom domain too.
    const email = {
      ...makeEmail("e1"),
      endpointId: "ep_orders",
      endpointSlug: "acme-orders",
      path: "orders@acme.example",
    };
    const get = vi.fn(async () => email);
    const client = emailClient({ emails: { get } as never });
    const list = vi.fn(async () => []);
    client.endpoints.list = list as never;
    const tools = getRegisteredTools(client);

    const detail = parseJsonResult(
      await tools.get_email.handler({ requestId: "e1", includeHtml: false })
    );
    expect(list).not.toHaveBeenCalled();
    expect(client.endpoints.get).toHaveBeenCalledTimes(1);
    expect(client.endpoints.get).toHaveBeenLastCalledWith("acme-orders");
    expect(detail.endpoint).toEqual({ slug: "acme-orders", name: "Acme signups" });
  });

  it("finds the endpoint of an email at a custom domain by its id, in one call", async () => {
    // Mail to a Business custom domain is stored under the recipient's own
    // address; a server that does not name the slug leaves the list to find it.
    const email = { ...makeEmail("e1"), endpointId: "ep_orders", path: "orders@acme.example" };
    const get = vi.fn(async () => email);
    const client = emailClient({ emails: { get } as never });
    const list = vi.fn(async () => [
      { id: "ep_other", slug: "orders", createdAt: 1 },
      {
        id: "ep_orders",
        slug: "acme-orders",
        name: "Acme orders",
        createdAt: 1,
        showEmailExtracts: false,
      },
    ]);
    client.endpoints.list = list as never;
    const tools = getRegisteredTools(client);

    const detail = parseJsonResult(
      await tools.get_email.handler({ requestId: "e1", includeHtml: false })
    );
    expect(list).toHaveBeenCalledTimes(1);
    expect(client.endpoints.get).not.toHaveBeenCalled();
    expect(detail.endpoint).toEqual({ slug: "acme-orders", name: "Acme orders" });
    // The listed endpoint's own setting applies.
    expect(detail).not.toHaveProperty("code");

    list.mockResolvedValueOnce([]);
    const missing = await tools.get_email.handler({ requestId: "e1", includeHtml: false });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("was not found");
  });

  it("returns what the layouts found, cut to fit when it is large", async () => {
    const parsed = {
      status: "matched" as const,
      layout: { id: "orders", name: "Orders" },
      fields: { order: "1001" },
      lineItems: Array.from({ length: 1000 }, (_, i) => ({ sku: `S-${i}`, qty: String(i) })),
      lineItemColumns: ["sku", "qty"],
      attachments: [
        {
          index: 0,
          filename: "o.csv",
          format: "csv",
          pages: 1,
          sheets: [{ name: null, rows: [["sku", "qty"]], rowCount: 1001, truncated: false }],
        },
        { index: 1, filename: "i.pdf", format: "pdf", pages: 3, text: "z".repeat(50_000) },
      ],
      pages: 4,
    };
    const small = { ...parsed, lineItems: parsed.lineItems.slice(0, 2), attachments: [] };
    const get = vi
      .fn()
      .mockResolvedValueOnce({ ...makeEmail("e1"), parsed: small })
      .mockResolvedValueOnce({ ...makeEmail("e2"), parsed });
    const tools = getRegisteredTools(emailClient({ emails: { get } as never }));

    const whole = parseJsonResult(
      await tools.get_email.handler({ requestId: "e1", includeHtml: false })
    );
    expect(whole.parsed).toEqual(small);

    const result = await tools.get_email.handler({ requestId: "e2", includeHtml: false });
    expect(result.content[0].text.length).toBeLessThanOrEqual(32_768);
    const cut = JSON.parse(result.content[0].text).parsed;
    expect(cut.fields).toEqual({ order: "1001" });
    expect(cut.lineItems).toHaveLength(20);
    expect(cut.lineItemsTotal).toBe(1000);
    expect(cut.lineItemColumns).toEqual(["sku", "qty"]);
    expect(cut.attachments[0].sheets).toEqual([{ name: null, rowCount: 1001 }]);
    expect(cut.attachments[1]).not.toHaveProperty("text");
    expect(cut.attachments[1].textLength).toBe(50_000);
  });

  it("keeps a large email within the output budget, code and link first", async () => {
    const html = `<p>Your code is 482913</p>${'<a href="https://app.tidewater.app/x">"x"</a>'.repeat(2000)}`;
    const get = vi.fn(async () =>
      makeEmail("e1", { html, text: `Your code is 482913. ${"y".repeat(20_000)}` })
    );
    const tools = getRegisteredTools(emailClient({ emails: { get } as never }));
    const result = await tools.get_email.handler({ requestId: "e1", includeHtml: true });
    const text = result.content[0].text;
    expect(text.length).toBeLessThanOrEqual(32_768);
    const detail = JSON.parse(text);
    expect(Object.keys(detail).slice(0, 2)).toEqual(["code", "link"]);
    expect(detail.code).toBe("482913");
    expect(detail.htmlTruncated).toBe(true);
    expect(html.startsWith(detail.html)).toBe(true);
    expect(detail.html.length).toBeGreaterThan(1000);
    expect(detail.htmlSize).toBe(html.length);
    expect(detail.textTruncated).toBe(true);
  });

  it("keeps the spam score when an email has to shrink, and the rules when it fits", async () => {
    const spam = {
      score: 16.2,
      required: 15,
      action: "reject",
      symbols: Array.from({ length: 20 }, (_, i) => ({
        name: `RULE_${i}_${"N".repeat(90)}`,
        score: 20 - i,
        options: ["o".repeat(200), "p".repeat(200), "q".repeat(200)],
      })),
      error: null,
    };
    const small = makeEmail("e1", { spam });
    const big = {
      ...makeEmail("e2", { spam, text: "t".repeat(20_000) }),
      headers: Object.fromEntries(
        Array.from({ length: 60 }, (_, i) => [`x-header-${i}`, "h".repeat(250)])
      ),
    };
    const get = vi.fn(async (id: string) => (id === "e1" ? small : big));
    const tools = getRegisteredTools(
      emailClient({
        emails: { get } as never,
        requests: { get } as unknown as WebhooksCC["requests"],
      })
    );

    const fits = JSON.parse((await tools.get_request.handler({ requestId: "e1" })).content[0].text);
    expect(fits.email.spam.symbols).toHaveLength(20);

    const text = (await tools.get_request.handler({ requestId: "e2" })).content[0].text;
    expect(text.length).toBeLessThanOrEqual(32_768);
    expect(JSON.parse(text).email.spam).toMatchObject({ score: 16.2, action: "reject" });

    const detail = JSON.parse(
      (await tools.get_email.handler({ requestId: "e2", includeHtml: false })).content[0].text
    );
    expect(detail.spam).toEqual({ score: 16.2, required: 15, action: "reject" });
  });

  it("drops the sender's DNS setup before the verdicts when an email has to shrink", async () => {
    const auth = {
      spf: { result: "pass", domain: "tidewater.app" },
      dkim: [{ result: "pass", domain: "tidewater.app", selector: "s1" }],
      dmarc: null,
      iprev: null,
      authenticationResults: "mx.mailhooks.cc; spf=pass",
      arc: { result: "none", sets: 0, sealers: [], reason: null },
      setup: {
        spf: null,
        dmarc: null,
        dkim: [],
        bimi: null,
        helo: {
          name: "h".repeat(200),
          ipLiteral: false,
          fqdn: true,
          resolves: true,
          matchesPtr: true,
          error: null,
        },
        error: null,
      },
      error: null,
    };
    const small = makeEmail("e1", { auth });
    // Only cutting the address list makes it fit, and that comes after.
    const to = Array.from({ length: 100 }, (_, i) => ({
      name: "n".repeat(300),
      address: `r${i}@mailhooks.cc`,
    }));
    const big = makeEmail("e2", { auth, to });
    const get = vi.fn(async (id: string) => (id === "e1" ? small : big));
    const tools = getRegisteredTools(
      emailClient({ requests: { get } as unknown as WebhooksCC["requests"] })
    );
    const fits = JSON.parse((await tools.get_request.handler({ requestId: "e1" })).content[0].text);
    expect(fits.email.auth.setup.helo.matchesPtr).toBe(true);
    const shrunk = JSON.parse(
      (await tools.get_request.handler({ requestId: "e2" })).content[0].text
    );
    expect(shrunk.email.auth).toEqual({
      spf: auth.spf,
      dkim: auth.dkim,
      dmarc: null,
      iprev: null,
      arc: auth.arc,
      error: null,
    });
  });

  it("stays valid JSON when the headers and links alone are too big", async () => {
    const headers = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`x-ms-exchange-header-${i}`, "h".repeat(250)])
    );
    const links = Array.from(
      { length: 20 },
      (_, i) => `https://u123.ct.sendgrid.net/ls/click?upn=${i}${"q".repeat(480)}`
    );
    const big = {
      ...makeEmail("e1", {
        text: `Your code is 482913. ${links.join(" ")} ${"t".repeat(10_000)}`,
        html: `<p>Your code is 482913</p>${links.map((url) => `<a href="${url}">Open ${url}</a>`).join("")}`,
      }),
      headers,
    };
    const get = vi.fn(async () => big);
    const list = vi.fn(async () => [big, big]);
    const tools = getRegisteredTools(
      emailClient({
        emails: { get } as never,
        requests: { get, list } as unknown as WebhooksCC["requests"],
      })
    );

    for (const includeHtml of [false, true]) {
      const text = (await tools.get_email.handler({ requestId: "e1", includeHtml })).content[0]
        .text;
      expect(text.length).toBeLessThanOrEqual(32_768);
      const detail = JSON.parse(text);
      expect(Object.keys(detail).slice(0, 2)).toEqual(["code", "link"]);
      expect(detail.code).toBe("482913");
      expect(detail.headersOmitted).toBe("60 headers left out to fit the output");
    }

    const single = (await tools.get_request.handler({ requestId: "e1" })).content[0].text;
    expect(single.length).toBeLessThanOrEqual(32_768);
    expect(JSON.parse(single).email.subject).toBe("Confirm your email");

    const listed = JSON.parse(
      (await tools.list_requests.handler({ endpointSlug: "acme", limit: 25 })).content[0].text
    );
    const items = Array.isArray(listed) ? listed : listed.items;
    expect(items.length).toBeGreaterThanOrEqual(1);
  });

  /** Valid JSON within the output cap, with no lone surrogate that strict parsers reject. */
  function expectValidOutput(result: { content: { text: string }[] }) {
    const text = result.content[0].text;
    expect(text.length).toBeLessThanOrEqual(32_768);
    expect(text).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
    return JSON.parse(text);
  }

  it("stays valid JSON for emails no step but the last can shrink", async () => {
    const address = (i: number) => ({
      name: `Recipient ${i} ${"n".repeat(60)}`,
      address: `r${i}@example.com`,
    });
    const attachment = (i: number) => ({
      filename: `report-${i}-${"f".repeat(80)}.pdf`,
      contentType: "application/pdf",
      size: 1000,
      contentId: null,
      inline: false,
    });
    const crowded = makeEmail("e1", {
      to: Array.from({ length: 100 }, (_, i) => address(i)),
      cc: Array.from({ length: 100 }, (_, i) => address(i + 100)),
      attachments: Array.from({ length: 100 }, (_, i) => attachment(i)) as never,
    });
    const longLabel = makeEmail("e2", {
      html: `<p>Your code is 482913</p><a href="https://app.tidewater.app/digest">${"word ".repeat(9000)}</a>`,
      text: `Your code is 482913. ${"t".repeat(5000)}`,
    });
    const get = vi.fn(async (id: string) => (id === "e1" ? crowded : longLabel));
    const list = vi.fn(async () => [crowded, crowded]);
    const tools = getRegisteredTools(
      emailClient({
        emails: { get } as never,
        requests: { get, list } as unknown as WebhooksCC["requests"],
      })
    );

    for (const requestId of ["e1", "e2"]) {
      for (const includeHtml of [false, true]) {
        const detail = expectValidOutput(await tools.get_email.handler({ requestId, includeHtml }));
        expect(detail.code).toBe("482913");
      }
      expectValidOutput(await tools.get_request.handler({ requestId }));
    }
    const crowdedDetail = expectValidOutput(
      await tools.get_email.handler({ requestId: "e1", includeHtml: false })
    );
    expect(crowdedDetail.to).toHaveLength(5);
    expect(crowdedDetail.toTotal).toBe(100);

    const listed = expectValidOutput(
      await tools.list_requests.handler({ endpointSlug: "acme", limit: 25 })
    );
    expect((Array.isArray(listed) ? listed : listed.items).length).toBeGreaterThanOrEqual(1);
  });

  it("bounds a long sender list in request tools and resources", async () => {
    const senders = Array.from({ length: 100 }, (_, i) => ({
      name: `Sender ${i} ${"\u0001".repeat(150)}${"s".repeat(150)}`,
      address: `s${i}@example.com`,
    }));
    const crowded = { ...makeEmail("f1", { from: senders }), receivedAt: Date.now() };
    const list = vi.fn(async () => [crowded]);
    const get = vi.fn(async () => crowded);
    const waitForAll = waitingFor([crowded]);
    const client = emailClient({
      requests: { list, get, waitForAll } as unknown as WebhooksCC["requests"],
    });
    const tools = getRegisteredTools(client);

    const single = expectValidOutput(await tools.get_request.handler({ requestId: "f1" }));
    expect(single.email.fromTotal).toBe(100);
    expect(single.email.subject).toBe("Confirm your email");
    const listed = expectValidOutput(
      await tools.list_requests.handler({ endpointSlug: "acme", limit: 25 })
    );
    expect((Array.isArray(listed) ? listed : listed.items).length).toBe(1);
    const waited = expectValidOutput(
      await tools.wait_for_requests.handler({ endpointSlug: "acme", count: 1, timeout: "5s" })
    );
    expect(waited.requests).toHaveLength(1);

    const server = new McpServer({ name: "test", version: "0.0.0" });
    const resourceSpy = vi.spyOn(server, "registerResource");
    registerResources(server, client);
    const details = resourceSpy.mock.calls.find((call) => call[0] === "request-details")!;
    const read = (await (
      details[3] as unknown as (
        uri: URL,
        variables: Record<string, string>
      ) => Promise<{ contents: { text: string }[] }>
    )(new URL("webhooks://request/f1"), { id: "f1" })) as { contents: { text: string }[] };
    expect(read.contents[0].text.length).toBeLessThanOrEqual(32_768);
  });

  it("keeps the whole text once the other fields are gone, and drops a link too long to use", async () => {
    // Control characters print as six characters each, so five of these per list are still too many.
    const person = (i: number) => ({
      name: `${i} ${"\u0001".repeat(1000)}`,
      address: `p${i}@example.com`,
    });
    const people = Array.from({ length: 100 }, (_, i) => person(i));
    const text = `Your code is 482913. ${"w".repeat(3300)}`;
    const crowded = makeEmail("c1", {
      to: people,
      cc: people,
      replyTo: people,
      sender: people,
      text,
    });
    const hugeLink = makeEmail("l1", {
      text: `Your code is 482913. Open https://app.tidewater.app/confirm?t=${"z".repeat(256_000)}`,
      html: null,
    });
    const get = vi.fn(async (id: string) => (id === "c1" ? crowded : hugeLink));
    const list = vi.fn(async () => [hugeLink]);
    const tools = getRegisteredTools(
      emailClient({
        emails: { get, list } as never,
        requests: { get } as unknown as WebhooksCC["requests"],
      })
    );

    const detail = expectValidOutput(
      await tools.get_email.handler({ requestId: "c1", includeHtml: false })
    );
    expect(detail.text).toBe(text);
    expect(detail.trimmed).toEqual(expect.any(String));
    const request = expectValidOutput(await tools.get_request.handler({ requestId: "c1" }));
    expect(request.email.text).toBe(text);

    const linked = expectValidOutput(
      await tools.get_email.handler({ requestId: "l1", includeHtml: false })
    );
    expect(linked.subject).toBe("Confirm your email");
    expect(linked.link).toBeNull();
    expect(linked.linkOmitted).toMatch(/characters long/);
    expect(linked.code).toBe("482913");
    const summaries = expectValidOutput(
      await tools.list_emails.handler({ endpointSlug: "acme", limit: 25 })
    );
    expect(summaries).toHaveLength(1);
    expect(summaries[0].link).toBeNull();
  });

  it("returns a large email with codes and links turned off", async () => {
    const big = makeEmail("x1", {
      subject: "\u0001".repeat(4000),
      from: [{ name: "\u0001".repeat(1000), address: "no-reply@tidewater.app" }],
      text: `Your code is 482913. ${"t".repeat(20_000)}`,
    });
    const get = vi.fn(async () => big);
    const waitFor = vi.fn(async () => big);
    const tools = getRegisteredTools(emailClient({ emails: { get, waitFor } as never }, false));
    for (const includeHtml of [false, true]) {
      const results = [
        await tools.get_email.handler({ requestId: "x1", includeHtml }),
        await tools.wait_for_email.handler({ endpointSlug: "acme", timeout: "30s", includeHtml }),
      ];
      for (const result of results) {
        expect(result.isError).toBeFalsy();
        const detail = expectValidOutput(result);
        expect(detail.id).toBe("x1");
        expect(detail).not.toHaveProperty("code");
        expect(detail).not.toHaveProperty("link");
      }
    }
  });

  it("keeps a list_emails line short when the subject and sender are huge", async () => {
    const big = makeEmail("s1", {
      subject: "\u0001".repeat(4000),
      from: [{ name: "\u0001".repeat(1000), address: "\u0001".repeat(1000) }],
      text: `Open https://app.tidewater.app/confirm?t=${"z".repeat(7900)}`,
    });
    const list = vi.fn(async () => [big]);
    const tools = getRegisteredTools(emailClient({ emails: { list } as never }));
    const summaries = expectValidOutput(
      await tools.list_emails.handler({ endpointSlug: "acme", limit: 25 })
    );
    expect(summaries).toHaveLength(1);
    expect(summaries[0].subject).toHaveLength(1000);
  });

  it("never cuts an email's text in the middle of an emoji", async () => {
    const get = vi.fn(async () =>
      makeEmail("e1", { text: `${"a".repeat(7999)}${"😀".repeat(10)}` })
    );
    const tools = getRegisteredTools(emailClient({ emails: { get } as never }));
    const detail = expectValidOutput(
      await tools.get_email.handler({ requestId: "e1", includeHtml: false })
    );
    expect(detail.text).toBe("a".repeat(7999));
    expect(detail.textTruncated).toBe(true);
  });

  it("keeps wait_for_requests valid JSON when the requests are too big together", async () => {
    const newsletters = Array.from({ length: 4 }, (_, i) => ({
      ...makeEmail(`n${i}`, { text: `Issue ${i} ${"x".repeat(10_000)}` }),
      receivedAt: Date.now() + i,
    }));
    const tools = getRegisteredTools(
      emailClient({
        requests: { waitForAll: waitingFor(newsletters) } as unknown as WebhooksCC["requests"],
      })
    );
    const result = expectValidOutput(
      await tools.wait_for_requests.handler({ endpointSlug: "acme", count: 4, timeout: "5s" })
    );
    expect(result.truncated).toBe(true);
    expect(result.returned).toBe(result.requests.length);
    expect(result.requests.length).toBeGreaterThanOrEqual(1);
    expect(result.complete).toBe(true);
  });

  it.each([
    ["when all arrived", 3],
    ["when time ran out", 4],
  ])("lists what wait_for_requests got oldest first, %s", async (_, count) => {
    // A capture can become visible after one received later: the SDK sorts what it returns.
    const captured = [2, 1, 3].map((n) => ({ ...makeEmail(`e${n}`), receivedAt: n }));
    const waitForAll = vi.fn(async (slug: string, options: WaitForAllOptions) =>
      (await waitingFor(captured)(slug, options)).sort((a, b) => a.receivedAt - b.receivedAt)
    );
    const tools = getRegisteredTools(
      emailClient({ requests: { waitForAll } as unknown as WebhooksCC["requests"] })
    );
    const result = expectValidOutput(
      await tools.wait_for_requests.handler({ endpointSlug: "acme", count, timeout: "5s" })
    );
    expect(result.requests.map(({ id }: { id: string }) => id)).toEqual(["e1", "e2", "e3"]);
  });

  it("returns what wait_for_requests collected when time runs out", async () => {
    const wanted = { ...makeEmail("w1"), method: "POST", receivedAt: Date.now() };
    const other = { ...makeEmail("w2"), method: "GET", receivedAt: Date.now() };
    const waitForAll = waitingFor([wanted, other]);
    const tools = getRegisteredTools(
      emailClient({ requests: { waitForAll } as unknown as WebhooksCC["requests"] })
    );
    const result = expectValidOutput(
      await tools.wait_for_requests.handler({
        endpointSlug: "acme",
        count: 2,
        timeout: "5s",
        method: "post",
      })
    );
    expect(result).toMatchObject({ complete: false, timedOut: true, expectedCount: 2 });
    expect(result.requests.map((request: { id: string }) => request.id)).toEqual(["w1"]);

    waitForAll.mockRejectedValue(new NotFoundError("missing"));
    const failed = await tools.wait_for_requests.handler({ endpointSlug: "acme", count: 1 });
    expect((failed as { isError?: boolean }).isError).toBe(true);
  });

  // Through the real SDK, against an API that is down or refuses: held, polled,
  // and as the hosted server runs the same tools.
  describe.each([
    ["stdio", {}, {}],
    ["stdio, polling", {}, { longPoll: false }],
    ["hosted", { remote: true }, {}],
  ])("a wait whose checks fail (%s)", (_, toolOptions, clientOptions) => {
    const outage = (status: number, first: unknown[] = []) => {
      let calls = 0;
      const answer = (body: unknown, code = 200, headers: Record<string, string> = {}) =>
        new Response(JSON.stringify(body), {
          status: code,
          headers: { "content-type": "application/json", ...headers },
        });
      const client = new WebhooksCC({
        apiKey: "whcc_test",
        ...clientOptions,
        fetch: (async (input: unknown) => {
          const { pathname } = new URL(String(input));
          if (!pathname.endsWith("/requests")) return answer({ id: "e1", slug: "acme" });
          if (++calls === 1 && first.length > 0)
            return answer(first, 200, { "X-Wait-Cursor": "c" });
          return answer({ error: "busy" }, status, status === 429 ? { "Retry-After": "7" } : {});
        }) as unknown as typeof fetch,
      });
      return getRegisteredTools(client, toolOptions);
    };
    type Result = { isError?: boolean; content: { text: string }[] };
    const wait = { endpointSlug: "acme", timeout: 60, pollInterval: 10 };

    it.each([
      [503, "server_error", null],
      [429, "rate_limited", 7],
    ])("wait_for_requests tells a %i from nothing arriving", async (status, code, retryAfter) => {
      const failed = (await outage(status).wait_for_requests.handler({
        ...wait,
        count: 2,
      })) as Result;
      expect(failed.isError).toBe(true);
      expect(JSON.parse(failed.content[0].text)).toMatchObject({
        error: true,
        code,
        message: expect.stringMatching(/last check failed.*: .*busy|last check failed.*: Rate/),
        retryAfter,
      });

      const seen = { ...makeEmail("r1"), receivedAt: Date.now() + 1_000 };
      const some = (await outage(status, [seen]).wait_for_requests.handler({
        ...wait,
        count: 2,
      })) as Result;
      expect(some.isError).toBeUndefined();
      expect(JSON.parse(some.content[0].text)).toMatchObject({
        requests: [{ id: "r1" }],
        complete: false,
        timedOut: true,
        lastCheckFailed: { code, retryAfter },
      });
    });

    it.each([503, 429])("the other wait tools name a %i in their error", async (status) => {
      const tools = outage(status);
      for (const name of ["wait_for_request", "wait_for_email"]) {
        const failed = (await tools[name].handler(wait)) as Result;
        expect(failed.isError, name).toBe(true);
        expect(JSON.parse(failed.content[0].text), name).toMatchObject({
          code: "timeout",
          message: expect.stringMatching(/The last check failed.*(busy|Rate limited)/),
        });
      }
    });
  });

  it("wait_for_requests leaves the query of an address out of the reason", async () => {
    const address = "https://webhooks.cc/api/endpoints/acme/requests";
    const cause = new TypeError(`error sending request for url (${address}?wait=20&cursor=ccc)`);
    const waitForAll = vi.fn().mockRejectedValue(new TimeoutError(1, "out of time", { cause }));
    const tools = getRegisteredTools(
      emailClient({ requests: { waitForAll } as unknown as WebhooksCC["requests"] })
    );
    const result = await tools.wait_for_requests.handler({ endpointSlug: "acme", count: 1 });
    const { content } = result as { content: { text: string }[] };
    expect(JSON.parse(content[0].text).message).toMatch(new RegExp(`for url \\(${address}\\)$`));
  });

  it("wait_for_requests gives an empty list when its checks worked", async () => {
    const waitForAll = vi.fn().mockRejectedValue(new TimeoutError(1));
    const tools = getRegisteredTools(
      emailClient({ requests: { waitForAll } as unknown as WebhooksCC["requests"] })
    );
    const result = await tools.wait_for_requests.handler({ endpointSlug: "acme", count: 1 });
    expect((result as { isError?: boolean }).isError).toBeUndefined();
    expect(expectValidOutput(result)).toEqual({
      requests: [],
      complete: false,
      timedOut: true,
      expectedCount: 1,
    });
  });

  it("waits 30 seconds by default, under the usual MCP client timeout", () => {
    const tools = getRegisteredTools(emailClient());
    const schema = z.object(tools.wait_for_email.schema as z.ZodRawShape);
    expect(schema.parse({ endpointSlug: "acme" }).timeout).toBe("30s");
  });

  it("gets one email, trims long text and leaves out the HTML unless asked", async () => {
    const get = vi.fn(async () => makeEmail("e1", { text: "x".repeat(9000) + " code 482913" }));
    const tools = getRegisteredTools(emailClient({ emails: { get } as never }));
    const detail = parseJsonResult(
      await tools.get_email.handler({ requestId: "e1", includeHtml: false })
    );
    expect(detail.endpoint).toEqual({ slug: "acme", name: "Acme signups" });
    expect(detail.text).toHaveLength(8000);
    expect(detail.textTruncated).toBe(true);
    expect(detail).not.toHaveProperty("html");
    expect(detail.htmlSize).toBe("<p>Your code is 482913</p>".length);
    expect(detail.id).toBe("e1");
    expect(detail.code).toBe("482913");
  });

  it("needs exactly one of requestId and endpointSlug, and reports a missing email", async () => {
    const latest = vi.fn(async () => null);
    const tools = getRegisteredTools(emailClient({ emails: { latest } as never }));
    const both = await tools.get_email.handler({
      requestId: "e1",
      endpointSlug: "acme",
      includeHtml: false,
    });
    expect(both.isError).toBe(true);
    const none = await tools.get_email.handler({ endpointSlug: "acme", includeHtml: false });
    expect(none.isError).toBe(true);
    expect(JSON.parse(none.content[0].text).code).toBe("not_found");
  });

  it("waits for an email with the given criteria", async () => {
    const waitFor = vi.fn(async () => makeEmail("e2"));
    const tools = getRegisteredTools(emailClient({ emails: { waitFor } as never }));
    const detail = parseJsonResult(
      await tools.wait_for_email.handler({
        endpointSlug: "acme",
        tag: "run-1",
        subject: "Confirm",
        timeout: "60s",
        includeHtml: true,
      })
    );
    expect(waitFor).toHaveBeenCalledWith(
      "acme",
      expect.objectContaining({ tag: "run-1", subject: "Confirm", timeout: "60s" })
    );
    expect(detail.html).toBe("<p>Your code is 482913</p>");
  });

  it("sends a test email and reports its address", async () => {
    const sendTest = vi.fn(async () => ({ status: "captured", requestId: "e3" }));
    const tools = getRegisteredTools(emailClient({ emails: { sendTest } as never }));
    expect(
      parseJsonResult(await tools.send_test_email.handler({ slug: "acme", tag: "t1" }))
    ).toEqual({ status: "captured", requestId: "e3", address: "acme+t1@mailhooks.cc" });
  });

  it("renders an email in a provider's shape, and posts it to a local handler", async () => {
    const render = vi.fn(async () => ({
      format: "postmark",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"Subject":"Hi"}',
    }));
    const tools = getRegisteredTools(emailClient({ emails: { render } as never }));
    expect(
      parseJsonResult(await tools.render_email.handler({ requestId: "e1", format: "postmark" }))
    ).toMatchObject({ format: "postmark", body: '{"Subject":"Hi"}' });
    expect(render).toHaveBeenCalledWith("e1", { format: "postmark" });

    const posted: { url: string; init: RequestInit }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      posted.push({ url: String(url), init: init ?? {} });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    try {
      const result = parseJsonResult(
        await tools.render_email.handler({
          requestId: "e1",
          format: "mailgun",
          mailgunSigningKey: "key-test",
          targetUrl: "http://localhost:3000/inbound",
        })
      );
      expect(result).toMatchObject({ format: "mailgun", status: 200, body: "ok" });
      expect(render).toHaveBeenLastCalledWith("e1", {
        format: "mailgun",
        mailgunSigningKey: "key-test",
        bodyEncoding: "base64",
      });
      expect(posted[0]).toMatchObject({
        url: "http://localhost:3000/inbound",
        init: { method: "POST", body: '{"Subject":"Hi"}' },
      });

      // A bytes body (binary attachments included) is posted as those bytes.
      const bytes = Buffer.from([0x2d, 0x2d, 0x62, 0x0d, 0x0a, 0xff, 0x00, 0x25]);
      render.mockResolvedValueOnce({
        format: "sendgrid",
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=b" },
        body: bytes.toString("base64"),
        bodyEncoding: "base64",
      } as never);
      await tools.render_email.handler({
        requestId: "e1",
        format: "sendgrid",
        targetUrl: "http://localhost:3000/inbound",
      });
      expect(Buffer.from(posted[1].init.body as Uint8Array)).toEqual(bytes);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("configures forwarding and reads or rotates the secret", async () => {
    const forwarding = {
      configure: vi.fn(async () => ({
        id: "ep_1",
        slug: "acme",
        createdAt: 1,
        forwardEnabled: true,
        forwardUrl: "https://example.com/in",
        hasForwardSecret: true,
        forwardHttp: true,
        forwardEmail: false,
        forwardFormat: "as_received",
        forwardHeaders: [{ name: "Authorization", value: "Bearer ••••" }],
        forwardAppendPath: true,
        forwardRetrySeconds: 3600,
        forwardKeepOrder: true,
        forwardSentField: "publishedAt",
      })),
      secret: vi.fn(async () => "whsec_a"),
      rotateSecret: vi.fn(async () => "whsec_b"),
      test: vi.fn(async () => ({ status: 204, delivered: true })),
      deliveries: vi.fn(async () => [{ id: "d1", cursor: "c1" }]),
      summary: vi.fn(async () => ({
        last24h: { delivered: 1, failed: 0 },
        pending: 0,
        failed: 0,
        total: 1,
      })),
      requestDeliveries: vi.fn(async () => [{ id: "d1" }]),
      redeliver: vi.fn(async () => ({ id: "d2" })),
      redeliverFailed: vi.fn(async () => ({ queued: 4 })),
    };
    const tools = getRegisteredTools(emailClient({ forwarding } as never));
    expect(
      parseJsonResult(
        await tools.configure_forwarding.handler({
          slug: "acme",
          url: "https://example.com/in",
          enabled: true,
          http: true,
          email: false,
          headers: [{ name: "Authorization", value: "Bearer t" }],
          retrySeconds: 3600,
          keepOrder: true,
          sentField: "publishedAt",
        })
      )
    ).toEqual({
      slug: "acme",
      forwardEnabled: true,
      forwardUrl: "https://example.com/in",
      hasForwardSecret: true,
      forwardHttp: true,
      forwardEmail: false,
      forwardFormat: "as_received",
      forwardHeaders: [{ name: "Authorization", value: "Bearer ••••" }],
      forwardAppendPath: true,
      forwardRetrySeconds: 3600,
      forwardKeepOrder: true,
      forwardSentField: "publishedAt",
    });
    expect(forwarding.configure).toHaveBeenCalledWith("acme", {
      url: "https://example.com/in",
      enabled: true,
      http: true,
      email: false,
      headers: [{ name: "Authorization", value: "Bearer t" }],
      retrySeconds: 3600,
      keepOrder: true,
      sentField: "publishedAt",
    });
    expect(
      parseJsonResult(await tools.get_forwarding_secret.handler({ slug: "acme", rotate: false }))
    ).toEqual({ secret: "whsec_a", rotated: false });
    expect(
      parseJsonResult(await tools.get_forwarding_secret.handler({ slug: "acme", rotate: true }))
    ).toEqual({ secret: "whsec_b", rotated: true });
    expect(parseJsonResult(await tools.test_forwarding.handler({ slug: "acme" }))).toEqual({
      status: 204,
      delivered: true,
    });
    await tools.test_forwarding.handler({ slug: "acme", kind: "email" });
    expect(forwarding.test).toHaveBeenLastCalledWith("acme", { kind: "email" });
    expect(
      parseJsonResult(
        await tools.list_deliveries.handler({ requestId: "e1", limit: 5, status: "all" })
      )
    ).toEqual([{ id: "d1" }]);
    expect(
      parseJsonResult(
        await tools.list_deliveries.handler({ endpointSlug: "acme", limit: 1, status: "failed" })
      )
    ).toEqual({
      summary: { last24h: { delivered: 1, failed: 0 }, pending: 0, failed: 0, total: 1 },
      deliveries: [{ id: "d1", cursor: "c1" }],
      nextCursor: "c1",
    });
    expect(forwarding.deliveries).toHaveBeenCalledWith("acme", {
      limit: 1,
      status: "failed",
      before: undefined,
    });
    expect(forwarding.summary).toHaveBeenLastCalledWith("acme", {});
    // One destination's log comes with that destination's counts.
    await tools.list_deliveries.handler({
      endpointSlug: "acme",
      limit: 1,
      status: "all",
      destinationId: "dest-1",
    });
    expect(forwarding.summary).toHaveBeenLastCalledWith("acme", { destinationId: "dest-1" });
    expect(forwarding.deliveries).toHaveBeenLastCalledWith("acme", {
      limit: 1,
      status: "all",
      before: undefined,
      destinationId: "dest-1",
    });
    expect((await tools.list_deliveries.handler({ limit: 5, status: "all" })).isError).toBe(true);
    expect(parseJsonResult(await tools.redeliver.handler({ requestId: "e1" }))).toEqual({
      id: "d2",
    });
    expect(parseJsonResult(await tools.redeliver.handler({ endpointSlug: "acme" }))).toEqual({
      queued: 4,
    });
    expect((await tools.redeliver.handler({})).isError).toBe(true);
  });

  it("leaves an email's raw message and HTML out of request tools", async () => {
    const big = makeEmail("e1", {
      html: "<p>x</p>".repeat(30_000),
      text: "z".repeat(20_000),
    });
    const list = vi.fn(async () => [big, makeRequest({ id: "h1", kind: "http" })]);
    const get = vi.fn(async () => big);
    const tools = getRegisteredTools(
      emailClient({ requests: { list, get } as unknown as WebhooksCC["requests"] })
    );
    const listed = parseJsonResult(
      await tools.list_requests.handler({ endpointSlug: "acme", limit: 25, bodies: true })
    );
    expect(listed).toHaveLength(2);
    const [email, http] = listed;
    expect(email).not.toHaveProperty("body");
    expect(email).not.toHaveProperty("bodyRaw");
    expect(email.rawMessageOmitted).toEqual(expect.any(String));
    expect(email.size).toBe(big.size);
    expect(email.email.subject).toBe("Confirm your email");
    expect(email.email).not.toHaveProperty("html");
    expect(email.email.htmlSize).toBe(big.email.html!.length);
    expect(email.email.text).toHaveLength(8000);
    expect(email.email.textTruncated).toBe(true);
    expect(http.body).toBeDefined();

    const single = await tools.get_request.handler({ requestId: "e1" });
    expect(single.content[0].text.length).toBeLessThanOrEqual(32_768);
    expect(JSON.parse(single.content[0].text).email.subject).toBe("Confirm your email");

    // Bodies stay out unless the agent asks for them.
    const shape = z.object(tools.list_requests.schema as z.ZodRawShape);
    expect(shape.parse({ endpointSlug: "acme" })).toMatchObject({ bodies: false });
    await tools.list_requests.handler({ endpointSlug: "acme", limit: 25, bodies: false });
    expect(list).toHaveBeenLastCalledWith("acme", expect.objectContaining({ bodies: false }));

    await tools.list_requests.handler({ endpointSlug: "acme", limit: 25, kind: "email" });
    expect(list).toHaveBeenLastCalledWith("acme", expect.objectContaining({ kind: "email" }));
  });

  it("shows a whole list without bodies, dropping headers before requests", async () => {
    const rows = (headerBytes: number, liveBytes: number) =>
      Array.from({ length: 25 }, (_, i) =>
        makeRequest({
          id: `h${i}`,
          kind: "http",
          body: "b".repeat(20_000),
          headers: { "x-github-event": "push", "x-pad": "h".repeat(headerBytes) },
          liveResponse: {
            status: 201,
            headers: { "x-app": "h".repeat(headerBytes) },
            body: "l".repeat(liveBytes),
            bodyTruncated: false,
            bodyEncoding: "utf8",
            ms: 3,
            outcome: "answered",
          },
        })
      );
    const list = vi.fn();
    const tools = getRegisteredTools(
      emailClient({ requests: { list } as unknown as WebhooksCC["requests"] })
    );
    const ask = async () => {
      const result = await tools.list_requests.handler({ endpointSlug: "acme", bodies: false });
      expect(result.content[0].text.length).toBeLessThanOrEqual(32_768);
      return parseJsonResult(result);
    };

    // Small headers stay, long local answers do not matter.
    list.mockResolvedValueOnce(rows(10, 20_000));
    const small = await ask();
    expect(small).toHaveLength(25);
    expect(small[0]).toMatchObject({ bodyOmitted: true, headers: { "x-github-event": "push" } });
    expect(small[0]).not.toHaveProperty("body");
    expect(small[0].liveResponse).toMatchObject({ status: 201, outcome: "answered" });
    expect(small[0].liveResponse).not.toHaveProperty("body");

    // Long headers go, and say so, rather than most of the requests.
    list.mockResolvedValueOnce(rows(6_000, 0));
    const long = await ask();
    expect(long).toHaveLength(25);
    expect(long[24]).toMatchObject({ id: "h24", headers: {}, headersOmitted: expect.any(String) });
    expect(long[24].liveResponse.headers).toEqual({});

    // An email's own note says what is missing.
    list.mockResolvedValueOnce([{ ...makeEmail("e1"), bodyOmitted: true }]);
    const [email] = await ask();
    expect(email.rawMessageOmitted).toEqual(expect.any(String));
    expect(email).not.toHaveProperty("bodyOmitted");
    expect(email.headers).toEqual(makeEmail("e1").headers);
  });

  it("leaves an email's raw message and HTML out of resources too", async () => {
    const email = makeEmail("e1");
    const client = emailClient({
      requests: {
        list: vi.fn(async () => [email]),
        get: vi.fn(async () => email),
      } as unknown as WebhooksCC["requests"],
    });
    const server = new McpServer({ name: "test", version: "0.0.0" });
    const resourceSpy = vi.spyOn(server, "registerResource");
    registerResources(server, client);
    const handlers = Object.fromEntries(
      resourceSpy.mock.calls.map((call) => [
        call[0],
        call[3] as unknown as (
          uri: URL,
          variables: Record<string, string>
        ) => Promise<{ contents: { text: string }[] }>,
      ])
    );
    const recent = await handlers["endpoint-recent-requests"](
      new URL("webhooks://endpoint/acme/recent"),
      { slug: "acme" }
    );
    const details = await handlers["request-details"](new URL("webhooks://request/e1"), {
      id: "e1",
    });
    for (const request of [
      JSON.parse(recent.contents[0].text).requests[0],
      JSON.parse(details.contents[0].text),
    ]) {
      expect(request).not.toHaveProperty("body");
      expect(request.email).not.toHaveProperty("html");
      expect(request.email.subject).toBe("Confirm your email");
    }
  });
});

describe("createServer", () => {
  it("boots the sandbox tools without an API key", async () => {
    const { createServer } = await import("../index");
    const saved = process.env.WHK_API_KEY;
    delete process.env.WHK_API_KEY;
    try {
      // The tools it lists are pinned in sandbox-tools.test.ts.
      const server = createServer();
      expect(server.server).toBeDefined();
    } finally {
      if (saved) process.env.WHK_API_KEY = saved;
    }
  });

  it("creates server with explicit API key", async () => {
    const { createServer } = await import("../index");
    const server = createServer({ apiKey: "whcc_test123" });
    expect(server).toBeDefined();
    expect(server.server).toBeDefined();
  });

  it("creates server from WHK_API_KEY env var", async () => {
    const { createServer } = await import("../index");
    const saved = process.env.WHK_API_KEY;
    process.env.WHK_API_KEY = "whcc_envtest";
    try {
      const server = createServer();
      expect(server).toBeDefined();
    } finally {
      if (saved) {
        process.env.WHK_API_KEY = saved;
      } else {
        delete process.env.WHK_API_KEY;
      }
    }
  });
});

describe("toolWords", () => {
  it("names the tool for each whk command a hint gives", () => {
    expect(toolWords("Run whk names password <name> --clear to open it.")).toBe(
      "Run clear_name_password to open it."
    );
    expect(toolWords("Run whk names password <name> to set one.")).toBe(
      "Run set_name_password to set one."
    );
    expect(toolWords("Stop one with whk shares stop <id or name>.")).toBe(
      "Stop one with stop_share."
    );
  });

  it("keeps whk share as a command on the hosted server, which has no share_port", () => {
    expect(toolWords("Run whk share <port> --password to add one.", true)).toBe(
      "Run whk share <port> --password to add one."
    );
    expect(toolWords("Run whk names ls, then whk share <port>.", true)).toBe(
      "Run list_names, then whk share <port>."
    );
  });
});

describe("API keys and approvals", () => {
  const pending = {
    id: "appr_1",
    status: "pending",
    action: "api_keys.create",
    summary: 'Create an API key named "CI" with full access to your account for 90 days.',
    code: "ABCD-EFGH",
    url: "https://webhooks.cc/approve?code=ABCD-EFGH",
    expiresAt: "2026-11-13T12:15:00.000Z",
    wait: vi.fn(),
  };

  it("list_api_keys shows each field once, without the SDK's snake_case copies", async () => {
    const list = vi.fn().mockResolvedValue([
      {
        id: "k_1",
        name: "CI",
        keyPrefix: "whcc_ab",
        createdAt: "2026-11-01T00:00:00Z",
        expiresAt: null,
        lastUsedAt: null,
        key_prefix: "whcc_ab",
        created_at: "2026-11-01T00:00:00Z",
        expires_at: null,
        last_used_at: null,
      },
    ]);
    const client = createMockClient({
      apiKeys: { list } as unknown as WebhooksCC["apiKeys"],
    });
    const tools = getRegisteredTools(client);
    expect(parseJsonResult(await tools.list_api_keys.handler({}))).toEqual([
      {
        id: "k_1",
        name: "CI",
        keyPrefix: "whcc_ab",
        createdAt: "2026-11-01T00:00:00Z",
        expiresAt: null,
        lastUsedAt: null,
      },
    ]);
  });

  it("create_api_key answers at once with the link, the code and what to call next", async () => {
    const create = vi.fn().mockResolvedValue(pending);
    const client = createMockClient({
      apiKeys: { create } as unknown as WebhooksCC["apiKeys"],
    });
    const tools = getRegisteredTools(client);
    const result = await tools.create_api_key.handler({ name: "CI" });
    const text = result.content[0].text;
    expect(create).toHaveBeenCalledWith({ name: "CI", expiresInDays: undefined });
    expect(text).toContain(pending.url);
    expect(text).toContain("ABCD-EFGH");
    expect(text).toContain("wait_for_approval with id appr_1");
    expect(pending.wait).not.toHaveBeenCalled();
  });

  it("wait_for_approval hands over the key once, or says why not", async () => {
    const wait = vi
      .fn()
      .mockResolvedValueOnce({ key: "whcc_new", name: "CI", expiresAt: "2027-02-11" })
      .mockRejectedValueOnce(new ApprovalDeniedError("appr_1"))
      .mockRejectedValueOnce(new ApprovalExpiredError("appr_1"))
      .mockRejectedValueOnce(new TimeoutError(45_000));
    const client = createMockClient({
      approvals: { wait } as unknown as WebhooksCC["approvals"],
    });
    const tools = getRegisteredTools(client);
    const run = async () =>
      (await tools.wait_for_approval.handler({ id: "appr_1", timeout: "45s" })).content[0].text;
    const approved = await run();
    expect(approved).toContain("whcc_new");
    expect(approved).toContain("shown only this once");
    expect(wait).toHaveBeenCalledWith("appr_1", { timeout: 45_000 });
    expect(await run()).toContain("refused");
    expect(await run()).toContain("expired");
    expect(await run()).toContain("call wait_for_approval with id appr_1 again");
  });

  it("wait_for_approval words every billing outcome for what it is", async () => {
    const wait = vi
      .fn()
      .mockResolvedValueOnce({ executed: true, applied: "checkout", checkout: "opened" })
      .mockResolvedValueOnce({
        executed: false,
        code: "payment_failed",
        reason: "Nothing was changed: the card was declined.",
      })
      .mockResolvedValueOnce({
        executed: false,
        code: "quote_changed",
        reason: "Nothing was changed: the price moved.",
      })
      .mockResolvedValueOnce({
        executed: null,
        code: "outcome_unknown",
        reason: "The change may or may not have been made.",
      });
    const client = createMockClient({
      approvals: { wait } as unknown as WebhooksCC["approvals"],
    });
    const tools = getRegisteredTools(client);
    const run = async () =>
      (await tools.wait_for_approval.handler({ id: "appr_1", timeout: "45s" })).content[0].text;
    expect(await run()).toContain("nothing is bought until they pay");
    const declined = await run();
    expect(declined).toContain("payment_failed");
    expect(declined).not.toContain("new quote");
    expect(await run()).toContain("new quote");
    const unknown = await run();
    expect(unknown).toContain("outcome_unknown");
    expect(unknown).toContain("get_billing");
  });

  it("caps the wait on the hosted server", async () => {
    const wait = vi.fn().mockResolvedValue({ key: "whcc_new" });
    const client = createMockClient({
      approvals: { wait } as unknown as WebhooksCC["approvals"],
    });
    const tools = getRegisteredTools(client, { remote: true });
    await tools.wait_for_approval.handler({ id: "appr_1", timeout: "10m" });
    expect(wait).toHaveBeenCalledWith("appr_1", { timeout: 50_000 });
  });
});

describe("get_billing", () => {
  it("returns the billing summary as JSON", async () => {
    const get = vi.fn().mockResolvedValue({ plan: "pro", subscription: null, teams: [] });
    const client = createMockClient({ billing: { get } as unknown as WebhooksCC["billing"] });
    const result = await getRegisteredTools(client).get_billing.handler({});
    expect(JSON.parse(result.content[0].text)).toMatchObject({ plan: "pro" });
  });
});

describe("billing changes", () => {
  const pending = {
    id: "0b8d6a5e-1c2f-4f3a-9d7e-2a1b3c4d5e6f",
    status: "pending",
    action: "billing.change",
    summary: 'Change the team "Acme" from 3 to 5 seats. $16.00 is charged now.',
    code: "ABCD-EFGH",
    url: "https://webhooks.cc/approve?code=ABCD-EFGH",
    expiresAt: "2026-11-14T12:15:00.000Z",
    wait: vi.fn(),
  };

  it("asks the owner to approve the quoted change", async () => {
    const setSeats = vi.fn().mockResolvedValue(pending);
    const client = createMockClient({ billing: { setSeats } as unknown as WebhooksCC["billing"] });
    const result = await getRegisteredTools(client).set_seats.handler({ teamId: "t1", seats: 5 });
    expect(setSeats).toHaveBeenCalledWith("t1", 5);
    expect(result.content[0].text).toContain("Asked for approval: Change the team");
    expect(result.content[0].text).toContain("ABCD-EFGH");
  });

  it("routes plan, keep and add-on changes to their SDK calls", async () => {
    const billing = {
      changePlan: vi.fn().mockResolvedValue(pending),
      keepPlan: vi.fn().mockResolvedValue(pending),
      setOverage: vi.fn().mockResolvedValue(pending),
      setMonthlyBlocks: vi.fn().mockResolvedValue(pending),
      buyBlocks: vi.fn().mockResolvedValue(pending),
      cancel: vi.fn().mockResolvedValue(pending),
      resubscribe: vi.fn().mockResolvedValue(pending),
    };
    const tools = getRegisteredTools(
      createMockClient({ billing: billing as unknown as WebhooksCC["billing"] })
    );
    await tools.change_plan.handler({ plan: "business", interval: "year" });
    expect(billing.changePlan).toHaveBeenCalledWith({
      plan: "business",
      interval: "year",
      teamId: undefined,
    });
    await tools.change_plan.handler({ keep: true, teamId: "t1" });
    expect(billing.keepPlan).toHaveBeenCalledWith({ teamId: "t1" });
    await tools.change_addons.handler({ action: "set_overage", enabled: false });
    expect(billing.setOverage).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    await tools.change_addons.handler({ action: "set_monthly_blocks", blocks: 0 });
    expect(billing.setMonthlyBlocks).toHaveBeenCalledWith(expect.objectContaining({ blocks: 0 }));
    await tools.cancel_subscription.handler({});
    await tools.resume_subscription.handler({ teamId: "t1" });
    expect(billing.resubscribe).toHaveBeenCalledWith({ teamId: "t1" });
    const bad = await tools.change_addons.handler({ action: "buy_blocks" });
    expect(bad.isError).toBe(true);
    expect(billing.buyBlocks).not.toHaveBeenCalled();
  });
});

describe("search_requests and count_requests", () => {
  function searchClient(requests: Record<string, unknown>) {
    return createMockClient({ requests: requests as unknown as WebhooksCC["requests"] });
  }

  it("returns one page with how far it read, and says how to continue", async () => {
    const searchPage = vi.fn(async () => ({
      requests: [makeRequest({ id: "r1" })],
      complete: false,
      searchedUntil: 1_700_000_000_000,
      cursor: "c1",
    }));
    const tools = getRegisteredTools(searchClient({ searchPage }));

    const result = parseJsonResult(
      await tools.search_requests.handler({
        slug: "acme",
        q: "needle",
        limit: 10,
        offset: 2,
        order: "desc",
      })
    );

    expect(searchPage).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "acme", q: "needle", limit: 10, offset: 2, order: "desc" }),
      { cursor: undefined }
    );
    expect(result).toEqual({
      requests: [makeRequest({ id: "r1" })],
      complete: false,
      searchedUntil: "2023-11-14T22:13:20.000Z",
      cursor: "c1",
      note: "Searched back to 2023-11-14T22:13:20.000Z; older requests were not searched yet. Call search_requests again with cursor to continue.",
    });
  });

  it("passes the cursor on and adds no note to a complete search", async () => {
    const searchPage = vi.fn(async () => ({
      requests: [],
      complete: true,
      searchedUntil: null,
      cursor: null,
    }));
    const tools = getRegisteredTools(searchClient({ searchPage }));

    const result = parseJsonResult(
      await tools.search_requests.handler({ q: "needle", cursor: "c1" })
    );

    expect(searchPage).toHaveBeenCalledWith(expect.objectContaining({ q: "needle" }), {
      cursor: "c1",
    });
    expect(result).toEqual({ requests: [], complete: true, searchedUntil: null, cursor: null });
  });

  it("names the direction of an ascending search", async () => {
    const searchPage = vi.fn(async () => ({
      requests: [],
      complete: false,
      searchedUntil: 1_700_000_000_000,
      cursor: "c1",
    }));
    const tools = getRegisteredTools(searchClient({ searchPage }));
    const result = parseJsonResult(
      await tools.search_requests.handler({ q: "needle", order: "asc" })
    );
    expect(result.note).toBe(
      "Searched forward to 2023-11-14T22:13:20.000Z; newer requests were not searched yet. Call search_requests again with cursor to continue."
    );
  });

  it("keeps a request larger than the output, with its body cut and marked", async () => {
    const searchPage = vi.fn(async () => ({
      requests: [makeRequest({ id: "big", body: "x".repeat(40_000) })],
      complete: true,
      searchedUntil: null,
      cursor: null,
    }));
    const tools = getRegisteredTools(searchClient({ searchPage }));

    const output = await tools.search_requests.handler({ q: "x" });
    expect(output.content[0].text.length).toBeLessThanOrEqual(32_768);
    const result = JSON.parse(output.content[0].text);
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]).toMatchObject({
      id: "big",
      method: "POST",
      bodyTruncated: true,
      bodySize: 40_000,
    });
    // Nearly all of the budget goes to the body.
    expect(result.requests[0].body.length).toBeGreaterThan(30_000);
    expect(result.complete).toBe(true);
    expect(result.note).toContain("get_request");
    expect(result).not.toHaveProperty("truncated");
  });

  it("cuts a body that grows when escaped", async () => {
    const searchPage = vi.fn(async () => ({
      requests: [makeRequest({ id: "quotes", body: '"\n'.repeat(15_000) })],
      complete: true,
      searchedUntil: null,
      cursor: null,
    }));
    const tools = getRegisteredTools(searchClient({ searchPage }));

    const output = await tools.search_requests.handler({ q: "x" });
    expect(output.content[0].text.length).toBeLessThanOrEqual(32_768);
    const result = JSON.parse(output.content[0].text);
    expect(result.requests[0]).toMatchObject({
      id: "quotes",
      bodyTruncated: true,
      bodySize: 30_000,
    });
  });

  it("lists every match of a page that does not fit, since the cursor skips none", async () => {
    const searchPage = vi.fn(async () => ({
      requests: [
        makeRequest({ id: "small", body: "needle" }),
        ...Array.from({ length: 48 }, (_, i) =>
          makeRequest({ id: `r${i}`, body: "x".repeat(4_000) })
        ),
        // Too large even without its body: only a summary is left.
        makeRequest({ id: "headers", headers: { "x-big": "h".repeat(5_000) } }),
      ],
      complete: false,
      searchedUntil: 1_700_000_000_000,
      cursor: "c1",
    }));
    const tools = getRegisteredTools(searchClient({ searchPage }));

    const output = await tools.search_requests.handler({ q: "x" });
    expect(output.content[0].text.length).toBeLessThanOrEqual(32_768);
    const result = JSON.parse(output.content[0].text);
    expect(result.requests).toHaveLength(50);
    expect(result.requests[0]).toEqual(makeRequest({ id: "small", body: "needle" }));
    expect(result.requests[1]).toMatchObject({ id: "r0", bodyTruncated: true, bodySize: 4_000 });
    expect(result.requests[49]).toEqual({
      id: "headers",
      endpointId: "ep_123",
      method: "POST",
      path: "/webhooks/github",
      contentType: "application/json",
      size: 42,
      receivedAt: 1700000000000,
      shortened: true,
    });
    expect(result.cursor).toBe("c1");
    expect(result.note).toContain("Call search_requests again with cursor to continue.");
    expect(result.note).toContain("get_request");
  });

  it("falls back to ids when even summaries do not fit", async () => {
    const searchPage = vi.fn(async () => ({
      requests: Array.from({ length: 200 }, (_, i) =>
        makeRequest({
          id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
          path: "/" + "p".repeat(300),
          headers: { "x-big": "h".repeat(2_000) },
        })
      ),
      complete: true,
      searchedUntil: null,
      cursor: null,
    }));
    const tools = getRegisteredTools(searchClient({ searchPage }));

    const output = await tools.search_requests.handler({ q: "x", limit: 200 });
    expect(output.content[0].text.length).toBeLessThanOrEqual(32_768);
    const result = JSON.parse(output.content[0].text);
    expect(result.requests).toHaveLength(200);
    expect(result.requests[199]).toEqual({
      id: "00000000-0000-4000-8000-000000000199",
      receivedAt: 1700000000000,
      shortened: true,
    });
  });

  it("says where a shortened request is available in full", async () => {
    const searchPage = vi.fn(async () => ({
      requests: [makeRequest({ id: "big", body: "x".repeat(40_000) })],
      complete: true,
      searchedUntil: null,
      cursor: null,
    }));
    const tools = getRegisteredTools(searchClient({ searchPage }));

    const result = parseJsonResult(await tools.search_requests.handler({ q: "x" }));
    expect(result.note).toBe(
      "Some requests were shortened to fit the output (bodyTruncated with bodySize, or shortened: true for a summary); get_request with the id returns as much of one request as fits. The full request is available from the API (GET /api/requests/{id}), the SDKs (requests.get(id)) or the CLI (whk requests get <id>)."
    );
    expect(result.note).not.toContain("in full");
  });

  it("counts one page and says when the count is a lower bound", async () => {
    const countPage = vi.fn(async () => ({
      count: 12,
      exact: false,
      searchedUntil: 1_700_000_000_000,
      cursor: "c1",
    }));
    const tools = getRegisteredTools(searchClient({ countPage }));

    const result = parseJsonResult(
      await tools.count_requests.handler({ slug: "acme", q: "needle", cursor: "c0" })
    );

    expect(countPage).toHaveBeenCalledWith(expect.objectContaining({ slug: "acme", q: "needle" }), {
      cursor: "c0",
    });
    expect(result).toEqual({
      count: 12,
      exact: false,
      searchedUntil: "2023-11-14T22:13:20.000Z",
      cursor: "c1",
      note: "At least 12, counted back to 2023-11-14T22:13:20.000Z; call count_requests again with cursor to count further (the counts add up).",
    });
  });

  it("returns an exact count without a note", async () => {
    const countPage = vi.fn(async () => ({
      count: 7,
      exact: true,
      searchedUntil: null,
      cursor: null,
    }));
    const tools = getRegisteredTools(searchClient({ countPage }));
    const result = parseJsonResult(await tools.count_requests.handler({ slug: "acme" }));
    expect(result).toEqual({ count: 7, exact: true, searchedUntil: null, cursor: null });
  });

  it("says what to do about a cursor the server refuses and a busy search", async () => {
    const refused = Object.assign(new WebhooksCCError(400, '{"error":"invalid_cursor"}'), {
      code: "invalid_cursor",
    });
    const busy = Object.assign(new RateLimitError(2), { code: "search_busy" });
    const searchPage = vi.fn().mockRejectedValueOnce(refused).mockRejectedValueOnce(busy);
    const tools = getRegisteredTools(searchClient({ searchPage }));

    const first = await tools.search_requests.handler({ q: "needle", cursor: "made-up" });
    expect(first.isError).toBe(true);
    expect(JSON.parse(first.content[0].text)).toMatchObject({
      code: "validation_error",
      hint: expect.stringContaining("search again without one"),
    });

    const second = await tools.search_requests.handler({ q: "needle" });
    expect(JSON.parse(second.content[0].text)).toMatchObject({
      code: "rate_limited",
      retryAfter: 2,
      hint: expect.stringContaining("Wait retryAfter seconds"),
    });
  });

  it("describes search as a substring match with a cursor", () => {
    const tools = getRegisteredTools(createMockClient());
    for (const name of ["search_requests", "count_requests"] as const) {
      const description = tools[name].description;
      expect(description).toContain("substring");
      expect(description).toContain("cursor");
      expect(description).toContain("decoded email fields");
      expect(description).not.toContain("full-text");
    }
  });
});

describe("a request larger than the tool output", () => {
  const big = () => makeRequest({ id: "big", body: "x".repeat(40_000) });
  const NOTE =
    "This request was cut to fit the output: its body (bodyTruncated, with bodySize), or everything but a summary (shortened: true). The full request is available from the API (GET /api/requests/{id}), the SDKs (requests.get(id)) or the CLI (whk requests get <id>).";

  function requestsClient(requests: Record<string, unknown>) {
    return createMockClient({ requests: requests as unknown as WebhooksCC["requests"] });
  }

  it("get_request returns valid JSON with the body cut and a note", async () => {
    const tools = getRegisteredTools(requestsClient({ get: vi.fn(async () => big()) }));

    const output = await tools.get_request.handler({ requestId: "big" });
    expect(output.content[0].text.length).toBeLessThanOrEqual(32_768);
    const result = parseJsonResult(output);
    expect(result).toMatchObject({
      id: "big",
      method: "POST",
      headers: { "content-type": "application/json" },
      bodyTruncated: true,
      bodySize: 40_000,
      note: NOTE,
    });
    expect(result.body.length).toBeGreaterThan(30_000);
    expect("x".repeat(40_000).startsWith(result.body)).toBe(true);
  });

  it("wait_for_request does the same", async () => {
    const tools = getRegisteredTools(requestsClient({ waitFor: vi.fn(async () => big()) }));

    const output = await tools.wait_for_request.handler({ endpointSlug: "acme" });
    expect(output.content[0].text.length).toBeLessThanOrEqual(32_768);
    expect(parseJsonResult(output)).toMatchObject({
      id: "big",
      bodyTruncated: true,
      bodySize: 40_000,
      note: NOTE,
    });
  });

  it("get_request keeps a summary when the headers alone are too large", async () => {
    const get = vi.fn(async () =>
      makeRequest({
        id: "headers",
        endpointSlug: "acme",
        headers: { "x-big": "h".repeat(40_000) },
      })
    );
    const tools = getRegisteredTools(requestsClient({ get }));

    // The endpoint stays named, for the inspector's recent requests.
    expect(parseJsonResult(await tools.get_request.handler({ requestId: "headers" }))).toEqual({
      id: "headers",
      endpointSlug: "acme",
      endpointId: makeRequest().endpointId,
      method: "POST",
      path: "/webhooks/github",
      contentType: "application/json",
      size: 42,
      receivedAt: 1700000000000,
      shortened: true,
      note: NOTE,
    });
  });

  it("get_request leaves a request that fits as it is", async () => {
    const tools = getRegisteredTools(requestsClient({ get: vi.fn(async () => makeRequest()) }));
    expect(parseJsonResult(await tools.get_request.handler({ requestId: "req_123" }))).toEqual(
      makeRequest()
    );
  });
});

describe("the request inspector's tools", () => {
  it("answers the inspector's tools with text only", async () => {
    const getRequest = vi.fn().mockResolvedValue(makeRequest());
    const client = createMockClient({
      requests: { get: getRequest } as unknown as WebhooksCC["requests"],
    });
    const tools = getRegisteredTools(client);
    const result = await tools.get_request.handler({ requestId: "req_1" });
    expect(result).not.toHaveProperty("structuredContent");
  });
});

describe("the agent spend budget", () => {
  const asked = {
    id: "0b8d6a5e-1c2f-4f3a-9d7e-2a1b3c4d5e6f",
    status: "pending",
    action: "billing.agent_budget",
    summary: "Set the agent budget of your account to $200.00 per 30 days (it is off now).",
    code: "ABCD-EFGH",
    url: "https://webhooks.cc/approve?code=ABCD-EFGH",
    expiresAt: "2026-11-14T12:15:00.000Z",
    wait: vi.fn(),
  };

  it("reads the budget and asks the owner to raise it", async () => {
    const view = { budgetCents: 0, spentCents: 0, leftCents: 0, spends: [] };
    const billing = {
      getBudget: vi.fn().mockResolvedValue(view),
      setBudget: vi.fn().mockResolvedValue(asked),
    };
    const tools = getRegisteredTools(
      createMockClient({ billing: billing as unknown as WebhooksCC["billing"] })
    );
    const read = await tools.get_agent_budget.handler({ teamId: "t1" });
    expect(billing.getBudget).toHaveBeenCalledWith({ teamId: "t1" });
    expect(read.content[0].text).toContain('"budgetCents": 0');
    const raised = await tools.set_agent_budget.handler({ budgetCents: 20_000 });
    expect(billing.setBudget).toHaveBeenCalledWith({ budgetCents: 20_000, teamId: undefined });
    expect(raised.content[0].text).toContain("Asked for approval: Set the agent budget");
  });

  it("lowers it at once", async () => {
    const lowered = {
      id: "",
      status: "completed",
      wait: vi.fn().mockResolvedValue({ budgetCents: 500, previousCents: 20_000 }),
    };
    const billing = { setBudget: vi.fn().mockResolvedValue(lowered) };
    const tools = getRegisteredTools(
      createMockClient({ billing: billing as unknown as WebhooksCC["billing"] })
    );
    const result = await tools.set_agent_budget.handler({ budgetCents: 500 });
    expect(result.content[0].text).toContain("now $5.00 per 30 days");
  });

  it("says when the budget paid for a change, and why it did not", async () => {
    const made = {
      id: "",
      status: "completed",
      wait: vi.fn().mockResolvedValue({
        executed: true,
        applied: "now",
        viaBudget: true,
        change: 'Change the team "Acme" from 3 to 5 seats.',
        chargedCents: 1250,
        countedCents: 3650,
        renewalCents: 6000,
        budget: { leftCents: 6350 },
      }),
    };
    const fellBack = {
      ...asked,
      action: "billing.change",
      summary: 'Change the team "Acme" from 3 to 9 seats.',
      budget: {
        used: false,
        reason: "over_budget",
        message: "Less is left of the agent budget than this change counts",
        leftCents: 100,
        neededCents: 4000,
      },
    };
    const setSeats = vi.fn().mockResolvedValueOnce(made).mockResolvedValueOnce(fellBack);
    const tools = getRegisteredTools(
      createMockClient({ billing: { setSeats } as unknown as WebhooksCC["billing"] })
    );
    const done = await tools.set_seats.handler({ teamId: "t1", seats: 5 });
    expect(done.content[0].text).toContain("Done on the agent budget");
    expect(done.content[0].text).toContain("$12.50 before tax");
    expect(done.content[0].text).toContain("renews at $60.00");
    expect(done.content[0].text).toContain(
      "Counted against the budget: $36.50, the charge now plus the rise of the next renewal."
    );
    expect(done.content[0].text).toContain("Left of the budget: $63.50");
    // Emailed only when the answer says the send went out.
    expect(done.content[0].text).toContain("The owner's email is queued.");
    expect(done.content[0].text).not.toContain("The owner was emailed.");
    const fallback = await tools.set_seats.handler({ teamId: "t1", seats: 9 });
    expect(fallback.content[0].text).toContain("Not paid from the agent budget");
    // The wording follows riseCounted over the interval: an annual plan
    // renewing within 30 days counts both, one further away the larger.
    const words = async (extra: Record<string, unknown>) => {
      const answer = {
        ...made,
        wait: vi.fn().mockResolvedValue({ ...(await made.wait()), ...extra }),
      };
      const tool = getRegisteredTools(
        createMockClient({
          billing: {
            setSeats: vi.fn().mockResolvedValue(answer),
          } as unknown as WebhooksCC["billing"],
        })
      );
      return (await tool.set_seats.handler({ teamId: "t1", seats: 5 })).content[0].text as string;
    };
    expect(await words({ annual: true, riseCounted: true })).toContain(
      "the charge now plus the rise of the next renewal."
    );
    expect(await words({ annual: true, riseCounted: false })).toContain(
      "the larger of the charge now and the rise of the next renewal."
    );
    expect(fallback.content[0].text).toContain("$1.00 left, $40.00 needed");
    expect(fallback.content[0].text).toContain("Asked for approval");
  });
});

describe("errors from the API", () => {
  /** A real client whose API answers every call with `status` and `body`. */
  function failingClient(status: number, body: string): WebhooksCC {
    return new WebhooksCC({
      apiKey: "whcc_test",
      baseUrl: "https://webhooks.test",
      retry: { maxAttempts: 1 },
      fetch: async () =>
        new Response(body, { status, headers: { "content-type": "application/json" } }),
    });
  }

  it("says what the API said and names the tools to try next", async () => {
    const tools = getRegisteredTools(failingClient(404, '{"error":"Request not found"}'));
    const result = await tools.get_request.handler({ requestId: "req_missing" });
    expect(result.isError).toBe(true);
    const error = parseJsonResult(result);
    expect(error.code).toBe("not_found");
    expect(error.message).toBe("Request not found");
    expect(error.hint).toContain("list_requests");
    expect(error.hint).toContain("list_endpoints");
  });

  it("says the status in words when the API answers only a code", async () => {
    const tools = getRegisteredTools(failingClient(404, '{"error":"not_found"}'));
    const result = await tools.get_request.handler({ requestId: "req_missing" });
    expect(result.isError).toBe(true);
    const error = parseJsonResult(result);
    expect(error.code).toBe("not_found");
    expect(error.message).toBe("Not found");
    expect(error.hint).toContain("list_requests");
    // A code the SDK knows reads as its sentence.
    const since = getRegisteredTools(failingClient(400, '{"error":"invalid_since"}'));
    const refused = parseJsonResult(
      await since.list_requests.handler({ endpointSlug: "acme", limit: 5 })
    );
    expect(refused.message).toBe(
      "Invalid since: give a time in milliseconds since 1970, at least 0"
    );
    expect(refused.code).toBe("validation_error");
  });

  it("calls a 409 a conflict", async () => {
    const tools = getRegisteredTools(failingClient(409, '{"error":"slug_exists"}'));
    const error = parseJsonResult(await tools.get_endpoint.handler({ slug: "acme" }));
    expect(error.code).toBe("conflict");
    expect(error.message).toBe("Conflict (slug_exists)");
  });

  it("never answers raw JSON or the SDK's method names as an error", async () => {
    const bodies: Array<[number, string]> = [
      [404, '{"error":"Endpoint not found"}'],
      [400, '{"error":"invalid_input","message":"name is too long"}'],
      [401, '{"error":"Unauthorized"}'],
      [500, '{"error":"internal"}'],
      [400, JSON.stringify({ error: "invalid_input", message: "x".repeat(300) })],
    ];
    for (const remote of [false, true]) {
      for (const [status, body] of bodies) {
        const tools = getRegisteredTools(failingClient(status, body), { remote });
        for (const call of [
          () => tools.get_endpoint.handler({ slug: "acme" }),
          () => tools.list_requests.handler({ endpointSlug: "acme", limit: 5 }),
          () => tools.get_request.handler({ requestId: "req_1" }),
          () => tools.list_shares.handler({}),
          () => tools.list_teams.handler({}),
        ]) {
          const result = await call();
          expect(result.isError, body).toBe(true);
          const text = result.content[0].text;
          const error = JSON.parse(text);
          expect(error.message.startsWith("{"), body).toBe(false);
          expect(text, body).not.toContain("client.");
        }
      }
    }
  });

  it("hints only at tools the server has", async () => {
    const { TOOL_CATALOG } = await import("../catalog");
    const remoteTools = getRegisteredTools(createMockClient(), { remote: true });
    // Each route a 404 can come from, and the tool its hint must name.
    const routes: Array<[string, string | null]> = [
      ["/endpoints/acme", "list_endpoints"],
      ["/endpoints/acme/requests?limit=5", "list_requests"],
      ["/requests/req_1", "list_requests"],
      ["/endpoints/acme/destinations/d_1", "list_destinations"],
      ["/stream/acme", "list_endpoints"],
      ["/shares/s_1/stop", "list_shares"],
      ["/tunnel-names/acme", "list_names"],
      ["/teams/t_1", "list_teams"],
      ["/teams/t_1/members/u_1", "list_team_members"],
      ["/teams/t_1/invites/i_1", "list_team_members"],
      ["/teams/t_1/billing/seats", "get_billing"],
      ["/send-test-email", "list_endpoints"],
      ["/domains/acme.test", "list_domains"],
      ["/request-shares/rs_1", "list_share_links"],
      ["/invites/i_1/accept", "list_invites"],
      ["/api-keys?id=k_1", "list_api_keys"],
      ["/agent/registrations/a_1", "list_connected_agents"],
      ["/integrations/google/connections/g_1", "list_google_connections"],
      ["/approvals/ap_1", null],
      ["/billing/checkouts/c_1", null],
    ];
    const paths = routes.map(([path]) => path);
    const { toolHint } = await import("../tools");
    for (const remote of [false, true]) {
      const errors: WebhooksCCError[] = [new WebhooksCCError(401, "Unauthorized")];
      for (const path of paths) {
        const error = new NotFoundError("Not found");
        error.path = path;
        errors.push(error);
      }
      for (const error of errors) {
        const hint = toolHint(error, remote);
        expect(hint, error.path).toBeTruthy();
        const expected = routes.find(([path]) => path === error.path)?.[1];
        if (expected) expect(hint, error.path).toContain(expected);
        if (expected === null)
          expect(hint).toBe("Pass the id exactly as the asking tool returned it.");
        const named = (hint ?? "").match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [];
        for (const tool of named) {
          if (remote) expect(remoteTools[tool], tool).toBeDefined();
          // connect_account is the account-less server's own tool.
          else expect(tool in TOOL_CATALOG || tool === "connect_account", tool).toBe(true);
        }
      }
    }
    // No route, or one without a list to try: no hint rather than a wrong one.
    expect(toolHint(new NotFoundError("x"), false)).toBeNull();
    const elsewhere = new NotFoundError("x");
    elsewhere.path = "/usage";
    expect(toolHint(elsewhere, false)).toBeNull();
    // A prefix only matches whole segments.
    const lookalike = new NotFoundError("x");
    lookalike.path = "/endpointsx";
    expect(toolHint(lookalike, true)).toBeNull();
    expect(toolHint(new WebhooksCCError(401, "x"), true)).toContain("reconnect");
    expect(toolHint(new WebhooksCCError(401, "x"), false)).toBe(
      "The API key or agent connection was refused: if WHK_API_KEY is set, use a working key (https://webhooks.cc/account/api-keys); otherwise restart the server and connect again with connect_account."
    );
  });

  it("refuses a timeout that is not a duration with a validation error", async () => {
    const tools = getRegisteredTools(failingClient(500, "{}"));
    const messages = new Set<string>();
    for (const timeout of ["banana", -5]) {
      const result = await tools.wait_for_request.handler({ endpointSlug: "acme", timeout });
      expect(result.isError).toBe(true);
      const error = parseJsonResult(result);
      expect(error).toMatchObject({ error: true, code: "validation_error" });
      messages.add(error.message);
    }
    expect(messages.size).toBe(2);
  });
});
