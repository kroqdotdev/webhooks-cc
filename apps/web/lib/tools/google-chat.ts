import { formatAnswerBody, type AnswerExplanation, type ProviderAnswer } from "./answer";
import { curlCommand, shellQuote } from "./curl";

/**
 * The Google Chat webhook tester's logic: reading an incoming webhook URL,
 * building the message (text, a card, a thread), and saying what Google's
 * answer means. Facts are from Google's developer documentation, read
 * 2026-12-08: the incoming webhook quickstart (URL shape, key and token,
 * threads, the 1 request a second per space), the spaces.messages.create
 * reference (messageReplyOption, the 32,000-byte message size, what a webhook
 * gets back), the Message and Cards v2 references, and "Usage limits"
 * (429 and exponential backoff).
 *
 * How the browser sends it. Google documents a POST with
 * `Content-Type: application/json; charset=UTF-8`, which a page may only
 * send to another site after a CORS preflight. chat.googleapis.com allows it
 * (checked 2026-12-08: the OPTIONS request answers 200, echoes the page's
 * origin in Access-Control-Allow-Origin and allows POST with content-type),
 * so the tool sends exactly the request Google documents and can read the
 * answer. Google does not expose Retry-After to pages (its
 * Access-Control-Expose-Headers lists no such header), so a hold after a 429
 * reads the delay from the body's RetryInfo when there is one.
 *
 * Google says error messages are not stable and code should check the error's
 * code, so the explanations key on the HTTP status and the error's `status`
 * and `reason`, and only quote Google's message as given. The shapes below
 * are the ones chat.googleapis.com answered on 2026-12-08 to requests with
 * made-up keys and tokens.
 */

/** The only origin requests go to, and the only Google origin the page's CSP allows. */
export const GOOGLE_CHAT_ORIGIN = "https://chat.googleapis.com";

export const GOOGLE_CHAT_URL_EXAMPLE =
  "https://chat.googleapis.com/v1/spaces/AAAA.../messages?key=...&token=...";

/** The most a message may weigh, text and cards included (spaces.messages.create). */
export const GOOGLE_CHAT_MESSAGE_MAX_BYTES = 32000;

/** How long to hold the send button after a quota error that names no delay. */
export const GOOGLE_CHAT_DEFAULT_HOLD_MS = 5000;

/** What the message does with a thread key when no thread has it yet. */
export type GoogleChatReplyOption =
  "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD" | "REPLY_MESSAGE_OR_FAIL";

const REPLY_OPTIONS: ReadonlySet<string> = new Set([
  "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD",
  "REPLY_MESSAGE_OR_FAIL",
]);

/** The thread choices as the page names them; "new" sends no key and no option. */
export const GOOGLE_CHAT_THREAD_CHOICES = [
  {
    value: "new",
    label: "New thread",
    detail: "Each message starts a thread of its own.",
  },
  {
    value: "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD",
    label: "Reply, or start the thread",
    detail: "Replies in the thread with this key, and starts it when there is none yet.",
  },
  {
    value: "REPLY_MESSAGE_OR_FAIL",
    label: "Reply only",
    detail: "Replies in the thread with this key. When there is none, nothing is posted.",
  },
] as const;

export type GoogleChatThreadChoice = (typeof GOOGLE_CHAT_THREAD_CHOICES)[number]["value"];

/** The thread a message asks for, from the page's choice and key. */
export function googleChatThread(
  choice: GoogleChatThreadChoice,
  key: string
): GoogleChatThread | null {
  return choice === "new" ? null : { key, replyOption: choice };
}

export interface GoogleChatWebhook {
  /** The space id, the part after /spaces/. */
  space: string;
  /** Shared between webhooks; not a secret on its own. */
  key: string;
  /** Unique to this webhook: the secret. */
  token: string;
  /** Query parameters the pasted URL carried that the tester sets itself or leaves out. */
  ignored: string[];
}

export type ParsedGoogleChatWebhook =
  ({ ok: true } & GoogleChatWebhook) | { ok: false; problem: string };

function problem(text: string): ParsedGoogleChatWebhook {
  return { ok: false, problem: text };
}

