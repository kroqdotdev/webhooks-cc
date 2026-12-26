import { describe, it, expect } from "vitest";
import { matchVerified, matchUnverified, matchAll, matchMethod } from "../matchers";
import { makeRequest } from "./fixtures";

describe("matchVerified", () => {
  it("rejects when signatureVerified is null", () => {
    const matcher = matchVerified();
    expect(matcher(makeRequest({ signatureVerified: null }))).toBe(false);
  });

  it("rejects when signatureVerified is undefined", () => {
    const matcher = matchVerified();
    expect(matcher(makeRequest({ signatureVerified: undefined }))).toBe(false);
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
