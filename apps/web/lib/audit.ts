import { createAdminClient } from "@/lib/supabase/admin";
import type { Json } from "@/lib/supabase/database";
import { isAgentTokenRequest } from "@/lib/agent/token-requests";
import { reportError } from "@/lib/observability";
import { captureAuditEvent } from "@/lib/analytics-server";

/**
 * Audit trail for state-changing account, team, billing, and endpoint actions
 * (migration 00041). Each event is written to `audit_events` and printed as one
 * `[audit]` log line, so it can be found with SQL or in journald.
 *
 * Recording never throws and never changes the response: a failed insert is
 * logged and the request carries on. Only ids, our own user-facing messages,
 * and a few scalar fields go in; never request bodies, tokens, or raw Polar
 * errors (they embed the bearer token).
 */

// Password changes go straight to GoTrue and are recorded as
// "account.password_changed" by a trigger on auth.users (migration 00061),
// never from here.
export type AuditAction =
  | "account.analytics_consent_updated"
  | "account.deleted"
  | "account.name_updated"
  | "account.approval_emails_updated"
  | "account.site_switch"
  | "account.cli_login"
  | "api_key.created"
  | "api_key.deleted"
  | "approval.requested"
  | "approval.approved"
  | "approval.denied"
  | "billing.checkout_started"
  | "billing.checkout_link_created"
  | "billing.checkout_link_opened"
  | "billing.checkout_link_canceled"
  | "billing.plan_changed"
  | "billing.portal_opened"
  | "billing.subscription_canceled"
  | "billing.subscription_resumed"
  | "billing.capacity.buy_blocks"
  | "billing.capacity.set_monthly_blocks"
  | "billing.capacity.set_overage"
  | "billing.agent_budget_set"
  | "billing.agent_budget_spent"
  | "billing.agent_budget_returned"
  | "endpoint.created"
  | "endpoint.updated"
  | "endpoint.deleted"
  | "endpoint.claimed"
  | "endpoint.forward_secret_rotated"
  | "endpoint.destination_created"
  | "endpoint.destination_updated"
  | "endpoint.destination_deleted"
  | "endpoint.destinations_reordered"
  | "endpoint.ai_assist"
  | "endpoint.destination_secret_rotated"
  | "email.redelivery_queued"
  | "request.redelivery_queued"
  | "request.share_created"
  | "request.share_revoked"
  | "endpoint.failed_deliveries_requeued"
  | "endpoint.replayed"
  | "endpoint.alerts_updated"
  | "domain.added"
  | "domain.verified"
  | "domain.routing_changed"
  | "domain.deleted"
  | "request.replayed"
  | "integration.google_connected"
  | "integration.google_disconnected"
  | "team.created"
  | "team.billing_portal_opened"
  | "team.plan_changed"
  | "team.plan_kept"
  | "team.renamed"
  | "team.deleted"
  | "team.endpoint_shared"
  | "team.endpoint_unshared"
  | "team.invite_sent"
  | "team.invite_accepted"
  | "team.invite_declined"
  | "team.invite_revoked"
  | "team.member_removed"
  | "team.member_left"
  | "team.checkout_started"
  | "team.subscription_canceled"
  | "team.subscription_resumed"
  | "team.seats_changed"
  | "team.idjag_issuer_added"
  | "team.idjag_issuer_removed"
  | "team.idjag_connect_opened"
  | "team.idjag_connect_disconnected"
  | "support.ticket_created"
  | "support.reply_posted"
  | "support.ticket_closed"
  | "support.ticket_updated"
  | "support.access_changed"
  | "account.recovery_codes_created"
  | "account.mfa_recovered"
  | "ops.account_viewed"
  | "ops.mfa_reset"
  | "ops.account_updated"
  | "ops.ticket_replied"
  | "ops.note_added"
  | "ops.ticket_updated"
  | "ops.view_started"
  | "ops.view_ended"
  | "ops.refund_approved"
  | "ops.refund_dismissed"
  | "ops.switch_off"
  | "ops.switch_on"
  | "ops.saved_reply_changed"
  | "tunnel.share_started"
  | "tunnel.share_stopped"
  | "tunnel.name_reserved"
  | "tunnel.name_released"
  | "tunnel.name_password_set"
  | "tunnel.name_password_cleared"
  | "ops.share_stopped"
  | "ops.account_shares_stopped"
  | "ops.sharing_suspended"
  | "ops.sharing_restored"
  | "ops.share_notice_lifted"
  | "ops.share_notice_restored"
  | "ops.name_blocked"
  | "ops.name_unblocked"
  | "ops.word_blocked"
  | "ops.word_unblocked"
  | "ops.report_recorded"
  | "ops.report_resolved"
  | "ops.review_started"
  | "ops.endpoint_turned_off"
  | "ops.endpoint_turned_on"
  | "ops.endpoint_deleted"
  | "ops.account_suspended"
  | "ops.account_suspension_lifted"
  | "ops.evidence_kept"
  | "ops.evidence_hold_changed"
  | "ops.reputation_checked"
  | "ops.api_keys_revoked"
  | "ops.agents_revoked"
  | "ops.signed_out_everywhere"
  | "ops.confirmation_resent"
  | "ops.password_reset_sent"
  | "ops.email_changed"
  | "ops.comp_granted"
  | "ops.comp_revoked"
  | "ops.team_viewed"
  | "ops.account_timed_out"
  | "ops.account_suspension_changed"
  | "ops.account_banned"
  | "ops.account_ban_lifted"
  | "ops.account_deleted"
  | "ops.moderation_repaired"
  | "ops.account_note_added"
  | "ops.account_note_changed"
  | "ops.account_note_deleted"
  | "ops.signup_domain_blocked"
  | "ops.signup_domain_unblocked"
  | "ops.network_block_added"
  | "ops.network_block_changed"
  | "ops.network_block_lifted"
  | "ops.rate_limit_set"
  | "ops.rate_limit_cleared"
  | "ops.exception_handled"
  | "ops.exception_reopened";

