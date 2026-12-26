import { describe, it, expect } from "vitest";
import { matchBodyPath, matchQueryParam, matchBodySubset, matchContentType } from "../matchers";
import { matchJsonField } from "../helpers";
import type { Request } from "../types";

function makeRequest(overrides: Partial<Request> = {}): Request {
  return {
    id: "r1",
    endpointId: "ep1",
    method: "POST",
    path: "/",
    headers: {},
    queryParams: {},
    ip: "127.0.0.1",
    size: 0,
    receivedAt: Date.now(),
    ...overrides,
  };
}

describe("matchBodyPath", () => {
  it("handles undefined body", () => {
    const matcher = matchBodyPath("type", "test");
    expect(matcher(makeRequest({ body: undefined }))).toBe(false);
  });
});

describe("matchQueryParam", () => {
  it("matches query parameter values", () => {
    const matcher = matchQueryParam("event", "push");
    expect(matcher(makeRequest({ queryParams: { event: "push" } }))).toBe(true);
    expect(matcher(makeRequest({ queryParams: { event: "ping" } }))).toBe(false);
  });

  it("rejects missing query parameters", () => {
    const matcher = matchQueryParam("missing");
    expect(matcher(makeRequest({ queryParams: {} }))).toBe(false);
  });
});

describe("matchBodySubset", () => {
  it("rejects non-JSON bodies", () => {
    const matcher = matchBodySubset({ ok: true });
    expect(matcher(makeRequest({ body: "not json" }))).toBe(false);
  });
});

describe("matchContentType", () => {
  it("falls back to request.contentType", () => {
    const matcher = matchContentType("application/json");
    expect(matcher(makeRequest({ contentType: "application/json" }))).toBe(true);
  });
});

describe("matchJsonField", () => {
  it("matches top-level JSON field", () => {
    const matcher = matchJsonField("action", "created");
    expect(matcher(makeRequest({ body: JSON.stringify({ action: "created" }) }))).toBe(true);
  });
});
