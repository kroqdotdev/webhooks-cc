import { getClientIp } from "@/lib/rate-limit";
import { reportError } from "@/lib/observability";
import { createAdminClient } from "@/lib/supabase/admin";
import { withDeadline, withSupabaseCallTimeout } from "@/lib/supabase/call-timeout";
import type { NetworkBlockSurface } from "@/lib/supabase/database";
import { networkContains, parseAddress, parseNetwork, type Network } from "./cidr";

/**
 * Network blocks (migration 00119): staff refuse an address or a range at
 * the unauthenticated entry points abusers script. Every process keeps the
 * live blocks in memory and reads them again when they are 15 seconds old,
 * so a check costs no query; a block past its end stops applying at once,
 * because the end is compared here on every check, not only when read.
 *
 * When a read fails, the list last read keeps applying for up to two
 * minutes from that read (STALE_MS), so a short database hiccup neither
 * drops every block nor refuses on a list that may be long out of date.
 * Past that, and when nothing was ever read, every request goes through
 * until a read succeeds: blocks are a tool against abuse, and the rate
 * limits behind them still hold. A block lifted in another process can
 * therefore still refuse here for up to STALE_MS during an outage.
 *
 * The client address is the one rate limits use (getClientIp: Cloudflare's
 * CF-Connecting-IP first), so a block and a limit always see the same
 * client.
 *
 * Refusals are counted in memory and added to network_block_hits a few
 * seconds later in one write per process, so a flood never writes a row per
 * request.
 */

export interface LiveBlock {
  id: string;
  network: Network;
  surfaces: readonly NetworkBlockSurface[];
  /** Epoch ms, or null for a block without an end. */
  expiresAt: number | null;
}

const CACHE_MS = 15_000;
/** After a failed read, how long until the next try. */
const RETRY_MS = 5_000;
/** How long after the last good read its list may still refuse while reads fail. */
export const STALE_MS = 120_000;
/** The most one whole read (every page) may take; past it the read has failed. */
const READ_DEADLINE_MS = 3_000;

/** `loadedAt`: when the list was read; `until`: when to read again. */
let cached: { blocks: LiveBlock[]; loadedAt: number; until: number } | null = null;
let reading: Promise<LiveBlock[]> | null = null;
/** Moves on every change this process makes, so an older read never overwrites it. */
let generation = 0;

type Row = {
  id: string;
  network: string;
  surfaces: NetworkBlockSurface[];
  expires_at: string | null;
};

export function toLiveBlock(row: Row): LiveBlock | null {
  const network = parseNetwork(row.network);
  if ("problem" in network) return null;
  return {
    id: row.id,
    network,
    surfaces: row.surfaces,
    expiresAt: row.expires_at ? Date.parse(row.expires_at) : null,
  };
}

/** Most rows one read takes; far past any real number of live blocks. */
const MAX_ROWS = 20_000;

/**
 * Every live block, page by page after the last id read: PostgREST caps one
 * answer at its max_rows (1000 by default) and would drop the rest without a
 * word, and an offset would skip rows when a block before it is lifted
 * mid-read. A page shorter than asked may be that cap, so only an empty page
 * ends the read. The whole read, every page, ends at READ_DEADLINE_MS, so a
 * stalled database never holds the checks waiting on it.
 */
async function readBlockRows(): Promise<{ rows: Row[]; error: unknown }> {
  const admin = createAdminClient();
  const now = new Date().toISOString();
  const deadline = Date.now() + READ_DEADLINE_MS;
  const rows: Row[] = [];
  while (rows.length < MAX_ROWS) {
    const left = deadline - Date.now();
    if (left <= 0) return { rows, error: new Error("reading the blocks timed out") };
    const after = rows.at(-1)?.id;
    const { data, error } = await withSupabaseCallTimeout(left, async () => {
      let query = admin
        .from("network_blocks")
        .select("id, network, surfaces, expires_at")
        .is("ended_at", null)
        .or(`expires_at.is.null,expires_at.gt.${now}`);
      if (after) query = query.gt("id", after);
      return await query.order("id").limit(1000);
    });
    if (error) return { rows, error };
    if (!data || data.length === 0) break;
    rows.push(...(data as Row[]));
  }
  if (rows.length >= MAX_ROWS) {
    reportError("[network-blocks] more live blocks than one read takes", undefined, {
      rows: rows.length,
    });
  }
  return { rows, error: null };
}

async function readBlocks(): Promise<LiveBlock[]> {
  const started = generation;
  const { rows: data, error } = await withDeadline(
    READ_DEADLINE_MS,
    // A throw (no admin client) is a failed read too, with the same retry delay.
    readBlockRows().catch((thrown: unknown) => ({
      rows: [],
      error: thrown ?? new Error("read failed"),
    })),
    () => ({
      rows: [],
      error: new Error("reading the blocks timed out"),
    })
  );
  if (error) {
    reportError("[network-blocks] reading the blocks failed", error);
    // The last list keeps answering while it is younger than STALE_MS, none
    // after that (or before the first read), and the database is asked again
    // shortly, not on every request.
    const now = Date.now();
    const last =
      cached && now - cached.loadedAt <= STALE_MS
        ? cached
        : { blocks: [] as LiveBlock[], loadedAt: 0 };
    const until = last.loadedAt
      ? Math.min(now + RETRY_MS, last.loadedAt + STALE_MS)
      : now + RETRY_MS;
    if (generation === started) cached = { blocks: last.blocks, loadedAt: last.loadedAt, until };
    return last.blocks;
  }
  const blocks = data.map(toLiveBlock).filter((block): block is LiveBlock => block !== null);
  const now = Date.now();
  if (generation === started) cached = { blocks, loadedAt: now, until: now + CACHE_MS };
  return blocks;
}

