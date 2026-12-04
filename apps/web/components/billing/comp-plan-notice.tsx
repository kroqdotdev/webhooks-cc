"use client";

import { useState } from "react";
import { Notice } from "@/components/settings/panel";
import { Button } from "@/components/ui/button";
import { createBillingCheckout, planName, type PaidPlan } from "@/lib/billing-api";
import { longDateUtc } from "@/lib/dates";
import { planEntitlements } from "@/lib/entitlements";

/**
 * A plan webhooks.cc gave the account until a date, without a subscription
 * (a comp grant, migration 00117): when it ends, and a way to subscribe
 * before then. A subscription replaces the complimentary plan the moment it starts.
 */
export function CompPlanNotice({
  plan,
  until,
  accessToken,
}: {
  plan: PaidPlan;
  until: string;
  accessToken: string | null;
}) {
  const [busy, setBusy] = useState<"month" | "year" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const subscribe = async (interval: "month" | "year") => {
    if (!accessToken) return setError("Your session expired. Please sign in again.");
    setBusy(interval);
    setError(null);
    try {
      window.location.assign(await createBillingCheckout(accessToken, plan, interval));
    } catch (err) {
      setError(err instanceof Error ? err.message : "The checkout could not be opened.");
      setBusy(null);
    }
  };

  return (
    <Notice tone="success" title={`${planName(plan)}, free until ${longDateUtc(until)}`}>
      <div className="space-y-3">
        <p>
          webhooks.cc gave this account {planName(plan)} until the end of that day (UTC), with
          nothing to pay. After that it moves to the free plan. To keep {planName(plan)}, subscribe
          at any time: the subscription starts at once and replaces the complimentary plan.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={busy !== null} onClick={() => void subscribe("month")}>
            {busy === "month" ? "Redirecting..." : `Subscribe to ${planName(plan)}`}
          </Button>
          {planEntitlements(plan).annualBilling && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={() => void subscribe("year")}
            >
              {busy === "year" ? "Redirecting..." : "Pay yearly"}
            </Button>
          )}
        </div>
        {error && (
          <p role="alert" className="text-destructive-ink">
            {error}
          </p>
        )}
      </div>
    </Notice>
  );
}
