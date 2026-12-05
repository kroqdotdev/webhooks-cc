import { revokeConnectedAgent } from "@/lib/agent/claims";
import { sendEmail } from "@/lib/email/mailer";
import { isCaptureDomainAddress } from "@/lib/email-capture";
import { serverEnv } from "@/lib/env";
import { reportError } from "@/lib/observability";
import { isPlainEmailAddress } from "@/lib/request-validation";
import { siteOrigin, type SiteKey } from "@/lib/site";
import { isStaff } from "@/lib/staff";
import { createAdminClient } from "@/lib/supabase/admin";
import { closeRunsWithoutAccess } from "@/lib/tunnels/access";
import { tunnelConfig } from "@/lib/tunnels/config";
import { stopShares } from "@/lib/tunnels/stops";
import { buildAccessChangedEmail, buildEmailChangedEmail, type AccessChange } from "./admin-emails";
import { listCompGrants, type CompGrant } from "./comp-grants";
import { polarDashboardHost, polarLinks, polarOrganizationSlug } from "./polar-dashboard";

/*
 * Account administration for staff (Operations > Accounts): who can reach the
 * account (API keys, connected agents, OAuth grants, sessions), help with
 * signing in (confirmation, password reset, a new email address), and what
 * staff gave it without Polar (lib/ops/comp-grants.ts). Read separately from
 * accountDetail() so the account page's first paint does not wait on GoTrue
 * and Polar.
 */

export class AccountAdminError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
    this.name = "AccountAdminError";
  }
}

export interface AdminApiKey {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

export interface AdminConnection {
  id: string;
  clientName: string | null;
  /** The OAuth client id (a URL for a client metadata document), for OAuth grants. */
  clientId: string | null;
  kind: string;
  connectedAt: string;
  lastUsedAt: string | null;
}

export interface AccountAdmin {
  email: string;
  plan: string;
  emailConfirmedAt: string | null;
  /** How the account signs in: email, google, github... */
  providers: string[];
  createdAt: string | null;
  lastSignInAt: string | null;
  homeSite: SiteKey;
  staff: boolean;
  sessions: { count: number; lastActive: string | null };
  polar: {
    sandbox: boolean;
    customerId: string | null;
    subscriptionId: string | null;
    customerUrl: string | null;
    subscriptionUrl: string | null;
  };
  apiKeys: AdminApiKey[];
  agents: AdminConnection[];
  oauth: AdminConnection[];
  credits: { requests: number; pages: number };
  comp: { plan: string; until: string } | null;
  grants: CompGrant[];
}

export async function accountAdmin(userId: string): Promise<AccountAdmin | null> {
  const admin = createAdminClient();
  const { data: user, error } = await admin
    .from("users")
    .select(
      "id, email, plan, home_site, polar_customer_id, polar_subscription_id, credit_requests, credit_pages, comp_plan, comp_until"
    )
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!user) return null;

  const [authUser, staff, sessions, keys, registrations, grants, slug] = await Promise.all([
    admin.auth.admin.getUserById(userId),
    isStaff(userId),
    admin.rpc("ops_account_sessions", { p_user_id: userId }),
    admin
      .from("api_keys")
      .select("id, name, key_prefix, created_at, last_used_at, expires_at")
      .eq("user_id", userId)
      .is("agent_registration_id", null)
      .order("created_at", { ascending: false }),
    admin
      .from("agent_registrations")
      .select("id, kind, client_name, oauth_client_id, claimed_at")
      .eq("user_id", userId)
      .not("claimed_at", "is", null)
      .is("revoked_at", null)
      .order("claimed_at", { ascending: false }),
    listCompGrants({ userId }),
    user.polar_customer_id || user.polar_subscription_id
      ? polarOrganizationSlug()
      : Promise.resolve(null),
  ]);
  // Without GoTrue's answer the card would show an unconfirmed address.
  if (authUser.error) throw authUser.error;
  if (sessions.error) throw sessions.error;
  if (keys.error) throw keys.error;
  if (registrations.error) throw registrations.error;

