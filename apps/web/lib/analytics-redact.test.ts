import { describe, expect, it } from "vitest";
import { redactAnalyticsEvent, redactUrls } from "./analytics-redact";
import { REDACTED_SHARE_PATH } from "./observability-redact";

describe("redactAnalyticsEvent", () => {
  it("removes share tokens from URLs, referrers and autocaptured links", () => {
    const token = "A7LKv3_NOY7Chfp0DHkXmg";
    const event = redactAnalyticsEvent({
      event: "$pageview",
      properties: {
        $current_url: `https://webhooks.cc/s/${token}`,
        $pathname: `/s/${token}`,
        $referrer: `https://webhooks.cc/s/${token}?x=1`,
        $elements: [{ attr__href: `/s/${token}`, tag_name: "a" }],
        $elements_chain: `a:href="/s/${token}"`,
        other: "/settings/share",
        count: 3,
      },
    });
    expect(JSON.stringify(event)).not.toContain(token);
    expect(event.properties?.$pathname).toBe(REDACTED_SHARE_PATH);
    expect(event.properties?.$referrer).toBe(`https://webhooks.cc${REDACTED_SHARE_PATH}`);
    expect(event.properties?.other).toBe("/settings/share");
    expect(event.properties?.count).toBe(3);
  });

  it("drops endpoint slugs, Polar session tokens and auth codes, in person fields too", () => {
    // The shape posthog-js hands to before_send: $set and $set_once beside properties.
    const event = redactAnalyticsEvent({
      uuid: "0199-uuid",
      event: "$identify",
      properties: {
        $current_url: "https://webhooks.cc/dashboard?endpoint=acme-slug-123&tab=email",
        $elements_chain: 'a:href="/dashboard?endpoint=acme-slug-123"nth-child="1"',
        $referrer: "https://webhooks.cc/auth/callback?code=abc#access_token=jwt",
      },
      $set_once: {
        $initial_current_url:
          "https://webhooks.cc/account/plan?customer_session_token=polar_cst_secret&upgraded=1",
      },
      $set: { plan: "pro" },
    });
    const text = JSON.stringify(event);
    for (const secret of ["acme-slug-123", "polar_cst_secret", "code=abc", "jwt"]) {
      expect(text).not.toContain(secret);
    }
    expect(event.uuid).toBe("0199-uuid");
    expect(event.properties.$current_url).toBe("https://webhooks.cc/dashboard?tab=email");
    expect(event.$set_once.$initial_current_url).toBe(
      "https://webhooks.cc/account/plan?upgraded=1"
    );
    expect(event.properties.$elements_chain).toBe('a:href="/dashboard"nth-child="1"');
    expect(event.properties.$referrer).toBe("https://webhooks.cc/auth/callback");
    expect(event.$set).toEqual({ plan: "pro" });
  });

  it("passes through a dropped event", () => {
    expect(redactAnalyticsEvent(null)).toBeNull();
  });
});

describe("redactUrls", () => {
  it("keeps campaign parameters and plain text", () => {
    expect(redactUrls("https://webhooks.cc/?utm_source=chatgpt.com&gclid=1&x=2")).toBe(
      "https://webhooks.cc/?utm_source=chatgpt.com&gclid=1"
    );
    expect(redactUrls("Create endpoint? Yes")).toBe("Create endpoint? Yes");
    expect(redactUrls("1/2?")).toBe("1/2?");
  });
});

