import type { SupabaseClient } from "@supabase/supabase-js";
import type { BillingAttentionKind } from "@/lib/billing/attention";
import { describeStoredCheckout } from "@/lib/billing/checkout-links";
import { inChunks } from "@/lib/supabase/in-chunks";
import { LAPSE_AFTER_FAILED_CHECKS } from "@/lib/supabase/inbound-domains";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Json } from "@/lib/supabase/database";
import { polarDashboardUrls, polarOrganizationSlug } from "./polar-links";

/**
 * Billing exceptions: everything the billing code leaves for a person, in
 * one list for /ops/billing (migration 00118). Two sources:
 *
 * - Cases in billing_exceptions, which triggers write in the same
 *   transaction as what makes them: second plan subscriptions and adopted
 *   plans (their audit events), the `billing.attention_needed` events
 *   lib/billing/attention.ts writes beside a StatOSS report, approvals
 *   whose change may or may not have been made, and checkout links that
 *   bought something else or expired unsettled. Repeats fold into one row,
 *   so a burst of events never pushes an open case off the list, and a case
 *   outlives the row (approval, checkout link) it came from. The database
 *   also decides whether staff's note still covers a case
 *   (ops_billing_exception_cases()), and counts every open one.
 * - Rows the app keeps anyway, read live: agent budget spends with no known
 *   outcome, refunds Polar still has live (settled on the Refunds page) and
 *   failing or lapsed domains. A note covers these until the row changes
 *   into another case.
 *
 * Each item says what happened and what to do, in the words of the rules
 * in AGENTS.md, and staff mark it handled with a note
 * (ops_exceptions_handled), which empties the list.
 */

/** The newest open cases a page shows; the count covers them all. */
const OPEN_PAGE = 500;
/** The newest handled cases a page shows. */
const HANDLED_PAGE = 200;
/** A spend still running this long has lost its process (the owner's email job waits as long). */
const SPEND_RUNNING_MS = 15 * 60 * 1000;

export type ExceptionKind =
  | "duplicate_plan"
  | "plan_adopted"
  | BillingAttentionKind
  | "agent_spend_unsettled"
  | "refund_subscription_live"
  | "checkout_mismatch"
  | "checkout_unsettled"
  | "domain_lapsing"
  | "domain_lapsed";

export interface ExceptionAccount {
  kind: "user" | "team";
  id: string;
  label: string;
  /** The ops page that shows it: the account, or for a team its owner's. */
  href: string | null;
}

export interface ExceptionLink {
  label: string;
  href: string;
  external: boolean;
}

export interface BillingException {
  key: string;
  kind: ExceptionKind;
  title: string;
  /** What happened, one or two sentences. */
  what: string;
  /** What the person should do. */
  todo: string;
  /** When it last happened. */
  at: string;
  /** How many times it was recorded (a webhook redelivered, say). */
  occurrences: number;
  account: ExceptionAccount | null;
  facts: { label: string; value: string }[];
  links: ExceptionLink[];
  /** False when it is settled on another page (a held refund): no note here. */
  handleable: boolean;
  handled: { note: string; by: string; at: string } | null;
  /** The note from before the case happened again, which opened it again. */
  earlier: { note: string; by: string; at: string } | null;
}

// ---------------------------------------------------------------------------
// What each case means and what to do, from the rules in AGENTS.md.

const DUPLICATE_REASONS: Record<string, string> = {
  not_a_twin:
    "Polar has a second live plan subscription for this account that did not start within two hours of the one it holds, so it was neither ended nor refunded.",
  not_a_plan:
    "A live subscription on a product that is not a plan arrived beside the plan the account holds, so it was left alone.",
  other_customer:
    "A second live plan subscription is on another Polar customer than the one the account holds, so it was left alone.",
  ended:
    "A second plan subscription that Polar has set to end arrived beside the live one the account holds, so it was left alone.",
  refund_recorded:
    "A live plan subscription that is recorded for a refund was not applied to the account.",
  no_id: "A team plan event without a subscription id arrived, so nothing was applied.",
  stored_not_live:
    "A team plan subscription arrived beside one the team holds that Polar no longer has live, so it was left for a person.",
};

