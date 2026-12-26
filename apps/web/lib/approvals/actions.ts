import { createAdminClient } from "@/lib/supabase/admin";
import { recordBillingAttention } from "@/lib/billing/attention";
import type { Json } from "@/lib/supabase/database";
import {
  createApiKeyForUser,
  MAX_KEY_TTL_DAYS,
  parseKeyName,
  type CreatedApiKey,
} from "@/lib/supabase/api-keys";
import {
  assertCanManageDomains,
  deleteDomain,
  DomainError,
  listDomains,
  type DomainAccount,
} from "@/lib/supabase/inbound-domains";
import { parseDisplayName, updateDisplayName } from "@/lib/supabase/profile";
import { getRequestByIdForUser } from "@/lib/supabase/requests";
import { createRequestShare } from "@/lib/supabase/request-shares";
import { TURNED_OFF_ERROR } from "@/lib/supabase/teams-endpoints";
import { SHARE_EXPIRY_DAYS, type ShareExpiryDays } from "@/lib/request-share";
import { TeamBillingError } from "@/lib/supabase/team-billing";
import { createInvite, deleteTeam, listTeamsForUser } from "@/lib/supabase/teams";
import { isUuid } from "@/lib/uuid";
import { cleanUntrustedName } from "@/lib/untrusted-name";
import { loggablePolarError } from "@/lib/polar";
import { reportError } from "@/lib/observability";
import {
  AssistRefusal,
  aiAssistState,
  aiStateRefusal,
  assistSamples,
  assistsLeft,
  parseAssistInput,
  runEndpointAssist,
  type AssistInput,
} from "@/lib/ai/endpoint-assist";
import {
  accessToken,
  googleConfig,
  GoogleError,
  sheetTitles,
  spreadsheetUrl,
} from "@/lib/integrations/google";
import { googleRefreshToken, listGoogleConnections } from "@/lib/supabase/google-connections";
import {
  BILLING_OUTCOME_UNKNOWN,
  billingChangeStillRunning,
  BillingChangeRetry,
  cleanTeamName,
  loadBillingQuote,
  loadTeamIdentity,
  teamAccountLine,
  parseBillingChangeRequest,
  refusalOf,
  runBillingChange,
  type BillingChangeOutcome,
  type BillingChangeRequest,
  type BillingQuote,
} from "@/lib/billing/change";
import { formatCents } from "@/lib/team-pricing";
import {
  AGENT_BUDGET_RENEWAL_NOTE,
  getAgentBudget,
  keyLabel,
  MAX_AGENT_BUDGET_CENTS,
  parseBudgetCents,
  emailBudgetSet,
  setAgentBudget,
} from "@/lib/billing/agent-budget";

/**
 * What an approval can ask for. Each action checks its parameters when the
 * approval is asked for (with the account it is for), describes itself in one
 * sentence and a few facts for the page, and runs:
 *
 * - "collect": when the asker collects it, so a secret it makes (a new API
 *   key) goes straight to the asker and is never stored; `undo` takes it back
 *   when the owner withdrew while it ran.
 * - "approve": the moment the person approves, with its result (never a
 *   secret) kept for the asker to read. Nothing to withdraw afterwards, so
 *   an action that cannot be undone (removing a domain) runs this way. The
 *   page may hand it what the person chose there (`input`: a picked file).
 * - "browser": approving sends the person's browser somewhere to finish it
 *   (Google's consent page), and what comes back there completes it
 *   (completeBrowserApproval), result kept like "approve".
 */
export type ApprovalAction =
  | "api_keys.create"
  | "request_shares.create"
  | "domains.remove"
  | "account.rename"
  | "google.connect"
  | "google.pick"
  | "ai.assist"
  | "teams.delete"
  | "teams.invite"
  | "billing.change"
  | "billing.agent_budget";

export interface ActionDetail {
  label: string;
  value: string;
}

/**
 * A refusal the person or the asker should read, with its HTTP status.
 * Checked, nothing done: the approval goes back to pending to be approved
 * again, unless `deniedWith` is given, which refuses it for good with that
 * result for the asker's poll (an approval that can no longer be right,
 * such as a budget raise asked against a budget that has changed).
 */
export class ActionError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly deniedWith: Json | null = null,
    /** A machine-readable reason the asker and the approver get with the message. */
    readonly code?: string
  ) {
    super(message);
    this.name = "ActionError";
  }
}

/** The result a refused budget raise carries: the budget changed while it waited. */
export const BUDGET_CHANGED_RESULT = { code: "budget_changed" } as const;

type Parsed<P> =
  { ok: true; params: P } | { ok: false; error: string; status?: number; code?: string };

