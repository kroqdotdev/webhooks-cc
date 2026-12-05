import {
  createPolarClient,
  getPolarCheckoutConfig,
  planForProduct,
  planProductId,
  polarAppUrl,
  type BillingInterval,
  type PaidPlan,
} from "@/lib/polar";
import { errors, type Polar } from "@polar-sh/sdk/2026-10";
import { planEntitlements } from "@/lib/entitlements";
import { recordRefund, refundTargetKey } from "@/lib/billing/refunds";
import {
  creditBalanceFromOrders,
  pastApprovedPeriod,
  prorateProductSwitch,
  type ProductSwitchPrice,
} from "@/lib/team-pricing";
import { supersedeCheckoutLinks } from "@/lib/billing/checkout-link-rows";
import { auditSystemEvent } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { recordBillingAttention, requireBillingAttention } from "@/lib/billing/attention";
import { returnOrigin } from "@/lib/site-server";
import { createAdminClient } from "./admin";
import {
  asNonEmptyString,
  asRecord,
  checkoutSession,
  duplicateVerdict,
  isLiveSubscriptionState,
  LIVE_SUBSCRIPTION_STATUSES,
  normalizeStoredSubscriptionStatus,
  parseEventTimestamp,
  revokeSubscriptionQuietly,
  subscriptionStartMs,
  CHECKOUT_LINK_METADATA_KEY,
  type LinkPurchase,
} from "./billing-shared";
import type { Database } from "./database";

const FREE_REQUEST_LIMIT = 50;

type UserRow = Database["public"]["Tables"]["users"]["Row"];
/** One status Polar's subscription list filters on. */
type SubscriptionListStatus = Exclude<
  NonNullable<NonNullable<Parameters<Polar["subscriptions"]["list"]>[0]>["status"]>,
  readonly unknown[]
>;

class BillingActionError extends Error {
  code: string;

  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "BillingActionError";
    this.code = code;
  }
}

export type BillingUser = Pick<
  UserRow,
  | "id"
  | "email"
  | "name"
  | "plan"
  | "polar_customer_id"
  | "polar_subscription_id"
  | "cancel_at_period_end"
  | "billing_interval"
  | "pending_plan"
>;

interface BillingPeriodResetRow {
  processed: number;
  downgraded: number;
  renewed: number;
}

export async function getBillingUser(userId: string): Promise<BillingUser> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("users")
    .select(
      "id, email, name, plan, polar_customer_id, polar_subscription_id, cancel_at_period_end, billing_interval, pending_plan"
    )
    .eq("id", userId)
    .maybeSingle<BillingUser>();

  if (error) {
    throw error;
  }

  if (!data) {
    throw new BillingActionError("user_not_found", "User not found");
  }

  return data;
}

async function updateUserById(
  userId: string,
  patch: Database["public"]["Tables"]["users"]["Update"]
): Promise<void> {
  const admin = createAdminClient();
  const { error } = await admin.from("users").update(patch).eq("id", userId);

  if (error) {
    throw error;
  }
}

/**
 * Applies a terminal-transition patch only while the user still holds the
 * subscription the event is about. With several subscriptions per customer
 * (the request add-ons), and after a resubscribe, an event for another
 * subscription must not touch the plan. Events without an id keep the old
 * behaviour.
 */
async function updateUserForSubscription(
  userId: string,
  subscriptionId: string | null,
  patch: Database["public"]["Tables"]["users"]["Update"]
): Promise<void> {
  const admin = createAdminClient();
  let query = admin.from("users").update(patch).eq("id", userId);
  if (subscriptionId) query = query.eq("polar_subscription_id", subscriptionId);
  const { error } = await query;

  if (error) {
    throw error;
  }
}

async function findUserIdByPolarCustomerId(customerId: string): Promise<string | null> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("users")
    .select("id")
    .eq("polar_customer_id", customerId)
    .maybeSingle<{ id: string }>();

  if (error) {
    throw error;
  }

  return data?.id ?? null;
}

export async function ensurePolarCustomerId(user: BillingUser): Promise<string> {
  if (user.polar_customer_id) {
    return user.polar_customer_id;
  }

  const polar = createPolarClient();
  const customer = await polar.customers.create({
    email: user.email,
    name: user.name ?? undefined,
    external_id: user.id,
    metadata: {
      userId: user.id,
    },
  });

  await updateUserById(user.id, {
    polar_customer_id: customer.id,
  });

  return customer.id;
}

function extractCustomerUserId(data: Record<string, unknown>): string | null {
  const customer = asRecord(data.customer);
  const metadata = customer ? asRecord(customer.metadata) : null;
  const metadataUserId = metadata ? asNonEmptyString(metadata.userId) : null;
  if (metadataUserId) {
    return metadataUserId;
  }

  return customer ? asNonEmptyString(customer.external_id) : null;
}

export async function resolveWebhookUserId(data: Record<string, unknown>): Promise<string | null> {
  const explicitUserId = extractCustomerUserId(data);
  if (explicitUserId) {
    return explicitUserId;
  }

  const customerId = asNonEmptyString(data.customer_id);
  if (!customerId) {
    return null;
  }

  return findUserIdByPolarCustomerId(customerId);
}

async function callUntypedRpc<T>(
  fn: string,
  params?: Record<string, unknown>
): Promise<{ data: T | null; error: { message: string } | null }> {
  const admin = createAdminClient();
  const rpc = admin.rpc.bind(admin) as unknown as (
    functionName: string,
    functionParams?: Record<string, unknown>
  ) => Promise<{ data: T | null; error: { message: string } | null }>;

  return rpc(fn, params);
}

/**
 * A checkout for a paid plan, for an account without one. An account that
 * already pays changes plan with changePlanForUser() instead, so it never
 * ends up with two plan subscriptions.
 */