const DUPLICATE_TODO =
  "Compare the two subscriptions in Polar. One that started well before may be the plan used all along, one that started well after more likely a replacement made by hand in Polar. Revoke the one that should not charge in Polar; nothing here refunds it on its own.";

const REFUND_RECORDED_TODO =
  "To end it, revoke it in Polar and approve its held refund. To keep it, dismiss the held refund, then redeliver its subscription.created or subscription.updated event from Polar's dashboard (or change anything on the subscription in Polar) while the account holds no other live plan.";

const ATTENTION: Record<
  BillingAttentionKind | "checkout_mismatch" | "checkout_unsettled",
  { title: string; what: string; todo: string }
> = {
  change_outcome_unknown: {
    title: "A billing change may or may not have been made",
    what: "An approved billing change failed after Polar was asked to make it, so it may or may not have happened.",
    todo: "Open the subscription in Polar and compare it with the change. If it was made, nothing more is needed; if not, the owner can ask again. Never make it again without checking.",
  },
  refund_recorded_not_adopted: {
    title: "A refunded plan was not adopted",
    what: "The plan the account held was revoked, and a live plan subscription already recorded for a refund was skipped when another one was adopted.",
    todo: REFUND_RECORDED_TODO,
  },
  multiple_live_plans: {
    title: "More than one live plan remains",
    what: "After the plan the account held was revoked and the newest live one adopted, other live plan subscriptions remain on its Polar customer.",
    todo: "Revoke in Polar the plan subscriptions the account should not pay for, and record a refund for one paid by mistake.",
  },
  adoption_unconfirmed: {
    title: "A plan adoption could not be confirmed",
    what: "The plan the account held was revoked and the newest other live plan subscription was offered to the account (the write may have been refused), but reading the account back failed, so whether it was adopted is not recorded.",
    todo: "Open the account and compare the plan it holds with the live plan subscriptions on its Polar customer. Revoke in Polar any it should not pay for.",
  },
  addon_account_mismatch: {
    title: "An add-on belongs to another account",
    what: "An add-on subscription's event names another account than the one it is stored for, so it was not applied.",
    todo: "Open the subscription in Polar and check its customer and metadata against the account. Fix whichever is wrong; the next event applies it.",
  },
  blocks_kept_one_time: {
    title: "Paid monthly blocks were kept as one-time blocks",
    what: "Monthly blocks that were paid for could no longer renew (the plan ended, or they were bought twice), so what was paid was kept as one-time blocks.",
    todo: "Nothing is owed. If the person would rather have their money back, refund it in Polar and take the one-time blocks back.",
  },
  order_without_units: {
    title: "A paid add-on order had no units",
    what: "A paid order for an add-on arrived without a unit count, so nothing was granted for it.",
    todo: "Look the order up in Polar. Refund it there if it bought nothing.",
  },
  topup_count_mismatch: {
    title: "A monthly top-up was paid on another count",
    what: "A monthly top-up was paid after the account's block count moved, so the subscription now renews at another count than the person was shown.",
    todo: "Check the renewal count in Polar with the person. Lower it, or refund the difference, if it is not what they meant.",
  },
  refunded_monthly_increase: {
    title: "A refunded increase still renews",
    what: "An order that raised a monthly add-on was refunded, but the subscription still renews at the raised count.",
    todo: "Check the renewal count in Polar and lower it if the refund meant it.",
  },
  extra_domains_ended: {
    title: "Paid extra domains ended with the plan",
    what: "The plan ended mid-period, so the paid extra domains ended with it. They were used for part of the period, so nothing was refunded.",
    todo: "Decide whether the unused part of the period should be refunded, and refund it in Polar if so.",
  },
  team_product_not_a_plan: {
    title: "A team is on an unknown product",
    what: "A team's subscription is on a product this deployment does not know as a team plan, so the team kept the plan it had.",
    todo: "Check the product in Polar against the team plan product ids in the web app's settings. A missing id is a configuration change; a wrong product is changed in Polar.",
  },
  checkout_mismatch: {
    title: "A paid checkout link bought something else",
    what: "A checkout link was paid, and what Polar sold differs from what the link asked for.",
    todo: "Compare what was bought with the link in Polar, and with the person if needed. Change the subscription or refund the difference in Polar if it is not what they meant.",
  },
  checkout_unsettled: {
    title: "A checkout link expired unsettled",
    what: "A checkout link was opened and its payment stayed unsettled (or Polar could not be read about it) past its grace, so it was expired. It may have been paid; a payment that lands still marks it paid.",
    todo: "Look the customer's recent checkouts up in Polar. If a payment went through and nothing was applied, apply or refund it there.",
  },
  overage_refused: {
    title: "Polar refused an overage report",
    what: "Polar refused an overage report for good (the customer is gone from Polar, say), so that range was set aside and never billed.",
    todo: "Check the account's Polar customer. The range is not sent again; bill it by hand in Polar if it should be.",
  },
};

