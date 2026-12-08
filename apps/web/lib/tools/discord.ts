import {
  characterCount,
  formatAnswerBody,
  type AnswerExplanation,
  type ProviderAnswer,
} from "./answer";
import { curlCommand, shellQuote } from "./curl";
import { isChatWebhookUrl } from "./chat-handoff";
import { describeWait } from "./send-limit";

/**
 * The Discord webhook tester's logic: reading a webhook URL, building the
 * Execute Webhook body, and saying what Discord's answer means. Limits and
 * error codes are from Discord's developer documentation (Webhook resource,
 * Message resource, Rate Limits, Opcodes and Status Codes), read 2026-11-12;
 * the Execute Webhook fields (avatar_url, tts, thread_name, the one-of rule
 * and the 10-embed limit) read again 2026-12-04.
 *
 * Nothing here talks to the network; the component sends the request from
 * the browser straight to Discord.
 */

/** The one origin requests go to, and the only Discord origin the page's CSP allows. */
export const DISCORD_ORIGIN = "https://discord.com";

/** Hosts that serve the same webhook API; every one is sent through discord.com. */
const DISCORD_HOSTS: ReadonlySet<string> = new Set([
  "discord.com",
  "discordapp.com",
  "canary.discord.com",
  "ptb.discord.com",
  "canary.discordapp.com",
  "ptb.discordapp.com",
]);

export const DISCORD_CONTENT_MAX = 2000;
export const DISCORD_EMBED_TITLE_MAX = 256;
export const DISCORD_EMBED_DESCRIPTION_MAX = 4096;
export const DISCORD_EMBEDS_MAX = 10;

export const DISCORD_URL_EXAMPLE = "https://discord.com/api/webhooks/1234567890/AbCdEf...";

export interface DiscordWebhook {
  id: string;
  token: string;
  /** https://discord.com/api/webhooks/{id}/{token}, whatever host and API version were pasted. */
  url: string;
  /** From a `thread_id` in the pasted URL: the thread the message goes to. */
  threadId: string | null;
}

export type ParsedDiscordWebhook = ({ ok: true } & DiscordWebhook) | { ok: false; problem: string };

function problem(text: string): ParsedDiscordWebhook {
  return { ok: false, problem: text };
}

/** Reads a pasted Discord webhook URL, or says what is wrong with it. */
export function parseDiscordWebhookUrl(input: string): ParsedDiscordWebhook {
  const text = input.trim();
  if (!text) return problem("Paste a Discord webhook URL.");

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return problem(`This is not a URL. A Discord webhook URL looks like ${DISCORD_URL_EXAMPLE}`);
  }
  if (url.protocol !== "https:") {
    return problem("A Discord webhook URL starts with https://.");
  }
  if (url.username || url.password || url.port) {
    return problem("A Discord webhook URL has no user name, password or port.");
  }

  const host = url.hostname.toLowerCase();
  if (host === "hooks.slack.com") {
    return problem("This is a Slack webhook URL. Use the Slack webhook tester for it.");
  }
  if (!DISCORD_HOSTS.has(host)) {
    return problem(
      `This URL is on ${host}, not Discord. A Discord webhook URL looks like ${DISCORD_URL_EXAMPLE}`
    );
  }

  const path = url.pathname.replace(/\/+$/, "");
  const match = /^\/api(?:\/v\d+)?\/webhooks\/([^/]+)(?:\/([^/]+))?(?:\/(.+))?$/.exec(path);
  if (!match) {
    if (path.startsWith("/channels/")) {
      return problem(
        "This is a link to a channel, not a webhook URL. In Discord, open the channel's settings, then Integrations, Webhooks, and Copy Webhook URL."
      );
    }
    return problem(
      `This is a Discord address, but not a webhook URL. One looks like ${DISCORD_URL_EXAMPLE}`
    );
  }

  const [, id, token, rest] = match;
  if (!/^\d{15,22}$/.test(id)) {
    return problem("The webhook id (the first part after /webhooks/) should be a long number.");
  }
  if (!token) {
    return problem("The URL ends after the webhook id. The token that follows it is missing.");
  }
  if (!/^[A-Za-z0-9_-]+$/.test(token)) {
    return problem("The token (the last part of the URL) has characters a token never has.");
  }
  if (rest === "slack" || rest === "github") {
    return problem(
      `This is the webhook's ${rest === "slack" ? "Slack" : "GitHub"}-compatible address. Remove /${rest} from the end to test the webhook itself.`
    );
  }
  if (rest) {
    return problem("The URL has something after the token. Copy the webhook URL again.");
  }

  const threadId = url.searchParams.get("thread_id");
  if (threadId !== null && !/^\d{15,22}$/.test(threadId)) {
    return problem("The thread_id in the URL should be a long number.");
  }

  return { ok: true, id, token, url: `${DISCORD_ORIGIN}/api/webhooks/${id}/${token}`, threadId };
}

