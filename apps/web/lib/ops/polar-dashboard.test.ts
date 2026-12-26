import { expect, test, vi } from "vitest";

vi.mock("@/lib/polar", () => ({
  createPolarClient: vi.fn(),
  loggablePolarError: (e: unknown) => e,
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));

import { createPolarClient } from "@/lib/polar";
import { polarDashboardHost, polarLinks, polarOrganizationSlug } from "./polar-dashboard";

test("the dashboard host follows the sandbox setting", () => {
  expect(polarDashboardHost(true)).toBe("https://sandbox.polar.sh");
  expect(polarDashboardHost(false)).toBe("https://polar.sh");
});

test("links name the organization, the customer and the subscription", () => {
  expect(
    polarLinks("acme-org", { customerId: "cus 1", subscriptionId: "sub_2" }, "https://polar.sh")
  ).toEqual({
    customerUrl: "https://polar.sh/dashboard/acme-org/customers/cus%201",
    subscriptionUrl: "https://polar.sh/dashboard/acme-org/sales/subscriptions/sub_2",
  });
  expect(
    polarLinks("acme-org", { customerId: null, subscriptionId: null }, "https://polar.sh")
  ).toEqual({ customerUrl: null, subscriptionUrl: null });
});

test("without the organization there are no links", () => {
  expect(polarLinks(null, { customerId: "cus_1", subscriptionId: "sub_1" })).toEqual({
    customerUrl: null,
    subscriptionUrl: null,
  });
});

test("a failed read of the organization is tried again after a minute, a good one kept an hour", async () => {
  vi.useFakeTimers();
  vi.stubEnv("POLAR_ACCESS_TOKEN", "test-token");
  const list = vi
    .fn()
    .mockRejectedValueOnce(new Error("Polar is down"))
    .mockResolvedValue({ items: [{ slug: "acme-org" }] });
  vi.mocked(createPolarClient).mockReturnValue({ organizations: { list } } as never);
  try {
    expect(await polarOrganizationSlug()).toBeNull();
    expect(await polarOrganizationSlug()).toBeNull();
    expect(list).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(61_000);
    expect(await polarOrganizationSlug()).toBe("acme-org");
    vi.advanceTimersByTime(30 * 60_000);
    expect(await polarOrganizationSlug()).toBe("acme-org");
    expect(list).toHaveBeenCalledTimes(2);

    // A slow Polar holds a page for five seconds at most, and is asked once.
    vi.advanceTimersByTime(60 * 60_000);
    list.mockReturnValue(new Promise(() => {}));
    const waiting = Promise.all([polarOrganizationSlug(), polarOrganizationSlug()]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await waiting).toEqual([null, null]);
    expect(list).toHaveBeenCalledTimes(3);

    vi.stubEnv("POLAR_ACCESS_TOKEN", "");
    vi.advanceTimersByTime(61_000);
    expect(await polarOrganizationSlug()).toBeNull();
    expect(list).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});