export async function createCheckoutForUser(
  userId: string,
  plan: PaidPlan = "pro",
  interval: BillingInterval = "month"
): Promise<string> {
  const { user, productId } = await checkPlanPurchase(userId, plan, interval);
  const { appUrl } = getPolarCheckoutConfig();
  const checkout = await createPolarClient().checkouts.create({
    products: [productId],
    success_url: `${await returnOrigin(appUrl)}/account/plan?upgraded=${plan}`,
    customer_id: await ensurePolarCustomerId(user),
  });
  return checkout.url;
}

async function checkPlanPurchase(
  userId: string,
  plan: PaidPlan,
  interval: BillingInterval
): Promise<{ user: BillingUser; productId: string }> {
  const user = await getBillingUser(userId);
  if (user.plan !== "free" && user.polar_subscription_id) {
    throw new BillingActionError(
      user.plan === "pro" ? "already_pro" : "already_subscribed",
      "You already have a plan; change it instead"
    );
  }
  const productId = planProductId(plan, interval);
  if (!productId) {
    throw new BillingActionError("not_offered", "That plan is not available");
  }
  return { user, productId };
}

/**
 * A plan bought through a checkout link (lib/billing/checkout-links.ts): the
 * same rules as createCheckoutForUser(), a session that sells only that plan
 * and names the link in its metadata.
 */
export async function planPurchase(
  userId: string,
  plan: PaidPlan,
  interval: BillingInterval
): Promise<LinkPurchase> {
  const { user, productId } = await checkPlanPurchase(userId, plan, interval);
  return {
    expected: { product: productId },
    mint: async (link) =>
      checkoutSession(
        await createPolarClient().checkouts.create({
          products: [productId],
          success_url: link.successUrl,
          customer_id: await ensurePolarCustomerId(user),
          metadata: { [CHECKOUT_LINK_METADATA_KEY]: link.id },
        })
      ),
  };
}

const PLAN_RANK: Record<string, number> = { free: 0, pro: 1, business: 2 };

/**
 * Moves a paying account to another plan or interval. A monthly plan going
 * up a tier (Pro to Business) changes now: Polar charges the difference for
 * the rest of the period ("invoice"), and the webhook grants the new plan's
 * extra requests and pages in the same proportion, so a charge for part of
 * a period never buys a whole period's capacity. Everything else (another
 * interval, a lower tier) waits for the renewal ("next_period", shown as
 * pending_plan until then), and the page add-ons that only Business allows
 * are set to end with the period.
 */
export async function changePlanForUser(
  userId: string,
  plan: PaidPlan,
  interval: BillingInterval,
  /**
   * For a billing.change approval: the end of the period it was priced on.
   * A switch made now refuses within a minute of it or past it (the
   * period moved since the quote), since Polar would charge for another.
   */
  approved?: { periodEnd: string }
): Promise<{ applied: "now" | "renewal" }> {
  const user = await getBillingUser(userId);
  const { productId, applies } = planChangeFor(user, plan, interval);
  const now = applies === "now";

  // Checked right before the update; the guarded Polar call still awaits
  // the lease renewal after it, which the minute's margin covers.
  if (approved && now && pastApprovedPeriod(approved.periodEnd)) {
    throw new BillingActionError("quote_changed", "The billing period moved since this was priced");
  }
  try {
    await createPolarClient().subscriptions.update(user.polar_subscription_id!, {
      product_id: productId,
      proration_behavior: now ? "invoice" : "next_period",
    });
  } catch (error) {
    // 402: a declined card (PaymentFailed) or a charge the cardholder must
    // authenticate (PaymentActionRequired, its own code: Polar emails a link
    // to confirm it, so the change may still go through once they do).
    if (error instanceof errors.SubscriptionsUpdate402Error) {
      const action = error.error.error === "PaymentActionRequired";
      throw new BillingActionError(
        action ? "payment_action_required" : "payment_failed",
        action
          ? "Your bank needs you to approve this payment, so the plan was not changed yet. Approve it from the link in your Polar receipt email, or update the payment method under Invoices and payment method, and try again."
          : "Your payment method was declined, so the plan was not changed. Update the payment method under Invoices and payment method and try again."
      );
    }
    throw error;
  }
  if (!now) {
    // The webhook records it too; this shows it before that arrives.
    await updateUserById(user.id, { pending_plan: plan, pending_interval: interval });
    // Page add-ons need Business: leaving it, they end with the period.
    const { reconcileAddonsWithPlan } = await import("./capacity-billing");
    await reconcileAddonsWithPlan({ kind: "user", userId });
  }
  return { applied: applies };
}

/**
 * Whether the account may move to `plan` and `interval`, the product it
 * moves to, and when the move applies: a monthly plan going up a tier now,
 * everything else at the renewal. Shared by the change and its quote.
 */
export function planChangeFor(
  user: BillingUser,
  plan: PaidPlan,
  interval: BillingInterval
): { productId: string; applies: "now" | "renewal"; currentInterval: BillingInterval } {
  if (!user.polar_subscription_id || user.plan === "free") {
    throw new BillingActionError("no_subscription", "Choose a plan first");
  }
  if (user.cancel_at_period_end) {
    throw new BillingActionError(
      "plan_ending",
      "Your plan is set to end. Keep it first, then change it."
    );
  }
  const productId = planProductId(plan, interval);
  if (!productId) {
    throw new BillingActionError("not_offered", "That plan is not available");
  }
  const currentInterval: BillingInterval = user.billing_interval === "year" ? "year" : "month";
  if (plan === user.plan && interval === currentInterval) {
    throw new BillingActionError("unchanged", "That is your plan already");
  }
  const now =
    PLAN_RANK[plan] > PLAN_RANK[user.plan] && interval === "month" && currentInterval === "month";
  return { productId, applies: now ? "now" : "renewal", currentInterval };
}