  const registrationRows = registrations.data ?? [];
  const lastUsed = new Map<string, string>();
  if (registrationRows.length > 0) {
    const { data: tokens, error: tokenError } = await admin
      .from("api_keys")
      .select("agent_registration_id, last_used_at")
      .in(
        "agent_registration_id",
        registrationRows.map((row) => row.id)
      )
      .not("last_used_at", "is", null);
    if (tokenError) throw tokenError;
    for (const token of tokens ?? []) {
      const id = token.agent_registration_id!;
      const at = token.last_used_at!;
      if (!lastUsed.has(id) || Date.parse(at) > Date.parse(lastUsed.get(id)!)) lastUsed.set(id, at);
    }
  }
  const connections = registrationRows.map((row): AdminConnection => ({
    id: row.id,
    clientName: row.client_name,
    clientId: row.oauth_client_id,
    kind: row.kind,
    connectedAt: row.claimed_at!,
    lastUsedAt: lastUsed.get(row.id) ?? null,
  }));

  const gotrue = authUser.data.user;
  const providers = gotrue?.app_metadata?.providers;
  // The address and its confirmation from the same read: users.email can
  // lag a change GoTrue has made, and its timestamp belongs to GoTrue's.
  return {
    email: gotrue?.email ?? user.email,
    plan: user.plan,
    emailConfirmedAt: gotrue?.email ? (gotrue.email_confirmed_at ?? null) : null,
    providers: Array.isArray(providers) ? providers.map(String) : [],
    createdAt: gotrue?.created_at ?? null,
    lastSignInAt: gotrue?.last_sign_in_at ?? null,
    homeSite: (user.home_site ?? "webhooks") as SiteKey,
    staff,
    sessions: {
      count: Number(sessions.data?.count ?? 0),
      lastActive: sessions.data?.last_active ?? null,
    },
    polar: {
      sandbox: process.env.POLAR_SANDBOX === "true",
      customerId: user.polar_customer_id,
      subscriptionId: user.polar_subscription_id,
      ...polarLinks(
        slug,
        { customerId: user.polar_customer_id, subscriptionId: user.polar_subscription_id },
        polarDashboardHost()
      ),
    },
    apiKeys: (keys.data ?? []).map((key) => ({
      id: key.id,
      name: key.name,
      prefix: key.key_prefix,
      createdAt: key.created_at,
      lastUsedAt: key.last_used_at,
      expiresAt: key.expires_at,
    })),
    agents: connections.filter((row) => row.kind !== "oauth"),
    oauth: connections.filter((row) => row.kind === "oauth"),
    credits: { requests: Number(user.credit_requests), pages: Number(user.credit_pages) },
    comp:
      user.comp_plan && user.comp_until ? { plan: user.comp_plan, until: user.comp_until } : null,
    grants,
  };
}

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------

export type AccessAction = "revoke_keys" | "revoke_agents" | "revoke_oauth" | "sign_out";

export interface ActionResult {
  /** What was done, for staff. */
  message: string;
  /** What did not happen, for staff to finish. */
  warnings: string[];
  /** Whether the owner was emailed; null when staff chose not to. */
  emailed: boolean | null;
  /** For the audit record: counts and ids, never contents. */
  audit: Record<string, unknown>;
}

async function ownerAddress(userId: string): Promise<{ email: string; site: SiteKey } | null> {
  const { data, error } = await createAdminClient()
    .from("users")
    .select("email, home_site")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!data?.email) return null;
  return { email: data.email, site: (data.home_site ?? "webhooks") as SiteKey };
}

/** Sends the access notice; whether it went. Never throws. */
async function tellOwner(userId: string, changes: AccessChange[]): Promise<boolean> {
  try {
    const owner = await ownerAddress(userId);
    if (!owner) return false;
    await sendEmail(
      buildAccessChangedEmail({ to: owner.email, changes, appUrl: siteOrigin(owner.site) })
    );
    return true;
  } catch (error) {
    reportError("[ops] access notice not sent", error);
    return false;
  }
}

/**
 * Revokes the account's API keys (`ids`, or all of them), stopping the
 * shares each opened first, as the owner's own revoke does.
 */