interface ActionSpec<P> {
  runAt: "collect" | "approve" | "browser";
  /** Checks the request for the account it is for (`userId`, its owner). */
  parse(input: unknown, userId: string): Promise<Parsed<P>>;
  summary(params: P): string;
  /** The facts the page lists, read when the page loads (they may look things up). */
  details(params: P, userId: string): ActionDetail[] | Promise<ActionDetail[]>;
  /** What the page itself needs to answer (never shown as a fact): the connection a pick is for. */
  page?(params: P): Record<string, unknown>;
  /**
   * What the asker gets (may hold a secret on "collect") and what the row
   * keeps (never one). `input` is what the person chose on the page.
   */
  run(
    userId: string,
    params: P,
    input?: unknown,
    context?: RunContext
  ): Promise<{
    result: Record<string, unknown>;
    stored: Json;
    /**
     * What only the approving browser gets, never stored nor handed to the
     * asker ("approve" only): the checkout a billing change is paid at.
     */
    browser?: Record<string, unknown>;
  }>;
  /** Takes back what `run` did, when the owner withdrew while it ran ("collect" only). */
  undo?(userId: string, stored: Json): Promise<void>;
  /**
   * What the asker reads for an approval that ran ("approve" only) and has
   * no recorded result once its run is over (`running` says it no longer
   * can be going: a crash mid-run, or a result that could not be written).
   * Without it the asker reads "approved" until the row expires.
   */
  unrecorded?: {
    running(run: UnrecordedRun<P>): Promise<boolean>;
    result(params: P): Record<string, unknown>;
  };
}

/** What a run knows of the approval it runs for. */
export interface RunContext {
  approvalId: string;
  /**
   * Keeps `stored` as the approval's result now, before the run returns
   * (the store records it again after): a billing change records it while
   * it still holds its lease.
   */
  recordResult(stored: Json): Promise<void>;
}

/** An approval that ran and has no result yet, as `unrecorded.running` reads it. */
export interface UnrecordedRun<P> {
  approvalId: string;
  userId: string;
  params: P;
  /** When the run started (the approval completed). */
  startedAtMs: number;
}

// ---------------------------------------------------------------------------
// A new API key
// ---------------------------------------------------------------------------

/** An agent's key lives 90 days unless it asks for another lifetime (at most a year). */
export const DEFAULT_APPROVED_KEY_DAYS = 90;

interface KeyParams {
  name: string;
  expiresInDays: number;
}

const createApiKey: ActionSpec<KeyParams> = {
  runAt: "collect",
  async parse(input) {
    const body = (input ?? {}) as Record<string, unknown>;
    const name = parseKeyName(body.name);
    if (!name.ok) return name;
    const days = body.expiresInDays ?? DEFAULT_APPROVED_KEY_DAYS;
    if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > MAX_KEY_TTL_DAYS) {
      return {
        ok: false,
        error: `expiresInDays must be a whole number of days from 1 to ${MAX_KEY_TTL_DAYS}`,
      };
    }
    return { ok: true, params: { name: name.name, expiresInDays: days as number } };
  },
  summary: ({ name, expiresInDays }) =>
    `Create an API key named "${name}" with full access to your account for ${days(expiresInDays)}.`,
  details: ({ name, expiresInDays }) => [
    { label: "Key name", value: name },
    { label: "Works for", value: days(expiresInDays) },
    { label: "Access", value: "Everything an API key can do on your account" },
  ],
  async run(userId, { name, expiresInDays }) {
    const created: CreatedApiKey = await createApiKeyForUser(userId, name, expiresInDays);
    return {
      result: { ...created },
      stored: { keyPrefix: created.keyPrefix, expiresAt: created.expiresAt, name: created.name },
    };
  },
  async undo(userId, stored) {
    const prefix = (stored as { keyPrefix?: string } | null)?.keyPrefix;
    if (!prefix) return;
    const { error } = await createAdminClient()
      .from("api_keys")
      .delete()
      .eq("user_id", userId)
      .eq("key_prefix", prefix)
      .is("agent_registration_id", null);
    if (error) throw error;
  },
};

// ---------------------------------------------------------------------------
// A share link: a public, read-only copy of one request
// ---------------------------------------------------------------------------

interface ShareParams {
  requestId: string;
  expiresInDays: ShareExpiryDays;
  hideSensitive: boolean;
  /** For the page: what is being published. */
  method: string;
  path: string;
  /** The slug of the endpoint it was captured on (absent on older approvals). */
  endpoint?: string;
  /**
   * The endpoint's name, cleaned (cleanUntrustedName): the asker can set it,
   * so it is shown apart from the page's own sentences, never inside them.
   */
  endpointName?: string;
  /** When it arrived, ISO 8601 (absent on older approvals). */
  receivedAt?: string;
}

/** The endpoint's name for the page, cleaned, or none when it adds nothing to the slug. */
function endpointName(slug: string, name: string | null): string | undefined {
  const clean = name ? cleanUntrustedName(name, 60) : "";
  return clean && clean !== slug ? clean : undefined;
}

/** "POST / on endpoint abc123", or the request alone on older approvals. */
function shareTarget({ method, path, endpoint }: ShareParams): string {
  return endpoint ? `${method} ${path} on endpoint ${endpoint}` : `${method} ${path}`;
}

const SHARE_REFUSALS = {
  not_found: { status: 404, message: "Request not found" },
  email: { status: 400, message: "Emails cannot be shared" },
  not_owner: { status: 403, message: "Only the endpoint's owner can share its requests" },
  turned_off: { status: 409, message: TURNED_OFF_ERROR },
  limit: {
    status: 409,
    message: "The account has as many live share links as it may. Revoke some first.",
  },
} as const;

