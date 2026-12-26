import { describe, it, expect } from "vitest";
import { matchVerified, matchUnverified, matchAll, matchMethod } from "../matchers";
import type { Request } from "../types";

function makeRequest(overrides: Partial<Request> = {}): Request {
  return {
    id: "r1",
    endpointId: "ep1",
    method: "POST",
    path: "/webhook",
    headers: {},
    queryParams: {},
    ip: "127.0.0.1",
    size: 42,
    receivedAt: Date.now(),
    ...overrides,
  };
}

describe("matchVerified", () => {
  it("rejects when signatureVerified is null", () => {
    const matcher = matchVerified();
    expect(matcher(makeRequest({ signatureVerified: null }))).toBe(false);
  });

  it("rejects when signatureVerified is undefined", () => {
    const matcher = matchVerified();
    expect(matcher(makeRequest({ signatureVerified: undefined }))).toBe(false);
  });

  it("rejects when signatureVerified is not set", () => {
    const matcher = matchVerified();
    expect(matcher(makeRequest())).toBe(false);
  });
});

describe("matchUnverified", () => {
  it("rejects when signatureVerified is true", () => {
    const matcher = matchUnverified();
    expect(matcher(makeRequest({ signatureVerified: true }))).toBe(false);
  });

  it("rejects when signatureVerified is undefined", () => {
    const matcher = matchUnverified();
    expect(matcher(makeRequest({ signatureVerified: undefined }))).toBe(false);
  });
});

describe("matchVerified with composition", () => {
  it("combines with matchMethod via matchAll", () => {
    const matcher = matchAll(matchMethod("POST"), matchVerified());
    expect(matcher(makeRequest({ method: "POST", signatureVerified: true }))).toBe(true);
    expect(matcher(makeRequest({ method: "GET", signatureVerified: true }))).toBe(false);
    expect(matcher(makeRequest({ method: "POST", signatureVerified: false }))).toBe(false);
  });
});