export async function revokeApiKeys(
  userId: string,
  ids: string[] | null
): Promise<{ revoked: number; warnings: string[] }> {
  const admin = createAdminClient();
  let query = admin
    .from("api_keys")
    .select("id")
    .eq("user_id", userId)
    .is("agent_registration_id", null);
  if (ids) query = query.in("id", ids);
  const { data: keys, error } = await query;
  if (error) throw error;
  const keyIds = (keys ?? []).map((key) => key.id);
  if (keyIds.length === 0) {
    throw new AccountAdminError(
      ids ? "Those keys are gone already." : "The account has no API keys.",
      409
    );
  }
  const warnings: string[] = [];
  if (tunnelConfig()) {
    // Every key's shares, even after one fails: the keys are deleted next,
    // so a retry could not reach the shares of a key skipped here.
    let stopFailed = false;
    for (const keyId of keyIds) {
      try {
        await stopShares({ keyId, userId }, "revoked");
      } catch (stopError) {
        reportError("[ops] shares of a revoked key not stopped", stopError);
        stopFailed = true;
      }
    }
    if (stopFailed) {
      warnings.push("Some shares the keys opened were not stopped; stop them under Sharing.");
    }
  }
  const { data: deleted, error: deleteError } = await admin
    .from("api_keys")
    .delete()
    .eq("user_id", userId)
    .is("agent_registration_id", null)
    .in("id", keyIds)
    .select("id");
  if (deleteError) throw deleteError;
  if (tunnelConfig() && (deleted ?? []).length > 0) {
    await closeRunsWithoutAccess().catch((closeError) => {
      reportError("[ops] runs of revoked keys not closed", closeError);
      warnings.push("Runs opened with the keys may still be open; check Sharing.");
    });
  }
  return { revoked: (deleted ?? []).length, warnings };
}

/** Disconnects agents (kind other than oauth) or OAuth grants: `ids`, or every one. */
export async function revokeConnections(
  userId: string,
  which: "agents" | "oauth",
  ids: string[] | null
): Promise<{ revoked: number; failed: number }> {
  const admin = createAdminClient();
  let query = admin
    .from("agent_registrations")
    .select("id, kind")
    .eq("user_id", userId)
    .not("claimed_at", "is", null)
    .is("revoked_at", null);
  query = which === "oauth" ? query.eq("kind", "oauth") : query.neq("kind", "oauth");
  if (ids) query = query.in("id", ids);
  const { data, error } = await query;
  if (error) throw error;
  const rows = data ?? [];
  if (rows.length === 0) {
    throw new AccountAdminError(
      which === "oauth" ? "No OAuth grant to revoke." : "No connected agent to disconnect.",
      409
    );
  }
  let revoked = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      if (await revokeConnectedAgent(userId, row.id)) revoked += 1;
    } catch (revokeError) {
      reportError("[ops] disconnecting an agent failed", revokeError);
      failed += 1;
    }
  }
  return { revoked, failed };
}

export async function signOutEverywhere(userId: string): Promise<number> {
  const { data, error } = await createAdminClient().rpc("ops_sign_out_everywhere", {
    p_user_id: userId,
  });
  if (error) throw error;
  return Number(data ?? 0);
}