/** A plan's fixed price on a Polar product, in cents. */
function fixedPriceFromProduct(product: unknown): number | null {
  const prices = asRecord(product)?.prices;
  if (!Array.isArray(prices)) return null;
  for (const price of prices) {
    const record = asRecord(price);
    if (!record || record.is_archived === true) continue;
    if (record.amount_type === "fixed" && typeof record.price_amount === "number") {
      return record.price_amount;
    }
  }
  return null;
}

/** A personal plan change priced as Polar bills it. All amounts are in cents. */
export interface PersonalPlanQuote extends ProductSwitchPrice {
  plan: PaidPlan;
  interval: BillingInterval;
  currentPlan: PaidPlan;
  currentInterval: BillingInterval;
  applies: "now" | "renewal";
}

/**
 * A personal plan change's inputs, read once from the account and Polar,
 * priced at any moment (`at`), with the subscription state behind it
 * (`basis`). A change at the renewal costs nothing now; Pro to Business
 * monthly is charged the difference for the rest of the period, after any
 * unused account credit, the arithmetic a team's plan change uses.
 */
export async function loadPlanQuoteForUser(
  userId: string,
  plan: PaidPlan,
  interval: BillingInterval
): Promise<{
  basis: Record<string, string | number | boolean | null>;
  /** What the subscription renews at before the change (Polar's amount). */
  currentAmountCents: number;
  /** What Polar bills in, lower case ("" when it names none): beside `basis`, which approvals compare. */
  currency: string;
  at(nowMs: number): PersonalPlanQuote;
}> {
  const user = await getBillingUser(userId);
  const { productId, applies, currentInterval } = planChangeFor(user, plan, interval);
  const polar = createPolarClient();
  const [subscription, product] = await Promise.all([
    polar.subscriptions.get(user.polar_subscription_id!),
    polar.products.get(productId),
  ]);
  const newAmount = fixedPriceFromProduct(product);
  if (newAmount === null) {
    throw new BillingActionError("not_offered", "Could not read the plan's price");
  }
  let creditBalanceCents = 0;
  if (applies === "now") {
    const orders: Array<{ totalAmount: number; appliedBalanceAmount: number }> = [];
    for await (const order of polar.orders.iterList({
      customer_id: subscription.customer_id,
      limit: 100,
    })) {
      orders.push({
        totalAmount: order.total_amount,
        appliedBalanceAmount: order.applied_balance_amount,
      });
    }
    creditBalanceCents = creditBalanceFromOrders(orders);
  }
  const currentPlan = user.plan as PaidPlan;
  return {
    currentAmountCents: subscription.amount,
    currency: currencyOf(subscription),
    basis: {
      subscriptionId: subscription.id,
      status: subscription.status,
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
      productId: subscription.product_id,
      pendingPlan: user.pending_plan,
      pendingProduct: subscription.pending_update?.product_id ?? null,
      // The period a switch made now is charged for (changePlanForUser).
      periodEnd: new Date(Date.parse(subscription.current_period_end)).toISOString(),
    },
    at: (nowMs) => ({
      plan,
      interval,
      currentPlan,
      currentInterval,
      applies,
      ...prorateProductSwitch({
        interval,
        currentInterval,
        currentAmountCents: subscription.amount,
        newAmountCents: newAmount,
        applies,
        periodStartMs: Date.parse(subscription.current_period_start),
        periodEndMs: Date.parse(subscription.current_period_end),
        creditBalanceCents,
        nowMs,
      }),
    }),
  };
}

/**
 * Drops a plan change waiting for the renewal, so the plan renews as it
 * is, and page add-ons a move away from Business set to end come back.
 */
export async function keepCurrentPlanForUser(userId: string): Promise<void> {
  const user = await getBillingUser(userId);
  if (!user.polar_subscription_id || user.plan === "free") {
    throw new BillingActionError("no_subscription", "Choose a plan first");
  }
  if (!user.pending_plan) {
    throw new BillingActionError("unchanged", "No plan change is waiting");
  }
  await createPolarClient().subscriptions.update(user.polar_subscription_id, {
    pending_update: null,
  });
  await updateUserById(user.id, { pending_plan: null, pending_interval: null });
  const { reconcileAddonsWithPlan } = await import("./capacity-billing");
  await reconcileAddonsWithPlan({ kind: "user", userId });
}

export async function cancelSubscriptionForUser(userId: string): Promise<void> {
  const user = await getBillingUser(userId);
  if (!user.polar_subscription_id) {
    throw new BillingActionError("no_subscription", "No active subscription");
  }

  const polar = createPolarClient();
  await polar.subscriptions.update(user.polar_subscription_id, { cancel_at_period_end: true });

  await updateUserById(user.id, {
    cancel_at_period_end: true,
  });
}

export async function resubscribeForUser(userId: string): Promise<void> {
  const user = await getBillingUser(userId);
  if (!user.polar_subscription_id) {
    throw new BillingActionError("no_subscription", "No subscription to reactivate");
  }
  if (!user.cancel_at_period_end) {
    throw new BillingActionError("not_scheduled", "Subscription is not scheduled for cancellation");
  }

  const polar = createPolarClient();
  await polar.subscriptions.update(user.polar_subscription_id, { cancel_at_period_end: false });

  await updateUserById(user.id, {
    cancel_at_period_end: false,
  });
}

/** The subscription as Polar has it now; the event's own copy for one without an id. */
async function currentSubscription(
  event: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const id = asNonEmptyString(event.id);
  if (!id) return event;
  const current = await createPolarClient().subscriptions.get(id);
  return (asRecord(current) ?? event) as Record<string, unknown>;
}

/** The product a Polar subscription record sells. */
function subscriptionProductId(subscription: Record<string, unknown>): string | null {
  return (
    asNonEmptyString(subscription.product_id) ??
    asNonEmptyString(asRecord(subscription.product)?.id)
  );
}

/**
 * The personal plan subscriptions Polar has live on a customer (a plan
 * product, that customer's, not ended), newest start first, leaving out
 * `exceptId`. Polar's errors propagate.
 */
