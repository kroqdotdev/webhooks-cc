import { captureBillingEvent } from "@/lib/analytics-billing";
import { settleAgentBudgetFromWebhook } from "@/lib/billing/agent-budget";
import { auditPolarEvent } from "@/lib/audit";
import { settleCheckoutLinkFromWebhook } from "@/lib/billing/checkout-links";
import { getPolarWebhookSecret, loggablePolarError, PolarConfigError } from "@/lib/polar";
import { applyPolarWebhookEvent, resolveWebhookUserId } from "@/lib/supabase/billing";
import { polarProductId } from "@/lib/supabase/billing-shared";
import {
  applyCapacityWebhookEvent,
  capacityProductKind,
  reconcileAddonsWithPlan,
  type CapacityAccount,
} from "@/lib/supabase/capacity-billing";
import { applyTeamPolarWebhookEvent, extractTeamIdFromWebhook } from "@/lib/supabase/team-billing";
import { webhooks } from "@polar-sh/sdk/2026-10";
import { reportError } from "@/lib/observability";

async function webhookAccount(
  teamId: string | null,
  data: Record<string, unknown>
): Promise<CapacityAccount | null> {
  if (teamId) return { kind: "team", teamId };
  const userId = await resolveWebhookUserId(data);
  return userId ? { kind: "user", userId } : null;
}

function toHeaderRecord(request: Request): Record<string, string> {
  return Object.fromEntries(
    Array.from(request.headers.entries(), ([key, value]) => [key.toLowerCase(), value])
  );
}

export async function POST(request: Request) {
  let body: string;
  try {
    body = await request.text();
  } catch {
    return Response.json({ error: "invalid_payload" }, { status: 400 });
  }

  try {
    const event = await webhooks.validateEvent(
      body,
      toHeaderRecord(request),
      getPolarWebhookSecret()
    );

    // Team-customer events carry their team id in the payload (customer metadata,
    // a `team:` external id, or seat metadata on bare customer_seat.* payloads).
    // Pass the raw event data through: reshaping it would strip seat routing keys.
    const data = event.data as unknown as Record<string, unknown>;
    const teamId = extractTeamIdFromWebhook(data);
    try {
      // Whether a checkout link may be settled from this event: not when an
      // add-on found no account to apply to, since the link would read paid
      // for something nobody got.
      let settleLink = true;
      // The add-on products (extra requests) have their own subscriptions and
      // orders on the same customer; the plan handlers would read their events
      // as the plan's.
      const capacityKind = capacityProductKind(polarProductId(data));
      if (capacityKind) {
        const account = await webhookAccount(teamId, data);
        if (account) {
          await applyCapacityWebhookEvent(event.type, account, capacityKind, data);
        } else {
          settleLink = false;
        }
        if (!account && !event.type.startsWith("checkout.")) {
          // Paid for, or charging, with no account to give it to. A
          // checkout's own events pay for nothing (its order or
          // subscription does), and a team's often name no team: normal.
          reportError("[capacity] add-on event for a customer with no account", undefined, {
            eventType: event.type,
            id: typeof data.id === "string" ? data.id : null,
          });
        }
      } else {
        if (teamId) {
          await applyTeamPolarWebhookEvent(event.type, teamId, data);
        } else {
          await applyPolarWebhookEvent(event.type, event.data);
        }
        // Agent budget spends on the plan or team subscription settle from
        // its state and its orders. A subscription event never throws here;
        // a paid order that could not be counted does, so Polar delivers it
        // again (the plan handlers do nothing for an order, and the count is
        // keyed by the order's id).
        await settleAgentBudgetFromWebhook(event.type, data);
        // Add-ons follow the plan: they end with it and need it to count.
        // Only after the plan handler has finished, which on a revoke
        // includes adopting another live plan subscription the customer
        // has; a handler that throws skips this, so add-ons are never ended
        // against a row the handler did not finish.
        if (event.type.startsWith("subscription.")) {
          const account = await webhookAccount(teamId, data);
          if (account) await reconcileAddonsWithPlan(account);
        }
      }
      // A checkout link (lib/billing/checkout-links.ts) whose session this
      // order or subscription came from is paid, unless the handlers above
      // just ended its subscription as a duplicate (superseded, which this
      // never overwrites). Idempotent, so a redelivery after a later failure
      // changes nothing.
      if (settleLink) await settleCheckoutLinkFromWebhook(event.type, data);
    } catch (applyError) {
      // Polar redelivers on a 5xx, so a failed apply shows up as an error row
      // followed by the retry's row.
      await auditPolarEvent({ eventType: event.type, teamId, data, outcome: "error" });
      throw applyError;
    }

    await auditPolarEvent({ eventType: event.type, teamId, data, outcome: "ok" });
    await captureBillingEvent({
      eventType: event.type,
      teamId,
      data,
      webhookId: request.headers.get("webhook-id"),
    });
    return Response.json({ received: true });
  } catch (error) {
    // Both subclass PolarWebhookError, so they are checked before it.
    if (error instanceof webhooks.PolarWebhookVerificationError) {
      return Response.json({ error: "invalid_signature" }, { status: 401 });
    }

    // Correctly signed, but a type this SDK version does not know. Acknowledge
    // it: Polar disables an endpoint after 10 consecutive failed deliveries.
    if (error instanceof webhooks.PolarWebhookUnknownTypeError) {
      console.warn("Ignoring Polar webhook of unknown type:", error.eventType);
      return Response.json({ received: true });
    }

    if (error instanceof webhooks.PolarWebhookError) {
      console.error("Polar webhook payload could not be parsed:", error.message);
      return Response.json({ error: "invalid_payload" }, { status: 400 });
    }

    if (error instanceof PolarConfigError) {
      reportError("Polar webhook misconfigured", error);
      return Response.json({ error: "Billing is not configured" }, { status: 500 });
    }

    reportError("Polar webhook processing failed", loggablePolarError(error));
    return Response.json({ error: "internal_error" }, { status: 500 });
  }
}