/** A host of another chat provider, and the tester for it. */
function otherProvider(host: string): string | null {
  if (/(^|\.)discord(app)?\.com$/.test(host)) {
    return "This is a Discord webhook URL. Use the Discord webhook tester for it.";
  }
  if (host === "hooks.slack.com") {
    return "This is a Slack webhook URL. Use the Slack webhook tester for it.";
  }
  if (
    /(^|\.)logic\.azure\.com$/.test(host) ||
    /(^|\.)powerplatform\.com$/.test(host) ||
    /(^|\.)webhook\.office\.com$/.test(host)
  ) {
    return "This is a Microsoft Teams webhook URL. Use the Microsoft Teams webhook tester for it.";
  }
  if (host === "api.telegram.org") {
    return "This is a Telegram Bot API address. Use the Telegram webhook checker for it.";
  }
  return null;
}

const COPY_LINK =
  "In Chat, open the space's menu next to its name, then Apps & integrations, and copy the webhook's link (More, Copy link).";

/** Reads a pasted Google Chat incoming webhook URL, or says what is wrong with it. */
export function parseGoogleChatWebhookUrl(input: string): ParsedGoogleChatWebhook {
  const text = input.trim();
  if (!text) return problem("Paste a Google Chat webhook URL.");

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return problem(
      `This is not a URL. A Google Chat webhook URL looks like ${GOOGLE_CHAT_URL_EXAMPLE}`
    );
  }
  if (url.protocol !== "https:") {
    return problem("A Google Chat webhook URL starts with https://.");
  }
  if (url.username || url.password || url.port) {
    return problem("A Google Chat webhook URL has no user name, password or port.");
  }

  const host = url.hostname.toLowerCase();
  const other = otherProvider(host);
  if (other) return problem(other);
  if (host === "chat.google.com" || host === "mail.google.com") {
    return problem(`This is a link to a space in Chat, not the space's webhook URL. ${COPY_LINK}`);
  }
  if (host !== "chat.googleapis.com") {
    return problem(
      `This URL is on ${host}. A Google Chat webhook URL is on chat.googleapis.com and looks like ${GOOGLE_CHAT_URL_EXAMPLE}`
    );
  }

  const path = url.pathname.replace(/\/+$/, "");
  const match = /^\/v1\/spaces\/([A-Za-z0-9_-]+)\/messages$/.exec(path);
  if (!match) {
    return problem(
      `This is a Google Chat API address, but not a webhook URL. One has the form /v1/spaces/{space}/messages?key=...&token=..., such as ${GOOGLE_CHAT_URL_EXAMPLE}`
    );
  }
  if (url.hash) {
    return problem("A Google Chat webhook URL has nothing after its token. Copy it again.");
  }

  const key = url.searchParams.get("key")?.trim() ?? "";
  const token = url.searchParams.get("token")?.trim() ?? "";
  if (!key) {
    return problem(`The URL has no key= part. Copy the whole link again: ${COPY_LINK}`);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(key)) {
    return problem("The key= part has characters an API key never has. Copy the link again.");
  }
  if (!token) {
    return problem(
      `The URL has no token= part, which is what makes it this webhook's. Copy the whole link again: ${COPY_LINK}`
    );
  }
  if (/\s/.test(token)) {
    return problem("The token= part has spaces in it. Copy the link again.");
  }

  const ignored = [...new Set([...url.searchParams.keys()])].filter(
    (name) => name !== "key" && name !== "token"
  );
  return { ok: true, space: match[1], key, token, ignored };
}

export interface GoogleChatThread {
  /** The thread key; empty for a message that starts a thread of its own. */
  key: string;
  /** Used only with a key. */
  replyOption: GoogleChatReplyOption;
}

/** Where the message is posted, with the thread option when there is a thread key. */
export function googleChatPostUrl(
  webhook: Pick<GoogleChatWebhook, "space" | "key" | "token">,
  thread: GoogleChatThread | null
): string {
  const params = new URLSearchParams({ key: webhook.key, token: webhook.token });
  if (thread && thread.key) params.set("messageReplyOption", thread.replyOption);
  return `${GOOGLE_CHAT_ORIGIN}/v1/spaces/${webhook.space}/messages?${params.toString()}`;
}

