"use client";

import { readJson, withAuthHeaders } from "@/lib/api-client";

export type PaidPlan = "pro" | "business";
export type BillingInterval = "month" | "year";

export async function createBillingCheckout(
  accessToken: string,
  plan: PaidPlan = "pro",
  interval: BillingInterval = "month"
): Promise<string> {
  const response = await fetch(
    "/api/billing/checkout",
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plan, interval }),
    })
  );
  const data = await readJson<{ url: string }>(response);
  return data.url;
}

/** Moves a paying account to another plan: up now, down at the renewal. */
export async function changeBillingPlan(
  accessToken: string,
  plan: PaidPlan,
  interval: BillingInterval
): Promise<{ applied: "now" | "renewal" }> {
  const response = await fetch(
    "/api/billing/change-plan",
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plan, interval }),
    })
  );
  return readJson<{ applied: "now" | "renewal" }>(response);
}

/** Drops a plan change that waits for the renewal. */
export async function keepBillingPlan(accessToken: string): Promise<void> {
  const response = await fetch(
    "/api/billing/change-plan",
    withAuthHeaders(accessToken, { method: "DELETE" })
  );
  await readJson<{ ok: true }>(response);
}

export async function cancelBillingSubscription(accessToken: string): Promise<void> {
  const response = await fetch(
    "/api/billing/cancel",
    withAuthHeaders(accessToken, { method: "POST" })
  );
  await readJson<{ success: true }>(response);
}

export async function resubscribeBillingSubscription(accessToken: string): Promise<void> {
  const response = await fetch(
    "/api/billing/resubscribe",
    withAuthHeaders(accessToken, { method: "POST" })
  );
  await readJson<{ success: true }>(response);
}

/**
 * A link into Polar's customer portal (invoices, receipts, payment method)
 * for the account, or for a team its owner manages. It signs the browser in
 * as that customer for an hour, so it is followed at once, never kept.
 */
export async function createBillingPortalLink(
  accessToken: string,
  teamId?: string
): Promise<string> {
  const response = await fetch(
    teamId ? `/api/teams/${teamId}/billing/portal` : "/api/billing/portal",
    withAuthHeaders(accessToken, { method: "POST" })
  );
  const data = await readJson<{ url?: unknown }>(response);
  if (typeof data.url !== "string") throw new Error("Billing did not return a link");
  return data.url;
}

export async function deleteAccount(accessToken: string): Promise<void> {
  const response = await fetch("/api/account", withAuthHeaders(accessToken, { method: "DELETE" }));
  await readJson<{ success: true }>(response);
}
