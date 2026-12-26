import { checkRateLimitByKeyWithInfo, type RateLimitInfo } from "@/lib/rate-limit";
import { createLiveList, READ_DEADLINE_MS } from "@/lib/live-list";
import { reportError } from "@/lib/observability";
import { countDaily } from "@/lib/analytics-counts";
import { createAdminClient } from "@/lib/supabase/admin";
import { withSupabaseCallTimeout } from "@/lib/supabase/call-timeout";
import type { RateLimitFamily } from "@/lib/supabase/database";

/**
 * Per-account rate-limit overrides (migration 00119): staff scale the limits
 * of one limit family for one account, from the account page in /ops. Only
 * limits counted per account go through here (checkAccountRateLimit());
 * limits counted per address, and the ones that guard an account against
 * someone else (second-factor recovery, sign-in hand-offs, claims, billing),
 * are never scaled.
 *
 * Every process keeps the live overrides in memory (the table holds a row
 * per account staff changed, so all of it) and reads them again when they
 * are 30 seconds old; an override past its end stops applying at once,
 * because the end is compared on every check. A read that fails keeps the
 * overrides last read for up to two minutes from that read (STALE_MS, as
 * network blocks do); past that, and before the first read, every account
 * gets the plain limits until a read succeeds.
 */

interface Override {
  multiplier: number;
  expiresAt: number | null;
}

type ByUser = Map<string, Map<RateLimitFamily, Override>>;

type Row = {
  user_id: string;
  family: RateLimitFamily;
  multiplier: number | string;
  expires_at: string | null;
};

/** Most rows one read takes; far past any real number of overrides. */
const MAX_ROWS = 20_000;

/**
 * Every live override, page by page from the last account read: PostgREST
 * caps one answer at its max_rows (1000 by default) and would drop the rest
 * without a word, and an offset would skip rows when one before it is
 * cleared mid-read. A page starts at the last account read, whose families
 * may run on past the page (an account has at most eight), and rows already
 * read are dropped, so only a page with nothing new ends the read. The whole
 * read ends at READ_DEADLINE_MS.
 */
async function readOverrideRows(): Promise<{ rows: Row[]; error: unknown }> {
  const admin = createAdminClient();
  const now = new Date().toISOString();
  const deadline = Date.now() + READ_DEADLINE_MS;
  const rows: Row[] = [];
  const seen = new Set<string>();
  while (rows.length < MAX_ROWS) {
    const left = deadline - Date.now();
    if (left <= 0) return { rows, error: new Error("reading the overrides timed out") };
    const from = rows.at(-1)?.user_id;
    const { data, error } = await withSupabaseCallTimeout(left, async () => {
      let query = admin
        .from("rate_limit_overrides")
        .select("user_id, family, multiplier, expires_at")
        .or(`expires_at.is.null,expires_at.gt.${now}`);
      if (from) query = query.gte("user_id", from);
      return await query.order("user_id").order("family").limit(1000);
    });
    if (error) return { rows, error };
    const fresh = ((data ?? []) as Row[]).filter(
      (row) => !seen.has(`${row.user_id}:${row.family}`)
    );
    if (fresh.length === 0) break;
    for (const row of fresh) seen.add(`${row.user_id}:${row.family}`);
    rows.push(...fresh);
  }
  if (rows.length >= MAX_ROWS) {
    reportError("[rate-limit] more live overrides than one read takes", undefined, {
      rows: rows.length,
    });
  }
  return { rows, error: null };
}

function byUserOf(rows: Row[]): ByUser {
  const byUser: ByUser = new Map();
  for (const row of rows) {
    const multiplier = Number(row.multiplier);
    if (!Number.isFinite(multiplier) || multiplier <= 0) continue;
    const families = byUser.get(row.user_id) ?? new Map<RateLimitFamily, Override>();
    families.set(row.family, {
      multiplier,
      expiresAt: row.expires_at ? Date.parse(row.expires_at) : null,
    });
    byUser.set(row.user_id, families);
  }
  return byUser;
}

const list = createLiveList({
  cacheMs: 30_000,
  readRows: readOverrideRows,
  build: byUserOf,
  timedOut: "reading the overrides timed out",
  failed: "[rate-limit] reading the overrides failed",
});

/** After a staff change in this process: the next check reads the table again. */
export const forgetRateLimitOverrides = list.forget;

/** A limit scaled by a multiplier: rounded, and never below one request. */
export function scaledLimit(max: number, multiplier: number): number {
  return Math.max(1, Math.round(max * multiplier));
}

/** The multiplier in force for an account's family now: 1 when none is. */
export async function accountMultiplier(userId: string, family: RateLimitFamily): Promise<number> {
  const entry = (await list.get()).get(userId)?.get(family);
  if (!entry) return 1;
  if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) return 1;
  return entry.multiplier;
}

/**
 * A limit counted per account, scaled by the override staff set for the
 * account's family, if any. The key is unchanged, so a new override applies
 * to the window already counting.
 */
export async function checkAccountRateLimit(
  family: RateLimitFamily,
  userId: string,
  key: string,
  maxRequests: number,
  windowMs: number = 60_000
): Promise<RateLimitInfo> {
  const multiplier = await accountMultiplier(userId, family);
  const max = multiplier === 1 ? maxRequests : scaledLimit(maxRequests, multiplier);
  const info = await checkRateLimitByKeyWithInfo(key, max, windowMs);
  // How often an account runs into its own limits, per family (analytics).
  if (info.response) countDaily({ userId, metric: "rate_limited", client: "any", key: family });
  return info;
}

/** Like {@link checkAccountRateLimit}, answering only the 429 response or null. */
export async function checkAccountRateLimitResponse(
  family: RateLimitFamily,
  userId: string,
  key: string,
  maxRequests: number,
  windowMs: number = 60_000
): Promise<Response | null> {
  return (await checkAccountRateLimit(family, userId, key, maxRequests, windowMs)).response;
}
