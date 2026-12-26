import "@/tests/env/server";
import { describe, expect, test } from "vitest";

import { USER_CODE_TTL_SECONDS } from "./constants";
import {
  claimAttemptBlock,
  claimAttemptId,
  generateAttemptToken,
  generateUserCode,
  hashAttemptToken,
  hashUserCode,
  maskEmail,
  normalizeLoginHint,
  normalizeUserCode,
  verificationUri,
} from "./claims";

describe("claim secrets", () => {
  test("attempt tokens are cat_ plus 32 base62 characters", () => {
    const token = generateAttemptToken();
    expect(token).toMatch(/^cat_[A-Za-z0-9]{32}$/);
    expect(generateAttemptToken()).not.toBe(token);
    expect(verificationUri(token)).toBe(`https://webhooks.cc/agent/claim?attempt=${token}`);
    expect(claimAttemptId(hashAttemptToken(token))).toMatch(/^cla_[0-9a-f]{24}$/);
  });

  test("codes are 6 digits and bound to their attempt", () => {
    for (let i = 0; i < 50; i += 1) expect(generateUserCode()).toMatch(/^\d{6}$/);
    expect(hashUserCode("a", "123456")).not.toBe(hashUserCode("b", "123456"));
  });

  test("a typed code may carry spaces and dashes, nothing else", () => {
    expect(normalizeUserCode("123456")).toBe("123456");
    expect(normalizeUserCode(" 123-456 ")).toBe("123456");
    expect(normalizeUserCode("12345")).toBeNull();
    expect(normalizeUserCode("12345a")).toBeNull();
    expect(normalizeUserCode(123456)).toBeNull();
  });
});

describe("claim attempt block", () => {
  const block = (leftMs: number) =>
    claimAttemptBlock({
      registrationId: "reg-1",
      kind: "anonymous",
      attemptToken: generateAttemptToken(),
      attemptTokenHash: "hash",
      userCode: "123456",
      expiresAt: new Date(Date.now() + leftMs),
      attempt: 1,
    });

  test("never reports more than the code has left", () => {
    // Capped by a registration that ends in 312.6 seconds.
    expect(block(312_600).expires_in).toBe(312);
    expect(block(USER_CODE_TTL_SECONDS * 1000).expires_in).toBeLessThanOrEqual(
      USER_CODE_TTL_SECONDS
    );
    expect(block(400).expires_in).toBe(0);
  });
});

describe("login hints", () => {
  test("are one lower-cased plain address", () => {
    expect(normalizeLoginHint(" Jane@Example.COM ")).toBe("jane@example.com");
    for (const bad of ["", "jane", "a@b@c.com", "x<a@example.com>", 5, undefined]) {
      expect(() => normalizeLoginHint(bad)).toThrow();
    }
  });

  test("refuse the capture domain", () => {
    expect(() => normalizeLoginHint("someone@mailhooks.cc")).toThrow();
  });

  test("are masked on the claim page", () => {
    expect(maskEmail("jane@example.com")).toBe("j***@example.com");
    expect(maskEmail("weird")).toBe("***");
  });
});
