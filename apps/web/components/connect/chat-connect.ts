import type { ChatHandoff, ChatProvider } from "@/lib/tools/chat-handoff";

/**
 * The logic behind /connect/chat: an endpoint whose captures are posted, as
 * chat messages, to the Discord or Slack webhook a free tester just checked
 * (lib/tools/chat-handoff.ts carries the URL over). It goes through the same
 * routes as the dashboard, so they authenticate, rate-limit and audit it.
 */

export const PROVIDER_NAMES: Readonly<Record<ChatProvider, string>> = {
  discord: "Discord",
  slack: "Slack",
};

/**
 * The testers' connect button (components/connect/chat-connect-step.tsx),
 * which /connect/chat names when there is nothing to finish.
 */
export const CHAT_CONNECT_LABEL = "Forward to this channel";

/** The tester each provider's hand-off comes from, for the page's way back. */
export const PROVIDER_TOOLS: Readonly<Record<ChatProvider, string>> = {
  discord: "discord-webhook-tester",
  slack: "slack-webhook-tester",
};

export function defaultEndpointName(provider: ChatProvider): string {
  return `${PROVIDER_NAMES[provider]} alerts`;
}

/**
 * The webhook URL as the page shows it: host and path with the secret (the
 * last part, Discord's token or Slack's secret) hidden, enough to recognise
 * which webhook it is and nothing to post with.
 */
export function maskChatWebhookUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "(hidden)";
  }
  const parts = parsed.pathname.split("/").filter(Boolean);
  parts.pop();
  const thread = parsed.searchParams.get("thread_id");
  return `${parsed.host}/${[...parts, "••••••••"].join("/")}${thread ? `?thread_id=${thread}` : ""}`;
}

/** The routes the page calls, as the dashboard calls them (lib/dashboard-api.ts). */
export interface ConnectApi {
  createEndpoint: (name: string) => Promise<{ slug: string }>;
  createDestination: (
    slug: string,
    input: {
      url: string;
      name: string;
      http: boolean;
      email: boolean;
      format: "auto";
    }
  ) => Promise<{ id: string }>;
  deleteEndpoint: (slug: string) => Promise<void>;
}

export type ConnectOutcome =
  | { ok: true; slug: string; destinationId: string }
  | { ok: false; step: "endpoint"; message: string }
  /** `leftEndpoint`: the endpoint that was made and could not be removed again, if any. */
  | { ok: false; step: "destination"; message: string; leftEndpoint: string | null };

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Makes the endpoint, then its destination: every webhook and email the
 * endpoint captures goes to the channel, with format "auto", which posts a
 * chat message to a Discord or Slack webhook URL (lib/forwarding/chat.ts).
 */
export async function connectChatChannel(
  api: ConnectApi,
  handoff: Pick<ChatHandoff, "provider" | "url">,
  name: string
): Promise<ConnectOutcome> {
  let slug: string;
  try {
    slug = (await api.createEndpoint(name.trim() || defaultEndpointName(handoff.provider))).slug;
  } catch (error) {
    return { ok: false, step: "endpoint", message: messageOf(error, "The endpoint was not made.") };
  }

  try {
    const destination = await api.createDestination(slug, {
      url: handoff.url,
      name: `${PROVIDER_NAMES[handoff.provider]} channel`,
      http: true,
      email: true,
      format: "auto",
    });
    return { ok: true, slug, destinationId: destination.id };
  } catch (error) {
    const message = messageOf(error, "The channel could not be added.");
    // The endpoint was made a moment ago by this same click and holds
    // nothing but its name. Left in place it would be an endpoint that does
    // not do what the person asked for, and trying again would make a second
    // one, so it is removed and the page is back where it was. Only when the
    // removal fails too does the page say it is there, with a link to its
    // settings, where the channel can be added by hand.
    try {
      await api.deleteEndpoint(slug);
      return { ok: false, step: "destination", message, leftEndpoint: null };
    } catch {
      return { ok: false, step: "destination", message, leftEndpoint: slug };
    }
  }
}

/** Where the dashboard opens an endpoint's forwarding settings. */
export function forwardingSettingsHref(slug: string): string {
  return `/dashboard?endpoint=${encodeURIComponent(slug)}&view=settings&section=forwarding`;
}

export function endpointHref(slug: string): string {
  return `/dashboard?endpoint=${encodeURIComponent(slug)}`;
}