const createShareLink: ActionSpec<ShareParams> = {
  runAt: "approve",
  async parse(input, userId) {
    const body = (input ?? {}) as Record<string, unknown>;
    const requestId = body.requestId;
    if (typeof requestId !== "string" || !isUuid(requestId)) {
      return { ok: false, error: "Request not found", status: 404 };
    }
    const expiresInDays = (body.expiresInDays ?? 7) as ShareExpiryDays;
    if (!SHARE_EXPIRY_DAYS.includes(expiresInDays)) {
      return {
        ok: false,
        error: `expiresInDays must be one of ${SHARE_EXPIRY_DAYS.join(", ")}`,
      };
    }
    const request = await getRequestByIdForUser(userId, requestId);
    if (!request) return { ok: false, error: "Request not found", status: 404 };
    if (request.kind === "email") return { ok: false, error: "Emails cannot be shared" };
    // A team member can read the request but not share it: say so now, not
    // after the owner was asked (createRequestShare checks again).
    const { data: endpoint, error } = await createAdminClient()
      .from("endpoints")
      .select("user_id, slug, name, disabled_at")
      .eq("id", request.endpointId)
      .maybeSingle();
    if (error) throw error;
    if (!endpoint || endpoint.user_id !== userId) {
      return { ok: false, error: SHARE_REFUSALS.not_owner.message, status: 403 };
    }
    if (endpoint.disabled_at) {
      return { ok: false, error: SHARE_REFUSALS.turned_off.message, status: 409 };
    }
    return {
      ok: true,
      params: {
        requestId,
        expiresInDays,
        hideSensitive: body.hideSensitive !== false,
        method: request.method,
        path: request.path.slice(0, 200),
        endpoint: endpoint.slug,
        endpointName: endpointName(endpoint.slug, endpoint.name),
        receivedAt: new Date(request.receivedAt).toISOString(),
      },
    };
  },
  summary: (params) =>
    `Publish a read-only copy of the request ${shareTarget(params)} at a public link for ${days(params.expiresInDays)}.`,
  details: ({ method, path, endpoint, endpointName, receivedAt, expiresInDays, hideSensitive }) => [
    { label: "Request", value: `${method} ${path}` },
    ...(endpoint ? [{ label: "Endpoint", value: endpoint }] : []),
    // In quotes, as the asker's own words: whoever holds the key can rename it.
    ...(endpointName ? [{ label: "Endpoint name", value: `\u201c${endpointName}\u201d` }] : []),
    ...(receivedAt
      ? [{ label: "Received", value: `${receivedAt.slice(0, 16).replace("T", " ")} UTC` }]
      : []),
    { label: "Link works for", value: days(expiresInDays) },
    {
      label: "Headers left out",
      value: hideSensitive
        ? "Credentials, signatures and tokens"
        : "Credentials only (signatures and tokens are shown)",
    },
    { label: "Who can see it", value: "Anyone who has the link" },
  ],
  async run(userId, params) {
    const created = await createRequestShare({
      userId,
      requestId: params.requestId,
      expiresInDays: params.expiresInDays,
      hideSensitive: params.hideSensitive,
    });
    if (!created.ok) {
      const refusal = SHARE_REFUSALS[created.error];
      throw new ActionError(refusal.status, refusal.message);
    }
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://webhooks.cc";
    const result = {
      id: created.share.id,
      url: `${appUrl}/s/${created.share.token}`,
      expiresAt: new Date(created.share.expiresAt).toISOString(),
      redactedHeaders: created.share.redactedHeaders,
    };
    // The link is no secret from its owner (listing share links shows it),
    // so the asker reads it from the row.
    return { result, stored: result };
  },
};

// ---------------------------------------------------------------------------
// Removing an inbound domain
// ---------------------------------------------------------------------------

interface DomainParams {
  domainId: string;
  teamId: string | null;
  domain: string;
}

function domainAccount(userId: string, teamId: string | null): DomainAccount {
  return teamId ? { kind: "team", teamId } : { kind: "user", userId };
}

async function canManage(account: DomainAccount, userId: string): Promise<void> {
  try {
    await assertCanManageDomains(account, userId);
  } catch (error) {
    if (error instanceof TeamBillingError) {
      throw new ActionError(error.code === "team_not_found" ? 404 : 403, error.message);
    }
    if (error instanceof DomainError) throw new ActionError(error.status, error.message);
    throw error;
  }
}