export interface GoogleChatCardInput {
  title: string;
  subtitle: string;
  /** An HTTPS image for the header; empty for none. */
  imageUrl: string;
  /** Card text, in the small HTML subset cards take. */
  body: string;
  buttonText: string;
  buttonUrl: string;
}

export interface GoogleChatMessageInput {
  text: string;
  /** Null when the message has no card. */
  card: GoogleChatCardInput | null;
  /** Null when the message starts a thread of its own. */
  thread: GoogleChatThread | null;
}

export type GoogleChatPayload = Record<string, unknown>;

export type BuiltGoogleChatPayload =
  { ok: true; payload: GoogleChatPayload } | { ok: false; problems: string[] };

/** The JSON body's size in bytes, as Google counts a message's size. */
export function googleChatPayloadBytes(payload: GoogleChatPayload): number {
  return new TextEncoder().encode(JSON.stringify(payload)).length;
}

function sizeProblem(payload: GoogleChatPayload): string | null {
  const bytes = googleChatPayloadBytes(payload);
  return bytes > GOOGLE_CHAT_MESSAGE_MAX_BYTES
    ? `The message is ${bytes.toLocaleString("en-US")} bytes; Google takes up to ${GOOGLE_CHAT_MESSAGE_MAX_BYTES.toLocaleString("en-US")}, cards included.`
    : null;
}

const THREAD_KEY_MAX = 4000;

function threadProblems(thread: GoogleChatThread | null): string[] {
  if (!thread) return [];
  if (!thread.key.trim()) return ["Write a thread key, or pick New thread."];
  const problems: string[] = [];
  if (Array.from(thread.key).length > THREAD_KEY_MAX) {
    problems.push(
      `The thread key is longer than the ${THREAD_KEY_MAX.toLocaleString("en-US")} characters Google takes.`
    );
  }
  if (!REPLY_OPTIONS.has(thread.replyOption)) {
    problems.push("Pick what happens when no thread has this key yet.");
  }
  return problems;
}

/** The card as cardsV2, or what stops it being sent. */
function buildCard(input: GoogleChatCardInput, problems: string[]): Record<string, unknown> {
  const title = input.title.trim();
  const subtitle = input.subtitle.trim();
  const imageUrl = input.imageUrl.trim();
  const body = input.body.trim();
  const buttonText = input.buttonText.trim();
  const buttonUrl = input.buttonUrl.trim();

  const card: Record<string, unknown> = {};
  const imageOk = /^https:\/\/\S+$/i.test(imageUrl);
  if (imageUrl && !imageOk) {
    problems.push("The header image should be a full URL starting with https://.");
  }
  if (title) {
    const header: Record<string, unknown> = { title };
    if (subtitle) header.subtitle = subtitle;
    if (imageUrl && imageOk) {
      header.imageUrl = imageUrl;
      header.imageType = "CIRCLE";
    }
    card.header = header;
  } else if (subtitle || imageUrl) {
    problems.push(
      "A card header needs a title: Google requires one when there is a subtitle or an image."
    );
  }

  const widgets: Record<string, unknown>[] = [];
  if (body) widgets.push({ textParagraph: { text: body } });
  if (buttonText || buttonUrl) {
    if (!buttonText) problems.push("The button needs a label.");
    if (!buttonUrl) problems.push("The button needs a link to open.");
    else if (!/^https?:\/\/\S+$/i.test(buttonUrl)) {
      problems.push("The button link should be a full URL starting with https://.");
    }
    if (buttonText && /^https?:\/\/\S+$/i.test(buttonUrl)) {
      widgets.push({
        buttonList: { buttons: [{ text: buttonText, onClick: { openLink: { url: buttonUrl } } }] },
      });
    }
  }
  // A section must hold at least one widget, so a card of only a header has none.
  if (widgets.length > 0) card.sections = [{ widgets }];

  if (!title && !body && !buttonText && !buttonUrl) {
    problems.push("The card needs a title, text or a button.");
  }
  return { cardId: "test-card", card };
}

