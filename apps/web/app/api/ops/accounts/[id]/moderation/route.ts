import { AbuseActionError } from "@/lib/abuse/actions";
import { auditUserAction, type AuditAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { isModerationCategory, reasonOf } from "@/lib/moderation/categories";
import {
  accountModeration,
  moderateAccount,
  repairMismatch,
  type AccountAction,
} from "@/lib/moderation/accounts";
import { confirmsEmail, deleteAccountByStaff } from "@/lib/moderation/deletion";
import { sendAccountDeleted, utcMoment } from "@/lib/moderation/notices";
import { loggablePolarError } from "@/lib/polar";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { AccountDeletionBillingError } from "@/lib/supabase/account";
import { createAdminClient } from "@/lib/supabase/admin";
import { opsBody } from "@/lib/tunnels/ops-request";
import { isUuid } from "@/lib/uuid";

type Params = { params: Promise<{ id: string }> };

/** The account's moderation state, its history, and where GoTrue disagrees. */
export async function GET(request: Request, { params }: Params) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  try {
    const moderation = await accountModeration(id);
    return moderation ? opsJson({ moderation }) : opsJson({ error: "Not found" }, { status: 404 });
  } catch (error) {
    reportError("[ops] reading an account's moderation failed", error);
    return opsJson({ error: "The moderation state could not be loaded." }, { status: 500 });
  }
}

