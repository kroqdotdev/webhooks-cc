import { isbot } from "isbot";
import { checkRateLimit } from "@/lib/rate-limit";
import { networkBlockFor, networkBlockedResponse } from "@/lib/network-blocks";
import { createGuestEndpoint } from "@/lib/supabase/endpoints";
import { reportError } from "@/lib/observability";
import { SITE_SUBJECT, countDaily } from "@/lib/analytics-counts";
import { SITE_HEADER, parseSite, twoSites } from "@/lib/site";

const ANON_ENDPOINT_RATE_LIMIT_WINDOW_MS = 10 * 60_000;
const ANON_ENDPOINT_RATE_LIMIT_MAX = 20;

export async function POST(request: Request) {
  // Crawlers and scripted clients don't need real endpoints, and letting them
  // create one per page render can exhaust the global ephemeral endpoint cap.
  // The page HTML is identical for everyone — only this side effect is skipped.
  const userAgent = request.headers.get("user-agent");
  if (!userAgent || isbot(userAgent)) {
    return Response.json(
      {
        error: "Guest endpoints aren't created for automated clients. Sign in free instead.",
        code: "automated_client",
      },
      { status: 403 }
    );
  }

  // A blocked network is refused before it counts against the rate limit.
  if (await networkBlockFor(request, "guest_endpoints")) {
    return networkBlockedResponse(
      "Guest endpoints can't be created from your network. Sign in to create endpoints, or write to support@webhooks.cc if you think this is a mistake."
    );
  }

  const rateLimited = await checkRateLimit(
    request,
    "guest-endpoint",
    ANON_ENDPOINT_RATE_LIMIT_MAX,
    ANON_ENDPOINT_RATE_LIMIT_WINDOW_MS
  );
  if (rateLimited) {
    return rateLimited;
  }

  try {
    // Listed on the site it was made on, which it keeps when its guest signs up.
    const site = twoSites() ? parseSite(request.headers.get(SITE_HEADER)) : undefined;
    const endpoint = await createGuestEndpoint(site);
    // Guests have no account to audit: the site counts them, per site.
    countDaily({
      userId: SITE_SUBJECT,
      metric: "guest",
      client: site ?? "webhooks",
      key: "endpoint_created",
    });
    return Response.json({
      ...endpoint,
      requestCount: 0,
    });
  } catch (error) {
    if (error instanceof Error && error.message.includes("Too many active demo endpoints")) {
      return Response.json({ error: error.message }, { status: 429 });
    }

    reportError("Failed to create guest endpoint", error);
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}
