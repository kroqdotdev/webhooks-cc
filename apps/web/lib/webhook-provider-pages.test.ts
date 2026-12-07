import { describe, expect, it } from "vitest";
import { TEMPLATE_PROVIDERS } from "@webhooks-cc/sdk";
import { getTool } from "./tools/catalog";
import { SIGNATURE_PRESETS } from "./tools/signature";
import {
  getAllWebhookProviderPages,
  getRelatedProviderPages,
  getWebhookProviderPage,
  getWebhookProvidersLastModified,
  indefiniteArticle,
  SHARED_COPY_CHANGED,
  WEBHOOK_PROVIDER_CATEGORIES,
  WEBHOOK_PROVIDER_SLUGS,
} from "./webhook-provider-pages";

describe("webhook provider pages", () => {
  const pages = getAllWebhookProviderPages();
  const captureOnly = pages.filter((page) => !page.inSdk);

  it("has one page per slug, including every SDK provider", () => {
    expect(new Set(WEBHOOK_PROVIDER_SLUGS).size).toBe(WEBHOOK_PROVIDER_SLUGS.length);
    expect(pages.map((page) => page.slug)).toEqual([...WEBHOOK_PROVIDER_SLUGS]);
    for (const provider of TEMPLATE_PROVIDERS) {
      expect(getWebhookProviderPage(provider)?.inSdk).toBe(true);
    }
  });

  it("keeps capture-only pages out of SDK features", () => {
    expect(captureOnly.length).toBeGreaterThan(0);
    for (const page of captureOnly) {
      expect(page.templates).toEqual([]);
      expect(page.verifySupported).toBe(false);
      expect(page.slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    }
  });

  it("uses known categories and no em dashes in capture-only copy", () => {
    for (const page of captureOnly) {
      expect(WEBHOOK_PROVIDER_CATEGORIES).toContain(page.category);
      const copy = [page.blurb, page.configHint, page.signatureNote ?? ""].join(" ");
      expect(copy).not.toContain(String.fromCharCode(0x2014));
    }
  });

  it("marks opt-in signing as optional, and never for SDK providers", () => {
    for (const slug of [
      "segment",
      "zapier",
      "chargebee",
      "jira",
      "mailchimp",
      "mollie",
      "flutterwave",
    ]) {
      expect(getWebhookProviderPage(slug)?.signatureOptional).toBe(true);
    }
    expect(getWebhookProviderPage("pagerduty")?.signatureOptional).toBe(false);
    for (const page of pages.filter((p) => p.inSdk)) {
      expect(page.signatureOptional).toBe(false);
    }
  });

  it("picks an before vowel-initial labels", () => {
    expect(indefiniteArticle("Amazon SNS")).toBe("an");
    expect(indefiniteArticle("Okta")).toBe("an");
    expect(indefiniteArticle("intercom")).toBe("an");
    expect(indefiniteArticle("Stripe")).toBe("a");
    expect(indefiniteArticle("WorkOS")).toBe("a");
  });

  it("gives every page a real lastModified between launch and now", () => {
    const launch = new Date("2026-06-14T00:00:00.000Z");
    for (const page of pages) {
      expect(Number.isNaN(page.lastModified.getTime()), page.slug).toBe(false);
      expect(page.lastModified >= launch, page.slug).toBe(true);
      expect(page.lastModified <= new Date(), page.slug).toBe(true);
    }
  });

  it("dates pages by their newest change, and the hub by the newest page", () => {
    // The last change to shared copy touched every page, so it is the floor;
    // an edit of a page's own content after it moves that page on.
    for (const page of pages) {
      expect(page.lastModified.toISOString().slice(0, 10) >= SHARED_COPY_CHANGED, page.slug).toBe(
        true
      );
    }
    expect(getWebhookProviderPage("zapier")?.lastModified.toISOString()).toBe(
      `${SHARED_COPY_CHANGED}T00:00:00.000Z`
    );
    const newest = Math.max(...pages.map((page) => page.lastModified.getTime()));
    expect(getWebhookProvidersLastModified().getTime()).toBe(newest);
  });

  it("leaves the tester searches to the free tools, and links to them", () => {
    const withTool = pages.filter((page) => page.seo?.tool);
    expect(withTool.map((page) => page.slug).sort()).toEqual(["discord", "slack"]);
    for (const page of withTool) {
      const seo = page.seo!;
      // The tool page's title says "Tester"; this page's must not compete for it.
      expect(getTool(seo.tool!.slug)?.title, page.slug).toMatch(
        new RegExp(`^${page.label} Webhook Tester`)
      );
      expect(`${seo.title} ${seo.h1}`, page.slug).not.toMatch(/tester/i);
      expect(seo.title, page.slug).toBeTruthy();
      expect(seo.h1, page.slug).toBeTruthy();
    }
  });

  it("links to the signature checker from the pages whose scheme it has", () => {
    const linked = pages.filter((page) => page.signatureChecker).map((page) => page.slug);
    expect(linked.sort()).toEqual(SIGNATURE_PRESETS.map((preset) => preset.id as string).sort());
    expect(linked).toContain("docusign");
    expect(linked).not.toContain("discord");
  });

  it("keeps search-driven copy short, dash-free and tied to real pages", () => {
    const withSeo = pages.filter((page) => page.seo);
    expect(withSeo.map((page) => page.slug).sort()).toEqual([
      "adyen",
      "bigcommerce",
      "bitbucket",
      "cal",
      "chargebee",
      "checkout-com",
      "clerk",
      "coinbase-commerce",
      "discord",
      "docusign",
      "flutterwave",
      "intercom",
      "lemonsqueezy",
      "linear",
      "mailchimp",
      "mollie",
      "mux",
      "paddle",
      "plaid",
      "postmark",
      "razorpay",
      "sendgrid",
      "slack",
      "square",
    ]);
    for (const page of withSeo) {
      const seo = page.seo!;
      // Google cuts titles near 60 characters.
      if (seo.title) expect(seo.title.length, page.slug).toBeLessThanOrEqual(60);
      const copy = [
        seo.title ?? "",
        seo.description ?? "",
        ...(seo.faq ?? []).flatMap((item) => [item.question, item.answer]),
        ...[...(seo.reference ? [seo.reference] : []), ...(seo.moreReferences ?? [])].flatMap(
          (table) => [table.heading, table.intro, ...table.rows.flat()]
        ),
      ].join(" ");
      expect(copy, page.slug).not.toContain(String.fromCharCode(0x2014));
      expect(
        [
          "2026-10-13T00:00:00.000Z",
          "2026-10-20T00:00:00.000Z",
          "2026-10-23T00:00:00.000Z",
          "2026-10-26T00:00:00.000Z",
          "2026-11-10T00:00:00.000Z",
          "2026-11-12T00:00:00.000Z",
          "2026-11-16T00:00:00.000Z",
          "2026-11-23T00:00:00.000Z",
          "2026-11-30T00:00:00.000Z",
          "2026-12-02T00:00:00.000Z",
          "2026-12-04T00:00:00.000Z",
          "2026-12-07T00:00:00.000Z",
          `${SHARED_COPY_CHANGED}T00:00:00.000Z`,
        ],
        page.slug
      ).toContain(page.lastModified.toISOString());
    }
  });

  it("links every page from its siblings, three each, within the category", () => {
    const inbound = new Map<string, number>();
    for (const page of pages) {
      const related = getRelatedProviderPages(page.slug);
      const siblings = pages.filter((p) => p.category === page.category).length;
      expect(related).toHaveLength(Math.min(3, siblings - 1));
      expect(new Set(related.map((p) => p.slug)).size).toBe(related.length);
      for (const other of related) {
        expect(other.slug).not.toBe(page.slug);
        expect(other.category).toBe(page.category);
        inbound.set(other.slug, (inbound.get(other.slug) ?? 0) + 1);
      }
    }
    for (const page of pages) {
      const siblings = pages.filter((p) => p.category === page.category).length;
      expect(inbound.get(page.slug) ?? 0, page.slug).toBe(Math.min(3, siblings - 1));
    }
  });
});
