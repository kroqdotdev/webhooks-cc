/**
 * The hand-off from a chat tester to /connect/chat. A person who has just
 * posted to a working Discord or Slack webhook can ask for a webhooks.cc
 * endpoint that posts every webhook and email it captures to that channel.
 * The webhook URL is a credential, and the tester otherwise keeps it in the
 * page, so it is handed over only when the person clicks that button (which
 * says the URL will be saved on their endpoint), and only through this
 * browser's storage: it reaches our server when the signed-in person
 * confirms on /connect/chat, as a destination of their own endpoint.
 *
 * localStorage, not sessionStorage, because an email sign-up finishes in the
 * tab the confirmation link opens. The entry lasts an hour and is removed
 * once used or refused.
 */

export type ChatProvider = "discord" | "slack";

export interface ChatHandoff {
  /** This hand-off's own identity, so a page removes only the one it took, even when another names the same URL. */
  id: string;
  provider: ChatProvider;
  url: string;
  /** The tool it came from, for analytics. */
  tool: string;
  expiresAt: number;
}

const KEY = "webhooks_chat_handoff";
export const CHAT_HANDOFF_TTL_MS = 60 * 60 * 1000;
export const CONNECT_CHAT_PATH = "/connect/chat";

// A forum or thread post keeps its `thread_id`, which forwarding sends on with the URL.
const DISCORD_URL =
  /^https:\/\/(?:(?:canary|ptb)\.)?(?:discord\.com|discordapp\.com)\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w-]+\/?(?:\?thread_id=\d{15,22})?$/;
const SLACK_URL = /^https:\/\/hooks\.slack\.com\/(?:services|triggers|workflows)\/[\w/-]+$/;

/** Whether the URL is a webhook of the provider it claims to be. */
export function isChatWebhookUrl(provider: ChatProvider, url: string): boolean {
  return provider === "discord" ? DISCORD_URL.test(url) : SLACK_URL.test(url);
}

export function parseChatHandoff(raw: string | null, now = Date.now()): ChatHandoff | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<ChatHandoff>;
    if (value.provider !== "discord" && value.provider !== "slack") return null;
    if (typeof value.url !== "string" || !isChatWebhookUrl(value.provider, value.url)) return null;
    if (typeof value.tool !== "string" || !/^[a-z0-9-]{1,60}$/.test(value.tool)) return null;
    if (typeof value.expiresAt !== "number" || value.expiresAt <= now) return null;
    return {
      id: typeof value.id === "string" && /^[\w-]{1,64}$/.test(value.id) ? value.id : "",
      provider: value.provider,
      url: value.url,
      tool: value.tool,
      expiresAt: value.expiresAt,
    };
  } catch {
    return null;
  }
}

/**
 * Stores the hand-off: "saved", "invalid_url" for a URL the connect page
 * would refuse, or "no_storage" when the browser keeps no storage.
 */
export function saveChatHandoff(
  handoff: Omit<ChatHandoff, "expiresAt" | "id">,
  now = Date.now()
): "saved" | "invalid_url" | "no_storage" {
  if (!isChatWebhookUrl(handoff.provider, handoff.url)) return "invalid_url";
  try {
    window.localStorage.setItem(
      KEY,
      JSON.stringify({
        ...handoff,
        id: crypto.randomUUID(),
        expiresAt: now + CHAT_HANDOFF_TTL_MS,
      })
    );
    return "saved";
  } catch {
    return "no_storage";
  }
}

/** The hand-off waiting in this browser, if any; an expired or broken one is removed. */
export function readChatHandoff(now = Date.now()): ChatHandoff | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    const handoff = parseChatHandoff(raw, now);
    if (raw && !handoff) window.localStorage.removeItem(KEY);
    return handoff;
  } catch {
    return null;
  }
}

/**
 * Puts back a hand-off taken for a connect that then made nothing, with the
 * expiry it had, so the hour still counts from the tester. False when the
 * browser keeps no storage.
 */
export function restoreChatHandoff(handoff: ChatHandoff): boolean {
  try {
    // A hand-off saved meanwhile from another tester is the newer one: keep it.
    if (window.localStorage.getItem(KEY) !== null) return false;
    window.localStorage.setItem(KEY, JSON.stringify(handoff));
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes the hand-off; given one, only when the stored one is that very
 * hand-off, so a page never removes a newer one another tester saved
 * meanwhile, even for the same URL.
 */
export function clearChatHandoff(taken?: ChatHandoff): void {
  try {
    if (taken !== undefined) {
      const stored = parseChatHandoff(window.localStorage.getItem(KEY), Date.now());
      if (stored && (stored.id !== taken.id || stored.url !== taken.url)) return;
    }
    window.localStorage.removeItem(KEY);
  } catch {
    // Nothing stored, or storage off.
  }
}
