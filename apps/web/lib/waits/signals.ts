import { createClient, type RealtimeChannel, type SupabaseClient } from "@supabase/supabase-js";
import { serverEnv } from "@/lib/env";

/**
 * The Realtime signals held calls wake on: one channel per endpoint waited
 * on, however many wait, TOPICS_PER_SOCKET to a socket (Realtime allows a
 * client 100, max_channels_per_client).
 *
 * When Realtime restarts, every browser with a dashboard open joins again,
 * and it only takes so many joins a second. A person watching comes first: a
 * held call finds its captures without signals too. So these sockets come
 * back later than a browser does, one after another, a few topics each.
 *
 * A signal only says "look": what arrived is always read from the database,
 * and a held call looks by itself as well, sooner while its channel is not
 * `live`. So a signal lost to a rate limit, a dropped socket or a Realtime
 * restart costs time, never a capture. Every (re)join is itself a signal,
 * since whatever came before it sent none here.
 *
 * SUPABASE_URL is the gateway's address on the private network, and the
 * service role passes the realtime.messages policy: access to the endpoint
 * is the caller's to check.
 */

/** "gone": the endpoint was deleted. */
export type WaitSignal = "look" | "gone";

export interface WaitSubscription {
  /** Whether signals are arriving now. */
  live: () => boolean;
  close: () => void;
}

const TOPICS_PER_SOCKET = 25;
/** A channel outlives its last wait by this, so back-to-back calls do not rejoin. */
const LINGER_MS = 10_000;
const between = (from: number, to: number) => from + Math.random() * (to - from);
/** Before joining again a channel the server closed. */
const rejoinMs = () => between(1_000, 4_000);
/** Browsers try after 1, 2, 5 and then every 10 seconds. */
const reconnectMs = (tries: number) =>
  tries <= 1 ? between(1_000, 5_000) : between(6_000, 16_000);

interface Socket {
  client: SupabaseClient;
  topics: number;
}

interface Topic {
  endpointId: string;
  socket: Socket;
  channel: RealtimeChannel;
  live: boolean;
  /** Leaving: the client hands out the old channel until it has left. */
  closing: boolean;
  listeners: Set<(signal: WaitSignal) => void>;
  linger?: ReturnType<typeof setTimeout>;
}

const sockets: Socket[] = [];
const topics = new Map<string, Topic>();

function freeSocket(): Socket {
  const open = sockets.find((socket) => socket.topics < TOPICS_PER_SOCKET);
  if (open) return open;
  const env = serverEnv();
  const socket: Socket = {
    client: createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
      realtime: { reconnectAfterMs: reconnectMs },
    }),
    topics: 0,
  };
  sockets.push(socket);
  return socket;
}

function tell(topic: Topic, signal: WaitSignal): void {
  for (const listener of [...topic.listeners]) listener(signal);
}

function openTopic(endpointId: string, listeners: Topic["listeners"]): Topic {
  const socket = freeSocket();
  socket.topics += 1;
  const channel = socket.client.channel(`endpoint:${endpointId}`, { config: { private: true } });
  const topic: Topic = { endpointId, socket, channel, live: false, closing: false, listeners };
  topics.set(endpointId, topic);
  channel
    .on("broadcast", { event: "*" }, ({ event }) => {
      if (event === "endpoint_deleted") tell(topic, "gone");
      else if (event === "request_created" || event === "request_updated") tell(topic, "look");
    })
    .subscribe((status) => {
      if (topic.closing) return;
      const live = status === "SUBSCRIBED";
      if (live || topic.live) {
        topic.live = live;
        tell(topic, "look");
      }
      // The client rejoins by itself after an error or a dropped socket, not
      // after the server closed the channel.
      if (status === "CLOSED") setTimeout(() => void closeTopic(topic), rejoinMs());
    });
  return topic;
}

async function closeTopic(topic: Topic): Promise<void> {
  if (topic.closing) return;
  topic.closing = true;
  topic.live = false;
  clearTimeout(topic.linger);
  try {
    const left = await topic.socket.client.removeChannel(topic.channel);
    // Unanswered, the client would hand the old channel out again.
    if (left !== "ok") topic.channel.teardown();
  } catch {
    // The socket is gone, and the channel with it.
  }
  topic.socket.topics -= 1;
  topics.delete(topic.endpointId);
  // A wait that came while the channel was leaving.
  if (topic.listeners.size > 0) openTopic(topic.endpointId, topic.listeners);
}

export function subscribeToArrivals(
  endpointId: string,
  listener: (signal: WaitSignal) => void
): WaitSubscription {
  const topic = topics.get(endpointId) ?? openTopic(endpointId, new Set());
  clearTimeout(topic.linger);
  topic.linger = undefined;
  // The set outlives a reopened topic, so the listener stays with it.
  const { listeners } = topic;
  listeners.add(listener);
  return {
    live: () => topics.get(endpointId)?.live ?? false,
    close: () => {
      listeners.delete(listener);
      const current = topics.get(endpointId);
      if (!current || current.listeners.size > 0 || current.closing) return;
      clearTimeout(current.linger);
      current.linger = setTimeout(() => void closeTopic(current), LINGER_MS);
      current.linger.unref?.();
    },
  };
}

/** For tests and measurements. */
export function signalStats(): { sockets: number; topics: number; live: number } {
  return {
    sockets: sockets.filter((socket) => socket.topics > 0).length,
    topics: topics.size,
    live: [...topics.values()].filter((topic) => topic.live).length,
  };
}
