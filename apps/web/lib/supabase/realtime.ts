import type { RealtimeChannel } from "@supabase/supabase-js";
import { createClient } from "./client";

// Live updates arrive as Realtime Broadcast signals on private topics, sent by
// database triggers (migration 00043). Payloads carry ids only; listeners
// re-read data through the authenticated routes. Joining a topic is authorized
// once, by the policy on realtime.messages.
//
//   endpoint:<id>  request_created, request_updated, endpoint_deleted
//   user:<id>      profile_changed, support_ticket (migration 00087)

// supabase-js hands out one channel per topic, so components that listen to
// the same topic share it. The channel is removed shortly after its last
// listener leaves, so an effect that resubscribes right away reuses it. A
// replacement waits for a removal still in flight: supabase-js would otherwise
// return the leaving channel, and its listeners would miss later signals.
const CHANNEL_LINGER_MS = 1000;

type TopicEntry = {
  channel?: RealtimeChannel;
  listeners: Set<(event: string) => void>;
  removeTimer?: ReturnType<typeof setTimeout>;
  /** The topic was joined, so its signals arrive (or did, before a drop). */
  joined?: boolean;
};

/** Not signals from the database: the topic was joined, or joined again after a drop. */
const JOINED = "joined";
const REJOINED = "rejoined";

const topics = new Map<string, TopicEntry>();
const pendingRemovals = new Map<string, Promise<void>>();

function openChannel(topic: string, entry: TopicEntry) {
  const pending = pendingRemovals.get(topic) ?? Promise.resolve();
  void pending.then(() => {
    if (topics.get(topic) !== entry || entry.channel) return;
    entry.channel = createClient()
      .channel(topic, { config: { private: true } })
      .on("broadcast", { event: "*" }, ({ event }) => {
        for (const listener of entry.listeners) listener(event);
      })
      // Called for every join, the first and those after a dropped connection.
      .subscribe((status) => {
        if (status !== "SUBSCRIBED") return;
        const event = entry.joined ? REJOINED : JOINED;
        entry.joined = true;
        for (const listener of entry.listeners) listener(event);
      });
  });
}

function removeChannel(topic: string, channel: RealtimeChannel) {
  const removal = createClient()
    .removeChannel(channel)
    .then((status) => {
      // removeChannel only tears the channel down after a clean leave.
      if (status !== "ok") channel.teardown();
    })
    .catch(() => channel.teardown())
    .finally(() => {
      if (pendingRemovals.get(topic) === removal) pendingRemovals.delete(topic);
    });
  pendingRemovals.set(topic, removal);
}

function subscribeToTopic(topic: string, onEvent: (event: string) => void): () => void {
  let entry = topics.get(topic);
  if (!entry) {
    entry = { listeners: new Set() };
    topics.set(topic, entry);
    openChannel(topic, entry);
  }

  const current = entry;
  clearTimeout(current.removeTimer);
  current.removeTimer = undefined;
  current.listeners.add(onEvent);
  if (current.joined) onEvent(JOINED);

  return () => {
    current.listeners.delete(onEvent);
    if (current.listeners.size > 0 || current.removeTimer) return;
    current.removeTimer = setTimeout(() => {
      topics.delete(topic);
      if (current.channel) removeChannel(topic, current.channel);
    }, CHANNEL_LINGER_MS);
  };
}

/**
 * Calls `onChange` when a request on the endpoint is captured or its signature
 * result lands, and `onJoin` once signals arrive: at first, and `again` after
 * each drop. What was sent before that is lost.
 */
export function subscribeToEndpointRequestChanges(
  endpointId: string,
  onChange: () => void,
  onJoin?: (again: boolean) => void
) {
  return subscribeToTopic(`endpoint:${endpointId}`, (event) => {
    if (event === "request_created" || event === "request_updated") onChange();
    else if (event === JOINED || event === REJOINED) onJoin?.(event === REJOINED);
  });
}

/** Calls `onChange` when the user's plan, billing, or quota state changes. */
export function subscribeToUserProfileChanges(userId: string, onChange: () => void) {
  return subscribeToTopic(`user:${userId}`, (event) => {
    if (event === "profile_changed") onChange();
  });
}

/** Calls `onChange` when one of the user's support tickets gets a reply or changes state. */
export function subscribeToSupportTickets(userId: string, onChange: () => void) {
  return subscribeToTopic(`user:${userId}`, (event) => {
    if (event === "support_ticket") onChange();
  });
}