/** Agent registration (auth.md) events: no signed-in user is behind most of them. */
export type AgentAuditAction =
  | "agent.registration.created"
  | "agent.registration.refused"
  | "agent.claim.requested"
  | "agent.claim.confirmed"
  | "agent.claim.refused"
  | "agent.claim.denied"
  | "agent.token.issued"
  | "agent.token.revoked"
  | "agent.registration.revoked"
  | "agent.sandbox.endpoint_created"
  | "agent.sandbox.endpoint_deleted"
  | "agent.sandbox.full"
  | "agent.oauth.client_registered"
  | "agent.oauth.approved"
  | "agent.oauth.denied"
  | "team.idjag_connect_bound"
  | "team.idjag_connect_closed";

export type AuditOutcome = "ok" | "refused" | "error";

export interface AuditUserActionInput {
  action: AuditAction;
  /** HTTP status the route answered with; 2xx is ok, 4xx refused, 5xx error. */
  status: number;
  /** The error message shown to the user, for refusals. */
  reason?: string;
  teamId?: string | null;
  targetUserId?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
  /**
   * The channel and client, when the request at hand is not the user's own:
   * a call the tunnel edge makes for a CLI (/api/edge/open) carries the
   * edge's secret and user agent, so the route names the user's key and
   * the CLI instead.
   */
  via?: "session" | "api_key" | "agent_token";
  userAgent?: string | null;
}

const MAX_USER_AGENT = 256;
/** Longest string kept in agent event metadata; agents choose some of it (client_name). */
const MAX_AGENT_METADATA_STRING = 100;
const MAX_TARGET_ID = 128;
const MAX_REASON = 300;

// Polar payload fields worth keeping. Everything else (emails, addresses,
// product descriptions) is dropped.
const POLAR_FIELDS = [
  "id",
  "status",
  "seats",
  "subscription_id",
  "customer_id",
  "cancel_at_period_end",
  "billing_reason",
  "total_amount",
  "currency",
] as const;

