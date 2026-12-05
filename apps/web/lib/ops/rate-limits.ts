import { forgetRateLimitOverrides } from "@/lib/rate-limit-overrides";
import { MAX_MULTIPLIER, MIN_MULTIPLIER, isRateLimitFamily } from "@/lib/rate-limit-families";
import { createAdminClient } from "@/lib/supabase/admin";
import type { RateLimitFamily } from "@/lib/supabase/database";
import { parseEnd } from "@/lib/network-blocks/ops";

/**
 * Staff's side of per-account rate-limit overrides (migration 00119), for
 * the account page in /ops. The route audits; this file reads and writes.
 */

export interface OpsRateLimitOverride {
  family: RateLimitFamily;
  multiplier: number;
  reason: string;
  expiresAt: string | null;
  setBy: string;
  setByEmail: string | null;
  setAt: string;
  /** Past its end: shown until the daily cleanup removes it, but not applied. */
  ended: boolean;
}

type Row = {
  family: RateLimitFamily;
  multiplier: number | string;
  reason: string;
  expires_at: string | null;
  set_by: string;
  set_at: string;
};

export async function listRateLimitOverrides(
  userId: string,
  now = Date.now()
): Promise<OpsRateLimitOverride[]> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("rate_limit_overrides")
    .select("family, multiplier, reason, expires_at, set_by, set_at")
    .eq("user_id", userId);
  if (error) throw error;
  const rows = (data ?? []) as Row[];
  const ids = [...new Set(rows.map((row) => row.set_by))];
  const emails = new Map<string, string>();
  await Promise.all(
    ids.map(async (id) => {
      const { data: found } = await admin.auth.admin.getUserById(id);
      if (found.user?.email) emails.set(id, found.user.email);
    })
  );
  return rows.map((row) => ({
    family: row.family,
    multiplier: Number(row.multiplier),
    reason: row.reason,
    expiresAt: row.expires_at,
    setBy: row.set_by,
    setByEmail: emails.get(row.set_by) ?? null,
    setAt: row.set_at,
    ended: row.expires_at !== null && Date.parse(row.expires_at) <= now,
  }));
}

export type OverrideInput =
  { family: RateLimitFamily; multiplier: number; expiresAt: string | null } | { problem: string };

export function parseOverrideInput(body: Record<string, unknown>, now = Date.now()): OverrideInput {
  if (!isRateLimitFamily(body.family)) return { problem: "Choose which limits to change." };
  // Rounded as stored (numeric(6, 2)) before the checks, so 1.004 reads as 1.
  const multiplier =
    typeof body.multiplier === "number" ? Math.round(body.multiplier * 100) / 100 : Number.NaN;
  if (
    !Number.isFinite(multiplier) ||
    multiplier < MIN_MULTIPLIER ||
    multiplier > MAX_MULTIPLIER ||
    multiplier === 1
  ) {
    return {
      problem: `Choose a multiplier from ${MIN_MULTIPLIER} to ${MAX_MULTIPLIER}, other than 1 (clear the override for the usual limits).`,
    };
  }
  const end = parseEnd(body.expiresAt, now);
  if (end !== null && typeof end === "object") return end;
  return { family: body.family, multiplier, expiresAt: end };
}

/** Sets (or replaces) an account's override for a family; answers the one it replaced. */
export async function setRateLimitOverride(input: {
  userId: string;
  family: RateLimitFamily;
  multiplier: number;
  reason: string;
  expiresAt: string | null;
  staffId: string;
}): Promise<{ previous: number | null }> {
  const admin = createAdminClient();
  const { data: before, error: readError } = await admin
    .from("rate_limit_overrides")
    .select("multiplier, expires_at")
    .eq("user_id", input.userId)
    .eq("family", input.family)
    .maybeSingle();
  if (readError) throw readError;
  const { error } = await admin.from("rate_limit_overrides").upsert(
    {
      user_id: input.userId,
      family: input.family,
      multiplier: input.multiplier,
      reason: input.reason,
      expires_at: input.expiresAt,
      set_by: input.staffId,
      set_at: new Date().toISOString(),
    },
    { onConflict: "user_id,family" }
  );
  if (error) throw error;
  forgetRateLimitOverrides();
  const live = before && (before.expires_at === null || Date.parse(before.expires_at) > Date.now());
  return { previous: live ? Number(before.multiplier) : null };
}

/** Removes an account's override for a family; false when there was none. */
export async function clearRateLimitOverride(
  userId: string,
  family: RateLimitFamily
): Promise<boolean> {
  const { data, error } = await createAdminClient()
    .from("rate_limit_overrides")
    .delete()
    .eq("user_id", userId)
    .eq("family", family)
    .select("family");
  if (error) throw error;
  forgetRateLimitOverrides();
  return (data ?? []).length > 0;
}
