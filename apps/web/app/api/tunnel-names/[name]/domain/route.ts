import { auditUserAction } from "@/lib/audit";
import { authenticateRequestRequireUser } from "@/lib/api-auth";
import { reportError } from "@/lib/observability";
import { rateLimitedJson } from "@/lib/rate-limit";
import { checkAccountRateLimit } from "@/lib/rate-limit-overrides";
import { readBodyFields } from "@/lib/request-validation";
import { SUSPENDED, sharingSuspended } from "@/lib/tunnels/accounts";
import { sharingOff, tunnelConfig } from "@/lib/tunnels/config";
import { customHostnamesOn } from "@/lib/tunnels/custom-hostnames";
import { clearNameDomain, setNameDomain } from "@/lib/tunnels/domains";
import { tunnelPlanOf } from "@/lib/tunnels/plan";

const LIMIT = 60;
const WINDOW_MS = 10 * 60_000;

async function change(
  request: Request,
  params: Promise<{ name: string }>,
  domain: string | null
): Promise<Response> {
  if (!tunnelConfig() || (domain !== null && !customHostnamesOn())) return sharingOff();
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;
  const name = (await params).name.toLowerCase();

  const rateLimit = await checkAccountRateLimit(
    "sharing",
    auth.userId,
    `tunnel-names-domain:${auth.userId}`,
    LIMIT,
    WINDOW_MS
  );
  if (rateLimit.response) return rateLimit.response;
  const reply = rateLimitedJson(rateLimit);
  try {
    if (domain !== null && (await sharingSuspended(auth.userId)))
      return reply({ error: SUSPENDED }, 403);
    const plan = await tunnelPlanOf(auth.userId);
    if (!plan) return Response.json({ error: "Account not found" }, { status: 404 });
    const result =
      domain === null
        ? await clearNameDomain(auth.userId, plan.teamIds, name)
        : await setNameDomain(auth.userId, plan, name, domain);
    const status = "error" in result ? result.status : 200;
    // Asking before the record is there changes nothing, so it is no event.
    if (!("status" in result && result.status === "dns"))
      await auditUserAction(request, auth.userId, {
        action: domain === null ? "tunnel.name_domain_cleared" : "tunnel.name_domain_set",
        status,
        ...("error" in result ? { reason: result.error } : {}),
        targetId: name.slice(0, 40),
      });
    return reply("error" in result ? { error: result.error } : result, status);
  } catch (error) {
    reportError("Failed to change a tunnel name's domain", error);
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}

/** Shows a kept name's previews at one's own domain: `{domain}`. Ask again for how far it is. */
export async function PUT(request: Request, { params }: { params: Promise<{ name: string }> }) {
  const { domain } = await readBodyFields(request);
  return change(request, params, typeof domain === "string" ? domain : "");
}

/** Takes the domain off a kept name. */
export async function DELETE(request: Request, { params }: { params: Promise<{ name: string }> }) {
  return change(request, params, null);
}
