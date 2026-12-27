import { auditUserAction } from "@/lib/audit";
import { authenticateSessionRequest } from "@/lib/api-auth";
import { polarFailure } from "@/lib/billing/polar-failure";
import { BillingActionError, createCheckoutForUser } from "@/lib/supabase/billing";
import { readBodyFields } from "@/lib/request-validation";

export async function POST(request: Request) {
  const auth = await authenticateSessionRequest(request);
  if (!auth.success) return auth.response;

  // { plan?: "pro" | "business", interval?: "month" | "year" }; Pro monthly when left out.
  // An empty body, or one that cannot be read, is Pro.
  const body = await readBodyFields(request);
  const plan = body.plan === undefined ? "pro" : body.plan;
  const interval = body.interval === undefined ? "month" : body.interval;
  if ((plan !== "pro" && plan !== "business") || (interval !== "month" && interval !== "year")) {
    return Response.json({ error: "Unknown plan or interval" }, { status: 400 });
  }

  try {
    const url = await createCheckoutForUser(auth.userId, plan, interval);
    await auditUserAction(request, auth.userId, {
      action: "billing.checkout_started",
      status: 200,
      metadata: { plan, interval },
    });
    return Response.json({ url });
  } catch (error) {
    if (
      error instanceof BillingActionError &&
      ["already_pro", "already_subscribed", "not_offered"].includes(error.code)
    ) {
      await auditUserAction(request, auth.userId, {
        action: "billing.checkout_started",
        status: 409,
        reason: error.message,
      });
      return Response.json({ error: error.message }, { status: 409 });
    }

    await auditUserAction(request, auth.userId, {
      action: "billing.checkout_started",
      status: 500,
    });

    return polarFailure("Billing checkout", error, "Failed to start checkout");
  }
}