/** Runs one access action and, when asked, emails the owner what was done. */
export async function runAccessAction(
  userId: string,
  action: AccessAction,
  ids: string[] | null,
  notify: boolean
): Promise<ActionResult> {
  const warnings: string[] = [];
  let message: string;
  let change: AccessChange | null;
  let audit: Record<string, unknown>;
  switch (action) {
    case "revoke_keys": {
      const result = await revokeApiKeys(userId, ids);
      warnings.push(...result.warnings);
      message = `Revoked ${result.revoked} API ${result.revoked === 1 ? "key" : "keys"}.`;
      change = { kind: "api_keys", count: result.revoked, all: ids === null };
      audit = { revoked: result.revoked, all: ids === null };
      break;
    }
    case "revoke_agents":
    case "revoke_oauth": {
      const which = action === "revoke_oauth" ? "oauth" : "agents";
      const result = await revokeConnections(userId, which, ids);
      if (result.failed > 0) {
        warnings.push(
          `${result.failed} could not be disconnected. Try again; nothing else changed for them.`
        );
      }
      if (result.revoked === 0) {
        throw new AccountAdminError(warnings[0] ?? "Nothing was disconnected.", 502);
      }
      message =
        which === "oauth"
          ? `Revoked ${result.revoked} OAuth ${result.revoked === 1 ? "grant" : "grants"}.`
          : `Disconnected ${result.revoked} ${result.revoked === 1 ? "agent" : "agents"}.`;
      change = { kind: which, count: result.revoked, all: ids === null && result.failed === 0 };
      audit = { kind: which, revoked: result.revoked, failed: result.failed, all: ids === null };
      break;
    }
    case "sign_out": {
      const sessions = await signOutEverywhere(userId);
      message =
        sessions === 0
          ? "There was no session to end; new sign-ins still work."
          : `Ended ${sessions} ${sessions === 1 ? "session" : "sessions"}. Every browser and device must sign in again.`;
      // Nobody was signed out, so there is nothing to tell the owner.
      change = sessions === 0 ? null : { kind: "sessions" };
      audit = { sessions };
      break;
    }
  }
  const emailed = notify && change ? await tellOwner(userId, [change]) : null;
  if (emailed === false) warnings.push("The owner was not emailed. Write to them yourself.");
  return { message, warnings, emailed, audit };
}

// ---------------------------------------------------------------------------
// Signing in
// ---------------------------------------------------------------------------

async function gotrueUser(userId: string) {
  const { data, error } = await createAdminClient().auth.admin.getUserById(userId);
  // Only GoTrue's own "not found" is a missing record; anything else (an
  // outage, a timeout) is worth trying again.
  if (error && error.status !== 404) {
    reportError("[ops] GoTrue user lookup failed", error);
    throw new AccountAdminError("The sign-in service did not answer. Try again.", 503);
  }
  if (error || !data.user) throw new AccountAdminError("The account has no sign-in record.", 404);
  return data.user;
}

/**
 * Asks GoTrue to send the sign-up confirmation again, with its own template
 * and its per-address rate limit, to an account that never confirmed.
 */
export async function resendConfirmation(userId: string): Promise<ActionResult> {
  const user = await gotrueUser(userId);
  if (!user.email) throw new AccountAdminError("The account has no email address.", 409);
  if (user.email_confirmed_at) {
    throw new AccountAdminError("The address is confirmed already. Nothing to resend.", 409);
  }
  const owner = await ownerAddress(userId);
  const { error } = await createAdminClient().auth.resend({
    type: "signup",
    email: user.email,
    options: { emailRedirectTo: `${siteOrigin(owner?.site ?? "webhooks")}/dashboard` },
  });
  if (error) throw gotrueRefusal(error, "The confirmation email could not be sent.");
  return {
    message: `Sent the confirmation email to ${user.email} again.`,
    warnings: [],
    emailed: true,
    audit: {},
  };
}

/** Sends a password reset link through GoTrue, as the login page's "Forgot password" does. */
export async function sendPasswordReset(userId: string): Promise<ActionResult> {
  const user = await gotrueUser(userId);
  if (!user.email) throw new AccountAdminError("The account has no email address.", 409);
  const owner = await ownerAddress(userId);
  const { error } = await createAdminClient().auth.resetPasswordForEmail(user.email, {
    redirectTo: `${siteOrigin(owner?.site ?? "webhooks")}/auth/reset-password`,
  });
  if (error) throw gotrueRefusal(error, "The reset link could not be sent.");
  return {
    message: `Sent a password reset link to ${user.email}. It works once, for an hour.`,
    warnings: [],
    emailed: true,
    audit: {},
  };
}

function gotrueRefusal(error: { message?: string; status?: number }, fallback: string) {
  if (error.status === 429) {
    return new AccountAdminError(
      "GoTrue sent this address an email moments ago and refuses another for now. Wait a minute and try again.",
      429
    );
  }
  reportError("[ops] GoTrue refused an email", error);
  return new AccountAdminError(fallback, 502);
}

