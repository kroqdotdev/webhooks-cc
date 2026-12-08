import { formatAnswerBody, type AnswerExplanation, type ProviderAnswer } from "./answer";
import { shellQuote } from "./curl";

/**
 * The Telegram webhook checker's logic: reading a bot token, building Bot API
 * requests, and saying what Telegram's answers and a webhook's last error
 * mean. Facts are from Telegram's Bot API documentation
 * (core.telegram.org/bots/api: Authorizing your bot, Making requests,
 * setWebhook, deleteWebhook, getWebhookInfo, WebhookInfo, ResponseParameters),
 * the webhook guide (core.telegram.org/bots/webhooks) and the bots FAQ
 * (core.telegram.org/bots/faq), read 2026-12-08.
 *
 * Every request is a GET with its parameters in the query string, which the
 * Bot API accepts for every method: a GET with no custom headers is a simple
 * request, so the browser sends no CORS preflight, and api.telegram.org
 * answers it with Access-Control-Allow-Origin: *. (Its preflight allows no
 * request headers, so a JSON POST would be blocked.)
 *
 * Nothing here talks to the network; the component sends the requests from
 * the browser straight to api.telegram.org.
 */

/** The one origin requests go to, and the only one the page's CSP adds. */
export const TELEGRAM_ORIGIN = "https://api.telegram.org";

/** The example Telegram's own documentation uses. */
export const TELEGRAM_TOKEN_EXAMPLE = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";

/** Ports Telegram delivers webhooks to (setWebhook, note 3). */
export const TELEGRAM_WEBHOOK_PORTS: readonly number[] = [443, 80, 88, 8443];

/** The subnets webhook requests come from, per the webhook guide. */
export const TELEGRAM_WEBHOOK_SUBNETS: readonly string[] = ["149.154.160.0/20", "91.108.4.0/22"];

export const TELEGRAM_SECRET_MAX = 256;
/** What the Generate button makes: well inside the 1-256 Telegram allows. */
export const TELEGRAM_SECRET_GENERATED_LENGTH = 64;
/** secret_token takes only A-Z, a-z, 0-9, _ and -. */
export const TELEGRAM_SECRET_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

export const TELEGRAM_MAX_CONNECTIONS_DEFAULT = 40;
export const TELEGRAM_MAX_CONNECTIONS_MAX = 100;

export interface TelegramBotToken {
  token: string;
  /** The number before the colon: the bot's user id. */
  botId: string;
}

export type ParsedTelegramToken =
  ({ ok: true } & TelegramBotToken) | { ok: false; problem: string };

function refuse(problem: string): ParsedTelegramToken {
  return { ok: false, problem };
}

/**
 * Reads a pasted bot token, or says what is wrong with it. A token is the
 * bot's numeric id, a colon and a secret part, as in
 * 123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11. A Bot API URL with the token in
 * it, or the token with the `bot` prefix of such a URL, is read too.
 */
export function parseTelegramToken(input: string): ParsedTelegramToken {
  let text = input.trim();
  if (!text) return refuse("Paste the bot token from @BotFather.");

  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return refuse(`This is not a bot token. A token looks like ${TELEGRAM_TOKEN_EXAMPLE}`);
    }
    if (url.hostname.toLowerCase() !== "api.telegram.org") {
      return refuse(
        `This is a URL, not a bot token. A token looks like ${TELEGRAM_TOKEN_EXAMPLE} and comes from @BotFather.`
      );
    }
    const match = /^\/bot([^/]+)/.exec(url.pathname);
    if (!match) return refuse("This Bot API URL has no token in it.");
    try {
      text = decodeURIComponent(match[1]);
    } catch {
      return refuse(
        "The token in this URL has a broken % escape. Copy the token again from @BotFather."
      );
    }
  } else if (/^bot\d/i.test(text)) {
    text = text.slice(3);
  }

  if (/\s/.test(text)) {
    return refuse("The token has a space or line break in it. Copy it again from @BotFather.");
  }
  const colon = text.indexOf(":");
  if (colon === -1) {
    return refuse(
      `A bot token has a colon after the bot's id, as in ${TELEGRAM_TOKEN_EXAMPLE}. This one has none.`
    );
  }
  const botId = text.slice(0, colon);
  const secret = text.slice(colon + 1);
  if (!/^\d+$/.test(botId)) {
    return refuse("The part before the colon should be the bot's id, a number.");
  }
  if (!secret) {
    return refuse("The token ends at the colon. The part after it is missing.");
  }
  if (!/^[A-Za-z0-9_-]+$/.test(secret)) {
    return refuse(
      "The part after the colon has characters a token never has. Copy the token again from @BotFather."
    );
  }
  return { ok: true, token: `${botId}:${secret}`, botId };
}

