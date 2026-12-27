import { requestApproval } from "@/lib/approvals/request";
import { checkRateLimit } from "@/lib/rate-limit";
import { trySpendFromBudget } from "./agent-budget";
import type { BillingChange } from "./change";

/** An authenticated caller of a billing route: a session, or an API key or agent token. */
export interface BillingCaller {
  userId: string;
  keyId?: string;
  agentRegistrationId?: string | null;
}

/**
 * The answer a billing route gives an API key or agent token: the change
 * made on the account's agent budget (200) when the budget may pay for it
 * (lib/billing/agent-budget.ts), else a quoted `billing.change` approval
 * (202) for the account's owner, with `budget` saying why the budget did
 * not pay when it was a change it could have. Null for a session, which
 * makes the change at once.
 */
export async function askForBillingChange(
  request: Request,
  caller: BillingCaller,
  teamId: string | null,
  change: BillingChange
): Promise<Response | null> {
  if (!caller.keyId) return null;
  // Each ask reads Polar to quote it, like the quote routes.
  const rateLimited = await checkRateLimit(request, "billing-change-ask", 20);
  if (rateLimited) return rateLimited;
  // Never throws: it answers its own failures, or leaves them to the approval.
  const attempt = await trySpendFromBudget(request, caller, teamId, change);
  if (attempt.kind === "done") return attempt.response;
  const asked = await requestApproval(request, caller, "billing.change", { teamId, change });
  if (attempt.kind !== "fallback" || asked.status !== 202) return asked;
  const body = (await asked.json()) as Record<string, unknown>;
  return Response.json({ ...body, budget: attempt.budget }, { status: 202 });
}
