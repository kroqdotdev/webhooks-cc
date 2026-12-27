import type { MockResponse, ResponseRule } from "@webhooks-cc/sdk";
import { authenticateRequestRequireUser } from "@/lib/api-auth";
import { jsonObject } from "@/lib/forwarding/destination-routes";
import { sampleHttpRequest } from "@/lib/forwarding/sample";
import { applyRateLimitHeaders, checkRateLimitWithInfo, rateLimitedJson } from "@/lib/rate-limit";
import { validateMockResponseField, validateResponseRules } from "@/lib/request-validation";
import { previewResponse } from "@/lib/response-preview";
import { getEndpointBySlugForUser } from "@/lib/supabase/endpoints";
import { getNewestRetainedRequestId, getRetainedRequestsByIds } from "@/lib/supabase/requests";
import { resolveEndpointAccess } from "@/lib/supabase/teams-endpoints";
import { reportError } from "@/lib/observability";
import { isOptionalUuid } from "@/lib/uuid";
import { forAccount } from "@/lib/thread";

/**
 * What a sender would get back: runs the endpoint's response rules against a
 * captured request (`requestId`, by default the newest HTTP request, or a
 * sample when there is none) and fills in the placeholders, without sending
 * anything. `mockResponse` and `responseRules` in the body try unsaved
 * settings; left out, the saved ones apply. Anyone who can edit the
 * endpoint's responses can preview them.
 */
export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;
  const { slug } = await params;

  const rateLimit = await checkRateLimitWithInfo(request, "response-preview", 120);
  if (rateLimit.response) return rateLimit.response;
  const reply = rateLimitedJson(rateLimit);

  const access = await resolveEndpointAccess(auth.userId, slug);
  if (!access) return reply({ error: "Endpoint not found" }, 404);

  const body = await jsonObject(request, 64 * 1024);
  if (body instanceof Response) return applyRateLimitHeaders(body, rateLimit);
  if (!isOptionalUuid(body.requestId)) {
    return reply({ error: "requestId must be a request id." }, 400);
  }
  const mockCheck = validateMockResponseField(body.mockResponse);
  if (!mockCheck.valid) return applyRateLimitHeaders(mockCheck.response, rateLimit);
  const rulesCheck = validateResponseRules(body.responseRules);
  if (!rulesCheck.valid) return applyRateLimitHeaders(rulesCheck.response, rateLimit);

  try {
    const endpoint = await getEndpointBySlugForUser(access.ownerId, slug);
    if (!endpoint) return reply({ error: "Endpoint not found" }, 404);

    let source = null;
    if (typeof body.requestId === "string") {
      [source] = await getRetainedRequestsByIds(endpoint.id, [body.requestId]);
      if (!source || source.endpointId !== endpoint.id) {
        return reply({ error: "That request is not on this endpoint." }, 404);
      }
    } else {
      const newestId = await getNewestRetainedRequestId(endpoint.id, "http");
      [source] = newestId ? await getRetainedRequestsByIds(endpoint.id, [newestId]) : [];
    }
    const sample = !source;
    const target = source ?? sampleHttpRequest(endpoint.id);

    const preview = await forAccount(auth.userId, () =>
      previewResponse(
        {
          mockResponse:
            "mockResponse" in body
              ? ((body.mockResponse as MockResponse | null) ?? null)
              : (endpoint.mockResponse ?? null),
          responseRules:
            "responseRules" in body
              ? ((body.responseRules as ResponseRule[] | null) ?? null)
              : ((endpoint.responseRules as ResponseRule[] | undefined) ?? null),
        },
        target,
        { slug: endpoint.slug, name: endpoint.name ?? null }
      )
    );
    return reply({
      ...preview,
      request: {
        id: sample ? null : target.id,
        method: target.method,
        path: target.path,
        receivedAt: target.receivedAt,
        sample,
      },
    });
  } catch (error) {
    reportError("Response preview failed", error);
    return reply({ error: "Internal server error" }, 500);
  }
}
