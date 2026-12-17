import { describe, expect, it } from "vitest";
import {
  SIGNUP_SOURCE_WINDOW_MS,
  pageSignupSource,
  parseSignupSource,
  shouldRecordSignupSource,
  signInHref,
  signUpHref,
  loginPageSource,
  toolSignupSource,
} from "./signup-source";

describe("parseSignupSource", () => {
  it("keeps short labels, lower-cased", () => {
    expect(parseSignupSource("tool:discord-webhook-tester")).toBe("tool:discord-webhook-tester");
    expect(parseSignupSource("Page:/Webhooks/Stripe")).toBe("page:/webhooks/stripe");
    expect(parseSignupSource("page:/")).toBe("page:/");
  });

  it("drops anything that is not a label", () => {
    for (const raw of [
      null,
      undefined,
      "",
      " ",
      "https://evil.example/x",
      "page:/a?b=c",
      "page:/a#b",
      "tool:a b",
      "page:/../x",
      "page://x",
      "a@b.c",
      "x".repeat(101),
      ":leading",
    ]) {
      expect(parseSignupSource(raw)).toBeNull();
    }
  });
});

describe("pageSignupSource", () => {
  it("names a page by its path", () => {
    expect(pageSignupSource("/webhooks/stripe/")).toBe("page:/webhooks/stripe");
    expect(pageSignupSource("/")).toBe("page:/");
    expect(pageSignupSource("")).toBe("page:/");
    expect(pageSignupSource("/docs/cli/tunnel")).toBe("page:/docs/cli/tunnel");
  });

  it("keeps only the route's name where a path can carry a token or an id", () => {
    expect(pageSignupSource("/s/AbCdEfGhIjKlMnOpQrStUv")).toBe("page:/s");
    expect(pageSignupSource("/checkout/3f1c2b7e-1111-4222-8333-944455556666")).toBe(
      "page:/checkout"
    );
    expect(pageSignupSource("/support/1234")).toBe("page:/support");
    expect(pageSignupSource("/blog/preview/draft-slug")).toBe("page:/blog");
    expect(pageSignupSource("/approve")).toBe("page:/approve");
    // The 404 page's fixed name (components/nav/site-header.tsx) keeps its own label.
    expect(parseSignupSource("page:/404")).toBe("page:/404");
    // A link that names such a page gets the same treatment.
    expect(parseSignupSource("page:/s/AbCdEfGhIjKlMnOpQrStUv")).toBe("page:/s");
  });
});

describe("signUpHref", () => {
  it("builds the sign-up link with its source and redirect", () => {
    expect(signUpHref(toolSignupSource("slack-webhook-tester"))).toBe(
      "/login?mode=sign-up&from=tool%3Aslack-webhook-tester"
    );
    expect(signUpHref("tool:x", "/connect/chat")).toBe(
      "/login?mode=sign-up&from=tool%3Ax&redirect=%2Fconnect%2Fchat"
    );
  });

  it("leaves out a source that is not a label", () => {
    expect(signUpHref("https://evil.example")).toBe("/login?mode=sign-up");
  });
});

describe("signInHref", () => {
  it("names the page without asking for the sign-up form", () => {
    expect(signInHref("page:/compare/smee")).toBe("/login?from=page%3A%2Fcompare%2Fsmee");
    expect(signInHref("page:/", "/teams")).toBe("/login?from=page%3A%2F&redirect=%2Fteams");
  });

  it("is the bare page without a source", () => {
    expect(signInHref(null)).toBe("/login");
    expect(signInHref("https://evil.example")).toBe("/login");
  });
});

describe("loginPageSource", () => {
  it("takes the link's own source first", () => {
    expect(loginPageSource("page:/pricing", "/dashboard")).toBe("page:/pricing");
  });

  it("falls back to the page a sign-in was asked for, cut to its route", () => {
    expect(loginPageSource(null, "/dashboard")).toBe("page:/dashboard");
    expect(loginPageSource(null, "/checkout/abc?x=1")).toBe("page:/checkout");
    expect(loginPageSource(null, "/oauth/authorize?client_id=x")).toBe("page:/oauth");
  });

  it("says login for a visit to the page itself or a redirect that is no path", () => {
    expect(loginPageSource(null, null)).toBe("login");
    expect(loginPageSource(null, "//evil.example")).toBe("login");
    expect(loginPageSource("not a label!", null)).toBe("login");
  });
});

describe("shouldRecordSignupSource", () => {
  const now = Date.parse("2026-12-08T12:00:00Z");

  it("records on an account made moments ago without a source", () => {
    expect(
      shouldRecordSignupSource({ created_at: "2026-12-08T11:59:00Z", user_metadata: {} }, now)
    ).toBe(true);
  });

  it("never rewrites a source or touches an older account", () => {
    expect(
      shouldRecordSignupSource(
        { created_at: "2026-12-08T11:59:00Z", user_metadata: { signup_source: "page:/" } },
        now
      )
    ).toBe(false);
    expect(
      shouldRecordSignupSource(
        { created_at: new Date(now - SIGNUP_SOURCE_WINDOW_MS - 1000).toISOString() },
        now
      )
    ).toBe(false);
    expect(shouldRecordSignupSource({ created_at: null }, now)).toBe(false);
  });
});