export type TelegramMethod = "getMe" | "getWebhookInfo" | "setWebhook" | "deleteWebhook";

/** A method's parameters, as the query string carries them. */
export type TelegramParams = readonly (readonly [string, string])[];

/** https://api.telegram.org/bot<token>/<method>?<params> */
export function telegramMethodUrl(
  token: string,
  method: TelegramMethod,
  params: TelegramParams = []
): string {
  const query = new URLSearchParams(params.map(([key, value]) => [key, value])).toString();
  return `${TELEGRAM_ORIGIN}/bot${token}/${method}${query ? `?${query}` : ""}`;
}

/** The parameters a command line names by a variable when they are hidden. */
const HIDDEN_PARAMS: Readonly<Record<string, string>> = {
  secret_token: "TELEGRAM_SECRET_TOKEN",
};

/**
 * The same request as a curl command. With `reveal` off, the token and the
 * secret token are left as shell variables ($TELEGRAM_BOT_TOKEN), so the
 * command can be copied and shown without the credentials in it.
 */
export function telegramCurl(
  token: string,
  method: TelegramMethod,
  params: TelegramParams,
  reveal: boolean
): string {
  const base = `${TELEGRAM_ORIGIN}/bot`;
  const url = reveal
    ? shellQuote(`${base}${token}/${method}`)
    : `"${base}$TELEGRAM_BOT_TOKEN/${method}"`;
  const lines = [params.length > 0 ? `curl -i -G ${url}` : `curl -i ${url}`];
  for (const [key, value] of params) {
    const variable = HIDDEN_PARAMS[key];
    if (!reveal && variable) {
      lines.push(`--data-urlencode "${key}=$${variable}"`);
    } else if (!reveal && containsToken(value, token)) {
      // A webhook URL may carry the token as its secret path (Telegram's FAQ
      // suggests it): name it by the variable here too.
      lines.push(`--data-urlencode ${withTokenVariable(`${key}=${value}`, token)}`);
    } else {
      lines.push(`--data-urlencode ${shellQuote(`${key}=${value}`)}`);
    }
  }
  return lines.join(" \\\n  ");
}

/**
 * The token as a URL may hold it: as is, or with any of its characters
 * percent-encoded in either case of hex digit (a colon as %3A or %3a), the
 * token's own letters keeping their case.
 */
function tokenPattern(token: string): RegExp | null {
  if (!token) return null;
  const parts = [...token].map((char) => {
    const literal = char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const hex = char.charCodeAt(0).toString(16).padStart(2, "0");
    return `(?:${literal}|%${hex.toUpperCase()}|%${hex.toLowerCase()}|%${hex[0].toUpperCase()}${hex[1].toLowerCase()}|%${hex[0].toLowerCase()}${hex[1].toUpperCase()})`;
  });
  return new RegExp(parts.join(""), "g");
}

function containsToken(text: string, token: string): boolean {
  const pattern = tokenPattern(token);
  return pattern !== null && pattern.test(text);
}

/**
 * The text as a double-quoted shell word with every spelling of the token
 * replaced by $TELEGRAM_BOT_TOKEN, the rest escaped so the shell reads it
 * as written.
 */