/** The message for the form: text, an optional card, an optional thread. */
export function buildGoogleChatPayload(input: GoogleChatMessageInput): BuiltGoogleChatPayload {
  const problems: string[] = [];
  const payload: GoogleChatPayload = {};

  if (input.text.trim()) payload.text = input.text;
  if (input.card) payload.cardsV2 = [buildCard(input.card, problems)];
  if (!input.text.trim() && !input.card) {
    problems.push("Write a message or add a card. Google refuses an empty message.");
  }

  problems.push(...threadProblems(input.thread));
  if (input.thread && input.thread.key) payload.thread = { threadKey: input.thread.key };

  if (problems.length === 0) {
    const tooBig = sizeProblem(payload);
    if (tooBig) problems.push(tooBig);
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, payload };
}

/** A message the person wrote as JSON, sent as written once it is one Google could post. */
export function buildGoogleChatJsonPayload(
  json: string,
  thread: GoogleChatThread | null
): BuiltGoogleChatPayload {
  if (!json.trim()) return { ok: false, problems: ["Paste the JSON to send."] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "it could not be read";
    return { ok: false, problems: [`This is not valid JSON: ${reason}`] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, problems: ['The JSON should be an object, such as {"text": "Hello"}.'] };
  }
  const payload = { ...(parsed as GoogleChatPayload) };
  const problems: string[] = [];

  const present = (value: unknown) =>
    value != null && value !== "" && !(Array.isArray(value) && value.length === 0);
  if (!["text", "cardsV2", "cards"].some((key) => present(payload[key]))) {
    problems.push('The JSON needs "text" or "cardsV2": Google refuses an empty message.');
  }

  problems.push(...threadProblems(thread));
  if (thread && thread.key) {
    if ("thread" in payload) {
      problems.push(
        'The JSON has its own "thread" and a thread key is set below. Remove "thread" from the JSON and keep the key: Google replies in a thread only when the URL carries a reply option, which the key below adds.'
      );
    } else {
      payload.thread = { threadKey: thread.key };
    }
  }

  if (problems.length === 0) {
    const tooBig = sizeProblem(payload);
    if (tooBig) problems.push(tooBig);
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, payload };
}

/** The token in a URL as the page shows it while it is hidden. */
const HIDDEN_TOKEN = "HIDDEN";

/**
 * The same request as a curl command. The token is the webhook's secret, so
 * it is shown only when `reveal` is set; the copied command then works as is.
 */
export function googleChatCurl(
  webhook: Pick<GoogleChatWebhook, "space" | "key" | "token">,
  payload: GoogleChatPayload,
  thread: GoogleChatThread | null,
  reveal: boolean
): string {
  const url = googleChatPostUrl(reveal ? webhook : { ...webhook, token: HIDDEN_TOKEN }, thread);
  return curlCommand([
    "-H 'Content-Type: application/json; charset=UTF-8'",
    `-d ${shellQuote(JSON.stringify(payload))}`,
    shellQuote(url),
  ]);
}

interface GoogleErrorDetail {
  "@type"?: unknown;
  reason?: unknown;
  retryDelay?: unknown;
  fieldViolations?: unknown;
}

interface GoogleError {
  code: number | null;
  status: string;
  message: string;
  details: GoogleErrorDetail[];
}

function parseJson(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Google's `{"error": {...}}` body, or null when the answer is not one. */
export function readGoogleError(body: string): GoogleError | null {
  const error = parseJson(body)?.error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return null;
  const record = error as Record<string, unknown>;
  return {
    code: typeof record.code === "number" ? record.code : null,
    status: typeof record.status === "string" ? record.status : "",
    message: typeof record.message === "string" ? record.message : "",
    details: Array.isArray(record.details)
      ? record.details.filter(
          (item): item is GoogleErrorDetail => !!item && typeof item === "object"
        )
      : [],
  };
}

function reasons(error: GoogleError): string[] {
  return error.details
    .map((detail) => detail.reason)
    .filter((reason): reason is string => typeof reason === "string");
}

/** "message.text: Invalid value ..." lines from a BadRequest's field violations. */
export function googleFieldViolations(error: GoogleError): string[] {
  const lines: string[] = [];
  for (const detail of error.details) {
    if (!Array.isArray(detail.fieldViolations)) continue;
    for (const violation of detail.fieldViolations) {
      const description = (violation as { description?: unknown } | null)?.description;
      if (typeof description === "string" && description) lines.push(description);
    }
  }
  return lines;
}

/** "2s" or "1.5s" (a protobuf Duration in JSON) in ms; null for anything else. */
function durationMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
  return match ? Math.ceil(Number(match[1]) * 1000) : null;
}

