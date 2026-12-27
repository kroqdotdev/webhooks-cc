import { describe, expect, it } from "vitest";
import { parseReportedAddress, reportedAddress, type AddressHosts } from "./targets";

const hosts: AddressHosts = {
  captureOrigin: "https://go.webhooks.cc",
  captureDomain: "mailhooks.cc",
  previewHost: "sharehooks.cc",
};

describe("parseReportedAddress", () => {
  it("reads capture URLs, with or without a scheme, and any path under them", () => {
    for (const input of [
      "https://go.webhooks.cc/w/Acme-Hook",
      "go.webhooks.cc/w/acme-hook/login?user=x",
      "  http://go.webhooks.cc/w/acme-hook/  ",
      "https://GO.webhooks.cc/w/acme-hook#top",
    ]) {
      expect(parseReportedAddress(input, hosts), input).toEqual({
        kind: "capture_url",
        slug: "acme-hook",
      });
    }
  });

  it("reads capture addresses with a tag, in angle brackets or as a mailto link", () => {
    for (const input of [
      "acme-hook@mailhooks.cc",
      "Acme-Hook+signup@MailHooks.cc.",
      "<acme-hook@mailhooks.cc>",
      "mailto:acme-hook@mailhooks.cc",
    ]) {
      expect(parseReportedAddress(input, hosts), input).toEqual({
        kind: "capture_email",
        slug: "acme-hook",
      });
    }
  });

  it("leaves an address at another domain to the inbound domains", () => {
    expect(parseReportedAddress("Billing+x@Example.com", hosts)).toEqual({
      kind: "domain_email",
      domain: "example.com",
      local: "billing",
    });
  });

  it("reads previews only while sharing is configured", () => {
    expect(parseReportedAddress("https://shop-demo.sharehooks.cc/login", hosts)).toEqual({
      kind: "preview",
      name: "shop-demo",
    });
    expect(
      parseReportedAddress("https://shop-demo.sharehooks.cc", { ...hosts, previewHost: null })
    ).toBeNull();
  });

  it("keeps any other site to look for among customers' preview domains", () => {
    const site = { kind: "other_site", host: "preview.example.com" };
    expect(parseReportedAddress("https://Preview.Example.com/login?x=1", hosts)).toEqual(site);
    expect(parseReportedAddress("preview.example.com", hosts)).toEqual(site);
    expect(parseReportedAddress("preview.example.com", { ...hosts, previewHost: null })).toBeNull();
  });

  it("refuses what is not ours or not a slug", () => {
    for (const input of [
      "",
      "https://go.webhooks.cc/",
      "https://go.webhooks.cc/x/acme",
      "https://go.webhooks.cc/w/" + "a".repeat(51),
      "https://go.webhooks.cc/w/a%20b",
      "javascript:alert(1)",
      "someone@localhost",
    ]) {
      expect(parseReportedAddress(input, hosts), input).toBeNull();
    }
  });
});

describe("reportedAddress", () => {
  const preview = (name: string) => `https://${name}.sharehooks.cc`;

  it("rebuilds the address from the checked slug, never from what was typed", () => {
    expect(
      reportedAddress(
        {
          target: "endpoint",
          url: "go.webhooks.cc/w/acme-hook/steal?x=<b>",
          name: null,
          slug: "acme-hook",
        },
        hosts,
        preview
      )
    ).toBe("https://go.webhooks.cc/w/acme-hook");
    expect(
      reportedAddress(
        { target: "endpoint", url: "acme-hook+x@mailhooks.cc", name: null, slug: "acme-hook" },
        hosts,
        preview
      )
    ).toBe("acme-hook@mailhooks.cc");
    expect(
      reportedAddress(
        { target: "preview", url: "x", name: "shop-demo", slug: null },
        hosts,
        preview
      )
    ).toBe("https://shop-demo.sharehooks.cc");
  });

  it("does not name the endpoint behind a customer's own domain", () => {
    expect(
      reportedAddress(
        { target: "endpoint", url: "billing@example.com", name: null, slug: "acme-hook" },
        hosts,
        preview
      )
    ).toBe("the address you reported");
  });
});