function withTokenVariable(text: string, token: string): string {
  // Markers no URL or parameter holds stand in for each spelling of the
  // token while the rest is escaped for double quotes.
  const MARK = "\u0000";
  const pattern = tokenPattern(token);
  const spellings: string[] = [];
  const marked = pattern
    ? text.replace(pattern, (found) => {
        spellings.push(found);
        return MARK;
      })
    : text;
  const parts = marked.split(MARK).map((part) => part.replace(/[\\"$`]/g, "\\$&"));
  return `"${parts.reduce((out, part, index) => out + tokenVariable(spellings[index - 1] ?? "", token) + part)}"`;
}

/**
 * The variable for one spelling of the token, written so the shell gives
 * back that very spelling: the token as is, or (a bot token's only
 * character a URL encodes being its colon) with the colon escaped the way
 * the text has it, through bash and zsh's ${name//pattern/string}.
 */
function tokenVariable(spelling: string, token: string): string {
  for (const escape of ["%3A", "%3a"]) {
    if (spelling === token.replaceAll(":", escape)) return `\${TELEGRAM_BOT_TOKEN//:/${escape}}`;
  }
  return "${TELEGRAM_BOT_TOKEN}";
}

/** The names `telegramCurl` uses for what it hides, for the line above it. */
export function telegramCurlVariables(params: TelegramParams): string[] {
  return [
    "TELEGRAM_BOT_TOKEN",
    ...params.flatMap(([key]) => (HIDDEN_PARAMS[key] ? [HIDDEN_PARAMS[key]] : [])),
  ];
}

/** A random secret_token in Telegram's alphabet, from the browser's CSPRNG. */
export function generateSecretToken(
  length = TELEGRAM_SECRET_GENERATED_LENGTH,
  random: (bytes: Uint8Array) => Uint8Array = (bytes) => crypto.getRandomValues(bytes)
): string {
  // 64 characters: the low six bits of each byte pick one with no bias.
  const bytes = random(new Uint8Array(length));
  let out = "";
  for (const byte of bytes) out += TELEGRAM_SECRET_ALPHABET[byte & 63];
  return out;
}

/** What is wrong with a secret_token, or null when Telegram takes it. */
export function secretTokenProblem(secret: string): string | null {
  if (secret.length > TELEGRAM_SECRET_MAX) {
    return `The secret token is ${secret.length} characters; Telegram takes 1 to ${TELEGRAM_SECRET_MAX}.`;
  }
  if (!/^[A-Za-z0-9_-]*$/.test(secret)) {
    return "The secret token may only use A-Z, a-z, 0-9, _ and -.";
  }
  return null;
}

export interface SetWebhookInput {
  url: string;
  /** Empty sends none, and the requests carry no secret header. */
  secretToken: string;
  /** Empty leaves Telegram's default (40). */
  maxConnections: string;
  /** Update types separated by commas or spaces; empty keeps the bot's current list. */
  allowedUpdates: string;
  dropPendingUpdates: boolean;
}

export type BuiltSetWebhook =
  { ok: true; params: TelegramParams } | { ok: false; problems: string[] };

/** What is wrong with a webhook URL for Telegram, or null. */
export function webhookUrlProblem(input: string): string | null {
  const text = input.trim();
  if (!text) return "Enter the HTTPS URL Telegram should send updates to.";
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "This is not a URL. It should look like https://example.com/telegram.";
  }
  if (url.protocol !== "https:") {
    return "Telegram sends webhooks only to an https:// URL.";
  }
  if (url.hostname.startsWith("[")) {
    return "Telegram does not deliver webhooks over IPv6. Use a host name with an IPv4 address.";
  }
  const port = url.port ? Number(url.port) : 443;
  if (!TELEGRAM_WEBHOOK_PORTS.includes(port)) {
    return `Telegram delivers webhooks only to ports 443, 80, 88 and 8443, not ${port}.`;
  }
  if (url.hostname === "api.telegram.org") {
    return "This is Telegram's own API address. Enter the URL of your server or endpoint.";
  }
  return null;
}

/** The update types in a list typed with commas or spaces, or a JSON array. */
export function parseAllowedUpdates(
  input: string
): { ok: true; types: string[]; explicit: boolean } | { ok: false; problem: string } {
  const text = input.trim();
  if (!text) return { ok: true, types: [], explicit: false };
  let items: string[];
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
        return { ok: false, problem: "allowed_updates should be a list of update type names." };
      }
      items = parsed;
    } catch {
      return {
        ok: false,
        problem: "allowed_updates is not valid JSON. Write names such as message, callback_query.",
      };
    }
  } else {
    items = text.split(/[\s,]+/).filter(Boolean);
  }
  const bad = items.find((item) => !/^[a-z][a-z_]*$/.test(item));
  if (bad) {
    return {
      ok: false,
      problem: `"${bad}" is not an update type name. Names are lower case with underscores, such as message or callback_query.`,
    };
  }
  return { ok: true, types: [...new Set(items)], explicit: true };
}

