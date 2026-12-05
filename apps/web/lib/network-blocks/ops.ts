import { createAdminClient } from "@/lib/supabase/admin";
import type { NetworkBlockSurface } from "@/lib/supabase/database";
import { forgetNetworkBlocks } from "./index";
import { describeNetwork, formatNetwork, parseNetwork, type Network } from "./cidr";
import { DEFAULT_SURFACES, isNetworkBlockSurface } from "./surfaces";

/**
 * Staff's side of network blocks (/ops/blocks): the list with recent
 * refusals, adding, changing the end and lifting. The routes audit; this
 * file only reads and writes.
 */

export interface OpsNetworkBlock {
  id: string;
  /** As stored ("192.0.2.0/24", "192.0.2.7/32"). */
  network: string;
  /** For people: a single address without its prefix. */
  display: string;
  surfaces: NetworkBlockSurface[];
  reason: string;
  createdBy: string;
  createdByEmail: string | null;
  createdAt: string;
  expiresAt: string | null;
  endedAt: string | null;
  endedBy: string | null;
  endedByEmail: string | null;
  endReason: string | null;
  /** live, expired (past its end), or lifted (ended by hand or replaced). */
  state: "live" | "expired" | "lifted";
  hitsToday: number;
  hits7d: number;
  lastHitAt: string | null;
}

type Row = {
  id: string;
  network: string;
  surfaces: NetworkBlockSurface[];
  reason: string;
  created_by: string;
  created_at: string;
  expires_at: string | null;
  ended_at: string | null;
  ended_by: string | null;
  end_reason: string | null;
};

const COLUMNS =
  "id, network, surfaces, reason, created_by, created_at, expires_at, ended_at, ended_by, end_reason";

/** The most a block can be set to last; anything longer is a block without an end. */
export const MAX_BLOCK_DAYS = 730;

function stateOf(row: Row, now: number): OpsNetworkBlock["state"] {
  if (row.ended_at) return "lifted";
  if (row.expires_at && Date.parse(row.expires_at) <= now) return "expired";
  return "live";
}

function display(network: string): string {
  const parsed = parseNetwork(network);
  return "problem" in parsed ? network : describeNetwork(parsed);
}

async function staffEmails(ids: (string | null)[]): Promise<Map<string, string>> {
  const admin = createAdminClient();
  const unique = [...new Set(ids.filter((id): id is string => id !== null))];
  const found = await Promise.all(
    unique.map(async (id) => {
      const { data } = await admin.auth.admin.getUserById(id);
      return [id, data.user?.email ?? null] as const;
    })
  );
  return new Map(found.filter((entry): entry is readonly [string, string] => entry[1] !== null));
}