export async function livePlanSubscriptions(
  customerId: string,
  exceptId: string | null = null
): Promise<Record<string, unknown>[]> {
  const products = [
    process.env.POLAR_PRO_PRODUCT_ID,
    process.env.POLAR_BUSINESS_PRODUCT_ID,
    process.env.POLAR_BUSINESS_ANNUAL_PRODUCT_ID,
  ].filter((id): id is string => Boolean(id));
  if (products.length === 0) return [];
  const page = await createPolarClient().subscriptions.list({
    customer_id: customerId,
    product_id: products,
    // Every live status, past_due included: Polar's `active` filter means
    // active or trialing only, and a plan whose card is being retried is
    // still the account's.
    status: [...LIVE_SUBSCRIPTION_STATUSES] as SubscriptionListStatus[],
    limit: 100,
  });
  return (page.items as unknown[])
    .map((item) => asRecord(item))
    .filter(
      (subscription): subscription is Record<string, unknown> =>
        subscription !== null &&
        asNonEmptyString(subscription.id) !== null &&
        subscription.id !== exceptId &&
        asNonEmptyString(subscription.customer_id) === customerId &&
        planForProduct(subscriptionProductId(subscription)) !== null &&
        isLiveSubscriptionState(subscription)
    )
    .sort((a, b) => (subscriptionStartMs(b) ?? 0) - (subscriptionStartMs(a) ?? 0));
}

/**
 * Which of these subscriptions already have a refund recorded (polar_refunds)
 * that a person has not dismissed: a dismissed one was judged to be kept.
 */
async function subscriptionsWithRefunds(ids: string[]): Promise<Set<string>> {
  const { data, error } = await createAdminClient()
    .from("polar_refunds")
    .select("target")
    .in(
      "target",
      ids.map((id) => refundTargetKey({ subscription: id }))
    )
    .neq("status", "dismissed");
  if (error) throw error;
  const prefix = refundTargetKey({ subscription: "" });
  return new Set(
    ((data ?? []) as Array<{ target: string }>).map((row) => row.target.slice(prefix.length))
  );
}

/**
 * After the plan an account held was revoked: a plan subscription Polar
 * still has live on its customer (one the duplicate guard left for a
 * person, say) becomes the account's, the newest when there are several.
 * The webhook route reconciles add-ons with the stored plan right after
 * this handler returns, so without it a paid plan's add-ons would end. A
 * failed read of Polar throws: the row is already free, as it was before
 * this existed, the route skips the reconcile on an error so add-ons are
 * not ended, and Polar's redelivery tries again (the clear is a no-op by
 * then).
 */
async function adoptLivePlanSubscription(
  userId: string,
  customerId: string,
  endedId: string | null
): Promise<void> {
  const { data: row, error } = await createAdminClient()
    .from("users")
    .select("polar_subscription_id")
    .eq("id", userId)
    .maybeSingle<{ polar_subscription_id: string | null }>();
  if (error) throw error;
  // Gone, or still holding another subscription (the event was not its own).
  if (!row || row.polar_subscription_id) return;

  const live = await livePlanSubscriptions(customerId, endedId);
  if (live.length === 0) return;
  // One already recorded for a refund (a second plan whose revoke failed,
  // say) is on its way out and is never adopted: a person settles it. One
  // whose refund a person dismissed was kept on purpose, and is adopted.
  const refunded = await subscriptionsWithRefunds(
    live.map((subscription) => String(subscription.id))
  );
  if (refunded.size > 0) {
    reportError(
      "[billing] a live plan subscription recorded for a refund was not adopted",
      undefined,
      { userId, endedSubscriptionId: endedId, subscriptionIds: [...refunded] }
    );
    // Before the adoption below: the event fails until each case is stored,
    // and a redelivery finds the row still free and comes back here.
    for (const subscriptionId of refunded) {
      await requireBillingAttention({
        kind: "refund_recorded_not_adopted",
        userId,
        targetId: subscriptionId,
        details: { endedSubscriptionId: endedId },
      });
    }
  }
  const [newest, ...others] = live.filter((subscription) => !refunded.has(String(subscription.id)));
  if (!newest) return;
  let applied = false;
  for (let attempt = 0; attempt < 3 && !applied; attempt++) {
    applied = await applyPlanSubscription(userId, newest);
  }
  if (!applied) {
    throw new Error("The account kept changing while a live plan was adopted; retry it");
  }
  // True also when the write was refused (a refund recorded for it since
  // the check above, which the guard in applyPlanSubscription() reports
  // itself, or another subscription written meanwhile): adopted only when
  // the row now holds it.
  const { data: after, error: afterError } = await createAdminClient()
    .from("users")
    .select("polar_subscription_id")
    .eq("id", userId)
    .maybeSingle<{ polar_subscription_id: string | null }>();
  if (afterError) {
    // The write is done (or refused and reported by the guard); only this
    // read failed. Throwing would bring a redelivery that finds the row
    // already set and returns before auditing, so say so here instead.
    reportError(
      "[billing] could not confirm a plan adoption after the held subscription was revoked",
      afterError,
      {
        userId,
        endedSubscriptionId: endedId,
        candidateSubscriptionId: newest.id,
        // The other live plans are reported here, since the report below is
        // never reached on this path.
        otherSubscriptionIds: others.map((s) => s.id),
      }
    );
    await recordBillingAttention({
      kind: "adoption_unconfirmed",
      userId,
      targetId: String(newest.id),
      details: {
        endedSubscriptionId: endedId,
        otherSubscriptionIds: others.map((s) => String(s.id)).join(",") || undefined,
      },
    });
    return;
  }
  if (after?.polar_subscription_id !== String(newest.id)) {
    console.info(
      "[billing] a live plan subscription was not adopted after the held one was revoked",
      {
        userId,
        endedSubscriptionId: endedId,
        candidateSubscriptionId: newest.id,
        heldSubscriptionId: after?.polar_subscription_id ?? null,
      }
    );
    return;
  }
  console.info("[billing] adopted a live plan subscription after the held one was revoked", {
    userId,
    endedSubscriptionId: endedId,
    adoptedSubscriptionId: newest.id,
  });
  await auditSystemEvent({
    action: "billing.plan_adopted",
    outcome: "ok",
    userId,
    targetId: String(newest.id),
    metadata: { ended_subscription_id: endedId },
  });
  if (others.length > 0) {
    reportError(
      "[billing] an account still has more than one live plan subscription after one was revoked",
      undefined,
      {
        userId,
        adoptedSubscriptionId: newest.id,
        otherSubscriptionIds: others.map((subscription) => subscription.id),
      }
    );
    await recordBillingAttention({
      kind: "multiple_live_plans",
      userId,
      targetId: String(newest.id),
      details: { otherSubscriptionIds: others.map((s) => String(s.id)).join(",") },
    });
  }
}

