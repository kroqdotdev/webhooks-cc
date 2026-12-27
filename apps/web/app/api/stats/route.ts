import { NextResponse } from "next/server";
import { reportError } from "@/lib/observability";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * GET /api/stats
 * Public endpoint returning site-wide aggregate stats for the landing page.
 * Cached for 1 hour — the cron refreshes the underlying data 4x/day.
 */
export async function GET() {
  const admin = createAdminClient();

  const { data, error } = await admin
    .from("site_stats")
    .select("total_webhooks, total_endpoints, total_users, updated_at")
    .eq("id", 1)
    .single();

  if (error || !data) {
    reportError("Failed to read site stats", error);
    return NextResponse.json(
      { error: "Stats could not be read. Try again in a few seconds." },
      { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "5" } }
    );
  }

  return NextResponse.json(data, {
    headers: { "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=7200" },
  });
}
