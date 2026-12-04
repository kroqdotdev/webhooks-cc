import { describe, expect, test } from "vitest";
import {
  accessChangeLine,
  buildAccessChangedEmail,
  buildEmailChangedEmail,
  maskAddress,
} from "./admin-emails";

const APP = "https://webhooks.cc";

describe("the access notice", () => {
  test("says what was done in the owner's words, with links to sign in and to keys", () => {
    const mail = buildAccessChangedEmail({
      to: "ada@example.com",
      changes: [{ kind: "api_keys", count: 2, all: false }, { kind: "sessions" }],
      appUrl: APP,
    });
    expect(mail.kind).toBe("ops_access_changed");
    expect(mail.to).toBe("ada@example.com");
    expect(mail.text).toContain(
      "- We revoked 2 of your API keys. Anything that used them is signed out."
    );
    expect(mail.text).toContain("- We signed your account out on every browser and device.");
    expect(mail.text).toContain(`Sign in: ${APP}/login`);
    expect(mail.text).toContain(`API keys: ${APP}/account/api-keys`);
    expect(mail.html).toContain(`<a href="${APP}/login">Sign in</a>`);
    expect(mail.headers).toEqual({
      "Auto-Submitted": "auto-generated",
      "Reply-To": "support@webhooks.cc",
    });
    expect(mail.text).toContain("Sign in again to keep working. Make new API keys");
    expect(`${mail.subject}${mail.text}${mail.html}`).not.toMatch(/—/);
  });

  test("asks to sign in again only when sessions were ended", () => {
    const mail = buildAccessChangedEmail({
      to: "ada@example.com",
      changes: [{ kind: "oauth", count: 1, all: true }],
      appUrl: APP,
    });
    expect(mail.text).not.toContain("Sign in again");
    expect(mail.text).toContain("connect agents and apps again");
  });

  test.each([
    [
      { kind: "api_keys", count: 1, all: false } as const,
      "We revoked one of your API keys. Anything that used it is signed out.",
    ],
    [{ kind: "api_keys", count: 5, all: true } as const, "We revoked all of your API keys."],
    [
      { kind: "agents", count: 1, all: false } as const,
      "We disconnected 1 agent from your account.",
    ],
    [
      { kind: "agents", count: 3, all: true } as const,
      "We disconnected every agent connected to your account.",
    ],
    [{ kind: "oauth", count: 2, all: false } as const, "We disconnected 2 apps you had connected"],
  ])("%o", (change, expected) => {
    expect(accessChangeLine(change)).toContain(expected);
  });
});

describe("the email change notices", () => {
  test("the new address learns it signs in now", () => {
    const mail = buildEmailChangedEmail({
      to: "new@example.org",
      side: "new",
      oldAddress: "old@example.com",
      newAddress: "new@example.org",
      appUrl: APP,
    });
    expect(mail.text).toContain("to new@example.org");
    expect(mail.text).toContain(`${APP}/login`);
    expect(mail.text).not.toContain("old@example.com");
  });

  test("the old address sees the new one only partly", () => {
    const mail = buildEmailChangedEmail({
      to: "old@example.com",
      side: "old",
      oldAddress: "old@example.com",
      newAddress: "someone.new@example.org",
      appUrl: APP,
    });
    expect(mail.text).toContain("from old@example.com to s********@example.org");
    expect(mail.text).not.toContain("someone.new");
    expect(mail.html).not.toContain("someone.new");
  });

  test("escapes what it puts in HTML", () => {
    const mail = buildEmailChangedEmail({
      to: "x@example.org",
      side: "new",
      oldAddress: "a@example.com",
      newAddress: "x<b>@example.org",
      appUrl: APP,
    });
    expect(mail.html).not.toContain("<b>");
    expect(mail.html).toContain("x&lt;b&gt;@example.org");
  });
});

test("maskAddress keeps the first letter and the domain", () => {
  expect(maskAddress("ab@example.com")).toBe("a***@example.com");
  expect(maskAddress("averyveryverylongname@example.com")).toBe("a********@example.com");
  expect(maskAddress("nonsense")).toBe("***");
});