function utcDay(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

/**
 * Every block not lifted (live, or past its end), page by page after the
 * last id read: PostgREST caps one answer at its max_rows (1000 by default)
 * and would drop the rest without a word, and the page must list every block
 * that refuses, as enforcement does. Only an empty page ends the read.
 */
async function openBlockRows(): Promise<Row[]> {
  const admin = createAdminClient();
  const rows: Row[] = [];
  for (;;) {
    const after = rows.at(-1)?.id;
    let query = admin.from("network_blocks").select(COLUMNS).is("ended_at", null);
    if (after) query = query.gt("id", after);
    const { data, error } = await query.order("id").limit(1000);
    if (error) throw error;
    if (!data || data.length === 0) return rows;
    rows.push(...(data as Row[]));
  }
}

/**
 * Blocks whose hits one query reads: a block has at most a row per day and
 * entry point, so 7 days of 20 blocks are 700 rows with today's five entry
 * points (840 with a sixth), under PostgREST's 1000-row cap.
 */
const HIT_IDS_PER_QUERY = 20;

/**
 * Every block that applies or applied recently: the ones without an end
 * date or still to end (live), and up to 50 that ended (expired or lifted),
 * newest first, each with its refusals today and over 7 days (UTC days).
 */
export async function listNetworkBlocks(now = Date.now()): Promise<{
  live: OpsNetworkBlock[];
  ended: OpsNetworkBlock[];
}> {
  const admin = createAdminClient();
  const [open, lifted] = await Promise.all([
    openBlockRows(),
    admin
      .from("network_blocks")
      .select(COLUMNS)
      .not("ended_at", "is", null)
      .order("ended_at", { ascending: false })
      .limit(50),
  ]);
  if (lifted.error) throw lifted.error;
  const rows = [...open, ...((lifted.data ?? []) as Row[])];

  const ids = rows.map((row) => row.id);
  const since = utcDay(now - 6 * 86_400_000);
  const today = utcDay(now);
  const counts = new Map<string, { today: number; week: number; last: string | null }>();
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += HIT_IDS_PER_QUERY) {
    chunks.push(ids.slice(i, i + HIT_IDS_PER_QUERY));
  }
  const hits: { block_id: string; day: string; hits: number; last_hit_at: string }[] = [];
  // A few queries at a time, so a long list never opens dozens at once.
  for (let i = 0; i < chunks.length; i += 4) {
    const pages = await Promise.all(
      chunks.slice(i, i + 4).map(async (chunk) => {
        const { data, error } = await admin
          .from("network_block_hits")
          .select("block_id, day, hits, last_hit_at")
          .in("block_id", chunk)
          .gte("day", since)
          // A count filed under a later day (a process whose clock runs
          // ahead) is not this week's, and must not crowd the row cap.
          .lte("day", today);
        if (error) throw error;
        return data ?? [];
      })
    );
    hits.push(...pages.flat());
  }
  for (const hit of hits) {
    const entry = counts.get(hit.block_id) ?? { today: 0, week: 0, last: null };
    const count = Number(hit.hits);
    entry.week += count;
    if (hit.day === today) entry.today += count;
    if (!entry.last || hit.last_hit_at > entry.last) entry.last = hit.last_hit_at;
    counts.set(hit.block_id, entry);
  }

  const emails = await staffEmails(rows.flatMap((row) => [row.created_by, row.ended_by]));
  const view = (row: Row): OpsNetworkBlock => {
    const hit = counts.get(row.id);
    return {
      id: row.id,
      network: row.network,
      display: display(row.network),
      surfaces: row.surfaces,
      reason: row.reason,
      createdBy: row.created_by,
      createdByEmail: emails.get(row.created_by) ?? null,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      endedAt: row.ended_at,
      endedBy: row.ended_by,
      endedByEmail: row.ended_by ? (emails.get(row.ended_by) ?? null) : null,
      endReason: row.end_reason,
      state: stateOf(row, now),
      hitsToday: hit?.today ?? 0,
      hits7d: hit?.week ?? 0,
      lastHitAt: hit?.last ?? null,
    };
  };
  const all = rows.map(view);
  const endedAt = (block: OpsNetworkBlock) =>
    Date.parse(block.endedAt ?? block.expiresAt ?? block.createdAt);
  return {
    live: all
      .filter((block) => block.state === "live")
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    ended: all
      .filter((block) => block.state !== "live")
      .sort((a, b) => endedAt(b) - endedAt(a))
      .slice(0, 50),
  };
}

export type BlockInput =
  | {
      network: Network;
      surfaces: NetworkBlockSurface[];
      expiresAt: string | null;
    }
  | { problem: string };

/**
 * An end staff chose: null for none, else an ISO time in the future and
 * within two years.
 */
export function parseEnd(value: unknown, now = Date.now()): string | null | { problem: string } {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") return { problem: "Choose when it ends." };
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return { problem: "Choose when it ends." };
  if (time <= now + 60_000) return { problem: "The end must be in the future." };
  if (time > now + MAX_BLOCK_DAYS * 86_400_000) {
    return { problem: "Choose an end within two years, or no end." };
  }
  return new Date(time).toISOString();
}

