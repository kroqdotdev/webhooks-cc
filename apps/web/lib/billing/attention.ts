import { auditSystemEvent } from "@/lib/audit";

/**
 * Billing cases the code leaves for a person, kept in the audit log beside
 * their StatOSS report (migration 00118): a StatOSS event can be dropped or
 * missed, and the operations center's billing exceptions page
 * (lib/ops/billing-exceptions.ts) lists these until staff mark them
 * handled. Ids, counts and our own codes only, never a customer's details
 * or a raw Polar error.
 */
export type BillingAttentionKind =
  /** An approved billing change failed after Polar was asked: it may or may not have been made. */
  | "change_outcome_unknown"
  /** A live plan subscription recorded for a refund was skipped when a plan was adopted. */
  | "refund_recorded_not_adopted"
  /** Other live plan subscriptions remained after one was adopted. */
  | "multiple_live_plans"
  /** A plan adoption's write could not be read back: it may have been adopted unrecorded. */
  | "adoption_unconfirmed"
  /** An add-on subscription's event names another account than its stored one. */
  | "addon_account_mismatch"
  /** Paid monthly blocks that cannot renew were kept as one-time blocks. */
  | "blocks_kept_one_time"
  /** A paid add-on order arrived without units, so nothing was granted. */
  | "order_without_units"
  /** A monthly top-up was paid after the count it was made for moved. */
  | "topup_count_mismatch"
  /** An order that raised a renewing add-on was refunded; the renewal count did not go back. */
  | "refunded_monthly_increase"
  /** Paid extra domains ended with a plan revoked mid-period. */
  | "extra_domains_ended"
  /** A team subscription is on a product this deployment does not know as a team plan. */
  | "team_product_not_a_plan"
  /**
   * Polar refused an overage report for good, so the range was set aside
   * unbilled. Recorded by set_aside_overage_report() in the transaction
   * that sets the range aside (migration 00118), never through this file.
   */
  | "overage_refused";

export const BILLING_ATTENTION_KINDS: readonly BillingAttentionKind[] = [
  "change_outcome_unknown",
  "refund_recorded_not_adopted",
  "multiple_live_plans",
  "adoption_unconfirmed",
  "addon_account_mismatch",
  "blocks_kept_one_time",
  "order_without_units",
  "topup_count_mismatch",
  "refunded_monthly_increase",
  "extra_domains_ended",
  "team_product_not_a_plan",
  "overage_refused",
];

export interface BillingAttentionInput {
  kind: BillingAttentionKind;
  userId?: string | null;
  teamId?: string | null;
  /**
   * What the case is about, which also names the item on the exceptions
   * page: a subscription, order or approval id. Repeats of one kind for the
   * same target (a webhook redelivered) show as one item.
   */
  targetId?: string | null;
  /** Scalar facts: ids, counts, product ids. */
  details?: Record<string, string | number | boolean | null | undefined>;
}

/**
 * Records the case: the audit event, which a trigger turns into a billing
 * exception in the same transaction (migration 00118). Never throws
 * (auditSystemEvent does not); false when it was not stored, for a caller
 * that must not go on without the record.
 */
export async function recordBillingAttention(input: BillingAttentionInput): Promise<boolean> {
  const details: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input.details ?? {})) {
    if (value === undefined) continue;
    details[key] = typeof value === "string" ? value.slice(0, 200) : value;
  }
  return auditSystemEvent({
    action: "billing.attention_needed",
    outcome: "error",
    userId: input.userId ?? null,
    teamId: input.teamId ?? null,
    targetId: input.targetId ?? null,
    // The kind last, so a detail of the same name cannot replace it.
    metadata: { ...details, kind: input.kind },
  });
}

/** The case could not be stored: thrown so the webhook fails and Polar delivers it again. */
export class BillingAttentionNotRecorded extends Error {
  constructor(kind: BillingAttentionKind) {
    super(`The billing case ${kind} could not be recorded; the event is retried`);
    this.name = "BillingAttentionNotRecorded";
  }
}

/**
 * Records the case, and throws when it was not stored. For a webhook branch
 * that a redelivery reaches again and that has made no change it cannot
 * repeat: failing the event there makes Polar deliver it again, so the case
 * is written then instead of being lost (a repeat folds into its row).
 */
export async function requireBillingAttention(input: BillingAttentionInput): Promise<void> {
  if (!(await recordBillingAttention(input))) throw new BillingAttentionNotRecorded(input.kind);
}