const removeDomain: ActionSpec<DomainParams> = {
  runAt: "approve",
  async parse(input, userId) {
    const body = (input ?? {}) as Record<string, unknown>;
    const domainId = body.domainId;
    const teamId = body.teamId ?? null;
    if (typeof domainId !== "string" || !isUuid(domainId)) {
      return { ok: false, error: "Domain not found", status: 404 };
    }
    if (teamId !== null && (typeof teamId !== "string" || !isUuid(teamId))) {
      return { ok: false, error: "Team not found", status: 404 };
    }
    const account = domainAccount(userId, teamId as string | null);
    try {
      await canManage(account, userId);
    } catch (error) {
      if (error instanceof ActionError) {
        return { ok: false, error: error.message, status: error.status };
      }
      throw error;
    }
    const found = (await listDomains(account)).find((d) => d.id === domainId);
    if (!found) return { ok: false, error: "Domain not found", status: 404 };
    return {
      ok: true,
      params: { domainId, teamId: teamId as string | null, domain: found.domain },
    };
  },
  summary: ({ domain }) =>
    `Remove the inbound domain ${domain}: mail to it is refused from then on.`,
  details: ({ domain, teamId }) => [
    { label: "Domain", value: domain },
    { label: "Belongs to", value: teamId ? "A team you own" : "Your account" },
    { label: "Mail to it", value: "Refused once it is removed" },
  ],
  async run(userId, { domainId, teamId, domain }) {
    const account = domainAccount(userId, teamId);
    await canManage(account, userId);
    try {
      await deleteDomain(account, domainId);
    } catch (error) {
      if (error instanceof DomainError) throw new ActionError(error.status, error.message);
      throw error;
    }
    const result = { removed: domain, domainId };
    return { result, stored: result };
  },
};

// ---------------------------------------------------------------------------
// Renaming the account (its display name)
// ---------------------------------------------------------------------------

interface RenameParams {
  name: string | null;
}

const renameAccount: ActionSpec<RenameParams> = {
  runAt: "approve",
  async parse(input) {
    const body = (input ?? {}) as Record<string, unknown>;
    const parsed = parseDisplayName(body.name);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    return { ok: true, params: { name: parsed.value } };
  },
  summary: ({ name }) =>
    name === null
      ? "Clear the account's display name."
      : `Change the account's display name to "${name}".`,
  details: ({ name }) => [{ label: "New display name", value: name ?? "None" }],
  async run(userId, { name }) {
    const saved = await updateDisplayName(userId, name);
    const result = { name: saved };
    return { result, stored: result };
  },
};

// ---------------------------------------------------------------------------
// Deleting a team
// ---------------------------------------------------------------------------

interface TeamDeleteParams {
  teamId: string;
  name: string;
}

/** The team, when `userId` owns it. */
async function ownedTeam(userId: string, teamId: string) {
  const team = (await listTeamsForUser(userId)).find((t) => t.id === teamId);
  return team && team.role === "owner" ? team : null;
}

const deleteTeamAction: ActionSpec<TeamDeleteParams> = {
  runAt: "approve",
  async parse(input, userId) {
    const body = (input ?? {}) as Record<string, unknown>;
    const teamId = body.teamId;
    if (typeof teamId !== "string" || !isUuid(teamId)) {
      return { ok: false, error: "Team not found or not owner", status: 404 };
    }
    const team = await ownedTeam(userId, teamId);
    if (!team) return { ok: false, error: "Team not found or not owner", status: 404 };
    return { ok: true, params: { teamId, name: team.name } };
  },
  summary: ({ name }) =>
    `Delete the team "${cleanTeamName(name)}": its members lose the endpoints shared with it, and this cannot be undone.`,
  async details({ teamId }, userId) {
    // Read now, not when it was asked: a rename since then needed no approval.
    const team = await ownedTeam(userId, teamId);
    if (!team) {
      return [{ label: "Team", value: "This team no longer exists, or is not yours" }];
    }
    const others = Math.max(team.memberCount - 1, 0);
    return [
      { label: "Team", value: cleanTeamName(team.name) },
      { label: "Created", value: new Date(team.createdAt).toISOString().slice(0, 10) },
      { label: "Team id", value: team.id },
      {
        label: "Members",
        value:
          others === 0
            ? "Only you"
            : `${others} ${others === 1 ? "other person loses" : "others lose"} access to it`,
      },
      { label: "Shared endpoints", value: "Stop being shared; they stay with their owners" },
      {
        label: "Subscription",
        value: team.complimentary
          ? "None (complimentary)"
          : team.subscriptionStatus !== null
            ? "Ends now, with the rest of its period"
            : "None",
      },
    ];
  },
  async run(userId, { teamId, name }) {
    let deleted: boolean;
    try {
      deleted = await deleteTeam(userId, teamId);
    } catch (error) {
      // Billing is ended before the team row goes, so a failure leaves the
      // team in place: the approval waits, and approving again tries again.
      reportError("Deleting a team on approval failed", loggablePolarError(error));
      throw new ActionError(502, "The team could not be deleted just now. Try again in a minute.");
    }
    if (!deleted) throw new ActionError(404, "Team not found or not owner");
    const result = { deleted: name, teamId };
    return { result, stored: result };
  },
};

// ---------------------------------------------------------------------------
// Inviting someone to a team
// ---------------------------------------------------------------------------

interface TeamInviteParams {
  teamId: string;
  name: string;
  email: string;
}

/** An address an invite may go to: one @, something on each side, at most 254 characters. */
const INVITE_EMAIL = /^[^\s@]+@[^\s@]+$/;