/** What staff sent to add a block, checked. */
export function parseBlockInput(body: Record<string, unknown>, now = Date.now()): BlockInput {
  if (typeof body.network !== "string" || !body.network.trim()) {
    return { problem: "Give an address or a range." };
  }
  const network = parseNetwork(body.network);
  if ("problem" in network) {
    return {
      problem:
        network.problem === "too_wide"
          ? "That range is too wide. Block an IPv4 /8 or narrower, or an IPv6 /16 or narrower."
          : "That isn't an IP address or a range (192.0.2.7, 192.0.2.0/24, 2001:db8::/48).",
    };
  }
  const surfaces = Array.isArray(body.surfaces) ? body.surfaces : DEFAULT_SURFACES;
  if (surfaces.length === 0 || !surfaces.every(isNetworkBlockSurface)) {
    return { problem: "Choose what the block refuses." };
  }
  const end = parseEnd(body.expiresAt, now);
  if (end !== null && typeof end === "object") return end;
  return {
    network,
    surfaces: [...new Set(surfaces)] as NetworkBlockSurface[],
    expiresAt: end,
  };
}

export class BlockExistsError extends Error {
  constructor() {
    super("That network is already blocked.");
    this.name = "BlockExistsError";
  }
}

export async function addNetworkBlock(input: {
  network: Network;
  surfaces: NetworkBlockSurface[];
  reason: string;
  expiresAt: string | null;
  staffId: string;
}): Promise<{ id: string; network: string }> {
  const { data, error } = await createAdminClient().rpc("ops_network_block_add", {
    p_network: formatNetwork(input.network),
    p_surfaces: input.surfaces,
    p_reason: input.reason,
    p_expires_at: input.expiresAt,
    p_staff: input.staffId,
  });
  if (error) {
    if (error.code === "23505") throw new BlockExistsError();
    throw error;
  }
  forgetNetworkBlocks();
  const row = data as Row;
  return { id: row.id, network: row.network };
}

/**
 * A new end for a block that was not lifted; one past its old end applies
 * again. Answers the block's network and the end it replaced, or null when
 * there is no such block (or it was lifted meanwhile). The update applies
 * only while the end is still the one read, so two changes at once each
 * report the end they really replaced (the audit log's previous end); one
 * that lost the race reads again.
 */
export async function changeNetworkBlockEnd(
  id: string,
  expiresAt: string | null
): Promise<{ network: string; previous: string | null } | null> {
  const admin = createAdminClient();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { data: before, error: readError } = await admin
      .from("network_blocks")
      .select("network, expires_at")
      .eq("id", id)
      .is("ended_at", null)
      .maybeSingle();
    if (readError) throw readError;
    if (!before) return null;
    let update = admin
      .from("network_blocks")
      .update({ expires_at: expiresAt })
      .eq("id", id)
      .is("ended_at", null);
    update =
      before.expires_at === null
        ? update.is("expires_at", null)
        : update.eq("expires_at", before.expires_at);
    const { data, error } = await update.select("network");
    if (error) throw error;
    const row = (data ?? [])[0] as { network: string } | undefined;
    if (row) {
      forgetNetworkBlocks();
      return { network: row.network, previous: before.expires_at };
    }
  }
  throw new Error("the block's end kept changing");
}

/** Lifts a block now. Null when there is no such block or it was already lifted. */
export async function liftNetworkBlock(
  id: string,
  reason: string,
  staffId: string
): Promise<{ network: string } | null> {
  const { data, error } = await createAdminClient()
    .from("network_blocks")
    .update({ ended_at: new Date().toISOString(), ended_by: staffId, end_reason: reason })
    .eq("id", id)
    .is("ended_at", null)
    .select("network");
  if (error) throw error;
  forgetNetworkBlocks();
  const row = (data ?? [])[0] as { network: string } | undefined;
  return row ? { network: row.network } : null;
}