/** Why an address cannot be an account's email, or null when it can. */
export async function refusedAccountEmail(address: string): Promise<string | null> {
  if (!isPlainEmailAddress(address)) return "That is not an email address.";
  if (isCaptureDomainAddress(address, serverEnv().EMAIL_CAPTURE_DOMAIN)) {
    return "Addresses at the capture domain can be read through webhooks.cc itself, so they can never be an account's email.";
  }
  const domain = address
    .slice(address.lastIndexOf("@") + 1)
    .toLowerCase()
    .replace(/\.+$/, "");
  const { data, error } = await createAdminClient()
    .from("inbound_domains")
    .select("id")
    .eq("domain", domain)
    .eq("status", "verified")
    .limit(1);
  if (error) throw error;
  if ((data ?? []).length > 0) {
    return "That domain receives its mail through webhooks.cc, so its addresses can never be an account's email.";
  }
  return null;
}

/**
 * Moves the account to a new address, confirmed at once, for someone who
 * lost the old mailbox and proved who they are another way. The database
 * refuses capture-domain and verified-inbound-domain addresses (migration
 * 00072) and keeps users.email in step (handle_new_user()); both addresses
 * are told.
 */
export async function changeAccountEmail(
  userId: string,
  rawAddress: string
): Promise<ActionResult> {
  const address = rawAddress.trim().toLowerCase();
  const refused = await refusedAccountEmail(address);
  if (refused) throw new AccountAdminError(refused);
  if (await isStaff(userId)) {
    throw new AccountAdminError(
      "A staff account's email is changed by its owner under Account, never here.",
      403
    );
  }
  const user = await gotrueUser(userId);
  const oldAddress = user.email ?? "";
  if (oldAddress.toLowerCase() === address) {
    throw new AccountAdminError("That is the account's address already.", 409);
  }
  const admin = createAdminClient();
  // GoTrue stores addresses in lower case, and users.email mirrors it; GoTrue
  // refuses a taken address below too, so this only gives the clearer answer.
  const { data: taken, error: takenError } = await admin
    .from("users")
    .select("id")
    .eq("email", address)
    .neq("id", userId)
    .limit(1);
  if (takenError) throw takenError;
  if ((taken ?? []).length > 0) {
    throw new AccountAdminError("Another account uses that address.", 409);
  }

  const { error } = await admin.auth.admin.updateUserById(userId, {
    email: address,
    email_confirm: true,
  });
  if (error) {
    if (error.status === 422 || /already/i.test(error.message)) {
      throw new AccountAdminError("Another account uses that address.", 409);
    }
    reportError("[ops] changing an account's email failed", error);
    throw new AccountAdminError("GoTrue did not take the new address. Nothing changed.", 502);
  }

  const warnings: string[] = [];
  const { data: mirrored, error: mirrorError } = await admin
    .from("users")
    .select("email, home_site")
    .eq("id", userId)
    .maybeSingle();
  if (mirrorError || mirrored?.email?.toLowerCase() !== address) {
    reportError("[ops] users.email not in step after an email change", mirrorError ?? undefined);
    warnings.push("The account row still shows the old address. Tell an engineer.");
  }
  const appUrl = siteOrigin((mirrored?.home_site ?? "webhooks") as SiteKey);
  let sent = 0;
  for (const side of ["new", "old"] as const) {
    if (side === "old" && !oldAddress) continue;
    try {
      await sendEmail(
        buildEmailChangedEmail({
          to: side === "new" ? address : oldAddress,
          side,
          oldAddress,
          newAddress: address,
          appUrl,
        })
      );
      sent += 1;
    } catch (sendError) {
      reportError("[ops] email change notice not sent", sendError);
      warnings.push(
        `The notice to the ${side} address did not go. Write to ${side === "new" ? address : oldAddress} yourself.`
      );
    }
  }
  return {
    message: `The account signs in as ${address} now.`,
    warnings,
    emailed: sent > 0,
    audit: { notified: sent },
  };
}