type AuditRow = {
  actor_type: "user" | "polar" | "system" | "agent";
  actor_user_id: string | null;
  via: "session" | "api_key" | "agent_token" | null;
  user_agent: string | null;
  action: string;
  outcome: AuditOutcome;
  team_id: string | null;
  target_user_id: string | null;
  target_id: string | null;
  metadata: Record<string, unknown>;
};

export function outcomeForStatus(status: number): AuditOutcome {
  if (status >= 500) return "error";
  if (status >= 400) return "refused";
  return "ok";
}

/**
 * API keys are `whcc_` bearers; every other bearer is a dashboard session JWT.
 * An agent access token is a `whcc_` key too, told apart by the bearer check
 * that admitted the request.
 */
export function requestVia(request: Request): "session" | "api_key" | "agent_token" {
  if (isAgentTokenRequest(request)) return "agent_token";
  const header = request.headers.get("Authorization") ?? "";
  return header.startsWith("Bearer whcc_") ? "api_key" : "session";
}

function truncate(value: string | null | undefined, max: number): string | null {
  if (!value) return null;
  return value.length > max ? value.slice(0, max) : value;
}

/** Records an action a signed-in user took through an API route. */
export async function auditUserAction(
  request: Request,
  actorUserId: string,
  input: AuditUserActionInput
): Promise<void> {
  const metadata: Record<string, unknown> = { ...input.metadata, status: input.status };
  const reason = truncate(input.reason, MAX_REASON);
  if (reason) metadata.reason = reason;

  await recordAuditEvent({
    actor_type: "user",
    actor_user_id: actorUserId,
    via: input.via ?? requestVia(request),
    user_agent: truncate(
      input.userAgent !== undefined ? input.userAgent : request.headers.get("user-agent"),
      MAX_USER_AGENT
    ),
    action: input.action,
    outcome: outcomeForStatus(input.status),
    team_id: input.teamId ?? null,
    target_user_id: input.targetUserId ?? null,
    target_id: truncate(input.targetId, MAX_TARGET_ID),
    metadata,
  });
}

type SystemEventInput = {
  action:
    | "billing.refund_issued"
    | "billing.duplicate_plan_reported"
    | "billing.plan_adopted"
    | "billing.agent_budget_zeroed"
    | "billing.agent_budget_settled"
    | "billing.agent_budget_raised"
    | "team.duplicate_plan_reported"
    | "abuse.report_closed_undecided"
    | "billing.attention_needed";
  outcome: AuditOutcome;
  userId?: string | null;
  teamId?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
};

function systemRow(input: SystemEventInput): AuditRow {
  return {
    actor_type: "system",
    actor_user_id: null,
    via: null,
    user_agent: null,
    action: input.action,
    outcome: input.outcome,
    team_id: input.teamId ?? null,
    target_user_id: input.userId ?? null,
    target_id: truncate(input.targetId, MAX_TARGET_ID),
    metadata: input.metadata ?? {},
  };
}

/**
 * Records something the app did on its own, not for a request: a refund the
 * refund worker issued through Polar (lib/billing/refunds.ts), or a second
 * plan subscription the webhook left for a person (lib/supabase/billing.ts,
 * lib/supabase/team-billing.ts), say. Only ids, amounts and our own codes go
 * in.
 */
export async function auditSystemEvent(input: SystemEventInput): Promise<boolean> {
  return recordAuditEvent(systemRow(input));
}

/**
 * For a system event SQL stored itself, in the same transaction as what it
 * records (set_aside_overage_report(), migration 00118): the `[audit]` line
 * and the analytics event every stored event gets, without a second row.
 */
export function announceSystemEvent(input: SystemEventInput): void {
  const row = systemRow(input);
  console.info(`[audit] ${JSON.stringify(row)}`);
  captureAuditEvent(row);
}

