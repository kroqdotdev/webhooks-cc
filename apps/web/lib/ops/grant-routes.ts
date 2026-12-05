import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { parseJsonBodyWith } from "@/lib/request-validation";
import { opsJson } from "@/lib/staff";
import { z } from "zod";
import { CompGrantError, giveCompGrant, parseGrant } from "./comp-grants";

/** POST body of a grant: checked in parseGrant(). */
const grantBody = z.record(z.string(), z.unknown());

/** The grant routes of an account and of a team, which differ only in the owner. */
export async function postGrant(
  request: Request,
  staffId: string,
  owner: { userId: string } | { teamId: string }
): Promise<Response> {
  const parsed = await parseJsonBodyWith(request, grantBody, { respond: opsJson });
  if ("error" in parsed) return parsed.error;
  if (parsed.data.confirm !== true) {
    return opsJson({ error: "Confirm the grant." }, { status: 400 });
  }
  const audit = {
    targetUserId: "userId" in owner ? owner.userId : null,
    teamId: "teamId" in owner ? owner.teamId : null,
  };
  try {
    const input = parseGrant(parsed.data, "userId" in owner ? "account" : "team");
    const { id, amount } = await giveCompGrant(owner, input, staffId);
    // The reason stays on the grant; the audit record keeps what and how much.
    await auditUserAction(request, staffId, {
      action: "ops.comp_granted",
      status: 200,
      ...audit,
      targetId: id,
      metadata:
        input.kind === "plan"
          ? { kind: "plan", plan: input.plan, seats: input.seats ?? null, until: input.until }
          : { kind: input.kind, units: input.units, amount },
    });
    return opsJson({ id });
  } catch (error) {
    const status = error instanceof CompGrantError ? error.status : 500;
    if (!(error instanceof CompGrantError)) reportError("[ops] comp grant failed", error);
    await auditUserAction(request, staffId, {
      action: "ops.comp_granted",
      status,
      ...audit,
      reason: error instanceof CompGrantError ? error.message : undefined,
    });
    return opsJson(
      { error: error instanceof CompGrantError ? error.message : "The grant was not saved." },
      { status }
    );
  }
}
