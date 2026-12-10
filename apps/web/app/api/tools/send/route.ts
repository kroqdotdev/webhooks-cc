import { createHmac } from "node:crypto";
import { sendOptions } from "@/lib/forwarding/config";
import { sendForward } from "@/lib/forwarding/send";
import { networkBlockFor } from "@/lib/network-blocks";
import { reportError } from "@/lib/observability";
import { switchedOff } from "@/lib/ops/switches";
import { checkRateLimitByKeyWithInfo, getClientIp, peekRateLimitByKey } from "@/lib/rate-limit";
import { mailhooksOrigin, webhooksOrigin } from "@/lib/site";
import { createAdminClient } from "@/lib/supabase/admin";
import { handleToolSend } from "@/lib/tools/send-server";

/**
 * The free webhook sender and Zapier webhook tester (/tools): sends one
 * request and returns the answer. The safeguards and the reasons for them
 * are in lib/tools/send-server.ts.
 */
export async function POST(request: Request) {
  try {
    return await handleToolSend(request, {
      send: sendForward,
      sendOptions,
      limit: (key, max, windowMs, peek) =>
        peek
          ? peekRateLimitByKey(key, max, windowMs)
          : checkRateLimitByKeyWithInfo(key, max, windowMs),
      clientIp: getClientIp,
      networkBlocked: async (req, surface) => (await networkBlockFor(req, surface)) !== null,
      paused: () => switchedOff("tools_send"),
      requireProxy: () => process.env.NODE_ENV === "production",
      siteOrigins: () => [webhooksOrigin(), mailhooksOrigin()].filter((o): o is string => !!o),
      receiverUrl: () => process.env.NEXT_PUBLIC_WEBHOOK_URL,
      isGuestEndpoint,
      targetKeySecret,
      reportError,
    });
  } catch (error) {
    // Never with the request: it holds the visitor's URL, headers and body.
    reportError("[tools/send] failed", error);
    return Response.json(
      { error: "The free sender is not working right now. Try again later.", code: "unavailable" },
      { status: 503, headers: { "cache-control": "no-store" } }
    );
  }
}

/**
 * { paused }: whether staff paused the sender, so the tool pages can say so
 * before anyone types a request. Read through the switch's 10-second cache.
 */
export async function GET() {
  let paused = false;
  try {
    paused = await switchedOff("tools_send");
  } catch (error) {
    reportError("[tools/send] reading the switch failed", error);
  }
  return Response.json({ paused }, { headers: { "cache-control": "no-store" } });
}

/** A guest endpoint or an unclaimed agent sandbox: one without an account, or none found. */
async function isGuestEndpoint(slug: string): Promise<boolean> {
  const { data, error } = await createAdminClient()
    .from("endpoints")
    .select("user_id")
    .eq("slug", slug)
    .maybeSingle();
  if (error) throw error;
  // Only an endpoint known to have an account escapes a guest-captures
  // block; one not found is treated as a guest's (the receiver refuses it
  // anyway when it does not exist).
  return data === null || data.user_id === null;
}

/** A key of its own for the per-target hashes, derived from a secret every server has. */
function targetKeySecret(): string {
  const secret = process.env.CAPTURE_SHARED_SECRET;
  if (!secret) throw new Error("CAPTURE_SHARED_SECRET is not set");
  return createHmac("sha256", secret).update("tools-send-target-key").digest("hex");
}