/** Whether an answer is Google saying "too many requests". */
export function isGoogleChatQuotaAnswer(answer: ProviderAnswer): boolean {
  if (answer.status === 429) return true;
  return readGoogleError(answer.body)?.status === "RESOURCE_EXHAUSTED";
}

/**
 * How long to hold the send button after an answer, in ms, or null when the
 * answer asks for no wait. A quota answer holds for the delay it names
 * (RetryInfo in the body, or a Retry-After header the page could read), else
 * for a few seconds, the start of the exponential backoff Google asks for.
 */
export function googleChatHoldMs(answer: ProviderAnswer, retryAfter: string | null): number | null {
  if (!isGoogleChatQuotaAnswer(answer)) return null;
  const error = readGoogleError(answer.body);
  for (const detail of error?.details ?? []) {
    const ms = durationMs(detail.retryDelay);
    if (ms !== null) return Math.max(ms, 1000);
  }
  if (retryAfter && /^\d+$/.test(retryAfter.trim())) {
    return Math.max(Number(retryAfter.trim()) * 1000, 1000);
  }
  return GOOGLE_CHAT_DEFAULT_HOLD_MS;
}

const COPY_AGAIN =
  "Copy the webhook's link again from the space (Apps & integrations, then the webhook's More menu, Copy link).";

function quoted(message: string): string {
  return message ? ` Google said: "${message}"` : "";
}