/** The IS_COMPONENTS_V2 message flag (1 << 15). */
const IS_COMPONENTS_V2 = 1 << 15;

/**
 * Whether a body carries message components. Discord ignores `components`
 * from a webhook no application owns unless the URL asks for them with
 * `with_components=true`, and then takes only non-interactive ones (link buttons,
 * text, media); interactive ones (other buttons, select menus) need an application's webhook.
 */
export function discordSendsComponents(payload: DiscordPayload): boolean {
  const flags = typeof payload.flags === "number" ? payload.flags : 0;
  return (
    (Array.isArray(payload.components) && payload.components.length > 0) ||
    (flags & IS_COMPONENTS_V2) !== 0
  );
}

/**
 * Where the message is posted: `wait=true`, so Discord answers with the saved
 * message, and `with_components=true` when the body has components.
 */
export function discordExecuteUrl(webhook: DiscordWebhook, payload?: DiscordPayload): string {
  const params = new URLSearchParams({ wait: "true" });
  if (webhook.threadId) params.set("thread_id", webhook.threadId);
  if (payload && discordSendsComponents(payload)) params.set("with_components", "true");
  return `${webhook.url}?${params.toString()}`;
}

/**
 * The URL a webhooks.cc endpoint would post to after the tester's connect
 * step, and what to tell the person about threads. Forwarding keeps a
 * destination URL's own query (lib/forwarding/relay.ts), so a `thread_id`
 * there posts into the thread; the hand-off carries it only if it accepts
 * such a URL (lib/tools/chat-handoff.ts), and otherwise the base URL goes,
 * and the page says the messages land in the channel instead.
 */
export function discordConnectTarget(
  webhook: DiscordWebhook,
  payload?: DiscordPayload
): { url: string; note: string | null } {
  const later = "add ?thread_id= to the endpoint's Discord URL under Settings, Forwarding";
  if (webhook.threadId) {
    const inThread = `${webhook.url}?thread_id=${webhook.threadId}`;
    if (isChatWebhookUrl("discord", inThread)) {
      return { url: inThread, note: "Messages go to the same thread." };
    }
    return {
      url: webhook.url,
      note: `Messages go to the channel, not this thread: to change that, ${later}.`,
    };
  }
  if (typeof payload?.thread_name === "string" && payload.thread_name.trim()) {
    return {
      url: webhook.url,
      note: `A forum or media channel needs a thread for every message: after connecting, ${later}, or Discord refuses them.`,
    };
  }
  return { url: webhook.url, note: null };
}

export interface DiscordEmbedInput {
  title: string;
  description: string;
  url: string;
  /** #rrggbb, or empty for Discord's default. */
  color: string;
}

export interface DiscordMessageInput {
  content: string;
  /** Overrides the webhook's name for this message; empty keeps it. */
  username: string;
  /** Overrides the webhook's avatar for this message; empty keeps it. */
  avatarUrl: string;
  /** Sends the message as text-to-speech. */
  tts: boolean;
  /** Starts a thread with this name; only in a forum or media channel. */
  threadName: string;
  /** Null when the message has no embed. */
  embed: DiscordEmbedInput | null;
  /** Off by default, so a test never pings @everyone, a role or a person. */
  allowMentions: boolean;
}

export type DiscordPayload = Record<string, unknown>;

export type BuiltDiscordPayload =
  { ok: true; payload: DiscordPayload } | { ok: false; problems: string[] };