/** The setWebhook parameters, or what stops them being sent. */
export function buildSetWebhook(input: SetWebhookInput): BuiltSetWebhook {
  const problems: string[] = [];
  const params: [string, string][] = [];

  const url = input.url.trim();
  const urlProblem = webhookUrlProblem(url);
  if (urlProblem) problems.push(urlProblem);
  else params.push(["url", url]);

  const secret = input.secretToken.trim();
  if (secret) {
    const problem = secretTokenProblem(secret);
    if (problem) problems.push(problem);
    else params.push(["secret_token", secret]);
  }

  const max = input.maxConnections.trim();
  if (max) {
    const value = Number(max);
    if (!Number.isInteger(value) || value < 1 || value > TELEGRAM_MAX_CONNECTIONS_MAX) {
      problems.push(
        `Max connections should be a whole number from 1 to ${TELEGRAM_MAX_CONNECTIONS_MAX}.`
      );
    } else {
      params.push(["max_connections", String(value)]);
    }
  }

  const allowed = parseAllowedUpdates(input.allowedUpdates);
  if (!allowed.ok) problems.push(allowed.problem);
  else if (allowed.types.length > 0 || allowed.explicit) {
    // An empty list written as [] is sent: Telegram reads it as "back to
    // the default types", while leaving the field out keeps the last list.
    params.push(["allowed_updates", JSON.stringify(allowed.types)]);
  }

  if (input.dropPendingUpdates) params.push(["drop_pending_updates", "true"]);

  return problems.length > 0 ? { ok: false, problems } : { ok: true, params };
}

/** The deleteWebhook parameters. */
export function buildDeleteWebhook(dropPendingUpdates: boolean): TelegramParams {
  return dropPendingUpdates ? [["drop_pending_updates", "true"]] : [];
}

/** Telegram's answer envelope: `ok`, then `result` or `description` and `error_code`. */
export interface TelegramEnvelope {
  ok: boolean;
  result?: unknown;
  description?: string;
  errorCode?: number;
  /** From `parameters.retry_after`: seconds to wait under flood control. */
  retryAfter?: number;
}

/** Telegram's JSON answer, or null when the body is not one. */
export function readTelegramAnswer(body: string): TelegramEnvelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  if (typeof value.ok !== "boolean") return null;
  const parameters =
    value.parameters && typeof value.parameters === "object"
      ? (value.parameters as Record<string, unknown>)
      : {};
  return {
    ok: value.ok,
    result: value.result,
    description: typeof value.description === "string" ? value.description : undefined,
    errorCode: typeof value.error_code === "number" ? value.error_code : undefined,
    retryAfter: typeof parameters.retry_after === "number" ? parameters.retry_after : undefined,
  };
}

export interface TelegramBot {
  id: number | null;
  firstName: string;
  username: string | null;
}

/** The bot getMe described. */
export function readBot(result: unknown): TelegramBot | null {
  if (!result || typeof result !== "object") return null;
  const value = result as Record<string, unknown>;
  return {
    id: typeof value.id === "number" ? value.id : null,
    firstName: typeof value.first_name === "string" ? value.first_name : "",
    username: typeof value.username === "string" ? value.username : null,
  };
}

/** A WebhookInfo object, with the optional fields Telegram left out as null. */
export interface WebhookInfo {
  url: string;
  hasCustomCertificate: boolean;
  pendingUpdateCount: number;
  ipAddress: string | null;
  lastErrorDate: number | null;
  lastErrorMessage: string | null;
  lastSynchronizationErrorDate: number | null;
  maxConnections: number | null;
  allowedUpdates: string[] | null;
}

export function readWebhookInfo(result: unknown): WebhookInfo | null {
  if (!result || typeof result !== "object") return null;
  const value = result as Record<string, unknown>;
  const number = (key: string) => (typeof value[key] === "number" ? (value[key] as number) : null);
  const text = (key: string) =>
    typeof value[key] === "string" && value[key] !== "" ? (value[key] as string) : null;
  return {
    url: typeof value.url === "string" ? value.url : "",
    hasCustomCertificate: value.has_custom_certificate === true,
    pendingUpdateCount: number("pending_update_count") ?? 0,
    ipAddress: text("ip_address"),
    lastErrorDate: number("last_error_date"),
    lastErrorMessage: text("last_error_message"),
    lastSynchronizationErrorDate: number("last_synchronization_error_date"),
    maxConnections: number("max_connections"),
    allowedUpdates: Array.isArray(value.allowed_updates)
      ? value.allowed_updates.filter((item): item is string => typeof item === "string")
      : null,
  };
}

