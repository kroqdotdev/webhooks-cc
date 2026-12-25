import { createAdminClient } from "@/lib/supabase/admin";
import { inChunks } from "@/lib/supabase/in-chunks";
import { applyRequestRetention } from "@/lib/supabase/requests";
import { queueRedelivery } from "@/lib/supabase/forwarding";
import { cutAtLimit, pinUntil } from "./cut";

/**
 * Replay: runs captured requests through the endpoint's destinations again,
 * with the endpoint's current settings (fields, templates, filters), after a
 * pattern was fixed or a destination came back. Each request is queued to
 * every destination that takes its kind, as a redelivery.
 */

/** Requests replayed in one call at most. */
export const MAX_REPLAY = 500;

export interface ReplayRange {
  /** Milliseconds; requests received at or after this. */
  since?: number | null;
  /** Milliseconds; requests received at or before this. */
  until?: number | null;
  kind?: "http" | "email" | null;
}

/** The ids of an endpoint's requests in a range and within retention, oldest first, at most MAX_REPLAY. */
export async function requestIdsInRange(endpointId: string, range: ReplayRange): Promise<string[]> {
  return (await requestsInRange(endpointId, range)).ids;
}

/**
 * The ids in the range, oldest first and at most MAX_REPLAY, and, when more
 * are left, the `since` (epoch milliseconds, inclusive) that goes on with
 * them. A batch cut at the limit ends before the millisecond the next
 * request arrived in, so requests sharing it are all in the next call
 * (unless more than MAX_REPLAY share one: see `cutAtLimit`). `appliedUntil`
 * is the end the range had: the `until` asked for, else this server's now.
 */
export async function requestsInRange(
  endpointId: string,
  range: ReplayRange
): Promise<{ ids: string[]; nextSince: number | null; appliedUntil: number }> {
  const appliedUntil = pinUntil(range.until);
  let query = createAdminClient()
    .from("requests")
    .select("id, received_at")
    .eq("endpoint_id", endpointId)
    .order("received_at", { ascending: true })
    // One more than the limit, to tell whether more are left.
    .limit(MAX_REPLAY + 1);
  // A bound of 0 is a bound (until: 0 replays nothing), not a missing one.
  if (range.since != null) query = query.gte("received_at", new Date(range.since).toISOString());
  query = query.lte("received_at", new Date(appliedUntil).toISOString());
  if (range.kind) query = query.eq("kind", range.kind);
  // Never what retention has ended and the cleanup has not reached yet.
  await applyRequestRetention(query, endpointId);
  const { data, error } = await query;
  if (error) throw error;
  const { rows, nextSince } = cutAtLimit(
    (data ?? []) as { id: string; received_at: string }[],
    MAX_REPLAY
  );
  return { ids: rows.map((row) => row.id), nextSince, appliedUntil };
}

/**
 * Queues each request again; answers how many got at least one delivery (or,
 * for an email on an endpoint with layouts, a new parse, whose deliveries
 * follow as redeliveries). A re-parse reuses each attachment's stored parse,
 * so it uses no pages twice.
 */
export async function replayRequests(endpointId: string, requestIds: string[]): Promise<number> {
  const ids = requestIds.slice(0, MAX_REPLAY);
  if (ids.length === 0) return 0;
  const admin = createAdminClient();
  const { data: endpoint, error } = await admin
    .from("endpoints")
    .select("layouts")
    .eq("id", endpointId)
    .maybeSingle<{ layouts: unknown }>();
  if (error) throw error;
  const parses = Array.isArray(endpoint?.layouts) && endpoint.layouts.length > 0;
  const emails = new Set<string>();
  if (parses) {
    const rows = await inChunks(ids, (chunk) =>
      admin
        .from("requests")
        .select("id")
        .eq("endpoint_id", endpointId)
        .eq("kind", "email")
        .in("id", chunk)
        .returns<{ id: string }[]>()
    );
    for (const row of rows) emails.add(row.id);
  }
  // An email still waiting for its parse gets its deliveries when that is
  // done; queueing them again here would send it twice.
  const pending = await inChunks(ids, (chunk) =>
    admin
      .from("request_parses")
      .select("request_id")
      .eq("status", "pending")
      .in("request_id", chunk)
      .returns<{ request_id: string }[]>()
  );
  for (const row of pending) emails.add(row.request_id);

  let queued = 0;
  for (const requestId of ids) {
    if (emails.has(requestId)) {
      const { data, error: redoError } = await admin.rpc("redo_request_parse", {
        p_request_id: requestId,
        p_deliver: true,
      });
      if (redoError) throw redoError;
      if (data) queued++;
    } else if (await queueRedelivery(requestId, endpointId)) {
      queued++;
    }
  }
  return queued;
}