function checkoutMismatchWhat(mismatch: string | null): string {
  return mismatch === "replaced"
    ? "The checkout session behind a link was replaced by another before it was paid, so what was paid is not exactly what the link asked for."
    : "A checkout link was paid, and what Polar sold differs from what the link asked for.";
}

const CHANGE_UNRECORDED_WHAT =
  "An approved billing change started and recorded no result: the process ended while it ran, maybe after Polar made the change.";

// ---------------------------------------------------------------------------

// Tables and functions from migration 00118 are not in the generated types.
function untyped(): SupabaseClient {
  return createAdminClient() as unknown as SupabaseClient;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

interface Mark {
  note: string;
  handled_by: string;
  handled_at: string;
}

interface Draft {
  key: string;
  kind: ExceptionKind;
  title: string;
  what: string;
  todo: string;
  at: string;
  occurrences: number;
  userId: string | null;
  teamId: string | null;
  facts: { label: string; value: string }[];
  subscriptions: { label: string; id: string }[];
  links: ExceptionLink[];
  handleable: boolean;
  /** Staff's note on the item, if any. */
  mark: Mark | null;
  /** Whether the note still covers the item (a repeat after it opens it again). */
  handled: boolean;
}

/** A case as ops_billing_exception_cases() answers it. */
export interface CaseRow {
  item_key: string;
  /** The audit action that recorded it, or 'approvals' / 'billing_checkouts'. */
  source: string;
  kind: string;
  user_id: string | null;
  team_id: string | null;
  target_id: string | null;
  details: Record<string, unknown> | null;
  first_at: string;
  last_at: string;
  occurrences: number;
  reopens: boolean;
  note: string | null;
  handled_by: string | null;
  handled_at: string | null;
  handled: boolean;
}

/** Attention kinds whose target is a subscription, linked in Polar. */
const SUBSCRIPTION_TARGETS = new Set<string>([
  "refund_recorded_not_adopted",
  "multiple_live_plans",
  "adoption_unconfirmed",
  "addon_account_mismatch",
  "extra_domains_ended",
  "team_product_not_a_plan",
]);

const FACT_LABELS: Record<string, string> = {
  change: "Change",
  units: "Units",
  credits: "Kept as",
  increase: "From an increase",
  resource: "Resource",
  madeFor: "Made for count",
  countBefore: "Count when paid",
  refunded: "Refunded",
  productId: "Product",
  amount: "Unbilled",
  endedSubscriptionId: "Revoked subscription",
  otherSubscriptionIds: "Other live subscriptions",
};

/** Our own codes and flags as words: `page_credits` reads "page credits", true "yes". */
export function factValue(key: string, value: unknown): string {
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") return value.toLocaleString("en-US");
  const text = String(value);
  // Ids keep their underscores; codes become words.
  if (/Ids?$/.test(key)) return text;
  return /^[a-z]+(_[a-z]+)+$/.test(text) ? text.replace(/_/g, " ") : text;
}

function boughtText(bought: ReturnType<typeof describeStoredCheckout>["bought"]): string | null {
  if (!bought) return null;
  return (
    [
      bought.seats !== null ? `${bought.seats} seats` : null,
      bought.units !== null ? `${bought.units} units` : null,
      bought.amount !== null ? `${dollars(bought.amount)} before tax` : null,
    ]
      .filter(Boolean)
      .join(", ") || "Product only"
  );
}

function markOf(row: Pick<CaseRow, "note" | "handled_by" | "handled_at">): Mark | null {
  return row.note && row.handled_by && row.handled_at
    ? { note: row.note, handled_by: row.handled_by, handled_at: row.handled_at }
    : null;
}

/** One item for a case: its copy, facts and subscriptions. */
export function draftFromCase(row: CaseRow): Draft {
  const meta = asRecord(row.details);
  const base = {
    key: row.item_key,
    at: row.last_at,
    occurrences: row.occurrences,
    userId: row.user_id,
    teamId: row.team_id,
    handleable: true,
    links: [] as ExceptionLink[],
    mark: markOf(row),
    handled: row.handled,
  };
  if (row.kind === "duplicate_plan") {
    const reason = text(meta.reason) ?? "unknown";
    const team = row.source === "team.duplicate_plan_reported";
    const subscriptions = [];
    if (row.target_id) subscriptions.push({ label: "The second subscription", id: row.target_id });
    const stored = text(meta.stored_subscription_id);
    if (stored) subscriptions.push({ label: "The one held", id: stored });
    return {
      ...base,
      kind: "duplicate_plan",
      title: team ? "A second live team plan subscription" : "A second live plan subscription",
      what:
        DUPLICATE_REASONS[reason] ??
        `A second plan subscription was left for a person (${reason.replace(/_/g, " ")}).`,
      todo: reason === "refund_recorded" ? REFUND_RECORDED_TODO : DUPLICATE_TODO,
      facts: [{ label: "Reason", value: reason.replace(/_/g, " ") }],
      subscriptions,
    };
  }
  if (row.kind === "plan_adopted") {
    const ended = text(meta.ended_subscription_id);
    return {
      ...base,
      kind: "plan_adopted",
      title: "A live plan subscription was adopted",
      what: "The plan subscription the account held was revoked, and the newest other live plan subscription on its Polar customer became the account's.",
      todo: "Check in Polar that the adopted subscription is the one the person means to pay for. Nothing else is needed if it is.",
      facts: [],
      subscriptions: [
        ...(row.target_id ? [{ label: "Adopted", id: row.target_id }] : []),
        ...(ended ? [{ label: "Revoked", id: ended }] : []),
      ],
    };
  }
  if (row.kind === "checkout_mismatch" || row.kind === "checkout_unsettled") {
    const described = describeStoredCheckout(
      (meta.item ?? null) as Json | null,
      (meta.bought ?? null) as Json | null
    );
    const bought = row.kind === "checkout_mismatch" ? boughtText(described.bought) : null;
    const copy = ATTENTION[row.kind];
    return {
      ...base,
      kind: row.kind,
      title: copy.title,
      what:
        row.kind === "checkout_mismatch" ? checkoutMismatchWhat(text(meta.mismatch)) : copy.what,
      todo: copy.todo,
      facts: [
        ...(described.summary ? [{ label: "Link asked for", value: described.summary }] : []),
        ...(bought ? [{ label: "Bought", value: bought }] : []),
        ...(row.target_id ? [{ label: "Link", value: row.target_id }] : []),
      ],
      subscriptions: [],
    };
  }
  // An attention event, or an approval whose change may or may not have
  // been made.
  const kind = row.kind as BillingAttentionKind;
  const copy = (ATTENTION as Partial<Record<string, (typeof ATTENTION)[BillingAttentionKind]>>)[
    kind
  ] ?? {
    // A kind this build does not know (recorded by a newer one): shown
    // rather than dropped, since the count includes it.
    title: "Billing left a case for a person",
    what: `Billing recorded "${row.kind.replace(/_/g, " ")}" for a person.`,
    todo: "Look the account up in Polar and in the web app's error reports for what happened.",
  };
  const facts: { label: string; value: string }[] = [];
  const subscriptions: { label: string; id: string }[] = [];
  const subscriptionTarget =
    SUBSCRIPTION_TARGETS.has(kind) || (kind === "blocks_kept_one_time" && meta.increase !== true);
  if (row.target_id) {
    if (subscriptionTarget) subscriptions.push({ label: "Subscription", id: row.target_id });
    else if (kind === "change_outcome_unknown")
      facts.push({ label: "Approval", value: row.target_id });
    else if (kind === "overage_refused") facts.push({ label: "Meter event", value: row.target_id });
    else facts.push({ label: "Order", value: row.target_id });
  }
  for (const [key, value] of Object.entries(meta)) {
    if (
      key === "kind" ||
      key === "unrecorded" ||
      value === null ||
      value === undefined ||
      typeof value === "object"
    )
      continue;
    facts.push({ label: FACT_LABELS[key] ?? key, value: factValue(key, value) });
  }
  return {
    ...base,
    kind,
    title: copy.title,
    what:
      kind === "change_outcome_unknown" && meta.unrecorded === true
        ? CHANGE_UNRECORDED_WHAT
        : copy.what,
    todo: copy.todo,
    facts,
    subscriptions,
  };
}

// ---------------------------------------------------------------------------

async function cases(
  view: "open" | "handled" | null,
  limit: number,
  key: string | null = null
): Promise<CaseRow[]> {
  const { data, error } = await untyped().rpc("ops_billing_exception_cases", {
    p_handled: view === null ? null : view === "handled",
    p_limit: limit,
    p_key: key,
  });
  if (error) throw error;
  return (data ?? []) as CaseRow[];
}

async function openCaseCount(): Promise<number> {
  const { data, error } = await untyped().rpc("ops_billing_exception_open_count");
  if (error) throw error;
  return Number(data ?? 0);
}

/**
 * Spends whose outcome is not known: unsettled ones, and running ones whose
 * process ended mid-change (nothing moves those until the agent retries or a
 * Polar event arrives). Spends are kept for good, so the row backs the item.
 */
async function spendDrafts(now: number): Promise<Draft[]> {
  const stale = new Date(now - SPEND_RUNNING_MS).toISOString();
  const { data, error } = await createAdminClient()
    .from("agent_budget_spends")
    .select(
      "id, user_id, team_id, description, amount_cents, polar_subscription_id, status, unsettled_at, taken_at, updated_at"
    )
    .in("status", ["unsettled", "running"])
    .or(`status.eq.unsettled,updated_at.lt.${stale}`)
    .order("taken_at", { ascending: false })
    .limit(200);
  if (error) throw error;
  return (data ?? []).map((row) => ({
    key: `spend:${row.id}`,
    kind: "agent_spend_unsettled",
    title: "An agent budget spend has no known outcome",
    what:
      row.status === "running"
        ? "A change an agent made on the account's spend budget started and never finished: the process ended while it ran, maybe after Polar made it. The owner was emailed that it may have been charged."
        : "A change an agent made on the account's spend budget failed after Polar was asked, so it may or may not have been charged. The owner was emailed that it may have been.",
    todo: "Check the subscription in Polar. The spend stays counted against the budget until a Polar event shows what happened; a change that was not made can be asked for again.",
    at: row.unsettled_at ?? (row.status === "running" ? row.updated_at : row.taken_at),
    occurrences: 1,
    userId: row.user_id,
    teamId: row.team_id,
    facts: [
      { label: "Change", value: row.description },
      { label: "Counted", value: dollars(row.amount_cents) },
    ],
    subscriptions: row.polar_subscription_id
      ? [{ label: "Subscription", id: row.polar_subscription_id }]
      : [],
    links: [],
    handleable: true,
    mark: null,
    handled: false,
  }));
}

async function refundDrafts(): Promise<Draft[]> {
  const { data, error } = await untyped()
    .from("polar_refunds")
    .select("id, target, user_id, team_id, planned_cents, created_at, updated_at")
    .in("status", ["held", "failed"])
    .eq("last_error", "subscription_live")
    .limit(200);
  if (error) {
    // Without the refunds table (an older database) there is nothing to show.
    if (error.code === "42P01" || error.code === "PGRST205") return [];
    throw error;
  }
  return (
    (data ?? []) as {
      id: string;
      target: string;
      user_id: string | null;
      team_id: string | null;
      planned_cents: number | null;
      created_at: string;
      updated_at: string;
    }[]
  ).map((row) => {
    const subscription = row.target.startsWith("subscription:")
      ? row.target.slice("subscription:".length)
      : null;
    return {
      key: `refund:${row.id}`,
      kind: "refund_subscription_live" as const,
      title: "A held refund's subscription is still live",
      what: "A refund is recorded for a subscription Polar still has live, so the refund worker holds it: money must never go back while the subscription keeps charging.",
      todo: "Revoke the subscription in Polar, then approve the refund on the Refunds page. The worker checks Polar again on its own at most an hour apart.",
      at: row.updated_at,
      occurrences: 1,
      userId: row.user_id,
      teamId: row.team_id,
      facts:
        row.planned_cents !== null ? [{ label: "Refund", value: dollars(row.planned_cents) }] : [],
      subscriptions: subscription ? [{ label: "Subscription", id: subscription }] : [],
      links: [{ label: "Refunds page", href: "/ops/refunds", external: false }],
      handleable: false,
      mark: null,
      handled: false,
    };
  });
}

async function domainDrafts(): Promise<Draft[]> {
  const { data, error } = await createAdminClient()
    .from("inbound_domains")
    .select(
      "id, user_id, team_id, domain, status, verified_at, last_checked_at, failed_checks, failing_since, released_at"
    )
    .or("and(status.eq.lapsed,released_at.is.null),and(status.eq.verified,failed_checks.gt.0)")
    .order("last_checked_at", { ascending: false })
    .limit(300);
  if (error) throw error;
  return (data ?? []).map((row) => {
    const lapsed = row.status === "lapsed";
    return {
      // Each verification starts a new case, and so does each streak of
      // failed checks of a verified domain (it can recover and fail again
      // with the same verified_at); times as milliseconds, since a
      // timestamp's offset (`+00:00`) is not allowed in a key.
      key: lapsed
        ? `domain:${row.id}:lapsed:${row.verified_at ? Date.parse(row.verified_at) : "never"}`
        : `domain:${row.id}:verified:${row.verified_at ? Date.parse(row.verified_at) : "never"}:${row.failing_since ? Date.parse(row.failing_since) : "unknown"}`,
      kind: lapsed ? ("domain_lapsed" as const) : ("domain_lapsing" as const),
      title: lapsed ? "A custom domain lapsed" : "A custom domain is failing its checks",
      what: lapsed
        ? "The domain lapsed, so its mail is refused: its TXT or MX records stopped verifying, another account proved it, or an account was found with an email at it. It comes back when it verifies again."
        : `The daily check of the domain's TXT and MX records has failed ${row.failed_checks} time${row.failed_checks === 1 ? "" : "s"} in a row; it lapses after ${LAPSE_AFTER_FAILED_CHECKS}.`,
      todo: lapsed
        ? "The owner sees it in their dashboard. If they pay for extra domains for it, check with them whether they still want them; nothing is refunded on its own."
        : "Usually nothing: the owner sees it in their dashboard. Contact them only if a ticket or their plan makes it urgent.",
      at: row.last_checked_at ?? row.verified_at ?? new Date().toISOString(),
      occurrences: 1,
      userId: row.user_id,
      teamId: row.team_id,
      facts: [{ label: "Domain", value: row.domain }],
      subscriptions: [],
      links: [],
      handleable: true,
      mark: null,
      handled: false,
    };
  });
}

/** The items read live, with staff's marks: a mark covers such an item until it changes key. */
async function liveDrafts(now: number): Promise<Draft[]> {
  const [spends, refunds, domains] = await Promise.all([
    spendDrafts(now),
    refundDrafts(),
    domainDrafts(),
  ]);
  const drafts = [...spends, ...refunds, ...domains];
  // Keys run to about 110 bytes encoded, so 50 a read keeps the URL (and
  // the Content-Location PostgREST echoes) well under 16 KiB.
  const marks = await inChunks(
    drafts.map((draft) => draft.key),
    (chunk) =>
      untyped()
        .from("ops_exceptions_handled")
        .select("item_key, note, handled_by, handled_at")
        .in("item_key", chunk) as unknown as PromiseLike<{
        data: (Mark & { item_key: string })[] | null;
        error: unknown;
      }>,
    50
  );
  const byKey = new Map(marks.map((mark) => [mark.item_key, mark]));
  return drafts.map((draft) => {
    const mark = byKey.get(draft.key) ?? null;
    // A held refund is settled on the Refunds page, never by a note here.
    return { ...draft, mark, handled: mark !== null && draft.handleable };
  });
}

async function accounts(drafts: Draft[]) {
  const admin = createAdminClient();
  const userIds = [...new Set(drafts.map((d) => d.userId).filter((id): id is string => !!id))];
  const teamIds = [...new Set(drafts.map((d) => d.teamId).filter((id): id is string => !!id))];
  const [users, teams, owners] = await Promise.all([
    inChunks(userIds, (chunk) =>
      admin.from("users").select("id, email, polar_customer_id").in("id", chunk)
    ),
    inChunks(teamIds, (chunk) =>
      admin.from("teams").select("id, name, polar_customer_id").in("id", chunk)
    ),
    inChunks(teamIds, (chunk) =>
      admin.from("team_members").select("team_id, user_id").eq("role", "owner").in("team_id", chunk)
    ),
  ]);
  return {
    users: new Map(users.map((u) => [u.id, u])),
    teams: new Map(teams.map((t) => [t.id, t])),
    owners: new Map(owners.map((o) => [o.team_id, o.user_id])),
  };
}

/** The open count for the nav and the overview, cached for 30 seconds per process. */
const COUNT_TTL_MS = 30_000;

// On globalThis: each route bundle loads this module apart, and the count
// is meant to be one per process.
const shared = ((
  globalThis as unknown as {
    __opsBillingExceptions?: { count: { value: number; until: number } | null };
  }
).__opsBillingExceptions ??= { count: null });

export interface BillingExceptionList {
  items: BillingException[];
  /** Open cases, whichever view was asked for. */
  open: number;
  /**
   * Open cases past the page (the newest OPEN_PAGE are shown), or handled
   * ones past theirs: more exist than the list shows.
   */
  more: boolean;
  /** Whether links into Polar's dashboard could be made. */
  polarLinks: boolean;
}

export async function listBillingExceptions(
  view: "open" | "handled",
  now = Date.now()
): Promise<BillingExceptionList> {
  const limit = view === "open" ? OPEN_PAGE : HANDLED_PAGE;
  const [rows, openCases, live] = await Promise.all([
    cases(view, limit),
    openCaseCount(),
    liveDrafts(now),
  ]);
  const open = openCases + live.filter((draft) => !draft.handled).length;
  // The nav's count reads this cache: keep it in step with what the page shows.
  shared.count = { value: open, until: now + COUNT_TTL_MS };
  const shown = [
    ...rows.map(draftFromCase),
    ...live.filter((draft) => (view === "open" ? !draft.handled : draft.handled)),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  const [found, slug] = await Promise.all([accounts(shown), polarOrganizationSlug()]);
  const polar = slug ? polarDashboardUrls(slug) : null;
  const staffIds = [...new Set(shown.map((d) => d.mark?.handled_by).filter(Boolean))];
  const staff = staffIds.length
    ? await createAdminClient()
        .from("users")
        .select("id, email")
        .in("id", staffIds as string[])
    : { data: [] as { id: string; email: string }[] };
  const staffLabel = new Map((staff.data ?? []).map((s) => [s.id, s.email]));

  const items = shown.map((draft): BillingException => {
    let account: ExceptionAccount | null = null;
    let customer: string | null = null;
    if (draft.teamId) {
      const team = found.teams.get(draft.teamId);
      const owner = found.owners.get(draft.teamId);
      account = {
        kind: "team",
        id: draft.teamId,
        label: team ? `Team ${team.name}` : "Deleted team",
        href: owner ? `/ops/accounts/${owner}` : null,
      };
      customer = team?.polar_customer_id ?? null;
    } else if (draft.userId) {
      const user = found.users.get(draft.userId);
      account = {
        kind: "user",
        id: draft.userId,
        label: user?.email ?? "Deleted account",
        href: user ? `/ops/accounts/${draft.userId}` : null,
      };
      customer = user?.polar_customer_id ?? null;
    }
    const links = [...draft.links];
    const facts = [...draft.facts];
    for (const subscription of draft.subscriptions) {
      if (polar) {
        links.push({
          label: `${subscription.label} in Polar`,
          href: polar.subscription(subscription.id),
          external: true,
        });
      } else {
        facts.push({ label: subscription.label, value: subscription.id });
      }
    }
    if (polar && customer) {
      links.push({ label: "Customer in Polar", href: polar.customer(customer), external: true });
    }
    const note = draft.mark
      ? {
          note: draft.mark.note,
          by: staffLabel.get(draft.mark.handled_by) ?? "Staff",
          at: draft.mark.handled_at,
        }
      : null;
    return {
      key: draft.key,
      kind: draft.kind,
      title: draft.title,
      what: draft.what,
      todo: draft.todo,
      at: draft.at,
      occurrences: draft.occurrences,
      account,
      facts,
      links,
      handleable: draft.handleable,
      handled: draft.handled ? note : null,
      earlier: !draft.handled ? note : null,
    };
  });
  return {
    items,
    open,
    more: view === "open" ? openCases > rows.length : rows.length >= limit,
    polarLinks: polar !== null,
  };
}

export async function openBillingExceptionCount(now = Date.now()): Promise<number> {
  if (shared.count && shared.count.until > now) return shared.count.value;
  const [openCases, live] = await Promise.all([openCaseCount(), liveDrafts(now)]);
  const value = openCases + live.filter((draft) => !draft.handled).length;
  shared.count = { value, until: now + COUNT_TTL_MS };
  return value;
}

function forgetCount(): void {
  shared.count = null;
}

export const ITEM_KEY = /^[a-z]+:[A-Za-z0-9_.:@-]{1,290}$/;

export class ExceptionNotFound extends Error {}

/** The item happened again after the time the person marking it had seen. */
export class ExceptionMoved extends Error {}

/** When a current item staff can mark handled last happened, or null when there is none. */
async function handleableAt(key: string): Promise<string | null> {
  if (/^(spend|refund|domain):/.test(key)) {
    const live = await liveDrafts(Date.now());
    return live.find((draft) => draft.key === key && draft.handleable)?.at ?? null;
  }
  return (await cases(null, 1, key))[0]?.last_at ?? null;
}

/**
 * Marks a current, handleable item handled with a note (replacing an earlier
 * one). `seen` is when the item last happened as the page showed it: a mark
 * covers everything up to the click, so one made after a repeat the person
 * never saw is refused rather than hiding it.
 */
export async function markHandled(
  key: string,
  note: string,
  staffId: string,
  seen: string | null = null
): Promise<void> {
  const at = await handleableAt(key);
  if (at === null) throw new ExceptionNotFound();
  const seenAt = seen === null ? NaN : Date.parse(seen);
  if (!Number.isNaN(seenAt) && Date.parse(at) > seenAt) throw new ExceptionMoved();
  const { error } = await untyped()
    .from("ops_exceptions_handled")
    .upsert(
      { item_key: key, note, handled_by: staffId, handled_at: new Date().toISOString() },
      { onConflict: "item_key" }
    );
  if (error) throw error;
  forgetCount();
}

/** Takes a handled mark back. False when there was none. */
export async function reopenException(key: string): Promise<boolean> {
  const { data, error } = await untyped()
    .from("ops_exceptions_handled")
    .delete()
    .eq("item_key", key)
    .select("item_key");
  if (error) throw error;
  forgetCount();
  return (data ?? []).length > 0;
}