/** "2026-12-08 17:14 UTC (3 minutes ago)" for a Unix time. */
export function describeUnixTime(seconds: number, nowMs: number): string {
  const date = new Date(seconds * 1000);
  const stamp = `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const ago = Math.round((nowMs - date.getTime()) / 1000);
  if (ago < 0) return stamp;
  const units: [number, string][] = [
    [86_400, "day"],
    [3_600, "hour"],
    [60, "minute"],
  ];
  for (const [size, name] of units) {
    if (ago >= size) {
      const count = Math.floor(ago / size);
      return `${stamp} (${count} ${name}${count === 1 ? "" : "s"} ago)`;
    }
  }
  return `${stamp} (just now)`;
}

export interface LastErrorExplanation {
  /** What the message means. */
  meaning: string;
  /** What to check or change. */
  fix: string;
}

const PORTS_TEXT = "443, 80, 88 or 8443";
const RETRY_TEXT =
  "Telegram repeats a failed delivery a number of times before it gives up, and keeps undelivered updates for up to 24 hours.";

/**
 * A webhook's `last_error_message` in plain words. Telegram does not document
 * the messages themselves, so this reads what they mention (a status code,
 * a certificate, a timeout) and points at the requirements the webhook guide
 * and the FAQ list.
 */
export function explainLastError(message: string): LastErrorExplanation {
  const status = /\b([1-5]\d\d)\b/.exec(message);
  const code = status ? Number(status[1]) : null;
  if (/wrong response|response/i.test(message) && code !== null) {
    if (code >= 300 && code < 400) {
      return {
        meaning: `Your server answered with a redirect (${code}). Telegram does not follow redirects.`,
        fix: "Set the webhook to the final URL, the one the redirect points to, including its exact scheme, host and trailing slash.",
      };
    }
    if (code === 401 || code === 403) {
      return {
        meaning: `Your server refused the request (${code}).`,
        fix: "If the handler checks X-Telegram-Bot-Api-Secret-Token, make sure it compares against the same secret_token the webhook was set with, or set the webhook again with the secret your code expects. Also check any login or firewall in front of the handler.",
      };
    }
    if (code === 404 || code === 405) {
      return {
        meaning: `Your server has no handler for POST at this URL (${code}).`,
        fix: "Check the path in the webhook URL against your app's routes, and that the route accepts POST.",
      };
    }
    if (code >= 500) {
      return {
        meaning: `Your server, or a proxy in front of it, failed while handling the update (${code}).`,
        fix: `Read your server's logs for the request: a crash in the handler, or a proxy that cannot reach the app behind it. ${RETRY_TEXT}`,
      };
    }
    return {
      meaning: `Your server answered with ${code}, and Telegram counts anything but a 2XX status as a failed delivery.`,
      fix: `Make the handler answer 200 once it has the update. ${RETRY_TEXT}`,
    };
  }
  if (/ssl|tls|certificate|handshake|verify/i.test(message)) {
    return {
      meaning: "Telegram could not set up a secure connection to your server.",
      fix: "The certificate's CN or a SAN must match the webhook's domain exactly, the server must send every intermediate certificate, and it must speak TLS 1.2 or later. A self-signed certificate works only when it was uploaded with setWebhook's certificate parameter, which this page cannot send: upload it with curl as a multipart form (-F certificate=@cert.pem), as Telegram's webhook guide shows.",
    };
  }
  if (/timed? ?out|timeout/i.test(message)) {
    return {
      meaning:
        "Telegram stopped waiting: it could not connect to your server, or the server did not answer in time.",
      fix: `Check that the server is reachable from the internet on the URL's port (${PORTS_TEXT}), that a firewall lets in ${TELEGRAM_WEBHOOK_SUBNETS.join(" and ")}, and that the handler answers promptly.`,
    };
  }
  if (/refused|unreachable|no route/i.test(message)) {
    return {
      meaning: "Nothing accepted the connection at the webhook's host and port.",
      fix: `Make sure the server listens on its public address on the port in the URL (${PORTS_TEXT}; no port means 443), and that a firewall lets in ${TELEGRAM_WEBHOOK_SUBNETS.join(" and ")}.`,
    };
  }
  if (/resolve|host not found|name or service|dns|ipv6/i.test(message)) {
    return {
      meaning: "Telegram could not find an address for the webhook's host.",
      fix: "Check the host name for typos and that it has an A record (an IPv4 address): Telegram does not deliver webhooks over IPv6.",
    };
  }
  if (/getupdates|conflict/i.test(message)) {
    return {
      meaning:
        "Something is calling getUpdates for this bot while the webhook is set. The two ways of getting updates exclude each other.",
      fix: "Stop the process that polls with getUpdates (an old copy of the bot, a library started in polling mode), or delete the webhook if you mean to poll.",
    };
  }
  return {
    meaning: "Telegram could not deliver the latest update to the webhook.",
    fix: `Check that the URL is https:// on port ${PORTS_TEXT}, reachable from the internet over IPv4, with a valid certificate, and that the handler answers POST requests with a 2XX status. ${RETRY_TEXT}`,
  };
}