function over(name: string, text: string, max: number): string | null {
  const count = characterCount(text);
  return count > max
    ? `${name} is ${count.toLocaleString("en-US")} characters; Discord takes up to ${max.toLocaleString("en-US")}.`
    : null;
}

/** The Execute Webhook JSON body for a message, or what stops it being sent. */
export function buildDiscordPayload(input: DiscordMessageInput): BuiltDiscordPayload {
  const problems: string[] = [];
  const payload: DiscordPayload = {};

  const content = input.content.trim() ? input.content : "";
  if (content) {
    const tooLong = over("The message", content, DISCORD_CONTENT_MAX);
    if (tooLong) problems.push(tooLong);
    payload.content = content;
  }

  const username = input.username.trim();
  if (username) payload.username = username;

  const avatarUrl = input.avatarUrl.trim();
  if (avatarUrl) {
    if (/^https?:\/\/\S+$/i.test(avatarUrl)) payload.avatar_url = avatarUrl;
    else problems.push("The avatar should be a full image URL starting with http:// or https://.");
  }
  if (input.tts) payload.tts = true;

  const threadName = input.threadName.trim();
  if (threadName) payload.thread_name = threadName;

  if (input.embed) {
    const embed: Record<string, unknown> = {};
    const title = input.embed.title.trim();
    const description = input.embed.description.trim();
    const link = input.embed.url.trim();
    const color = input.embed.color.trim();

    if (title) embed.title = title;
    if (description) embed.description = description;
    if (!title && !description) {
      problems.push("The embed needs a title or a description.");
    }
    for (const tooLong of [
      over("The embed title", title, DISCORD_EMBED_TITLE_MAX),
      over("The embed description", description, DISCORD_EMBED_DESCRIPTION_MAX),
    ]) {
      if (tooLong) problems.push(tooLong);
    }
    if (link) {
      if (/^https?:\/\/\S+$/i.test(link)) embed.url = link;
      else problems.push("The embed link should be a full URL starting with http:// or https://.");
    }
    if (color) {
      if (/^#?[0-9a-f]{6}$/i.test(color)) embed.color = parseInt(color.replace("#", ""), 16);
      else problems.push("The embed colour should be six hex digits, such as #5865F2.");
    }
    payload.embeds = [embed];
  }

  if (!payload.content && !payload.embeds) {
    problems.push("Write a message or add an embed. Discord refuses an empty message.");
  }
  if (!input.allowMentions) payload.allowed_mentions = { parse: [] };

  return problems.length > 0 ? { ok: false, problems } : { ok: true, payload };
}

/**
 * A body the person wrote as JSON (several embeds, fields, components, a poll,
 * flags), sent as written once it is an object Discord could post.
 */
export function buildDiscordJsonPayload(json: string): BuiltDiscordPayload {
  if (!json.trim()) return { ok: false, problems: ["Paste the JSON to send."] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "it could not be read";
    return { ok: false, problems: [`This is not valid JSON: ${reason}`] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, problems: ['The JSON should be an object, such as {"content": "Hello"}.'] };
  }
  const payload = parsed as DiscordPayload;
  const problems: string[] = [];
  if (typeof payload.content === "string") {
    const tooLong = over("The message", payload.content, DISCORD_CONTENT_MAX);
    if (tooLong) problems.push(tooLong);
  }
  if (Array.isArray(payload.embeds) && payload.embeds.length > DISCORD_EMBEDS_MAX) {
    problems.push(
      `The JSON has ${payload.embeds.length} embeds; Discord takes up to ${DISCORD_EMBEDS_MAX}.`
    );
  }
  // An empty string or an empty list is no content to Discord.
  const present = (value: unknown) =>
    value != null && value !== "" && !(Array.isArray(value) && value.length === 0);
  if (!["content", "embeds", "components", "poll"].some((key) => present(payload[key]))) {
    problems.push(
      'The JSON needs "content", "embeds", "components" or "poll": Discord refuses a message without one.'
    );
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, payload };
}

/** The same request as a curl command. */
export function discordCurl(webhook: DiscordWebhook, payload: DiscordPayload): string {
  return curlCommand([
    "-H 'Content-Type: application/json'",
    `-d ${shellQuote(JSON.stringify(payload))}`,
    shellQuote(discordExecuteUrl(webhook, payload)),
  ]);
}

interface DiscordErrorBody {
  message?: unknown;
  code?: unknown;
  retry_after?: unknown;
  global?: unknown;
  errors?: unknown;
}

function parseBody(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Discord's nested `errors` object as lines: "embeds.0.url: Not a well formed
 * URL." A field's problems sit in an `_errors` list, or (for a few fields) in
 * a plain list of strings.
 */
export function discordFieldErrors(errors: unknown, path = ""): string[] {
  if (Array.isArray(errors)) {
    const lines = errors.filter((item): item is string => typeof item === "string");
    return lines.map((line) => (path ? `${path}: ${line}` : line));
  }
  if (!errors || typeof errors !== "object") return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(errors)) {
    if (key === "_errors" && Array.isArray(value)) {
      for (const item of value) {
        const message = (item as { message?: unknown } | null)?.message;
        if (typeof message === "string") out.push(path ? `${path}: ${message}` : message);
      }
    } else {
      out.push(...discordFieldErrors(value, path ? `${path}.${key}` : key));
    }
  }
  return out;
}

function seconds(value: number): string {
  const rounded = Math.max(1, Math.ceil(value));
  return rounded === 1 ? "1 second" : `${rounded} seconds`;
}

const COPY_AGAIN =
  "Copy the URL again from the channel's settings (Integrations, Webhooks, Copy Webhook URL).";

/**
 * How long the tester holds Send after a 429 that says nothing it can read.
 * Discord's body always carries retry_after, so this is a fallback.
 */
export const DISCORD_RATE_LIMIT_FALLBACK_MS = 5_000;

/**
 * How long Discord asked to wait after a 429, in ms: the body's
 * `retry_after` (seconds, with a fraction), else the Retry-After or
 * X-RateLimit-Reset-After header (also seconds). A page reads only the
 * headers Discord exposes to it, so the body comes first. Null when none of
 * them says.
 */
export function discordRetryAfterMs(
  body: string,
  header: (name: string) => string | null = () => null
): number | null {
  const parsed = parseBody(body);
  const fromBody = parsed?.retry_after;
  if (typeof fromBody === "number" && Number.isFinite(fromBody) && fromBody >= 0) {
    return Math.ceil(fromBody * 1000);
  }
  for (const name of ["Retry-After", "X-RateLimit-Reset-After"]) {
    const value = Number.parseFloat(header(name) ?? "");
    if (Number.isFinite(value) && value >= 0) return Math.ceil(value * 1000);
  }
  return null;
}

/**
 * What Discord's answer to a send (or to a check of the URL) means.
 * `action` is "send" for Execute Webhook and "check" for the GET that reads
 * the webhook without posting. `holdMs` is how long the page holds its Send
 * button after a 429, said in the explanation.
 */
export function explainDiscordAnswer(
  answer: ProviderAnswer,
  action: "send" | "check",
  options: { holdMs?: number } = {}
): AnswerExplanation {
  const { status } = answer;
  const body = (parseBody(answer.body) ?? {}) as DiscordErrorBody & Record<string, unknown>;
  const code = typeof body.code === "number" ? body.code : null;
  const message = typeof body.message === "string" ? body.message : "";

  if (status === 200 && action === "check") {
    const name = typeof body.name === "string" && body.name ? `"${body.name}"` : "The webhook";
    const channel =
      typeof body.channel_id === "string" ? ` It posts to channel ${body.channel_id}.` : "";
    return {
      outcome: "ok",
      title: "The URL works",
      detail: `${name} exists and the token is right.${channel} Nothing was posted.`,
    };
  }
  if (status === 200 || status === 204) {
    const id = typeof body.id === "string" ? ` as message ${body.id}` : "";
    const channel = typeof body.channel_id === "string" ? ` in channel ${body.channel_id}` : "";
    return {
      outcome: "ok",
      title: "Message posted",
      detail: `Discord saved the message${id}${channel}. Check the channel to see how it looks.`,
    };
  }

  if (status === 429) {
    const wait = typeof body.retry_after === "number" ? body.retry_after : null;
    const held = options.holdMs
      ? ` The tester holds Send for ${describeWait(options.holdMs)}, so it does not add to the limit.`
      : "";
    return {
      outcome: "failed",
      title: "Rate limited (429)",
      detail: `Discord is limiting how fast ${body.global === true ? "this address may call its API" : "this webhook may be used"}. ${wait !== null ? `Wait ${seconds(wait)} and send again.` : "Wait a few seconds and send again."} Nothing was posted.${held}`,
    };
  }

  if (status === 404 || code === 10015) {
    return {
      outcome: "failed",
      title: "Unknown webhook (404)",
      detail: `Discord has no webhook with this id: it was deleted, or the URL is mistyped. ${COPY_AGAIN} Discord asks that a webhook answering 404 is not tried again and again.`,
    };
  }

  if (status === 401 || code === 50027) {
    return {
      outcome: "failed",
      title: "Invalid webhook token (401)",
      detail: `The webhook exists, but the token (the last part of the URL) is wrong: it was mistyped, cut short, or the webhook's URL was regenerated. ${COPY_AGAIN}`,
    };
  }

  if (status === 403) {
    return {
      outcome: "failed",
      title: "Forbidden (403)",
      detail: `Discord refused the request${message ? `: ${message}` : ""}. The webhook may no longer be allowed to post where it points.`,
    };
  }

  if (status === 400) {
    if (code === 50006) {
      return {
        outcome: "failed",
        title: "Empty message (400)",
        detail:
          "Discord refuses a message with no content and no embed. Write a message or fill in the embed.",
      };
    }
    if (code === 220001) {
      return {
        outcome: "failed",
        title: "Forum channel needs a thread (400)",
        detail:
          "This webhook posts to a forum or media channel, where every message belongs to a thread. Add ?thread_id= and the thread's id to the end of the webhook URL to post in an existing thread, or give a thread name to start a new one.",
      };
    }
    if (code === 220003) {
      return {
        outcome: "failed",
        title: "Not a forum channel (400)",
        detail: "Only a webhook in a forum or media channel can start a thread.",
      };
    }
    // Field problems sit under `errors`, or (for a few fields) at the top level.
    const rest = Object.fromEntries(
      Object.entries(body).filter(([key]) => !["errors", "message", "code"].includes(key))
    );
    const nested = discordFieldErrors(body.errors);
    const fields = nested.length > 0 ? nested : discordFieldErrors(rest);
    const reason =
      fields.length > 0 ? fields.join(" ") : message || "Discord could not read the request.";
    return {
      outcome: "failed",
      title: code === 50109 ? "Invalid JSON (400)" : "Bad request (400)",
      detail: `Discord did not accept the message. ${reason}`,
    };
  }

  if (status === 413 || code === 40005) {
    return {
      outcome: "failed",
      title: "Too large (413)",
      detail: "The request is larger than Discord accepts. Send something smaller.",
    };
  }

  if (status >= 500) {
    return {
      outcome: "failed",
      title: `Discord had a problem (${status})`,
      detail:
        "The error is on Discord's side, and such errors are rare. Wait a moment and send again.",
    };
  }

  return {
    outcome: "failed",
    title: `Discord answered ${status}`,
    detail: message || "Discord did not accept the request.",
  };
}

/** No answer at all: the request failed before the browser could read one. */
export function explainDiscordFailure(withCurl: boolean): AnswerExplanation {
  const blocked =
    "The request did not get through: you may be offline, or a browser extension, firewall or network filter is blocking discord.com. Nothing here was sent to webhooks.cc either.";
  return {
    outcome: "unreadable",
    title: "No answer from Discord",
    detail: withCurl
      ? `${blocked} The curl command below makes the same request from a terminal.`
      : blocked,
  };
}

/**
 * Discord's answer for display. Reading a webhook returns its token and full
 * URL again, which the page has no reason to show: both are hidden.
 */
export function displayDiscordBody(body: string): string {
  const parsed = parseBody(body);
  if (!parsed) return body;
  for (const key of ["token", "url"]) {
    if (key in parsed) parsed[key] = "[hidden]";
  }
  return formatAnswerBody(JSON.stringify(parsed));
}