/**
 * Records an agent registration, claim or sandbox event. The actor is the
 * agent unless `actorUserId` is set (a signed-in human confirming a claim).
 * Only ids and our own codes go in: never credentials, claim tokens, codes,
 * or full email addresses (`metadata.email_domain` at most).
 */
export async function auditAgentEvent(
  request: Request,
  input: {
    action: AgentAuditAction;
    /** HTTP status the route answered with; 2xx is ok, 4xx refused, 5xx error. */
    status: number;
    /** The registration id (agent_claims for the legacy email flow). */
    targetId?: string | null;
    actorUserId?: string | null;
    targetUserId?: string | null;
    /** The team the event concerns (an organisation issuer it trusts). */
    teamId?: string | null;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  await recordAuditEvent({
    actor_type: input.actorUserId ? "user" : "agent",
    actor_user_id: input.actorUserId ?? null,
    via: input.actorUserId ? requestVia(request) : null,
    user_agent: truncate(request.headers.get("user-agent"), MAX_USER_AGENT),
    action: input.action,
    outcome: outcomeForStatus(input.status),
    team_id: input.teamId ?? null,
    target_user_id: input.targetUserId ?? null,
    target_id: truncate(input.targetId, MAX_TARGET_ID),
    metadata: { ...boundStrings(input.metadata ?? {}), status: input.status },
  });
}

/**
 * Cuts string values to MAX_AGENT_METADATA_STRING. Agents pick values such
 * as client_name, and a row over the metadata size check (4 KB) would be
 * rejected and lost, so an agent could otherwise keep itself out of the trail.
 */
function boundStrings(metadata: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(metadata).map(([key, value]) => [
      key,
      typeof value === "string" ? value.slice(0, MAX_AGENT_METADATA_STRING) : value,
    ])
  );
}

/** The domain of an email address, for audit metadata (never the whole address). */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  return at === -1
    ? null
    : email
        .slice(at + 1)
        .toLowerCase()
        .slice(0, 253);
}

/** `customer_seat.claimed` becomes `polar.customer_seat.claimed`. */
export function polarAuditAction(eventType: string): string {
  const cleaned = eventType.toLowerCase().replace(/[^a-z0-9_.]/g, "_");
  return `polar.${cleaned}`.slice(0, 64);
}

function pickPolarFields(data: Record<string, unknown>): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of POLAR_FIELDS) {
    const value = data[key];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      picked[key] = value;
    }
  }
  return picked;
}

function seatUserId(data: Record<string, unknown>): string | null {
  for (const key of ["seat_metadata", "metadata"]) {
    const value = data[key];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const userId = (value as Record<string, unknown>).userId;
      if (typeof userId === "string" && userId.length > 0) return userId;
    }
  }
  return null;
}

/** Records a verified Polar webhook delivery and whether applying it succeeded. */
export async function auditPolarEvent(input: {
  eventType: string;
  teamId: string | null;
  data: Record<string, unknown>;
  outcome: AuditOutcome;
}): Promise<void> {
  await recordAuditEvent({
    actor_type: "polar",
    actor_user_id: null,
    via: null,
    user_agent: null,
    action: polarAuditAction(input.eventType),
    outcome: input.outcome,
    team_id: input.teamId,
    target_user_id: seatUserId(input.data),
    target_id: typeof input.data.id === "string" ? truncate(input.data.id, MAX_TARGET_ID) : null,
    metadata: pickPolarFields(input.data),
  });
}

/** Never throws; false when the row was not stored. */
async function recordAuditEvent(row: AuditRow): Promise<boolean> {
  console.info(`[audit] ${JSON.stringify(row)}`);
  // The same event for product analytics (lib/analytics-server.ts); never throws.
  captureAuditEvent(row);
  try {
    const { error } = await createAdminClient()
      .from("audit_events")
      .insert({ ...row, metadata: row.metadata as Json });
    if (!error) return true;
    reportError("[audit] insert failed", error.message, { action: row.action });
  } catch (error) {
    reportError("[audit] insert failed", error, { action: row.action });
  }
  return false;
}