/** Whether the audit log already holds this report for the subscription. */
async function duplicatePlanReported(
  userId: string,
  subscriptionId: string | null,
  reason: string
): Promise<boolean> {
  if (!subscriptionId) return false;
  // By account first, which audit_events_target_user indexes.
  const { data, error } = await createAdminClient()
    .from("audit_events")
    .select("id")
    .eq("target_user_id", userId)
    .eq("action", "billing.duplicate_plan_reported")
    .eq("target_id", subscriptionId)
    .eq("metadata->>reason", reason)
    .limit(1);
  // Unknown: a second row is better than none.
  if (error) return false;
  return (data ?? []).length > 0;
}

/**
 * A link into Polar's customer portal for the account's own Polar customer:
 * invoices, receipts and the payment method. Plan and seat changes stay in
 * this app (the portal has them turned off); cancelling there arrives as the
 * usual subscription webhooks. The link signs whoever holds it in as that
 * customer for an hour, so it goes only to the signed-in account itself,
 * and leads back to the plan page on the site the request came from.
 */
export async function createCustomerPortalForUser(userId: string): Promise<string> {
  const user = await getBillingUser(userId);
  if (!user.polar_customer_id) {
    throw new BillingActionError("no_customer", "This account has no invoices yet");
  }
  const session = await createPolarClient().customerSessions.create({
    customer_id: user.polar_customer_id,
    return_url: `${await returnOrigin(polarAppUrl())}/account/plan`,
  });
  return session.customer_portal_url;
}

/** The currency Polar bills a subscription in, lower case ("" when it names none). */
export function currencyOf(subscription: unknown): string {
  const currency = (subscription as { currency?: unknown } | null)?.currency;
  return typeof currency === "string" ? currency.toLowerCase() : "";
}

/**
 * One month after an ISO time, in UTC, kept on the last day of a shorter
 * month as Postgres does (Jan 31 gives Feb 28, not Mar 3).
 */
export function addMonthUtc(iso: string): string {
  return addMonthsUtc(iso, 1);
}

/**
 * `months` (any whole number, negative too) after an ISO time, in UTC, as
 * Postgres adds `interval '1 month' * months` to a UTC timestamp: counted
 * from `iso` in one step, so Jan 31 plus 2 months is Mar 31.
 */
export function addMonthsUtc(iso: string, months: number): string {
  const from = new Date(iso);
  const next = new Date(from);
  next.setUTCDate(1);
  next.setUTCMonth(from.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(from.getUTCDate(), lastDay));
  return next.toISOString();
}

/**
 * The shortest quota window an annual plan has. A window that would be
 * shorter (what is left before the next anchored boundary when a window
 * ended off it, as windows counted before migration 00084 could) joins the
 * next one instead of starting a fresh allowance for a few days.
 */
export const MIN_ANNUAL_WINDOW_MS = 7 * 86_400_000;

/**
 * An annual plan's monthly quota window, as annual_quota_window() in SQL
 * (migration 00084) computes it: its boundaries are whole months from
 * `anchor` (the end of Polar's year), each counted from the anchor itself,
 * so the windows keep the year's day (the 31st where a month has one) and
 * the last one ends exactly when Polar renews. The window is the one holding
 * the later of `from` (where the previous window ended, or the year's start)
 * and `at`, starting no earlier than `from`.
 */
export function annualQuotaWindow(
  anchor: string,
  from: string,
  at: string = from
): { start: string; end: string } {
  const anchorDate = new Date(anchor);
  const fromMs = Date.parse(from);
  const atMs = Math.max(fromMs, Date.parse(at));
  const target = new Date(atMs);
  let n =
    (target.getUTCFullYear() - anchorDate.getUTCFullYear()) * 12 +
    (target.getUTCMonth() - anchorDate.getUTCMonth());
  if (Date.parse(addMonthsUtc(anchor, n)) > atMs) n -= 1;
  const startMs = Math.max(Date.parse(addMonthsUtc(anchor, n)), fromMs);
  let end = addMonthsUtc(anchor, n + 1);
  if (Date.parse(end) - startMs < MIN_ANNUAL_WINDOW_MS) end = addMonthsUtc(anchor, n + 2);
  return { start: new Date(startMs).toISOString(), end };
}

/** The share of the period [start, end) still to come at `now`, 0 to 1. */
export function remainingShare(start: string, end: string, now: number): number {
  const from = Date.parse(start);
  const to = Date.parse(end);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return 0;
  return Math.min(1, Math.max(0, (to - now) / (to - from)));
}

/**
 * Writes a plan subscription's state to its account, compare-and-swapped on
 * the row it read. False when another write got there first (the caller
 * reads again and retries); true when written or when there is nothing to
 * write.
 */