/** The live blocks, from this process's cache when it is fresh. */
export async function liveBlocks(): Promise<LiveBlock[]> {
  const now = Date.now();
  if (cached && cached.until > now) return cached.blocks;
  if (!reading) {
    const read: Promise<LiveBlock[]> = readBlocks().finally(() => {
      // A forget() meanwhile may have started a newer read: leave that one.
      if (reading === read) reading = null;
    });
    // Callers below may not wait on it; a failure is theirs to see only when they do.
    read.catch(() => {});
    reading = read;
  }
  // While the list last read is still young enough to apply (STALE_MS), it
  // answers at once and the read runs behind it, so no check waits on the
  // database; only a check with nothing usable waits.
  if (cached && cached.loadedAt > 0 && now - cached.loadedAt <= STALE_MS) return cached.blocks;
  return reading;
}

/** After a staff change in this process: the next check reads the table again. */
export function forgetNetworkBlocks(): void {
  generation += 1;
  cached = null;
  reading = null;
}

/**
 * The block that refuses `address` at `surface`, the narrowest when several
 * cover it, or null. An address that does not parse ("unknown", a header
 * someone mangled) is never blocked.
 */
export function matchBlock(
  blocks: readonly LiveBlock[],
  address: string,
  surface: NetworkBlockSurface,
  now = Date.now()
): LiveBlock | null {
  if (blocks.length === 0) return null;
  const parsed = parseAddress(address);
  if (!parsed) return null;
  let best: LiveBlock | null = null;
  for (const block of blocks) {
    if (block.expiresAt !== null && block.expiresAt <= now) continue;
    if (!block.surfaces.includes(surface)) continue;
    if (!networkContains(block.network, parsed)) continue;
    if (!best || block.network.prefix > best.network.prefix) best = block;
  }
  return best;
}

// --- Counting refusals ---------------------------------------------------------

const FLUSH_MS = 5_000;
const pending = new Map<
  string,
  { blockId: string; surface: NetworkBlockSurface; hits: number; last: number }
>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Counted per block, entry point and UTC day: the database files a count
 * under the day of its last hit, so refusals on either side of midnight
 * must reach it as two entries. Exported for tests.
 */
export function countHit(
  blockId: string,
  surface: NetworkBlockSurface,
  now: number = Date.now()
): void {
  const day = new Date(now).toISOString().slice(0, 10);
  const key = `${blockId}:${surface}:${day}`;
  const entry = pending.get(key);
  if (entry) {
    entry.hits += 1;
    entry.last = now;
  } else {
    pending.set(key, { blockId, surface, hits: 1, last: now });
  }
  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushHits();
    }, FLUSH_MS);
    flushTimer.unref?.();
  }
}

/** Adds what this process counted to network_block_hits. Exported for tests. */
export async function flushHits(): Promise<void> {
  if (pending.size === 0) return;
  const batch = [...pending.values()];
  pending.clear();
  const { error } = await createAdminClient().rpc("network_block_hits_add", {
    p_hits: batch.map((entry) => ({
      block_id: entry.blockId,
      surface: entry.surface,
      hits: entry.hits,
      last_hit_at: new Date(entry.last).toISOString(),
    })),
  });
  // Counts are a guide for staff, not a ledger: a failed write is reported
  // and dropped rather than retried into a growing backlog.
  if (error) reportError("[network-blocks] counting refusals failed", error);
}

// --- Route checks --------------------------------------------------------------

/**
 * The block that refuses this request at `surface`, counted, or null. A
 * failure to read the blocks lets the request through: blocks are a tool
 * against abuse, and the rate limits behind them still hold.
 */
export async function networkBlockFor(
  request: Request,
  surface: NetworkBlockSurface
): Promise<LiveBlock | null> {
  let blocks: LiveBlock[];
  try {
    blocks = await liveBlocks();
  } catch (error) {
    reportError("[network-blocks] checking a request failed", error);
    return null;
  }
  const block = matchBlock(blocks, getClientIp(request), surface);
  if (block) countHit(block.id, surface);
  return block;
}

/** What a refused visitor reads; the support address stays open to everyone. */
export const NETWORK_BLOCKED_MESSAGE =
  "Requests from your network are blocked here. If you think this is a mistake, write to support@webhooks.cc.";

/**
 * What a sign-up from a blocked network reads (surface `signups`): the same
 * words GoTrue's before-user-created hook answers with (migration 00120).
 */
export const SIGNUPS_BLOCKED_MESSAGE =
  "New accounts cannot be created from this network. If you think this is a mistake, write to support@webhooks.cc.";

/** The plain JSON refusal: 403 with a stable code. */
export function networkBlockedResponse(message = NETWORK_BLOCKED_MESSAGE): Response {
  return Response.json(
    { error: message, code: "network_blocked" },
    { status: 403, headers: { "Cache-Control": "no-store" } }
  );
}

/** For tests: forget what was read and counted. */
export function resetNetworkBlocks(): void {
  forgetNetworkBlocks();
  pending.clear();
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
}