const AUDIT: Record<string, AuditAction> = {
  suspend: "ops.account_suspended",
  timeout: "ops.account_timed_out",
  ban: "ops.account_banned",
  change: "ops.account_suspension_changed",
  lift: "ops.account_suspension_lifted",
  unban: "ops.account_ban_lifted",
};

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Staff moderate the account. Every action needs `confirm: true`.
 * - `suspend`, `timeout` (with `until`, an ISO time), `ban` (optionally
 *   `deleteAccount` with `confirmEmail`, the account's address typed out),
 *   each with `category` and `reason`, and `email` for a statement of
 *   reasons (never for child sexual abuse). On a suspended account,
 *   `suspend` and `timeout` change its end.
 * - `lift` with `reason`, and `email` for a notice that access is back.
 * - `repair` with `how` ("suspend", "unban" or "reban") where the app and
 *   GoTrue disagree ("reban" also sets a ban that ends at the wrong time).
 * - `delete` with `confirmEmail` and `email` (tell the person it was done):
 *   the owner's own deletion, for an erasure request.
 */
export async function POST(request: Request, { params }: Params) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const { id } = await params;
  if (!isUuid(id)) return opsJson({ error: "Not found" }, { status: 404 });
  const body = await opsBody(request);
  if (body instanceof Response) return body;
  if (body.confirm !== true) return opsJson({ error: "Confirm the action." }, { status: 400 });
  const action = typeof body.action === "string" ? body.action : "";
  const answer = async (message: string, extra: Record<string, unknown> = {}) => {
    let moderation = null;
    try {
      moderation = await accountModeration(id);
    } catch (error) {
      reportError("[ops] rereading an account's moderation failed", error);
    }
    return opsJson({ ok: true, message, moderation, ...extra });
  };

  try {
    if (action === "repair") {
      const how =
        body.how === "suspend" || body.how === "unban" || body.how === "reban" ? body.how : null;
      if (!how) return opsJson({ error: "Say how to repair it." }, { status: 400 });
      const { warnings } = await repairMismatch(id, how, auth.userId);
      await auditUserAction(request, auth.userId, {
        action: "ops.moderation_repaired",
        status: warnings.length > 0 ? 502 : 200,
        targetUserId: id,
        metadata: { how },
      });
      if (warnings.length > 0) return opsJson({ error: warnings.join(" ") }, { status: 502 });
      return answer(
        how === "suspend"
          ? "Suspended here too, until someone lifts it; GoTrue's ban now lasts as long. The owner was not emailed."
          : how === "unban"
            ? "GoTrue's ban is lifted; the account can sign in."
            : "GoTrue's ban now matches the suspension."
      );
    }

    if (action === "delete") {
      const { data: user, error } = await createAdminClient()
        .from("users")
        .select("email")
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      if (!user) return opsJson({ error: "That account is gone." }, { status: 404 });
      if (!confirmsEmail(body.confirmEmail, user.email))
        return opsJson(
          { error: "Type the account's email address to confirm the deletion." },
          { status: 400 }
        );
      const deletionReason = reasonOf(body.reason);
      if (!deletionReason)
        return opsJson(
          { error: "Write the reason, 10 to 2,000 characters, in your own words." },
          { status: 400 }
        );
      // Deleted only while the account still has the address confirmed, which
      // is the one told.
      const gone = await deleteAccountByStaff(id, body.confirmEmail as string);
      let told = false;
      if (body.email === true) {
        try {
          await sendAccountDeleted(gone.email);
          told = true;
        } catch (sendError) {
          // The mailer's error, never the address (reportError redacts it too).
          reportError(
            "[ops] deletion notice not sent",
            sendError instanceof Error ? sendError.message : "send failed"
          );
        }
      }
      // Logged once it is done; the row loses its account with the account and
      // is deleted a year later (moderation_log_cleanup()).
      const { data: logRow, error: logError } = await createAdminClient()
        .from("moderation_actions")
        .insert({
          user_id: null,
          action: "delete_account",
          reason: deletionReason,
          staff_id: auth.userId,
          owner_emailed: told,
        })
        .select("id")
        .maybeSingle();
      if (logError) reportError("[ops] a staff deletion was not logged", logError);
      await auditUserAction(request, auth.userId, {
        action: "ops.account_deleted",
        status: 200,
        targetUserId: id,
        metadata: { emailed: told, logId: logRow?.id ?? null },
      });
      return opsJson({
        ok: true,
        deleted: true,
        message:
          "Account deleted, with its endpoints, captures and owned teams; its subscriptions were revoked." +
          (body.email === true
            ? told
              ? " The person was emailed."
              : " The email to the person did not go; write to them yourself."
            : ""),
      });
    }

    if (action !== "suspend" && action !== "timeout" && action !== "ban" && action !== "lift")
      return opsJson({ error: "Unknown action." }, { status: 400 });

    const reason = reasonOf(body.reason);
    if (!reason)
      return opsJson(
        { error: "Write the reason, 10 to 2,000 characters, in your own words." },
        { status: 400 }
      );
    const category = isModerationCategory(body.category) ? body.category : null;
    if (!category && action !== "lift")
      return opsJson({ error: "Pick what the account broke." }, { status: 400 });
    let until: Date | null = null;
    if (action === "timeout") {
      until = typeof body.until === "string" ? new Date(body.until) : null;
      if (!until || Number.isNaN(until.getTime()))
        return opsJson({ error: "Pick when the timeout ends." }, { status: 400 });
    }
    const deleteAccount = action === "ban" && body.deleteAccount === true;
    if (deleteAccount) {
      const { data: user, error } = await createAdminClient()
        .from("users")
        .select("email")
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      if (!user || !confirmsEmail(body.confirmEmail, user.email))
        return opsJson(
          { error: "Type the account's email address to confirm deleting it." },
          { status: 400 }
        );
    }

    const result = await moderateAccount({
      userId: id,
      action: action as AccountAction,
      until,
      category: category ?? "other",
      reason,
      staffId: auth.userId,
      email: body.email === true,
      deleteAccount,
      confirmEmail: deleteAccount ? (body.confirmEmail as string) : undefined,
    });
    await auditUserAction(request, auth.userId, {
      action: AUDIT[result.logged] ?? "ops.account_suspension_changed",
      status: 200,
      targetUserId: id,
      metadata: {
        category,
        until: result.until,
        endpoints: result.endpoints,
        emailed: result.emailed,
        incomplete: result.warnings.length > 0,
        ...(deleteAccount ? { deleted: result.deleted } : {}),
      },
    });
    if (deleteAccount) {
      // The deletion is its own event, failed or done; the ban stands either way.
      await auditUserAction(request, auth.userId, {
        action: "ops.account_deleted",
        status: result.deleted ? 200 : 502,
        targetUserId: id,
        metadata: { ban: true },
      });
    }

    let message: string;
    if (result.logged === "lift" || result.logged === "unban") {
      message =
        (result.logged === "unban"
          ? "Ban lifted; its address can sign up again. "
          : "Suspension lifted. ") +
        `${plural(result.endpoints, "endpoint", "endpoints")} back on; endpoints staff turned off on their own stay off.`;
    } else if (result.logged === "change") {
      message = result.until
        ? `The suspension now ends ${utcMoment(new Date(result.until))}.`
        : "The suspension now lasts until it is lifted.";
    } else {
      const what =
        result.logged === "ban"
          ? "Account banned: its address cannot sign up again."
          : result.logged === "timeout" && result.until
            ? `Account timed out until ${utcMoment(new Date(result.until))}.`
            : "Account suspended.";
      message = result.started
        ? `${what} ${plural(result.endpoints, "endpoint", "endpoints")} turned off` +
          (result.sharesStopped
            ? `, ${plural(result.sharesStopped, "live share", "live shares")} stopped.`
            : ".")
        : what;
      if (result.deleted) message += " The account was deleted; the ban stays.";
    }
    if (body.email === true) {
      message += result.emailed
        ? " The owner was emailed."
        : category === "csam" || result.withheld
          ? " The owner was not emailed: the person is never told of a restriction for child sexual abuse."
          : " No email went to the owner (no address, or the send failed); write to them yourself.";
    }
    message += result.warnings.map((warning) => ` ${warning}`).join("");
    return answer(message, { deleted: result.deleted });
  } catch (error) {
    if (error instanceof AbuseActionError)
      return opsJson({ error: error.message }, { status: error.status });
    if (error instanceof AccountDeletionBillingError) {
      reportError(
        "[ops] staff account deletion blocked by billing",
        loggablePolarError(error.cause)
      );
      await auditUserAction(request, auth.userId, {
        action: "ops.account_deleted",
        status: 409,
        targetUserId: id,
        metadata: { code: error.code },
      });
      return opsJson(
        {
          error:
            "Polar did not cancel a subscription, so nothing was deleted. Try again in a moment, or end the subscription in Polar first.",
        },
        { status: 409 }
      );
    }
    reportError("[ops] moderating an account failed", error);
    if (action === "delete") {
      // A deletion that failed partway may already have removed captures.
      await auditUserAction(request, auth.userId, {
        action: "ops.account_deleted",
        status: 500,
        targetUserId: id,
        metadata: { failed: true },
      });
    }
    return opsJson({ error: "The action failed. Reload to see what changed." }, { status: 500 });
  }
}
