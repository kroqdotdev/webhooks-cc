/**
 * Redaction shared by the server and browser StatOSS clients, applied to
 * every line and event sent. Email addresses become `[email]`, and URLs lose
 * their query string and fragment: a query error, a console breadcrumb, an
 * error message or a Referer can quote either, and a query can carry a guest
 * endpoint's slug or a token. A share link's path is its capability, so
 * /s/{token} keeps only the route. The free tools (lib/tools) call Discord and
 * Slack webhook URLs and the Telegram Bot API from the browser, and those are credentials in a path
 * too, so a breadcrumb or an error message that quotes one keeps only the
 * host and route. No Node imports, so the browser bundle can use it.
 */

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
// An absolute URL or a path, then `?` or `#` and what follows up to a space,
// a quote, a bracket or a backslash (so a JSON escape or a stack frame's
// closing parenthesis survives).
const URL_QUERY = /((?:https?:\/\/|\/)[^\s"'<>?#\\]*)[?#][^\s"'<>\\)]*/g;
const SHARE_TOKEN_IN_URL = /\/s\/[A-Za-z0-9_-]{22,64}/g;
export const REDACTED_SHARE_PATH = "/s/[token]";
// Discord: /api/webhooks/{id}/{token}, with or without an API version.
const DISCORD_WEBHOOK_PATH = /\/api(?:\/v\d+)?\/webhooks\/\d+(?:\/[A-Za-z0-9_-]+)*/g;
export const REDACTED_DISCORD_WEBHOOK_PATH = "/api/webhooks/[webhook]";
// Slack: incoming webhooks under /services, workflow webhooks under /triggers and /workflows.
const SLACK_WEBHOOK_URL =
  /(hooks\.slack(?:-gov)?\.com\/(?:services|triggers|workflows))\/[A-Za-z0-9_/-]+/g;
export const REDACTED_SLACK_WEBHOOK = "[webhook]";
// Telegram: the bot token rides in the path of every Bot API call, /bot{id}:{secret}/{method}.
const TELEGRAM_BOT_TOKEN = /\/bot\d{5,}:[A-Za-z0-9_-]{20,}/g;
export const REDACTED_TELEGRAM_BOT = "/bot[token]";
// Zapier: catch hooks at /hooks/catch/{user id}/{hook ids}, on hooks.zapier.com or zapier.com.
const ZAPIER_CATCH_HOOK = /(\/hooks\/catch)\/\d+\/[A-Za-z0-9,]+(?:\/silent)?/g;

export function redactEmails(text: string): string {
  return text.replace(EMAIL, "[email]");
}

export function redactSharePaths(text: string): string {
  return text.replace(SHARE_TOKEN_IN_URL, REDACTED_SHARE_PATH);
}

/**
 * Discord, Slack and Zapier webhook URLs and Telegram bot tokens with the
 * parts that grant access removed. Google Chat's key and token and a Teams
 * workflow's signature ride in the query, which both redactions drop.
 */
export function redactWebhookUrls(text: string): string {
  return text
    .replace(DISCORD_WEBHOOK_PATH, REDACTED_DISCORD_WEBHOOK_PATH)
    .replace(SLACK_WEBHOOK_URL, `$1/${REDACTED_SLACK_WEBHOOK}`)
    .replace(TELEGRAM_BOT_TOKEN, REDACTED_TELEGRAM_BOT)
    .replace(ZAPIER_CATCH_HOOK, `$1/${REDACTED_SLACK_WEBHOOK}`);
}

export function redactText(text: string): string {
  return redactWebhookUrls(redactSharePaths(redactEmails(text).replace(URL_QUERY, "$1")));
}

const UNREADABLE = "[unreadable]";

/**
 * A copy of the value with every string and key in it redacted. Each string
 * by itself, never the JSON text: there a line break is `\\n`, and an address
 * after one would take the `n` along and leave text that is not JSON.
 * `marked` replaces an object met before, for a value with a cycle.
 */
function redactValue(value: unknown, marked: boolean): unknown {
  const seen = new WeakSet<object>();
  const text = JSON.stringify(value, (_key, inner: unknown) => {
    if (typeof inner === "string") return redactText(inner);
    if (typeof inner === "bigint") return inner.toString();
    if (typeof inner !== "object" || inner === null) return inner;
    if (marked) {
      if (seen.has(inner)) return "[repeated]";
      seen.add(inner);
    }
    if (Array.isArray(inner)) return inner;
    const entries = Object.entries(inner).map(([key, held]) => [redactText(key), held] as const);
    // As it is unless a key changed, so that JSON.stringify notices a cycle.
    return entries.every(([key]) => key in inner) ? inner : Object.fromEntries(entries);
  });
  return text === undefined ? undefined : JSON.parse(text);
}

function redactOrMark(read: () => unknown): unknown {
  for (const marked of [false, true]) {
    try {
      return redactValue(read(), marked);
    } catch {
      // A cycle: once more, marking repeats. Otherwise it cannot be read.
    }
  }
  return UNREADABLE;
}

/**
 * The event with every email address, URL query and share token in it
 * removed. A property that cannot be read becomes "[unreadable]"; nothing is
 * ever returned as it was.
 */
export function redactEvent<T>(event: T): T {
  const whole = redactOrMark(() => event);
  if (whole !== UNREADABLE || typeof event !== "object" || event === null) return whole as T;
  return Object.fromEntries(
    Object.keys(event).map((key) => [
      redactText(key),
      redactOrMark(() => (event as Record<string, unknown>)[key]),
    ])
  ) as T;
}