const inviteToTeam: ActionSpec<TeamInviteParams> = {
  runAt: "approve",
  async parse(input, userId) {
    const body = (input ?? {}) as Record<string, unknown>;
    const teamId = body.teamId;
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!INVITE_EMAIL.test(email) || email.length > 254) {
      return { ok: false, error: "Valid email is required" };
    }
    if (typeof teamId !== "string" || !isUuid(teamId)) {
      return { ok: false, error: "Not authorized", status: 404 };
    }
    const team = await ownedTeam(userId, teamId);
    if (!team) return { ok: false, error: "Not authorized", status: 404 };
    return { ok: true, params: { teamId, name: team.name, email } };
  },
  summary: ({ name, email }) =>
    `Invite ${email} to the team "${cleanTeamName(name)}": webhooks.cc emails them, and accepting takes one of its seats.`,
  async details({ teamId, name, email }, userId) {
    const team = await ownedTeam(userId, teamId);
    return [
      { label: "Team", value: cleanTeamName(team?.name ?? name) },
      { label: "Invite goes to", value: email },
      {
        label: "Seats",
        value: team ? `${team.memberCount} of ${team.seats} taken` : "Unknown",
      },
      { label: "Email", value: "Sent from webhooks.cc when you approve" },
    ];
  },
  async run(userId, { teamId, email }) {
    const created = await createInvite(userId, teamId, email);
    if (created.error || !created.invite) {
      throw new ActionError(400, created.error ?? "The invite could not be made.");
    }
    const result = {
      ...created.invite,
      ...(created.warning ? { warning: created.warning } : {}),
    };
    return { result, stored: result as unknown as Json };
  },
};

// ---------------------------------------------------------------------------
// Connecting a Google account (for Sheets destinations)
// ---------------------------------------------------------------------------

const GOOGLE_ACCESS =
  "Spreadsheets webhooks.cc creates, and ones you choose for it; nothing else in your Drive";

const connectGoogle: ActionSpec<Record<string, never>> = {
  runAt: "browser",
  async parse() {
    if (!googleConfig()) {
      return { ok: false, error: "Google Sheets is not set up on this server.", status: 503 };
    }
    return { ok: true, params: {} };
  },
  summary: () => "Connect a Google account for Google Sheets destinations.",
  details: () => [
    { label: "Next", value: "Google asks you to choose the account and allow access" },
    { label: "Access", value: GOOGLE_ACCESS },
  ],
  async run() {
    // Finished by the Google callback (completeBrowserApproval), never here.
    throw new ActionError(400, "This finishes at Google.");
  },
};

// ---------------------------------------------------------------------------
// Choosing an existing spreadsheet from Drive
// ---------------------------------------------------------------------------

const SPREADSHEET_ID = /^[A-Za-z0-9_-]{20,100}$/;

interface PickParams {
  connectionId: string;
  email: string | null;
}

async function ownConnection(userId: string, connectionId: unknown) {
  if (typeof connectionId !== "string" || !isUuid(connectionId)) return null;
  return (await listGoogleConnections(userId)).find((c) => c.id === connectionId) ?? null;
}

const pickSpreadsheet: ActionSpec<PickParams> = {
  runAt: "approve",
  async parse(input, userId) {
    if (!googleConfig()) {
      return { ok: false, error: "Google Sheets is not set up on this server.", status: 503 };
    }
    const connection = await ownConnection(
      userId,
      ((input ?? {}) as Record<string, unknown>).connectionId
    );
    if (!connection) return { ok: false, error: "Connect a Google account first.", status: 404 };
    return { ok: true, params: { connectionId: connection.id, email: connection.email } };
  },
  summary: ({ email }) =>
    `Choose a spreadsheet in ${email ?? "your Google account"} for Google Sheets destinations.`,
  details: ({ email }) => [
    { label: "Google account", value: email ?? "Google account" },
    { label: "Next", value: "Google's Drive picker opens: choose one spreadsheet" },
    { label: "Access", value: "Only the spreadsheet you choose" },
  ],
  page: ({ connectionId }) => ({ connectionId }),
  async run(userId, { connectionId }, input) {
    const file = ((input ?? {}) as Record<string, unknown>).file;
    if (typeof file !== "string" || !SPREADSHEET_ID.test(file)) {
      throw new ActionError(400, "Choose a spreadsheet in Google's window first.");
    }
    const config = googleConfig();
    if (!config) throw new ActionError(503, "Google Sheets is not set up on this server.");
    const refreshToken = await googleRefreshToken(userId, connectionId);
    if (!refreshToken) throw new ActionError(404, "Connect a Google account first.");
    let tabs: string[];
    try {
      tabs = await sheetTitles(await accessToken(config, refreshToken), file);
    } catch (error) {
      if (error instanceof GoogleError) {
        throw new ActionError(
          error.reconnect ? 409 : 400,
          error.reconnect
            ? "Google no longer accepts this connection. Connect it again."
            : error.message
        );
      }
      // Reading the tabs changes nothing, so any failure gives the approval
      // back to try again rather than ending it without a result.
      throw new ActionError(503, "Google could not be reached. Try again in a moment.");
    }
    const result = { connectionId, spreadsheetId: file, url: spreadsheetUrl(file), tabs };
    return { result, stored: result };
  },
};

// ---------------------------------------------------------------------------
// AI setup: sending picked emails to the model
// ---------------------------------------------------------------------------

interface AssistParams extends AssistInput {
  slug: string;
}

