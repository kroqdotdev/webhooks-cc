import { describe, expect, it } from "vitest";
import type { ResponseRule } from "@webhooks-cc/sdk";
import { previewResponse } from "./response-preview";
import type { RequestRecord } from "./supabase/requests";

const request: RequestRecord = {
  id: "11111111-1111-4111-8111-111111111111",
  endpointId: "e",
  method: "POST",
  path: "/billing",
  headers: { "content-type": "application/json", "x-event": "invoice.paid" },
  body: '{"type":"invoice.paid","data":{"id":"in_1","amount":4200}}',
  queryParams: { mode: "test" },
  contentType: "application/json",
  ip: "203.0.113.7",
  size: 58,
  receivedAt: Date.UTC(2026, 0, 1),
  kind: "http",
};
const endpoint = { slug: "acme", name: "Acme" };
const generated = { uuid: "00000000-0000-4000-8000-000000000000", now: "2026-01-01T00:00:00.000Z" };

const rule = (overrides: Partial<ResponseRule>): ResponseRule => ({
  conditions: [{ field: "body_path", op: "eq", path: "type", value: "invoice.paid" }],
  response: { status: 201, body: '{"id": "{{ json.data.id }}"}', headers: {} },
  ...overrides,
});

describe("previewResponse", () => {
  it("fills in many headers from one limit and keeps their order", async () => {
    const chain = " | lower | upper".repeat(8);
    const large = { ...request, body: "aB\u00e9 ".repeat(200_000) };
    const names = Array.from({ length: 500 }, (_, i) => `x-${(i * 7) % 500}`);
    const headers = Object.fromEntries(
      names.map((name) => [name, `{{ body${chain} | truncate: 2000 }}`])
    );
    const started = performance.now();
    const preview = await previewResponse(
      { mockResponse: { status: 200, body: "{{ method }}", headers }, responseRules: null },
      large,
      endpoint,
      generated
    );
    expect(performance.now() - started).toBeLessThan(2000);
    expect(preview.response?.body).toBe("POST");
    expect(Object.keys(preview.response!.headers)).toEqual(names);
  });

  it("names the first rule that matches and fills in its response", async () => {
    const preview = await previewResponse(
      {
        mockResponse: { status: 200, body: "default", headers: {} },
        responseRules: [
          rule({ conditions: [{ field: "method", op: "eq", value: "GET" }] }),
          rule({
            name: "Invoices",
            response: {
              status: 201,
              body: '{"id": "{{ json.data.id }}", "amount": {{ json.data.amount }}, "uuid": "{{ uuid }}"}',
              headers: { "x-mode": "{{ query.mode | upper }}", "x-bad": "{{ body }}\r\nx: y" },
              delay: 50,
            },
          }),
        ],
      },
      request,
      endpoint,
      generated
    );
    expect(preview.rule).toEqual({ index: 1, name: "Invoices" });
    expect(preview.response).toEqual({
      status: 201,
      body: `{"id": "in_1", "amount": 4200, "uuid": "${generated.uuid}"}`,
      // A header that ends up holding a line break is dropped, as the receiver does.
      headers: { "x-mode": "TEST" },
      delay: 50,
    });
  });

  it("fills in header values as ASCII, as the receiver does", async () => {
    const preview = await previewResponse(
      {
        mockResponse: {
          status: 200,
          body: "",
          headers: { "x-type": "{{ json.type | truncate: 8 }}", "x-path": "{{ path }}" },
        },
        responseRules: null,
      },
      { ...request, body: '{"type":"invoice.paid \u00e9t\u00e9"}' },
      endpoint,
      generated
    );
    // The header's own text stays ASCII here: the receiver answers a plain 200
    // when a header's own text is not, which the preview does not model.
    expect(preview.response?.headers).toEqual({ "x-type": "invoi...", "x-path": "/billing" });
  });

  it("answers a plain 200 when a header's own text is not ASCII, as the receiver does", async () => {
    const preview = await previewResponse(
      {
        mockResponse: {
          status: 201,
          body: "made",
          headers: { "x-path": "{{ path }}\u00e9" },
          delay: 20,
        },
        responseRules: null,
      },
      request,
      endpoint,
      generated
    );
    expect(preview.response).toEqual({ status: 200, headers: {}, body: "OK", delay: 20 });
  });

  it("drops a header over 8192 bytes, as the receiver does", async () => {
    const preview = await previewResponse(
      {
        mockResponse: {
          status: 200,
          body: "",
          headers: { "x-fits": "a".repeat(8192), "x-long": "a".repeat(8193) },
        },
        responseRules: null,
      },
      request,
      endpoint,
      generated
    );
    expect(Object.keys(preview.response?.headers ?? {})).toEqual(["x-fits"]);
  });

  it("leaves out the headers the receiver never sends, whatever their value", async () => {
    const headers = {
      "Set-Cookie": "a=\u00e9",
      "Strict-Transport-Security": "max-age=1",
      "Content-Security-Policy": "sandbox",
      "X-Frame-Options": "DENY",
      "Transfer-Encoding": "chunked",
      "content-length": "9",
      "x-kept": "{{ method }}",
    };
    const preview = await previewResponse(
      { mockResponse: { status: 201, body: "made", headers }, responseRules: null },
      request,
      endpoint,
      generated
    );
    expect(preview.response).toEqual({
      status: 201,
      headers: { "x-kept": "POST" },
      body: "made",
      delay: 0,
    });
  });

  it("skips rules that are off or have no conditions", async () => {
    const preview = await previewResponse(
      {
        mockResponse: null,
        responseRules: [rule({ enabled: false }), rule({ conditions: [] })],
      },
      request,
      endpoint,
      generated
    );
    expect(preview.rule).toBeNull();
    expect(preview.response).toBeNull();
  });

  it("falls back to the default response", async () => {
    const preview = await previewResponse(
      {
        mockResponse: { status: 418, body: "{{ method }} {{ nope }}", headers: {} },
        responseRules: null,
      },
      request,
      endpoint,
      generated
    );
    expect(preview.response?.body).toBe("POST {{ nope }}");
    expect(preview.unknownPlaceholders).toEqual(["{{ nope }}"]);
  });

  it("says emails get the mail-server reply", async () => {
    const preview = await previewResponse(
      { mockResponse: { status: 500, body: "", headers: {} }, responseRules: null },
      { ...request, kind: "email", email: null },
      endpoint,
      generated
    );
    expect(preview.email).toBe(true);
    expect(preview.response).toBeNull();
  });
});
