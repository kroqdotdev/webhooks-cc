import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { reasonOf } from "@/lib/moderation/categories";
import { findOrphanBans, moderationOverview } from "@/lib/moderation/overview";
import { blockDomain, normalizeBlockedDomain, unblockDomain } from "@/lib/moderation/signup";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { createAdminClient } from "@/lib/supabase/admin";
import { opsBody } from "@/lib/tunnels/ops-request";
import { isUuid } from "@/lib/uuid";

/** Everything moderated now, where GoTrue disagrees, and the sign-up block list. */
export async function GET(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  try {
    return opsJson(await moderationOverview());
  } catch (error) {
    reportError("[ops] reading the moderation overview failed", error);
    return opsJson({ error: "The moderation page could not be loaded." }, { status: 500 });
  }
}

/**
 * - `find_bans` with `email`: the bans without an account that the address
 *   matches (for an appeal that came by email). The address goes in the
 *   body, never the URL, and is neither stored nor logged.
 * - `lift_ban` with `banId`, `reason`, `confirm: true`: deletes the hash of
 *   a banned address whose account is gone, so it can sign up again. (A ban
 *   with its account is lifted from the account.)
 * - `block_domain` with `domain` and an optional `reason`: refuses new
 *   accounts at it and under it. Existing accounts are not touched.
 * - `unblock_domain` with `domain`.
 */
export async function POST(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const body = await opsBody(request);
  if (body instanceof Response) return body;
  const action = typeof body.action === "string" ? body.action : "";
  const answer = async (message: string) => {
    try {
      return opsJson({ ok: true, message, overview: await moderationOverview() });
    } catch (error) {
      reportError("[ops] rereading the moderation overview failed", error);
      return opsJson({ ok: true, message, overview: null });
    }
  };

  try {
    if (action === "find_bans") {
      const email = typeof body.email === "string" ? body.email.trim() : "";
      if (!email.includes("@") || email.length > 320)
        return opsJson({ error: "Give the email address." }, { status: 400 });
      return opsJson({ bans: await findOrphanBans(email) });
    }

    if (action === "lift_ban") {
      if (body.confirm !== true) return opsJson({ error: "Confirm the action." }, { status: 400 });
      const banId = typeof body.banId === "string" && isUuid(body.banId) ? body.banId : null;
      if (!banId) return opsJson({ error: "Not found" }, { status: 404 });
      const reason = reasonOf(body.reason);
      if (!reason)
        return opsJson(
          { error: "Write the reason, 10 to 2,000 characters, in your own words." },
          { status: 400 }
        );
      const { data: ban, error } = await createAdminClient()
        .from("banned_emails")
        .select("user_id")
        .eq("id", banId)
        .maybeSingle();
      if (error) throw error;
      if (!ban) return opsJson({ error: "That ban is gone already." }, { status: 409 });
      if (ban.user_id)
        return opsJson(
          { error: "Its account still exists: lift the ban from the account's page." },
          { status: 409 }
        );
      const { data: lifted, error: liftError } = await createAdminClient().rpc("ops_lift_ban", {
        p_ban_id: banId,
        p_reason: reason,
        p_staff_id: auth.userId,
      });
      if (liftError) throw liftError;
      if (!lifted) return opsJson({ error: "That ban is gone already." }, { status: 409 });
      await auditUserAction(request, auth.userId, {
        action: "ops.account_ban_lifted",
        status: 200,
        targetId: banId,
        metadata: { accountGone: true },
      });
      return answer("Ban lifted: the address can sign up again.");
    }

    if (action === "block_domain" || action === "unblock_domain") {
      const domain = normalizeBlockedDomain(body.domain);
      if (!domain) return opsJson({ error: "Give a domain, like example.com." }, { status: 400 });
      if (action === "block_domain") {
        const reason =
          typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : null;
        if (reason && reason.length > 500)
          return opsJson({ error: "Keep the reason under 500 characters." }, { status: 400 });
        const added = await blockDomain(domain, reason, auth.userId);
        if (!added) return opsJson({ error: `${domain} is blocked already.` }, { status: 409 });
        await auditUserAction(request, auth.userId, {
          action: "ops.signup_domain_blocked",
          status: 200,
          targetId: domain,
        });
        return answer(`New accounts at ${domain} and its subdomains are refused now.`);
      }
      if (!(await unblockDomain(domain)))
        return opsJson({ error: `${domain} is not blocked.` }, { status: 409 });
      await auditUserAction(request, auth.userId, {
        action: "ops.signup_domain_unblocked",
        status: 200,
        targetId: domain,
      });
      return answer(`${domain} can be used to sign up again.`);
    }

    return opsJson({ error: "Unknown action." }, { status: 400 });
  } catch (error) {
    reportError("[ops] a moderation action failed", error);
    return opsJson({ error: "The action failed. Reload to see what changed." }, { status: 500 });
  }
}