async function applyPlanSubscription(
  userId: string,
  data: Record<string, unknown>
): Promise<boolean> {
  const admin = createAdminClient();
  const { data: stored, error: storedError } = await admin
    .from("users")
    .select(
      "polar_subscription_id, subscription_status, plan, period_start, period_end, billing_interval, billing_period_end, prorated_window"
    )
    .eq("id", userId)
    .maybeSingle<{
      polar_subscription_id: string | null;
      subscription_status: "active" | "canceled" | "past_due" | null;
      plan: string;
      period_start: string | null;
      period_end: string | null;
      billing_interval: "month" | "year" | null;
      billing_period_end: string | null;
      prorated_window: string | null;
    }>();

  if (storedError) throw storedError;
  if (!stored) {
    // No account: its checkout completed after the account was deleted.
    // Deletion revokes the account's own subscription first, so a late event
    // for that one reads as ended here (data is Polar's current state) and
    // changes nothing. A live one would charge every month for nobody: it
    // ends, and what it charged goes back (lib/billing/refunds.ts).
    const orphanId = asNonEmptyString(data.id);
    // Read again before acting: the copy the event was applied from may
    // predate the deletion's own revoke.
    const now =
      orphanId && isLiveSubscriptionState(data)
        ? asRecord(await createPolarClient().subscriptions.get(orphanId))
        : null;
    if (orphanId && isLiveSubscriptionState(now)) {
      // Recorded first: once revoked, a redelivery reads it as ended and
      // would never record it.
      await recordRefund({
        target: { subscription: orphanId },
        reason: "deleted_account",
        userId,
      });
      await revokeSubscriptionQuietly(orphanId);
    }
    return true;
  }

  const currentPeriodStart = parseEventTimestamp(data.current_period_start);
  const currentPeriodEnd = parseEventTimestamp(data.current_period_end);
  const customerId = asNonEmptyString(data.customer_id);
  const subscriptionId = asNonEmptyString(data.id);

  // Same renewal semantics as applyTeamSubscriptionState in team-billing.ts.
  // A new subscription id starts a fresh quota. A same-subscription event
  // whose period start moved forward is a renewal and must clear usage HERE:
  // this same write pushes period_end into the future, which blinds the
  // per-minute cron fallback reset (it only touches rows with
  // period_end <= now()). A period start older than the stored one is a
  // stale out-of-order delivery whose bounds must not roll the period back.
  const isNewSubscription =
    subscriptionId !== null && subscriptionId !== stored.polar_subscription_id;

  if (isNewSubscription) {
    // An ended subscription that is not the account's (an old one's late
    // event) changes nothing.
    if (!LIVE_SUBSCRIPTION_STATUSES.has(String(data.status))) return true;
    // A second live plan subscription beside the one the account holds.
    // Twin checkouts (two tabs, a checkout link and the dashboard) started
    // within two hours of each other, either way: the account keeps the one
    // it has, and the new one ends before it charges again. What it charged
    // goes back. One that started further apart, or without a start time,
    // is reported for a person and changes nothing: one well before may be
    // the plan used all along (its id lost from the row while Polar kept it
    // live, then bought again), one well after a replacement made by hand
    // in Polar, and a revoke cannot be undone (duplicateVerdict()).
    // As for a team's (settleForeignTeamSubscription()), only a plan
    // product, on the account's own Polar customer and not yet ended, is
    // ever ended; anything else beside a live held plan is reported and
    // leaves the row alone.
    const held = stored.polar_subscription_id
      ? asRecord(await createPolarClient().subscriptions.get(stored.polar_subscription_id))
      : null;
    if (stored.polar_subscription_id && held !== null && isLiveSubscriptionState(held)) {
      const reason =
        planForProduct(subscriptionProductId(data)) === null
          ? "not_a_plan"
          : customerId === null || customerId !== asNonEmptyString(held.customer_id)
            ? "other_customer"
            : asNonEmptyString(data.ended_at) !== null
              ? "ended"
              : duplicateVerdict(data, held) === "report"
                ? "not_a_twin"
                : null;
      if (reason !== null) {
        const details = {
          userId,
          storedSubscriptionId: stored.polar_subscription_id,
          eventSubscriptionId: subscriptionId,
          reason,
        };
        reportError(
          "[billing] an account has a second live plan subscription that was left for a person",
          undefined,
          details
        );
        // Kept in the audit log too, so the report outlives a dropped
        // StatOSS event, once per subscription and reason: every event for
        // it (each renewal, a redelivery) comes back here. Ids and our own
        // code only.
        if (!(await duplicatePlanReported(userId, subscriptionId, reason))) {
          await auditSystemEvent({
            action: "billing.duplicate_plan_reported",
            outcome: "refused",
            userId,
            targetId: subscriptionId,
            metadata: { stored_subscription_id: stored.polar_subscription_id, reason },
          });
        }
        return true;
      }
      // Recorded first: once revoked, a redelivery reads it as ended and
      // would never record it.
      await recordRefund({
        target: { subscription: subscriptionId },
        reason: "duplicate_plan",
        userId,
      });
      // A checkout link whose session made it reads superseded, not paid.
      // Before the revoke too: a redelivery after it reads the subscription
      // as ended and never comes back here, so a failed supersede would
      // leave the link to be marked paid.
      await supersedeCheckoutLinks(
        asNonEmptyString(data.checkout_id),
        data.metadata,
        asNonEmptyString(data.customer_id)
      );
      await revokeSubscriptionQuietly(subscriptionId);
      return true;
    }
    // With no live plan held, one already recorded for a refund (a second
    // plan whose revoke failed, which adoption skipped) is on its way out
    // and never becomes the account's on a later event of its own (a
    // renewal, the redelivery of the event whose revoke failed): a person
    // settles it, as adoptLivePlanSubscription() leaves it. One whose
    // refund a person dismissed was kept on purpose, and is applied: to
    // keep such a subscription, a person dismisses the held refund and then
    // redelivers its subscription.created or subscription.updated event
    // from Polar's dashboard (or changes anything on the subscription in
    // Polar, which sends subscription.updated); every event re-reads
    // Polar's current state, so that applies it while the account holds no
    // other live plan (beside one, it goes to the duplicate guard). Only
    // those two events apply a subscription of their own here (adoption
    // reaches it too, and skips refunded ones first). To end it instead, a
    // person revokes it in Polar and approves the held refund.
    if (subscriptionId !== null && (await subscriptionsWithRefunds([subscriptionId])).size > 0) {
      const reason = "refund_recorded";
      reportError(
        "[billing] a live plan subscription recorded for a refund was not applied; to end it, revoke it in Polar and approve the held refund; to keep it, dismiss the held refund, then redeliver its subscription.created or subscription.updated event from Polar's dashboard (or change anything on the subscription in Polar, which sends subscription.updated), while the account holds no other live plan",
        undefined,
        {
          userId,
          storedSubscriptionId: stored.polar_subscription_id,
          eventSubscriptionId: subscriptionId,
          reason,
        }
      );
      // In the audit log too, once per subscription and reason, so the case
      // outlives a dropped StatOSS event. Ids and our own code only.
      if (!(await duplicatePlanReported(userId, subscriptionId, reason))) {
        await auditSystemEvent({
          action: "billing.duplicate_plan_reported",
          outcome: "refused",
          userId,
          targetId: subscriptionId,
          metadata: { stored_subscription_id: stored.polar_subscription_id, reason },
        });
      }
      return true;
    }
  }

  const incomingPeriodStartMs = currentPeriodStart ? Date.parse(currentPeriodStart) : null;
  const storedPeriodStartMs = stored.period_start ? Date.parse(stored.period_start) : null;

  const isRenewal =
    !isNewSubscription &&
    incomingPeriodStartMs !== null &&
    storedPeriodStartMs !== null &&
    incomingPeriodStartMs > storedPeriodStartMs;

  const isStalePeriod =
    !isNewSubscription &&
    incomingPeriodStartMs !== null &&
    storedPeriodStartMs !== null &&
    incomingPeriodStartMs < storedPeriodStartMs;

  // The plan and interval come from the product; a product that is none
  // of today's plans is the original Pro.
  const sold = planForProduct(subscriptionProductId(data)) ?? {
    plan: "pro" as const,
    interval: "month" as const,
  };
  const annual = sold.interval === "year";

  // An annual plan's quota renews monthly (process_billing_period_resets)
  // while Polar's period runs for the year: its period moves only when
  // Polar's year starts (a new subscription, a yearly renewal, or a
  // switch to annual that restarted the billing period).
  const incomingBillingEndMs = currentPeriodEnd ? Date.parse(currentPeriodEnd) : null;
  const storedBillingEndMs = stored.billing_period_end
    ? Date.parse(stored.billing_period_end)
    : null;
  const newYear =
    annual &&
    (isNewSubscription ||
      stored.billing_interval !== "year" ||
      (incomingBillingEndMs !== null &&
        (storedBillingEndMs === null || incomingBillingEndMs > storedBillingEndMs)));
  // The year's first window, on the boundaries the monthly reset counts.
  const firstMonthEnd =
    currentPeriodStart !== null
      ? annualQuotaWindow(
          currentPeriodEnd ?? addMonthsUtc(currentPeriodStart, 12),
          currentPeriodStart
        ).end
      : null;
  // A year that starts after the cron fallback already moved the quota
  // period there keeps the usage counted since. So does a yearly renewal
  // whose window the cron opened just before (a window that ended off the
  // anchored boundaries, joined with the rest of the year); a move to
  // annual always starts a fresh allowance.
  const resetsUsage = annual
    ? isNewSubscription ||
      (newYear &&
        (storedPeriodStartMs === null ||
          incomingPeriodStartMs === null ||
          storedPeriodStartMs <
            incomingPeriodStartMs -
              (stored.billing_interval === "year" ? MIN_ANNUAL_WINDOW_MS : 0)))
    : isNewSubscription || isRenewal;
  const period = annual
    ? // A renewal applied after the monthly cron already moved the period on
      // (more than a month late) keeps the newer period.
      // A window the cron opened just before keeps its start, which the
      // parsed pages count from too.
      newYear && currentPeriodStart && !isStalePeriod
      ? { period_start: resetsUsage ? currentPeriodStart : undefined, period_end: firstMonthEnd }
      : {}
    : {
        period_start: isStalePeriod ? undefined : currentPeriodStart,
        period_end: isStalePeriod ? undefined : currentPeriodEnd,
      };

  // The allowance. A tier up within the period (changePlanForUser's
  // "invoice" change) adds the new plan's extra requests and pages in
  // proportion to what is left of the period, as Polar charged; the
  // window's own requests come back when the period moves on (trigger
  // users_end_plan_proration). Later events in the same window keep it.
  const entitlement = planEntitlements(sold.plan);
  const sameWindow = !resetsUsage && !isStalePeriod;
  let allowance: Database["public"]["Tables"]["users"]["Update"] = {
    request_limit: entitlement.requestLimit,
    prorated_pages: null,
    prorated_window: null,
  };
  if (
    sameWindow &&
    (PLAN_RANK[sold.plan] ?? 0) > (PLAN_RANK[stored.plan] ?? 0) &&
    stored.plan !== "free" &&
    stored.period_start &&
    stored.period_end
  ) {
    const before = planEntitlements(stored.plan);
    // Polar charged for the rest of its own period from the change. Its
    // modified_at does not move with a product change, so the time the
    // event is applied stands in: a retry grants a little less, never more.
    const left = remainingShare(
      currentPeriodStart ?? stored.period_start,
      currentPeriodEnd ?? stored.period_end,
      Date.now()
    );
    allowance = {
      request_limit:
        before.requestLimit + Math.round((entitlement.requestLimit - before.requestLimit) * left),
      prorated_pages:
        before.parsedPages + Math.round((entitlement.parsedPages - before.parsedPages) * left),
      prorated_window: stored.period_start,
    };
  } else if (
    sameWindow &&
    sold.plan === stored.plan &&
    stored.prorated_window !== null &&
    stored.prorated_window === stored.period_start
  ) {
    allowance = {};
  }
  const pending = planForProduct(asNonEmptyString(asRecord(data.pending_update)?.product_id));

  const patch: Database["public"]["Tables"]["users"]["Update"] = {
    polar_customer_id: customerId ?? undefined,
    polar_subscription_id: subscriptionId ?? undefined,
    // An unrecognized status value keeps the stored status instead of
    // nulling it, mirroring the team handler.
    subscription_status:
      normalizeStoredSubscriptionStatus(data.status) ?? stored.subscription_status ?? "active",
    plan: sold.plan,
    ...allowance,
    pending_plan: pending?.plan ?? null,
    pending_interval: pending?.interval ?? null,
    billing_interval: sold.interval,
    billing_period_end: isStalePeriod && !annual ? undefined : currentPeriodEnd,
    ...period,
    cancel_at_period_end:
      typeof data.cancel_at_period_end === "boolean" ? data.cancel_at_period_end : false,
  };

  // Every write is compare-and-swapped on the state that was read. This
  // keeps two failure modes out: overlapping deliveries of the same
  // renewal both zeroing requests_used (erasing usage captured between the
  // writes), and an updated/active event read before a concurrent revoke
  // resurrecting the revoked subscription's state after it. The loser's
  // write matches no rows and throws, so Polar delivers the event again
  // and it is applied to the state that won.
  // A new subscription also starts the quota email afresh: a paid account
  // gets it once per period, judged by period_start, and a free-period
  // email sent between the payment and this webhook would otherwise count
  // against the first paid period (claim_quota_exhausted_users, 00077).
  let guarded = admin
    .from("users")
    .update(
      resetsUsage
        ? {
            ...patch,
            requests_used: 0,
            ...(isNewSubscription ? { quota_email_sent_at: null } : {}),
          }
        : patch
    )
    .eq("id", userId);
  guarded =
    stored.polar_subscription_id === null
      ? guarded.is("polar_subscription_id", null)
      : guarded.eq("polar_subscription_id", stored.polar_subscription_id);
  guarded =
    stored.period_start === null
      ? guarded.is("period_start", null)
      : guarded.eq("period_start", stored.period_start);

  const { data: written, error: guardedError } = await guarded.select("id");
  if (guardedError) throw guardedError;
  return written !== null && written.length > 0;
}

