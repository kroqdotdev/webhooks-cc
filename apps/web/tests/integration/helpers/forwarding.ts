import { runForwardingBatch } from "@/lib/forwarding/worker";
import { adminClient } from "./clients";

/** The endpoint's deliveries, oldest first. */
export async function deliveries(endpointId: string) {
  const { data, error } = await adminClient()
    .from("email_deliveries")
    .select("*")
    .eq("endpoint_id", endpointId)
    .order("created_at");
  if (error) throw error;
  return data;
}

/**
 * Runs the worker until none of the endpoint's deliveries is pending, for a
 * few rounds at most. With `dueOnly`, one that waits for a later time counts
 * as done: a file drop keeps batched rows pending on purpose.
 */
export async function drainForwarding(endpointId: string, { dueOnly = false } = {}): Promise<void> {
  for (let i = 0; i < (dueOnly ? 10 : 20); i++) {
    await runForwardingBatch(16);
    const rows = await deliveries(endpointId);
    if (
      !rows.some(
        (row) =>
          row.status === "pending" && (!dueOnly || Date.parse(row.next_attempt_at) <= Date.now())
      )
    )
      return;
  }
}

/** Deletes endpoints, stopping their forwarding first. */
export async function deleteForwardingEndpoints(endpointIds: string[]): Promise<void> {
  const admin = adminClient();
  for (const id of endpointIds) {
    await admin.from("endpoint_destinations").update({ enabled: false }).eq("endpoint_id", id);
    await admin.from("requests").delete().eq("endpoint_id", id);
    await admin.from("endpoints").update({ request_count: 0 }).eq("id", id);
    await admin.from("endpoints").delete().eq("id", id);
  }
}
