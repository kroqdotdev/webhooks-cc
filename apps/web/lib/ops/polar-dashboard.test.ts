import { expect, test, vi } from "vitest";

vi.mock("@/lib/polar", () => ({
  createPolarClient: vi.fn(),
  loggablePolarError: (e: unknown) => e,
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));

import { polarDashboardHost, polarLinks } from "./polar-dashboard";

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