function seconds(value: number): string {
  const rounded = Math.max(1, Math.ceil(value));
  return rounded === 1 ? "1 second" : `${rounded} seconds`;
}

const BOTFATHER =
  "Copy the token again from @BotFather, whose /token command makes a new one if the old one was lost or leaked.";

/** What Telegram's answer means when it is not ok, or when nothing could be read. */
function explainRefusal(status: number, envelope: TelegramEnvelope | null): AnswerExplanation {
  const description = envelope?.description ?? "";
  const code = envelope?.errorCode ?? status;

  if (code === 401) {
    return {
      outcome: "failed",
      title: "Unauthorized (401)",
      detail: `Telegram does not accept this token: it was mistyped or cut short, or it was replaced by a new token from @BotFather. ${BOTFATHER}`,
    };
  }
  if (code === 404) {
    return {
      outcome: "failed",
      title: "Not found (404)",
      detail: `Telegram found no bot for this token. ${BOTFATHER}`,
    };
  }
  if (code === 429) {
    const wait = envelope?.retryAfter;
    return {
      outcome: "failed",
      title: "Too many requests (429)",
      detail: `Telegram is limiting how often this bot may call the API. ${wait !== undefined ? `Wait ${seconds(wait)} and try again.` : "Wait a little and try again."} Nothing was changed.`,
    };
  }
  if (code === 409) {
    return {
      outcome: "failed",
      title: "Conflict (409)",
      detail: `${description ? `${description}. ` : ""}A webhook and getUpdates cannot be used at the same time.`,
    };
  }
  if (code === 400) {
    let hint = "";
    if (/port/i.test(description)) hint = ` Webhooks go only to ports ${PORTS_TEXT}.`;
    else if (/https/i.test(description)) hint = " The webhook URL must start with https://.";
    else if (/resolve|host|ip/i.test(description)) {
      hint = " Telegram must find the host with a DNS lookup and reach it over IPv4.";
    } else if (/secret/i.test(description)) {
      hint = " The secret token takes 1 to 256 characters from A-Z, a-z, 0-9, _ and -.";
    }
    return {
      outcome: "failed",
      title: "Bad request (400)",
      detail: `Telegram refused the request${description ? `: ${description}` : ""}.${hint}`,
    };
  }
  if (status >= 500) {
    return {
      outcome: "failed",
      title: `Telegram had a problem (${status})`,
      detail: "The error is on Telegram's side. Wait a moment and try again.",
    };
  }
  return {
    outcome: "failed",
    title: `Telegram answered ${code}`,
    detail: description || "Telegram did not accept the request.",
  };
}

/** Telegram's own words on a change, when it sent some. */
function said(envelope: TelegramEnvelope): string {
  return envelope.description ? ` Telegram said: "${envelope.description}".` : "";
}

