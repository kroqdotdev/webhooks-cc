import { describe, expect, it } from "vitest";
import type { RequestRecord } from "@/lib/supabase/requests";
import { isSmallSend, SMALL_BYTES } from "./small-send";

type Claim = Parameters<typeof isSmallSend>[0];

const claim = (more: Partial<Claim> = {}): Claim => ({
  forward_format: "as_received",
  attachments: "links",
  body_template: null,
  message_template: null,
  email_fields: [],
  destination_filter: null,
  ...more,
});

const request = (more: Partial<RequestRecord> = {}): RequestRecord => ({
  id: "r1",
  endpointId: "e1",
  method: "POST",
  path: "/",
  headers: { "content-type": "application/json" },
  body: "{}",
  queryParams: {},
  ip: "203.0.113.9",
  size: 2,
  receivedAt: 0,
  kind: "http",
  ...more,
});

const text = (bytes: number) => "x".repeat(bytes);

describe("isSmallSend", () => {
  it("counts everything a request holds, wherever it is", () => {
    const over = text(SMALL_BYTES);
    expect(isSmallSend(claim(), request({ body: text(SMALL_BYTES - 1000) }))).toBe(true);
    expect(isSmallSend(claim(), request({ body: over }))).toBe(false);
    expect(isSmallSend(claim(), request({ bodyRaw: over }))).toBe(false);
    expect(isSmallSend(claim(), request({ headers: { a: over } }))).toBe(false);
    expect(isSmallSend(claim(), request({ headers: { [over]: "a" } }))).toBe(false);
    const parsed = { lineItems: Array.from({ length: 3000 }, () => ({})) };
    expect(isSmallSend(claim(), request({ parsed: parsed as never }))).toBe(false);
  });

  it("counts a request once for every placeholder, condition and email field", () => {
    const body = text(SMALL_BYTES / 4);
    const template = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [i, "{{ body }}"]));
    expect(isSmallSend(claim({ body_template: template(2) }), request({ body }))).toBe(true);
    expect(isSmallSend(claim({ body_template: template(3) }), request({ body }))).toBe(false);
    expect(
      isSmallSend(claim({ message_template: "{{ body }}".repeat(3) }), request({ body }))
    ).toBe(false);
    const three = [{}, {}, {}];
    expect(isSmallSend(claim({ email_fields: three }), request({ body }))).toBe(false);
    expect(
      isSmallSend(claim({ destination_filter: { conditions: three } }), request({ body }))
    ).toBe(false);
  });

  it("counts a template's own text", () => {
    expect(isSmallSend(claim({ body_template: text(SMALL_BYTES) }), request())).toBe(false);
  });

  it("never takes what gathers more requests, or files, for small", () => {
    expect(isSmallSend(claim({ forward_format: "sheets" }), request())).toBe(false);
    expect(isSmallSend(claim({ forward_format: "file_drop" }), request())).toBe(false);
    const email = { attachments: [{ filename: "a.pdf" }] } as unknown as RequestRecord["email"];
    expect(isSmallSend(claim(), request({ email }))).toBe(true);
    expect(isSmallSend(claim({ attachments: "inline" }), request({ email }))).toBe(false);
    expect(isSmallSend(claim({ attachments: "inline" }), request())).toBe(true);
  });

  it("takes a delivery whose request is gone for small", () => {
    expect(isSmallSend(claim(), undefined)).toBe(true);
  });
});
