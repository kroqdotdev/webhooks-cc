import { afterEach, describe, expect, it, vi } from "vitest";
import { POLAR_API_VERSION } from "../polar";
import {
  polarDashboardOrigin,
  polarDashboardUrls,
  polarOrganizationSlug,
  resetPolarSlugCache,
} from "./polar-links";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetPolarSlugCache();
});

describe("Polar dashboard links", () => {
  it("follow POLAR_SANDBOX", () => {
    vi.stubEnv("POLAR_SANDBOX", "true");
    expect(polarDashboardOrigin()).toBe("https://sandbox.polar.sh");
    vi.stubEnv("POLAR_SANDBOX", "false");
    expect(polarDashboardOrigin()).toBe("https://polar.sh");
  });
  it("name the organisation and escape ids", () => {
    vi.stubEnv("POLAR_SANDBOX", "false");
    const urls = polarDashboardUrls("acme");
    expect(urls.subscription("sub_1")).toBe(
      "https://polar.sh/dashboard/acme/sales/subscriptions/sub_1"
    );
    expect(urls.customer("a/b")).toBe("https://polar.sh/dashboard/acme/customers/a%2Fb");
  });
});

describe("polarOrganizationSlug", () => {
  it("is null without a token, and asks nothing", async () => {
    vi.stubEnv("POLAR_ACCESS_TOKEN", "");
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect(await polarOrganizationSlug()).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("reads the slug once and keeps it", async () => {
    vi.stubEnv("POLAR_ACCESS_TOKEN", "polar_oat_test");
    vi.stubEnv("POLAR_SANDBOX", "true");
    const fetcher = vi.fn(
      async (url: string, init?: RequestInit) => (
        void url,
        void init,
        Response.json({ items: [{ slug: "acme-sandbox" }] })
      )
    );
    vi.stubGlobal("fetch", fetcher);
    expect(await polarOrganizationSlug()).toBe("acme-sandbox");
    expect(await polarOrganizationSlug()).toBe("acme-sandbox");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0][0])).toBe(
      "https://sandbox-api.polar.sh/v1/organizations/?limit=1"
    );
    // Pinned like the SDK client: Polar answers an unversioned request with
    // its newest API version.
    const headers = new Headers(fetcher.mock.calls[0][1]?.headers);
    expect(headers.get("Polar-Version")).toBe("2026-10");
    expect(headers.get("Polar-Version")).toBe(POLAR_API_VERSION);
  });
  it("is null when Polar refuses or answers something odd, and tries again later", async () => {
    vi.stubEnv("POLAR_ACCESS_TOKEN", "polar_oat_test");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("no", { status: 401 }))
    );
    const now = Date.now();
    expect(await polarOrganizationSlug(now)).toBeNull();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ items: [{ slug: "acme" }] }))
    );
    expect(await polarOrganizationSlug(now + 60_000)).toBeNull();
    expect(await polarOrganizationSlug(now + 6 * 60_000)).toBe("acme");
    resetPolarSlugCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ items: [{ slug: "<script>" }] }))
    );
    expect(await polarOrganizationSlug()).toBeNull();
  });
});