function askLabel(ask: AssistInput["ask"]): string {
  if (ask.kind === "field") return `Find a field "${ask.name}": ${ask.description}`;
  if (ask.kind === "repair") return `Repair the field "${ask.field.name}"`;
  return ask.description ? `Suggest a layout: ${ask.description}` : "Suggest a layout";
}

const aiAssist: ActionSpec<AssistParams> = {
  runAt: "approve",
  async parse(input, userId) {
    const refusal = aiStateRefusal(await aiAssistState());
    if (refusal) {
      return { ok: false, error: refusal.message, status: refusal.status, code: refusal.code };
    }
    const body = (input ?? {}) as Record<string, unknown>;
    if (typeof body.slug !== "string")
      return { ok: false, error: "Endpoint not found", status: 404 };
    const parsed = parseAssistInput(body);
    if (typeof parsed === "string") return { ok: false, error: parsed };
    try {
      const { endpointId } = await assistSamples(userId, body.slug, parsed.requestIds);
      const left = await assistsLeft(endpointId);
      if (left.used >= left.allowed) {
        return {
          ok: false,
          error: `No AI assists left: your plan has ${left.allowed} in 30 days.`,
          status: 429,
        };
      }
    } catch (error) {
      if (error instanceof AssistRefusal) {
        return { ok: false, error: error.message, status: error.status };
      }
      throw error;
    }
    return { ok: true, params: { slug: body.slug, ...parsed } };
  },
  summary: ({ requestIds, slug }) =>
    `Send ${requestIds.length === 1 ? "1 email" : `${requestIds.length} emails`} of the endpoint ${slug} to Anthropic's AI to suggest fields. Nothing is saved until they are applied.`,
  async details({ slug, ask, requestIds }, userId) {
    const facts: ActionDetail[] = [{ label: "Asks", value: askLabel(ask).slice(0, 200) }];
    try {
      const { requests } = await assistSamples(userId, slug, requestIds);
      requests.forEach((request, i) => {
        const email = request.email;
        const subject = email?.subject?.trim() || "(no subject)";
        const from = email?.from?.[0]?.address ?? "unknown sender";
        facts.push({ label: `Email ${i + 1}`, value: `${subject.slice(0, 120)}, from ${from}` });
      });
    } catch (error) {
      const gone = error instanceof AssistRefusal;
      if (!gone) reportError("Reading the emails for an AI setup approval failed", error);
      facts.push({
        label: "Emails",
        value: gone
          ? "Some are no longer kept; approving will fail"
          : "They could not be read just now; reload to see them",
      });
    }
    facts.push(
      { label: "Sent to", value: "Anthropic (subject, sender, recipients, text, headers)" },
      { label: "Never sent", value: "Attachments" },
      { label: "Uses", value: "One AI assist" }
    );
    if ((await aiAssistState()) === "paused") {
      facts.push({
        label: "For now",
        value:
          "AI setup is turned off for a while, so approving fails until it is back. Nothing is sent or used up; you can approve it then, until it expires.",
      });
    }
    return facts;
  },
  async run(userId, { slug, ask, requestIds }) {
    try {
      const result = await runEndpointAssist(userId, slug, { ask, requestIds });
      return { result: { ...result }, stored: result as unknown as Json };
    } catch (error) {
      if (error instanceof AssistRefusal) {
        throw new ActionError(error.status, error.message, null, error.code);
      }
      throw error;
    }
  },
};

// ---------------------------------------------------------------------------
// A billing change: a plan, seats, add-ons, cancelling or keeping a plan
// ---------------------------------------------------------------------------

interface BillingParams extends BillingChangeRequest {
  teamName: string | null;
  quote: BillingQuote;
}