describe("webhook URLs", () => {
  it("keeps a Discord or Slack webhook's secret out of every property", () => {
    // Made up, in the shape the free tools under /tools send to.
    const discord = "https://discord.com/api/webhooks/123456789012345678/abcDEF123_-xyz";
    const slack = "https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX";
    const event = redactAnalyticsEvent({
      event: "$exception",
      properties: {
        $current_url: "https://webhooks.cc/tools/slack-webhook-tester",
        $exception_message: `Failed to post to ${discord}?wait=true`,
        $exception_list: [{ value: `fetch ${slack} failed` }],
        $referrer: "https://discordapp.com/api/v9/webhooks/42/tok-en/slack",
        workflow: "https://hooks.slack.com/triggers/T00000000/123/abcdef",
      },
    });
    const text = JSON.stringify(event);
    for (const secret of ["123456789012345678", "abcDEF123_-xyz", "T00000000", "XXXX", "tok-en"]) {
      expect(text).not.toContain(secret);
    }
    expect(event.properties.$exception_message).toBe(
      "Failed to post to https://discord.com/api/webhooks/[webhook]"
    );
    expect(event.properties.$exception_list[0].value).toBe(
      "fetch https://hooks.slack.com/services/[webhook] failed"
    );
    expect(event.properties.$referrer).toBe("https://discordapp.com/api/webhooks/[webhook]");
    expect(event.properties.workflow).toBe("https://hooks.slack.com/triggers/[webhook]");
    expect(event.properties.$current_url).toBe("https://webhooks.cc/tools/slack-webhook-tester");
  });

  it("keeps a Telegram bot token, a Google Chat key and token, and a Teams signature out", () => {
    // Made up, in the shapes the Telegram, Google Chat and Teams tools call.
    const telegram =
      "https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/getMe";
    const chat =
      "https://chat.googleapis.com/v1/spaces/AAAAxyz/messages?key=AIzaSyFakeFakeFake&token=fakeTok3n";
    const teams =
      "https://prod-00.westus.logic.azure.com/workflows/abc/triggers/manual/paths/invoke?api-version=2016-06-01&sig=fakeSig123";
    const event = redactAnalyticsEvent({
      event: "$exception",
      properties: { $exception_message: `fetch ${telegram} failed; ${chat}; ${teams}` },
    });
    const text = JSON.stringify(event);
    for (const secret of [
      "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw",
      "AIzaSyFakeFakeFake",
      "fakeTok3n",
      "fakeSig123",
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain("https://api.telegram.org/bot[token]/getMe");
  });
});

describe("Zapier catch hook URLs", () => {
  it("keeps the user and hook ids out", () => {
    // Made up, in the shapes Zapier's help center shows.
    const event = redactAnalyticsEvent({
      event: "$exception",
      properties: {
        $exception_message:
          "fetch https://hooks.zapier.com/hooks/catch/1234567/f8f22dgg/silent/ failed",
        other: "https://zapier.com/hooks/catch/123456/zbB61,kzXC4",
        $current_url: "https://webhooks.cc/tools/zapier-webhook-tester",
      },
    });
    const text = JSON.stringify(event);
    for (const secret of ["1234567", "f8f22dgg", "123456", "zbB61", "kzXC4"]) {
      expect(text).not.toContain(secret);
    }
    expect(event.properties.$exception_message).toBe(
      "fetch https://hooks.zapier.com/hooks/catch/[webhook]/ failed"
    );
    expect(event.properties.other).toBe("https://zapier.com/hooks/catch/[webhook]");
    expect(event.properties.$current_url).toBe("https://webhooks.cc/tools/zapier-webhook-tester");
  });
});

describe("staff pages", () => {
  it("sends nothing from the operations center", async () => {
    const { analyticsBeforeSend, isUntrackedPath } = await import("./analytics-redact");
    expect(isUntrackedPath("/ops")).toBe(true);
    expect(isUntrackedPath("/ops/tickets/1002")).toBe(true);
    expect(isUntrackedPath("/opsx")).toBe(false);
    expect(analyticsBeforeSend({ event: "$pageview" }, "/ops/accounts")).toBeNull();
    expect(analyticsBeforeSend({ event: "$pageview" }, "/support")).toEqual({ event: "$pageview" });
  });
});

describe("heatmaps", () => {
  it("cleans the page URLs posthog-js uses as heatmap keys, merging their points", async () => {
    const { redactAnalyticsEvent } = await import("./analytics-redact");
    const event = redactAnalyticsEvent({
      event: "$$heatmap",
      properties: {
        $heatmap_data: {
          "https://webhooks.cc/dashboard?endpoint=acme-prod": [{ x: 1 }],
          "https://webhooks.cc/dashboard?endpoint=acme-dev#x": [{ x: 2 }],
          "https://webhooks.cc/pricing?utm_source=x": [{ x: 3 }],
        },
      },
    });
    expect(event.properties.$heatmap_data).toEqual({
      "https://webhooks.cc/dashboard": [{ x: 1 }, { x: 2 }],
      "https://webhooks.cc/pricing?utm_source=x": [{ x: 3 }],
    });
  });
});

describe("titles that name an endpoint", () => {
  it("replaces the title while the document's title is marked private", async () => {
    const { analyticsBeforeSend, PRIVATE_TITLE } = await import("./analytics-redact");
    const view = { event: "$pageview", properties: { title: "acme-staging | webhooks.cc", x: 1 } };
    expect(analyticsBeforeSend(view, "/dashboard", true)).toEqual({
      event: "$pageview",
      properties: { title: PRIVATE_TITLE, x: 1 },
    });
    // A client-side navigation away can send the next page's view with the old title.
    expect(analyticsBeforeSend(view, "/pricing", true)?.properties.title).toBe(PRIVATE_TITLE);
    expect(analyticsBeforeSend(view, "/pricing", false)?.properties.title).toBe(
      "acme-staging | webhooks.cc"
    );
    expect(analyticsBeforeSend({ event: "$autocapture" }, "/dashboard", true)).toEqual({
      event: "$autocapture",
    });
  });

  it("reads the mark from the document's first title", async () => {
    const { documentTitleIsPrivate } = await import("./analytics-redact");
    const head = (title: { classList: { contains: (c: string) => boolean } } | null) =>
      ({ head: { querySelector: () => title } }) as unknown as Pick<Document, "head">;
    expect(
      documentTitleIsPrivate(head({ classList: { contains: (c) => c === "ph-no-capture" } }))
    ).toBe(true);
    expect(documentTitleIsPrivate(head({ classList: { contains: () => false } }))).toBe(false);
    expect(documentTitleIsPrivate(head(null))).toBe(false);
    expect(documentTitleIsPrivate(undefined)).toBe(false);
  });
});

describe("fix prompt links", () => {
  it("never carry the prompt or the repository into analytics or error reports", async () => {
    const { t3CodeLink } = await import("./fix-prompt");
    const { redactText } = await import("./observability-redact");
    const link = t3CodeLink(
      "A webhooks.cc delivery failed with status 500. Read delivery 6f1c2a4e-8b3d-4c5e-9f00-1a2b3c4d5e6f.",
      "acme/api"
    );
    const event = redactAnalyticsEvent({
      event: "$autocapture",
      properties: { $elements: [{ attr__href: link, tag_name: "a" }], $current_url: link },
    });
    expect(event.properties?.$current_url).toBe("https://app.t3.codes/new");
    expect(JSON.stringify(event)).not.toContain("6f1c2a4e");
    expect(JSON.stringify(event)).not.toContain("acme");
    expect(redactText(`opened ${link}`)).toBe("opened https://app.t3.codes/new");
  });
});
