import { reportError } from "@/lib/observability";
import { listBillingExceptions } from "@/lib/ops/billing-exceptions";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";

/** Billing exceptions: open ones by default, or those marked handled (?view=handled). */
export async function GET(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const view = new URL(request.url).searchParams.get("view") === "handled" ? "handled" : "open";
  try {
    return opsJson(await listBillingExceptions(view));
  } catch (error) {
    reportError("[ops] listing billing exceptions failed", error);
    return opsJson({ error: "Billing exceptions could not be loaded." }, { status: 500 });
  }
}