function longDay(isoTime: string | null | undefined): string {
  if (!isoTime) return "the end of the period";
  return new Date(isoTime).toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

function chargeWords(quote: BillingQuote): string {
  if (typeof quote.maxPeriodCents === "number") {
    return `Up to ${formatCents(quote.maxPeriodCents)} per period, billed at the end of each period for what was used; nothing now`;
  }
  if (quote.dueNowCents <= 0) {
    return quote.applies === "checkout"
      ? "Nothing is charged at the checkout"
      : "Nothing is charged now";
  }
  const amount = `${quote.approximate ? "about " : ""}${formatCents(quote.dueNowCents)}`;
  return quote.applies === "checkout"
    ? `${amount}, paid at a checkout`
    : `${amount}, charged to the card on file when you approve`;
}

/**
 * The Account row for a team: its name (the asker can change it) with the
 * facts the asker cannot, read when the page loads.
 */
async function teamAccountValue(
  userId: string,
  teamId: string,
  askedName: string | null
): Promise<string> {
  const fallback = `A team you own, named ${askedName ?? "(no name)"}`;
  try {
    const identity = await loadTeamIdentity(userId, teamId);
    return identity
      ? teamAccountLine(identity)
      : `${fallback}, which is gone or no longer yours: approving changes nothing`;
  } catch (error) {
    reportError("Reading a team for a billing approval failed", error);
    return `${fallback} (its other details could not be read just now; reload to see them)`;
  }
}

const billingChange: ActionSpec<BillingParams> = {
  runAt: "approve",
  async parse(input, userId) {
    const request = parseBillingChangeRequest(input);
    if (!request) return { ok: false, error: "Unknown billing change" };
    try {
      const loaded = await loadBillingQuote(userId, request);
      return {
        ok: true,
        params: { ...request, teamName: loaded.teamName, quote: loaded.at(Date.now()) },
      };
    } catch (error) {
      const refusal = refusalOf(error);
      if (!refusal) throw error;
      return { ok: false, error: refusal.message, status: refusal.status };
    }
  },
  // The sentence never holds the team's name (the asker controls it); the
  // Account row names the team.
  summary: ({ quote }) => {
    const money =
      typeof quote.maxPeriodCents === "number"
        ? " Nothing is charged now."
        : quote.dueNowCents > 0
          ? ` ${quote.approximate ? "About " : ""}${formatCents(quote.dueNowCents)} ${quote.applies === "checkout" ? "is paid at a checkout" : "is charged now"}.`
          : " Nothing is charged now.";
    return `${quote.change}${money}`;
  },
  details: async ({ quote, teamId, teamName }, userId) => {
    const facts: ActionDetail[] = [
      {
        label: "Account",
        value: teamId ? await teamAccountValue(userId, teamId, teamName) : "Your account",
      },
      { label: "Change", value: quote.change },
      {
        label: "When",
        value:
          quote.applies === "renewal"
            ? `At the renewal on ${longDay(quote.effectiveAt)}`
            : quote.applies === "checkout"
              ? "Once paid at the checkout that approving opens"
              : "At once, when you approve",
      },
      { label: "Charged", value: chargeWords(quote) },
    ];
    if (quote.renewalCents !== null) {
      facts.push({
        label: "Then renews at",
        value:
          quote.renewalCents > 0
            ? `${formatCents(quote.renewalCents)}${quote.renewsAt ? ` on ${longDay(quote.renewsAt)}` : ""}`
            : "Nothing (it ends)",
      });
    }
    if (quote.notes.length > 0) facts.push({ label: "Details", value: quote.notes.join(" ") });
    facts.push(
      { label: "Prices", value: "VAT included where it applies" },
      {
        label: "If anything changed",
        value: "Approving changes nothing when the price or the subscription moved since the ask",
      }
    );
    return facts;
  },
  // The approve button names what approving costs.
  page: ({ quote }) => ({
    applies: quote.applies,
    dueNowCents: quote.dueNowCents,
    approximate: quote.approximate,
    ...(typeof quote.maxPeriodCents === "number" ? { maxPeriodCents: quote.maxPeriodCents } : {}),
  }),
  // The run holds the account's lease under the approval's id, and records
  // its result before giving the lease back: with no result, no lease and
  // the start well past, the process died mid-run, after Polar may have
  // made the change.
  unrecorded: {
    running: ({ approvalId, userId, params, startedAtMs }) =>
      billingChangeStillRunning(userId, params.teamId, approvalId, startedAtMs),
    result: ({ quote }) => ({ ...BILLING_OUTCOME_UNKNOWN, change: quote.change }),
  },
  async run(userId, { teamId, change, quote }, _input, context) {
    // The checkout's link goes to the approving browser only: the asker
    // never gets a link that pays on the owner's card.
    const resultOf = (outcome: BillingChangeOutcome) =>
      ({ ...outcome, change: quote.change }) as Record<string, unknown>;
    let run;
    try {
      run = await runBillingChange(
        userId,
        { teamId, change },
        quote,
        context
          ? {
              holder: context.approvalId,
              whileHeld: (made) => context.recordResult(resultOf(made.outcome) as Json),
            }
          : {}
      );
    } catch (error) {
      // Nothing was touched: the approval goes back to pending.
      if (error instanceof BillingChangeRetry) throw new ActionError(error.status, error.message);
      throw error;
    }
    // May or may not have been made: a person checks Polar
    // (/ops/billing lists it).
    if (run.outcome.executed === null) {
      await recordBillingAttention({
        kind: "change_outcome_unknown",
        userId,
        teamId: teamId ?? null,
        targetId: context?.approvalId ?? null,
        details: { change: quote.change },
      });
    }
    const result = resultOf(run.outcome);
    return {
      result,
      stored: result as Json,
      ...(run.checkoutUrl ? { browser: { checkoutUrl: run.checkoutUrl } } : {}),
    };
  },
};

// ---------------------------------------------------------------------------
// Raising an agent spend budget
// ---------------------------------------------------------------------------

interface AgentBudgetParams {
  teamId: string | null;
  teamName: string | null;
  budgetCents: number;
  previousCents: number;
  /** The key that asked, named in the owner's email once it is set. */
  keyId: string | null;
  /** The agent registration that asked with an agent token, which outlives the token. */
  agentRegistrationId?: string | null;
}

const agentBudget: ActionSpec<AgentBudgetParams> = {
  runAt: "approve",
  async parse(input, userId) {
    const body = (input ?? {}) as Record<string, unknown>;
    const teamId = body.teamId ?? null;
    if (teamId !== null && (typeof teamId !== "string" || !isUuid(teamId))) {
      return { ok: false, error: "Team not found or not owner", status: 404 };
    }
    const budgetCents = parseBudgetCents(body.budgetCents);
    if (budgetCents === null) {
      return {
        ok: false,
        error: `Give budgetCents as whole cents from 0 to ${MAX_AGENT_BUDGET_CENTS}`,
      };
    }
    let teamName: string | null = null;
    if (teamId) {
      const team = await ownedTeam(userId, teamId);
      if (!team) return { ok: false, error: "Team not found or not owner", status: 404 };
      teamName = cleanTeamName(team.name);
    }
    const current = await getAgentBudget({ userId, teamId: teamId as string | null });
    if (!current) return { ok: false, error: "Not found", status: 404 };
    if (budgetCents <= current.budgetCents) {
      return { ok: false, error: "That does not raise the budget; lower it without an approval" };
    }
    const keyId = typeof body.keyId === "string" && isUuid(body.keyId) ? body.keyId : null;
    const agentRegistrationId =
      typeof body.agentRegistrationId === "string" && isUuid(body.agentRegistrationId)
        ? body.agentRegistrationId
        : null;
    return {
      ok: true,
      params: {
        teamId: teamId as string | null,
        teamName,
        budgetCents,
        previousCents: current.budgetCents,
        keyId,
        agentRegistrationId,
      },
    };
  },
  // The sentence never holds the team's name, as for billing changes. The
  // budget it is now is read when the page renders (details), not kept from
  // when it was asked: it may have been lowered since.
  summary: ({ teamId, budgetCents }) =>
    `Set the agent budget of ${teamId ? "a team you own" : "your account"} to ${formatCents(budgetCents)} per 30 days.`,
  details: async ({ teamId, teamName, budgetCents }, userId) => {
    const current = await getAgentBudget({ userId, teamId });
    const now = current ? current.budgetCents : null;
    return [
      {
        label: "Account",
        value: teamId ? await teamAccountValue(userId, teamId, teamName) : "Your account",
      },
      { label: "New budget", value: `${formatCents(budgetCents)} before tax, per 30 days` },
      { label: "Now", value: now === null ? "Unknown" : now === 0 ? "Off" : formatCents(now) },
      {
        label: "What it allows",
        value:
          "Your API keys and agent tokens may add seats, or move to the higher monthly plan, charged to the card on file at once, without asking you each time, while what a change charges now plus how much it raises the next renewal fits in what is left. Anything else still needs your approval.",
      },
      { label: "Renewals", value: AGENT_BUDGET_RENEWAL_NOTE },
      { label: "Emails", value: "You are emailed on every change made on the budget." },
    ];
  },
  async run(
    userId,
    { teamId, budgetCents, previousCents, keyId, agentRegistrationId },
    _input,
    context
  ) {
    if (teamId && !(await ownedTeam(userId, teamId))) {
      throw new ActionError(404, "Team not found or not owner");
    }
    const account = { userId, teamId };
    // Set only from the budget it was asked against: one lowered (or
    // turned off) since is the owner's later word, which this never undoes.
    // And only while this approval still stands: a two-factor reset refuses
    // it even while it runs (zero_agent_budgets_for_user).
    const set = await setAgentBudget(
      account,
      budgetCents,
      false,
      previousCents,
      context?.approvalId ?? null
    );
    if (set.status === "changed") {
      // Refused for good: approving it again could never set it, and the
      // asker's poll tells the agent to read the budget and ask again.
      throw new ActionError(
        409,
        `The budget has changed since this was asked (it is ${formatCents(set.previousCents)} now), so it is not set and the request is refused. Ask again if it should still be raised.`,
        BUDGET_CHANGED_RESULT
      );
    }
    if (set.status !== "ok") throw new ActionError(404, "Not found");
    if (set.budgetCents > set.previousCents) {
      const by = `your approval of a request from ${await keyLabel(keyId, agentRegistrationId)}`;
      await emailBudgetSet(account, set.previousCents, set.budgetCents, by).catch((error) =>
        reportError("[agent-budget] the budget email was not sent", error)
      );
    }
    const result = { budgetCents: set.budgetCents, previousCents: set.previousCents };
    return { result, stored: result };
  },
};

function days(count: number): string {
  if (count === 1) return "1 day";
  if (count % 365 === 0) return count === 365 ? "1 year" : `${count / 365} years`;
  return `${count} days`;
}

const ACTIONS: Record<ApprovalAction, ActionSpec<unknown>> = {
  "api_keys.create": createApiKey as ActionSpec<unknown>,
  "request_shares.create": createShareLink as ActionSpec<unknown>,
  "domains.remove": removeDomain as ActionSpec<unknown>,
  "account.rename": renameAccount as ActionSpec<unknown>,
  "google.connect": connectGoogle as ActionSpec<unknown>,
  "google.pick": pickSpreadsheet as ActionSpec<unknown>,
  "ai.assist": aiAssist as ActionSpec<unknown>,
  "teams.delete": deleteTeamAction as ActionSpec<unknown>,
  "teams.invite": inviteToTeam as ActionSpec<unknown>,
  "billing.change": billingChange as ActionSpec<unknown>,
  "billing.agent_budget": agentBudget as ActionSpec<unknown>,
};

export function actionSpec(action: ApprovalAction): ActionSpec<unknown> {
  return ACTIONS[action];
}