export async function applyPolarWebhookEvent(eventType: string, payload: unknown): Promise<void> {
  const event = asRecord(payload);
  if (!event) {
    return;
  }
  const data = event;

  switch (eventType) {
    case "customer.created":
    case "customer.updated":
    case "customer.deleted":
    case "customer.state_changed":
    case "order.paid":
    case "order.updated":
    case "order.refunded":
      return;

    case "subscription.created":
    case "subscription.updated": {
      // Polar's payloads cannot be ordered against each other (a late one
      // would put back a plan or interval already changed), so the
      // subscription's current state is applied, as for the add-ons.
      const data = await currentSubscription(event);
      const userId = await resolveWebhookUserId(data);
      if (!userId) {
        return;
      }

      // A lost compare-and-swap (two deliveries at once) reads again; only a
      // run of them goes back to Polar for a later delivery.
      for (let attempt = 0; attempt < 3; attempt++) {
        if (await applyPlanSubscription(userId, data)) return;
      }
      throw new Error("The account kept changing while a plan event was applied; retry it");
    }

    case "subscription.canceled":
    case "subscription.uncanceled": {
      // Polar can deliver a cancel and an uncancel out of order: the
      // subscription as it is now decides.
      const current = await currentSubscription(event);
      const customerId = asNonEmptyString(current.customer_id);
      if (!customerId) return;

      const userId = await findUserIdByPolarCustomerId(customerId);
      if (!userId) return;

      // Without the flag (an event that carries no state), the event says it.
      const ending =
        typeof current.cancel_at_period_end === "boolean"
          ? current.cancel_at_period_end || current.status === "canceled"
          : eventType === "subscription.canceled";
      await updateUserForSubscription(userId, asNonEmptyString(current.id), {
        cancel_at_period_end: ending,
        subscription_status: ending
          ? "canceled"
          : (normalizeStoredSubscriptionStatus(current.status) ?? "active"),
      });
      return;
    }

    case "subscription.revoked": {
      const customerId = asNonEmptyString(data.customer_id);
      if (!customerId) return;

      const userId = await findUserIdByPolarCustomerId(customerId);
      if (!userId) return;

      await updateUserForSubscription(userId, asNonEmptyString(data.id), {
        plan: "free",
        subscription_status: null,
        request_limit: FREE_REQUEST_LIMIT,
        requests_used: 0,
        cancel_at_period_end: false,
        period_start: null,
        period_end: null,
        billing_interval: null,
        billing_period_end: null,
        prorated_pages: null,
        prorated_window: null,
        pending_plan: null,
        pending_interval: null,
        polar_subscription_id: null,
        // Recurring blocks and overage need the plan; one-time blocks stay.
        block_requests: 0,
        overage_active: false,
      });
      // Before the route reconciles add-ons with the row.
      await adoptLivePlanSubscription(userId, customerId, asNonEmptyString(data.id));
      return;
    }

    case "subscription.active": {
      const customerId = asNonEmptyString(data.customer_id);
      if (!customerId) return;

      const userId = await findUserIdByPolarCustomerId(customerId);
      if (!userId) return;

      await updateUserForSubscription(userId, asNonEmptyString(data.id), {
        subscription_status: "active",
      });
      return;
    }

    default:
      return;
  }
}

export async function processBillingPeriodResets(): Promise<BillingPeriodResetRow> {
  const { data, error } = await callUntypedRpc<BillingPeriodResetRow[]>(
    "process_billing_period_resets"
  );

  if (error) {
    throw new Error(error.message);
  }

  return data?.[0] ?? { processed: 0, downgraded: 0, renewed: 0 };
}

export { BillingActionError };
