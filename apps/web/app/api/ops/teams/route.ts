import { reportError } from "@/lib/observability";
import { searchTeams } from "@/lib/ops/teams";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";

/** Teams by name or id; the newest without a query. */
export async function GET(request: Request) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const q = (new URL(request.url).searchParams.get("q") ?? "").slice(0, 200);
  try {
    return opsJson(await searchTeams(q));
  } catch (error) {
    reportError("[ops] team search failed", error);
    return opsJson({ error: "The search failed." }, { status: 500 });
  }
}
