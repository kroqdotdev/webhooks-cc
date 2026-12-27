import { authenticateRequestRequireUser } from "@/lib/api-auth";
import { sendTestDelivery } from "@/lib/forwarding/destination-delivery";
import { ownedEndpoint } from "@/lib/forwarding/destination-routes";
import { checkRateLimitWithInfo, rateLimitedJson } from "@/lib/rate-limit";
import { listDestinations, primaryDestination } from "@/lib/supabase/destinations";
import { reportError } from "@/lib/observability";
import { isTurnedOff, TURNED_OFF_ERROR } from "@/lib/supabase/teams-endpoints";

/**
 * Sends one delivery to the primary destination (what the endpoint's old
 * forwardUrl field stands for) now, exactly as a real one would go out, and
 * reports what came back: the endpoint's newest request of the chosen kind
 * (`{ kind: "http" | "email" }`, by default whichever the destination takes),
 * or a sample when it has none yet. Nothing is queued or retried. Each
 * destination has a test of its own at /destinations/{id}/test.
 */
export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;
  const { slug } = await params;

  const rateLimit = await checkRateLimitWithInfo(request, "forwarding-test", 10);
  if (rateLimit.response) return rateLimit.response;
  const reply = rateLimitedJson(rateLimit);

  let requested: unknown;
  try {
    const text = await request.text();
    requested = text ? (JSON.parse(text) as { kind?: unknown }).kind : undefined;
  } catch {
    return reply({ error: "Send JSON, or no body." }, 400);
  }
  if (requested !== undefined && requested !== "http" && requested !== "email") {
    return reply({ error: 'kind must be "http" or "email".' }, 400);
  }

  try {
    const endpoint = await ownedEndpoint(auth.userId, slug);
    if (!endpoint) return reply({ error: "Endpoint not found" }, 404);
    if (await isTurnedOff(endpoint.id)) return reply({ error: TURNED_OFF_ERROR }, 409);
    const destination = primaryDestination(await listDestinations(endpoint.id));
    if (!destination) return reply({ error: "Save a forwarding URL first." }, 400);
    const test = await sendTestDelivery(auth.userId, endpoint, destination, {
      kind: requested as "http" | "email" | undefined,
    });
    if ("error" in test) return reply({ error: test.error }, test.status);
    return reply(test.answer);
  } catch (error) {
    reportError("Test delivery failed", error);
    return reply({ error: "Internal server error" }, 500);
  }
}
