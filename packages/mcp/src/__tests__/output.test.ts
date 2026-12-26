import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebhooksCC } from "@webhooks-cc/sdk";
import { z } from "zod";
import { fitJson, MAX_OUTPUT } from "../compact";
import { jsonContent, registerTools, type ToolResult } from "../tools";

/** Quotes and line breaks double in JSON, so a cut by the text's own length is too long. */
const LONG = '"\n'.repeat(20_000);

const parsed = (result: ToolResult) => {
  const { text } = result.content[0];
  expect(text.length).toBeLessThanOrEqual(MAX_OUTPUT);
  return JSON.parse(text);
};

describe("jsonContent", () => {
  it("cuts the longest strings first, where they are, and says which", () => {
    const answer = parsed(
      jsonContent({
        delivery: { method: "POST", headers: { a: "b" }, body: LONG },
        endpoint: { name: "kept", bodyTruncated: false, body: LONG },
      })
    );
    expect(answer.delivery).toMatchObject({ method: "POST", headers: { a: "b" } });
    expect(answer.delivery.bodyTruncated).toBe(true);
    expect(answer.endpoint).toMatchObject({ name: "kept", bodyTruncated: true });
    for (const { body } of [answer.delivery, answer.endpoint]) {
      expect(LONG.startsWith(body)).toBe(true);
      expect(body.length).toBeGreaterThan(8_000);
    }
    expect(answer).not.toHaveProperty("truncated");
  });

  it.each([
    [
      "headers",
      Object.fromEntries(Array.from({ length: 700 }, (_, i) => [`x-${i}`, LONG.slice(0, 400)])),
    ],
    ["numbers", Array.from({ length: 20_000 }, (_, i) => i)],
    [
      "rows",
      Array.from({ length: 900 }, (_, i) => ({ i, cells: ["a", "b", { c: LONG.slice(0, 400) }] })),
    ],
    ["texts", [LONG, "short"]],
    ["wide", [Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`k${i}`, i]))]],
  ])("leaves entries out when shorter strings are not enough: %s", (key, value) => {
    const answer = parsed(jsonContent({ id: "kept", [key]: value }));
    expect(answer).toMatchObject({ id: "kept", truncated: true });
    expect(JSON.stringify(answer[key]).length).toBeGreaterThan(8_000);
  });

  it("keeps the first items of a list, and cuts one that is too long alone", () => {
    const list = Array.from({ length: 100 }, () => ({ text: "x".repeat(1_000) }));
    const { items, ...rest } = parsed(jsonContent(list));
    expect(rest).toEqual({ truncated: true, total: 100, returned: items.length });
    expect(items).toEqual(list.slice(0, items.length));
    expect(items.length).toBeGreaterThan(25);

    expect(parsed(jsonContent([{ id: "a", text: LONG }, { id: "b" }]))).toMatchObject({
      items: [{ id: "a", textTruncated: true }],
      total: 2,
      returned: 1,
    });
  });

  it("cuts lists before it leaves out any field of an object", () => {
    const layouts = Array.from({ length: 50 }, (_, i) => ({
      id: `l${i}`,
      fields: Array.from({ length: 20 }, (_, j) => ({ name: `f${j}`, pattern: "Order (\\d+)" })),
    }));
    const endpoint = { slug: "acme", layouts, layoutsCap: 50, forwardUrl: null };
    const answer = parsed(jsonContent(endpoint));
    expect(answer).toMatchObject({ layoutsCap: 50, forwardUrl: null, truncated: true });
    expect(Object.keys(answer.layouts[0])).toEqual(["id", "fields", "fieldsTotal"]);
    expect(answer.layoutsTotal).toBe(50);
    expect(answer.layouts.length).toBeGreaterThan(10);
  });

  it("reads no more of a large value than the output has room for", () => {
    let read = 0;
    const row = {
      get id() {
        read++;
        return 1;
      },
    };
    const rows = Array.from({ length: 200_000 }, () => row);
    const { parts } = parsed(jsonContent({ parts: Array.from({ length: 50 }, () => ({ rows })) }));
    expect(parts[0]).toMatchObject({ rowsTotal: 200_000 });
    // 10,000,000 in all; one answer holds about 1,500.
    expect(read).toBeLessThan(50_000);
  });

  it("splits no emoji, and leaves what fits as it is", () => {
    const text = fitJson({ text: "😀".repeat(20_000) }, 10_001);
    expect(text.length).toBeLessThanOrEqual(10_001);
    expect(JSON.parse(text).text).toMatch(/^😀+$/u);
    expect(jsonContent({ a: [1, null] }).content[0].text).toBe(
      JSON.stringify({ a: [1, null] }, null, 2)
    );
  });
});

type JsonSchema = {
  default?: unknown;
  const?: unknown;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  type?: string;
  format?: string;
  minimum?: number;
  items?: JsonSchema;
  required?: string[];
  properties?: Record<string, JsonSchema>;
};