/** What Google's answer to a send means. `thread` is what the message asked for. */
export function explainGoogleChatAnswer(
  answer: ProviderAnswer,
  thread: GoogleChatThread | null
): AnswerExplanation {
  const { status } = answer;

  if (status >= 200 && status < 300) {
    const message = parseJson(answer.body) ?? {};
    const name = typeof message.name === "string" ? message.name : "";
    const threadName =
      message.thread && typeof message.thread === "object"
        ? (message.thread as { name?: unknown }).name
        : undefined;
    const space = /^(spaces\/[^/]+)\//.exec(name)?.[1] ?? "";
    const parts = [
      name ? `Google created message ${name}` : "Google created the message",
      space ? ` in ${space}` : "",
      typeof threadName === "string" ? `, in thread ${threadName}` : "",
      ".",
    ];
    const replied = thread?.key
      ? " Send again with the same thread key to reply in that thread."
      : "";
    return {
      outcome: "ok",
      title: "Message posted",
      detail: `${parts.join("")}${replied} Check the space to see how it looks.`,
    };
  }

  const error = readGoogleError(answer.body);
  const googleMessage = error?.message ?? "";

  if (isGoogleChatQuotaAnswer(answer)) {
    return {
      outcome: "failed",
      title: `Too many requests (${status})`,
      detail:
        "A space takes 1 message a second from webhooks, shared among every webhook in the space, and Chat may refuse more than that. Wait a few seconds and send again; in code, retry with exponential backoff. Nothing was posted.",
    };
  }

  if (status === 400) {
    const why = reasons(error ?? { code: null, status: "", message: "", details: [] });
    if (why.includes("API_KEY_INVALID") || /api key not valid/i.test(googleMessage)) {
      return {
        outcome: "failed",
        title: "Invalid key (400)",
        detail: `Google does not know the key= part of the URL: it was mistyped or cut short. ${COPY_AGAIN}`,
      };
    }
    if (/^message cannot be empty/i.test(googleMessage)) {
      return {
        outcome: "failed",
        title: "Empty message (400)",
        detail: "Google refuses a message with no text and no card. Write a message or add a card.",
      };
    }
    const fields = googleFieldViolations(
      error ?? { code: null, status: "", message: "", details: [] }
    );
    if (
      /message_reply_option/i.test(googleMessage) ||
      fields.some((line) => /message_reply_option/.test(line))
    ) {
      return {
        outcome: "failed",
        title: "Unknown thread option (400)",
        detail:
          "Google did not recognise the messageReplyOption on the URL. It takes REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD or REPLY_MESSAGE_OR_FAIL.",
      };
    }
    const reason = fields.length > 0 ? fields.join(" ") : googleMessage;
    return {
      outcome: "failed",
      title: /invalid json payload/i.test(googleMessage)
        ? "Invalid JSON (400)"
        : "Bad request (400)",
      detail: `Google could not take the message as written: a field name is misspelled, a value has the wrong type, or a card is missing something it needs. Correct it before sending again.${reason ? ` Google said: "${reason}"` : ""}`,
    };
  }

  if (status === 401) {
    return {
      outcome: "failed",
      title: "Not authorised (401)",
      detail: `Google did not accept the URL's credentials. ${COPY_AGAIN}${quoted(googleMessage)}`,
    };
  }

  if (status === 403) {
    if (/without a valid token/i.test(googleMessage)) {
      return {
        outcome: "failed",
        title: "Missing token (403)",
        detail: `Google got no token for this webhook. ${COPY_AGAIN}`,
      };
    }
    return {
      outcome: "failed",
      title: "Permission denied (403)",
      detail: `Google gives this one answer for a wrong token and for a wrong space id, and its words also cover a webhook that no longer exists, such as one deleted from the space, so it cannot tell you which. Check that the webhook is still listed under the space's Apps & integrations, then copy its link again. Your organization must also allow webhooks, which is an admin setting.${quoted(googleMessage)}`,
    };
  }

  if (status === 404) {
    if (thread?.key && thread.replyOption === "REPLY_MESSAGE_OR_FAIL") {
      return {
        outcome: "failed",
        title: "No thread to reply to (404)",
        detail:
          'You asked to reply only to an existing thread, and Google could not reply to one with this key, so nothing was posted. Send once with "Reply, or start the thread" to create it, or check the key.',
      };
    }
    return {
      outcome: "failed",
      title: "Not found (404)",
      detail: `Google found nothing at this address: the space id in the URL may be wrong. ${COPY_AGAIN}${quoted(googleMessage)}`,
    };
  }

  if (status >= 500) {
    return {
      outcome: "failed",
      title: `Google had a problem (${status})`,
      detail:
        "The error is on Google's side. Wait a moment and send again; in code, retry with exponential backoff.",
    };
  }

  return {
    outcome: "failed",
    title: `Google answered ${status}`,
    detail: googleMessage
      ? `Google did not post the message.${quoted(googleMessage)}`
      : "Google did not post the message.",
  };
}

/** No answer at all: the request failed before the browser could read one. */
export function explainGoogleChatFailure(): AnswerExplanation {
  return {
    outcome: "unreadable",
    title: "No answer from Google",
    detail:
      "The request did not get through, or its answer could not be read: you may be offline, or a browser extension, firewall or network filter is blocking chat.googleapis.com. Nothing here was sent to webhooks.cc. Check the space in case the message arrived, and run the curl command below to see Google's answer in a terminal.",
  };
}

/** Google's answer for display: JSON pretty-printed, anything else as it came. */
export function displayGoogleChatBody(body: string): string {
  return formatAnswerBody(body);
}

/**
 * A working card message: the JSON tab's starting point and the page's card
 * example. Fields and widgets are from the Cards v2 reference.
 */
export const GOOGLE_CHAT_CARD_EXAMPLE = JSON.stringify(
  {
    text: "Deploy finished",
    cardsV2: [
      {
        cardId: "deploy",
        card: {
          header: { title: "main is live", subtitle: "Build 412" },
          sections: [
            {
              header: "Checks",
              widgets: [
                { decoratedText: { topLabel: "Tests", text: "<b>412 passed</b>" } },
                { decoratedText: { topLabel: "Duration", text: "2 min 31 s" } },
                {
                  buttonList: {
                    buttons: [
                      {
                        text: "Open build",
                        onClick: { openLink: { url: "https://example.com/builds/412" } },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      },
    ],
  },
  null,
  2
);
