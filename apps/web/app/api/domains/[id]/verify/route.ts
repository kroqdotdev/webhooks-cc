import { auditDomain, domainAccount, domainErrorResponse } from "@/lib/domain-route";
import { checkAccountRateLimit } from "@/lib/rate-limit-overrides";
import { verifyDomain } from "@/lib/supabase/inbound-domains";
import { isUuid } from "@/lib/uuid";

/**
 * POST /api/domains/{id}/verify: looks the domain's TXT and MX records up
 * now. Both in place: it is verified and starts receiving mail within about
 * a minute. The answer says which records are still missing.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const context = await domainAccount(request);
  if (context instanceof Response) return context;
  const { id } = await params;
  if (!isUuid(id)) return Response.json({ error: "Domain not found" }, { status: 404 });
  // DNS lookups, per account.
  const limited = await checkAccountRateLimit(
    "domains",
    context.userId,
    `user:domains-verify:${context.userId}`,
    20
  );
  if (limited.response) return limited.response;
  try {
    const result = await verifyDomain(context.account, id);
    if (result.records.txt && result.records.mx) {
      await auditDomain(request, context.userId, context.account, "domain.verified", 200, {
        domain: result.domain.domain,
        // Another account's row lost the domain to this one (its records moved).
        ...(result.tookOver ? { tookOver: true } : {}),
      });
    }
    return Response.json(result);
  } catch (error) {
    return domainErrorResponse(error, "Verifying a domain failed");
  }
}