/** What a setWebhook or deleteWebhook answer means. */
export function explainChange(
  answer: ProviderAnswer,
  action: "set" | "delete",
  url: string
): AnswerExplanation {
  const envelope = readTelegramAnswer(answer.body);
  if (envelope?.ok) {
    if (action === "set") {
      return {
        outcome: "ok",
        title: "Webhook set",
        detail: `Telegram will POST each new update to ${url} as JSON.${said(envelope)} Check the bot again to see the webhook as Telegram now has it; a failed delivery shows there once an update has been tried.`,
      };
    }
    return {
      outcome: "ok",
      title: "Webhook deleted",
      detail: `Telegram no longer sends updates anywhere.${said(envelope)} The bot can now get them with getUpdates, or you can set a webhook again.`,
    };
  }
  return explainRefusal(answer.status, envelope);
}

/** What the check found: the bot, then where its updates go. */
export function explainCheck(
  bot: TelegramBot,
  info: WebhookInfo,
  nowMs: number
): AnswerExplanation {
  const name = bot.username ? `@${bot.username}` : bot.firstName || "The bot";
  const pending =
    info.pendingUpdateCount === 1
      ? "1 update is waiting"
      : `${info.pendingUpdateCount.toLocaleString("en-US")} updates are waiting`;
  if (!info.url) {
    return {
      outcome: "ok",
      title: "No webhook set",
      detail: `The token works. ${name} has no webhook, so it gets its updates by calling getUpdates (long polling). ${pending} to be fetched; Telegram keeps them for up to 24 hours.`,
    };
  }
  const recentError =
    info.lastErrorDate !== null && info.lastErrorMessage
      ? `The last delivery failed ${describeUnixTime(info.lastErrorDate, nowMs)}: ${explainLastError(info.lastErrorMessage).meaning}`
      : undefined;
  return {
    outcome: "ok",
    title: "Webhook set",
    detail: `The token works. Telegram sends ${name}'s updates to the webhook below, and ${pending} for delivery.`,
    warning: recentError,
  };
}

/** A failed getMe or getWebhookInfo. */
export function explainCheckFailure(answer: ProviderAnswer): AnswerExplanation {
  return explainRefusal(answer.status, readTelegramAnswer(answer.body));
}

/** No answer at all: the request failed before the browser could read one. */
export function explainTelegramFailure(): AnswerExplanation {
  return {
    outcome: "unreadable",
    title: "No answer from Telegram",
    detail:
      "The request did not get through: you may be offline, or a browser extension, firewall or network filter is blocking api.telegram.org. Nothing here was sent to webhooks.cc either. The curl command below makes the same request from a terminal.",
  };
}

/**
 * A setWebhook or deleteWebhook whose answer was lost: cut off after its
 * status (`cut`), or no answer at all (`none`). Either way Telegram may have
 * made the change, so the outcome is unknown.
 */
export function explainChangeUnread(
  action: "set" | "delete",
  lost: "cut" | "none" = "cut"
): AnswerExplanation {
  const done = action === "set" ? "set" : "deleted";
  return {
    outcome: "unreadable",
    title: lost === "cut" ? "Telegram's answer could not be read" : "No answer from Telegram",
    detail: `${
      lost === "cut"
        ? "The request reached Telegram, but its answer was cut off"
        : "The request may not have got through (you may be offline, or an extension, firewall or network filter is blocking api.telegram.org), or Telegram made the change and its answer was lost"
    }, so the webhook may already be ${done}. Check the webhook before you ${action} it again.`,
  };
}

/**
 * Telegram's answer for display, with the token replaced wherever it appears
 * (a webhook URL may carry it as a secret path, as Telegram's FAQ suggests)
 * unless the person chose to see it.
 */
export function displayTelegramBody(body: string, token: string, reveal: boolean): string {
  const formatted = formatAnswerBody(body);
  return hideToken(formatted, token, reveal);
}

/** Text that may hold the token (a webhook URL), with it hidden unless revealed. */
export function hideToken(text: string, token: string, reveal: boolean): string {
  const pattern = tokenPattern(token);
  return reveal || !pattern ? text : text.replace(pattern, "[bot token]");
}

/** The retry_after Telegram sent with a 429, in ms, or null. */
export function telegramRetryAfterMs(body: string): number | null {
  const envelope = readTelegramAnswer(body);
  return envelope?.retryAfter !== undefined ? envelope.retryAfter * 1000 : null;
}
