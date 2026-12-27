import { auditUserAction } from "@/lib/audit";
import { authenticateRequestRequireUser } from "@/lib/api-auth";
import { askForBillingChange } from "@/lib/billing/ask";
import { polarFailure } from "@/lib/billing/polar-failure";
import { BillingActionError, resubscribeForUser } from "@/lib/supabase/billing";

export async function POST(request: Request) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;
  // An API key or agent token: the owner approves it first (202).
  const asked = await askForBillingChange(request, auth, null, { kind: "resubscribe" });
  if (asked) return asked;

  try {
    await resubscribeForUser(auth.userId);
    await auditUserAction(request, auth.userId, {
      action: "billing.subscription_resumed",
      status: 200,
    });
    return Response.json({ success: true });
  } catch (error) {
    if (
      error instanceof BillingActionError &&
      (error.code === "no_subscription" || error.code === "not_scheduled")
    ) {
      await auditUserAction(request, auth.userId, {
        action: "billing.subscription_resumed",
        status: 409,
        reason: error.message,
      });
      return Response.json({ error: error.message }, { status: 409 });
    }

    await auditUserAction(request, auth.userId, {
      action: "billing.subscription_resumed",
      status: 500,
    });

    return polarFailure("Billing resubscribe", error, "Failed to reactivate subscription");
  }
}
