import { adminClient } from "./clients";

/** What a block has refused, counted by surface. */
export async function blockHits(id: string): Promise<Record<string, number>> {
  const { flushHits } = await import("@/lib/network-blocks");
  await flushHits();
  const { data, error } = await adminClient()
    .from("network_block_hits")
    .select("surface, hits")
    .eq("block_id", id);
  if (error) throw error;
  return Object.fromEntries((data ?? []).map((row) => [row.surface, Number(row.hits)]));
}