/** A value the schema takes, with only what it requires. */
function sample(schema: JsonSchema): unknown {
  if (schema.default !== undefined) return schema.default;
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum[0];
  if (schema.anyOf) return sample(schema.anyOf[0]);
  if (schema.type === "array") return [sample(schema.items ?? {})];
  if (schema.type === "object") {
    const required = schema.required ?? [];
    return Object.fromEntries(required.map((key) => [key, sample(schema.properties![key])]));
  }
  if (schema.type === "integer" || schema.type === "number")
    return Math.max(1, schema.minimum ?? 1);
  if (schema.type === "boolean") return true;
  return schema.format === "email" ? "jo@example.com" : "https://example.com/a";
}

/** Optional arguments that a tool needs one of. */
const ARGS: Record<string, object> = {
  add_destination: { url: "https://example.com/a" },
  change_addons: { blocks: 1 },
  change_plan: { plan: "business" },
  get_email: { endpointSlug: "acme" },
  list_deliveries: { requestId: "r1" },
  preview_destination: { destinationId: "d1" },
  quote_team_change: { seats: 3 },
  redeliver: { requestId: "r1" },
};

/** What no made-up answer gets past; the size of each is checked in its own test, or fixed. */
const NOT_REACHED = [
  "generate_payload_schema",
  "list_provider_templates",
  "list_shares",
  "share_port",
  "test_webhook_flow",
];

/** A client whose every call answers with `make()`. */
function clientAnswering(make: () => unknown): WebhooksCC {
  return new Proxy(async () => make(), {
    get: (_, key) => {
      if (key === "then") return undefined;
      // The one call that answers at once.
      return key === "toJson" ? () => ({ data: make() }) : clientAnswering(make);
    },
  }) as unknown as WebhooksCC;
}

type Tool = {
  name: string;
  shape: z.ZodRawShape;
  call: (args: object) => Promise<ToolResult>;
};

function toolsOf(client: WebhooksCC): Tool[] {
  const tools: Tool[] = [];
  registerTools(
    {
      tool(name, _description, shape, handler) {
        tools.push({ name, shape, call: handler as Tool["call"] });
        return { remove() {} };
      },
    },
    client
  );
  return tools;
}

describe("every tool", () => {
  afterEach(() => vi.restoreAllMocks());

  it("answers whole JSON or a text within the limit, however much the API returns", async () => {
    const item = {
      id: "i1",
      kind: "email",
      method: "POST",
      status: "done",
      receivedAt: 1,
      headers: { a: LONG.slice(0, 5_000) },
      body: LONG.slice(0, 20_000),
      email: {
        subject: LONG.slice(0, 5_000),
        text: LONG.slice(0, 5_000),
        html: null,
        from: [],
        attachments: [],
      },
      rows: Array.from({ length: 20 }, (_, i) => ({ i })),
    };
    const list = [item, item];
    const answers = [
      () => ({ ...item, wait: async () => item }),
      () => ({ ...item, id: undefined, wait: async () => item }),
      () => list,
      () => ({ requests: list, items: list, complete: true }),
      () => new Response(LONG, { status: 500 }),
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(LONG));

    const unanswered = new Set(toolsOf(clientAnswering(() => null)).map((tool) => tool.name));
    for (const make of answers) {
      await Promise.all(
        toolsOf(clientAnswering(make)).map(async ({ name, shape, call }) => {
          const schema = z.object(shape);
          const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
          const required = sample(json as JsonSchema) as object;
          const result = await call(schema.parse({ ...required, ...ARGS[name] }));
          const { text } = result.content[0];
          // A text may put a line before its JSON.
          expect(text.length, name).toBeLessThanOrEqual(MAX_OUTPUT + 200);
          if (/^[[{]/.test(text)) expect(() => JSON.parse(text), name).not.toThrow();
          if (!result.isError) unanswered.delete(name);
        })
      );
    }
    expect([...unanswered].sort()).toEqual(NOT_REACHED);
  });

  it("list_deliveries pages on from the last row it shows", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ cursor: `c${i}`, url: "u".repeat(700) }));
    const tools = toolsOf(clientAnswering(() => rows));
    const { call } = tools.find((tool) => tool.name === "list_deliveries")!;
    const page = parsed(await call({ endpointSlug: "acme", limit: 100, status: "all" }));
    expect(page.returned).toBeLessThan(50);
    expect(page.nextCursor).toBe(`c${page.returned - 1}`);
    // The last page too, when it was cut.
    const last = parsed(await call({ endpointSlug: "acme", limit: 101, status: "all" }));
    expect(last.nextCursor).toBe(page.nextCursor);
  });

  it("wait_for_requests cuts a request too long alone instead of leaving it out", async () => {
    const requests = [
      { id: "r1", body: LONG },
      { id: "r2", body: LONG },
    ];
    const tools = toolsOf(clientAnswering(() => requests));
    const { call } = tools.find((tool) => tool.name === "wait_for_requests")!;
    expect(parsed(await call({ endpointSlug: "acme", count: 2 }))).toMatchObject({
      complete: true,
      requests: [{ id: "r1", bodyTruncated: true }],
      truncated: true,
      returned: 1,
    });
  });
});
