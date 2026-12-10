import { checkRateLimit } from "@/lib/rate-limit";
import { parseJsonBody } from "@/lib/request-validation";
import { claimDeviceCode } from "@/lib/supabase/device-auth";
import { reportError } from "@/lib/observability";
import { auditUserAction } from "@/lib/audit";

export async function POST(request: Request) {
  const rateLimited = await checkRateLimit(request, "device-claim", 10);
  if (rateLimited) return rateLimited;

  const parsed = await parseJsonBody(request, 1024);
  if ("error" in parsed) return parsed.error;
  const body = parsed.data as Record<string, unknown>;

  if (typeof body.deviceCode !== "string") {
    return Response.json({ error: "Missing deviceCode" }, { status: 400 });
  }

  try {
    const result = await claimDeviceCode(body.deviceCode);
    // A sign-in from `whk auth login`: the request is the CLI's own, so its
    // User-Agent names the CLI and its version. The new key is its channel.
    await auditUserAction(request, result.userId, {
      action: "account.cli_login",
      status: 200,
      via: "api_key",
    });

    return Response.json({
      apiKey: result.apiKey,
      userId: result.userId,
      email: result.email,
    });
  } catch (error) {
    // The key cap is the one claim failure the user can fix themselves, so it
    // gets an actionable message instead of the generic "Claim failed".
    if (error instanceof Error && error.message.includes("Maximum of")) {
      return Response.json(
        {
          error:
            "API key limit reached. Delete unused keys at webhooks.cc/account, then log in again.",
        },
        { status: 400 }
      );
    }
    // Distinguish expected claim failures (expired, already used, etc.) from server errors
    if (
      error instanceof Error &&
      (error.message.includes("expired") ||
        error.message.includes("Invalid") ||
        error.message.includes("already claimed") ||
        error.message.includes("not yet authorized") ||
        error.message.includes("not properly authorized"))
    ) {
      return Response.json({ error: "Claim failed" }, { status: 400 });
    }
    reportError("POST /api/auth/device-claim failed", error);
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}
