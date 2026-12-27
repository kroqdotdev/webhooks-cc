import { parsePastedObject, type AnswerExplanation, type ProviderAnswer } from "./answer";
import { curlCommand, shellQuote } from "./curl";

/**
 * The Microsoft Teams webhook tester's logic: reading a Workflows webhook
 * URL, building the message, and saying what the answer means. Facts are from
 * Microsoft's documentation, read 2026-12-08:
 *
 * - "Create an Incoming Webhook" (Teams platform): Office 365 Connectors in
 *   Teams, connector-based incoming webhooks included, were retired in May
 *   2026; webhooks are made with the Workflows app; message size limit 28 KB;
 *   the card envelope (`type: "message"`, `attachments` with
 *   `application/vnd.microsoft.card.adaptive`).
 * - "Microsoft Teams" connector reference: the "When a Teams webhook request
 *   is received" trigger and its body schema (`contentUrl` always null), its
 *   authentication options, the Flow bot's throttling (25 non-GET calls per
 *   300 seconds per connection) and the trigger's (4,500 invoke calls per 5
 *   minutes on the Low plan).
 * - "Troubleshoot common problems with Power Automate triggers": trigger URLs
 *   with logic.azure.com in them moved to new URLs; for flows on the Logic
 *   Apps environment architecture the old ones stopped working on November
 *   30, 2025. Since June 2, 2026 new URLs may carry a scale unit
 *   (`/direct/cu/20/workflows/...`); the old form keeps working.
 * - "Receive and respond to inbound HTTPS calls" (Azure Logic Apps, which
 *   Power Automate runs on): a workflow without a Response action answers
 *   202 ACCEPTED at once, before it runs; a body that fails schema validation
 *   gets 400.
 *
 * How the browser sends it: as the JSON request Microsoft documents. Both
 * hosts grant the CORS preflight (checked 2026-12-08 with curl: an OPTIONS
 * request to a prod-NN.<region>.logic.azure.com trigger path and to an
 * <env>.environment.api.powerplatform.com one both answered
 * `Access-Control-Allow-Origin: *`, allowing POST with `content-type`), and
 * their answers carry `Access-Control-Allow-Origin: *`, so the page reads the
 * status and the body. If the browser cannot read an answer after all, the
 * tool says so instead of guessing.
 */

export const TEAMS_URL_EXAMPLE =
  "https://….environment.api.powerplatform.com/powerautomate/automations/direct/workflows/…/triggers/manual/paths/invoke?api-version=1&…&sig=…";

/** Teams' message size limit for a webhook: "28 KB". */
export const TEAMS_MESSAGE_MAX_BYTES = 28 * 1024;

/** The highest Adaptive Card version the Teams documentation lists support for. */
export const TEAMS_CARD_VERSION_MAX = "1.6";

/** The version of the card the simple mode builds, as in Microsoft's webhook example. */
export const TEAMS_CARD_VERSION = "1.2";

export const ADAPTIVE_CARD_TYPE = "application/vnd.microsoft.card.adaptive";
const CARD_SCHEMA = "http://adaptivecards.io/schemas/adaptive-card.json";

/** How long to hold the send button after a 429 whose Retry-After the page cannot read. */
export const TEAMS_DEFAULT_HOLD_MS = 30_000;

export type ParsedTeamsWebhook =
  | {
      ok: true;
      url: string;
      /** Things to know before sending; the URL is still sent. */
      warnings: string[];
    }
  | {
      ok: false;
      problem: string;
      /** An Office 365 Connector URL: retired, so nothing is sent. */
      retired?: boolean;
    };

function problem(text: string, retired = false): ParsedTeamsWebhook {
  return retired ? { ok: false, problem: text, retired } : { ok: false, problem: text };
}

const POWERPLATFORM_HOST = /^([a-z0-9-]+\.)+environment\.api\.powerplatform\.com$/;
const LOGIC_HOST = /^([a-z0-9-]+\.)+logic\.azure\.com$/;
const TRIGGER_PATH = /\/workflows\/[A-Za-z0-9-]+\/triggers\/[^/]+\/paths\/invoke(\/|$)/;

const RETIRED_MESSAGE =
  'This is an Office 365 Connector incoming webhook URL. Microsoft retired connector-based incoming webhooks in Teams in May 2026, so it no longer posts to the channel and this tester does not send to it. Create a webhook with the Workflows app instead (the "Send webhook alerts to a channel" template) and paste the URL it gives you.';

const LOGIC_WARNING =
  "Power Automate moved HTTP and Teams webhook trigger URLs off logic.azure.com: for flows on the Logic Apps environment architecture, the old URLs stopped working on November 30, 2025. If this URL is from a Teams workflow and gets no answer or a 401, copy the current URL from the flow's trigger. (Azure Logic Apps workflows of your own keep logic.azure.com.)";

const NO_SIG_WARNING =
  "This URL has no sig= parameter, the signature that lets anyone call the workflow. Either it was cut off when copied (sig= comes last), or the workflow only accepts callers who send a Microsoft sign-in token, which this tester does not send: expect a 401.";

/** Reads a pasted Teams Workflows webhook URL, or says what is wrong with it. */
export function parseTeamsWebhookUrl(input: string): ParsedTeamsWebhook {
  const text = input.trim();
  if (!text) return problem("Paste a Teams Workflows webhook URL.");

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return problem(
      "This is not a URL. A Workflows webhook URL starts with https:// and ends with a long query that includes sig=."
    );
  }
  if (url.protocol !== "https:") {
    return problem("A Workflows webhook URL starts with https://.");
  }
  // https://host:443/ reads as no port, which is how Power Automate often shows these URLs.
  if (url.username || url.password || url.port) {
    return problem("A Workflows webhook URL has no user name, password or port other than 443.");
  }

  const host = url.hostname.toLowerCase();
  if (
    host === "webhook.office.com" ||
    host.endsWith(".webhook.office.com") ||
    ((host === "outlook.office.com" || host === "outlook.office365.com") &&
      url.pathname.startsWith("/webhook"))
  ) {
    return problem(RETIRED_MESSAGE, true);
  }
  if (/(^|\.)discord(app)?\.com$/.test(host)) {
    return problem("This is a Discord webhook URL. Use the Discord webhook tester for it.");
  }
  if (host === "hooks.slack.com") {
    return problem("This is a Slack webhook URL. Use the Slack webhook tester for it.");
  }
  if (host === "chat.googleapis.com") {
    return problem("This is a Google Chat webhook URL. Use the Google Chat webhook tester for it.");
  }
  if (
    host.endsWith(".powerplatform.us") ||
    host.endsWith(".logic.azure.us") ||
    host.endsWith(".appsplatform.us") ||
    host.endsWith(".powerplatform.cn")
  ) {
    return problem(
      "This workflow is in a government or national cloud, which this tester does not send to. Use the curl command from the page with your own URL instead."
    );
  }

  const onLogic = LOGIC_HOST.test(host);
  if (!onLogic && !POWERPLATFORM_HOST.test(host)) {
    return problem(
      `This URL is on ${host}. A Teams Workflows webhook URL is on a host ending in environment.api.powerplatform.com (older ones in logic.azure.com).`
    );
  }

  if (!TRIGGER_PATH.test(url.pathname)) {
    return problem(
      'This is a Power Automate address, but not a workflow trigger\'s URL. Copy the URL from the workflow (the Workflows app, or the trigger card "When a Teams webhook request is received"); its path ends in /triggers/manual/paths/invoke.'
    );
  }
  if (!url.searchParams.get("api-version")) {
    return problem(
      "The URL has lost its query (it needs api-version=, and sig= to be callable by anyone). Copy the whole URL again."
    );
  }

  const warnings: string[] = [];
  if (!url.searchParams.get("sig")) warnings.push(NO_SIG_WARNING);
  if (onLogic) warnings.push(LOGIC_WARNING);

  url.hash = "";
  return { ok: true, url: url.href, warnings };
}

/**
 * The URL with its signature hidden, for showing on screen: every query
 * parameter whose name reads as `sig` once decoded (sig=, %73ig=, a repeat),
 * the rest left as written.
 */
export function maskTeamsUrl(url: string): string {
  const query = url.indexOf("?");
  if (query === -1) return url;
  const hash = url.indexOf("#", query);
  const end = hash === -1 ? url.length : hash;
  const masked = url
    .slice(query + 1, end)
    .split("&")
    .map((pair) => {
      const equals = pair.indexOf("=");
      const name = equals === -1 ? pair : pair.slice(0, equals);
      let decoded: string;
      try {
        decoded = decodeURIComponent(name.replace(/\+/g, " "));
      } catch {
        decoded = name;
      }
      return decoded.toLowerCase() === "sig" ? `${name}=[hidden]` : pair;
    })
    .join("&");
  return `${url.slice(0, query + 1)}${masked}${url.slice(end)}`;
}

export type TeamsPayload = Record<string, unknown>;

export type BuiltTeamsPayload =
  { ok: true; payload: TeamsPayload; warnings: string[] } | { ok: false; problem: string };

/** An Adaptive Card in the envelope the Workflows templates read. */
export function wrapAdaptiveCard(card: Record<string, unknown>): TeamsPayload {
  return {
    type: "message",
    attachments: [{ contentType: ADAPTIVE_CARD_TYPE, contentUrl: null, content: card }],
  };
}

/** A minimal Adaptive Card with a bold title and text, in the envelope. */
export function buildTeamsCardPayload(input: { title: string; text: string }): BuiltTeamsPayload {
  const title = input.title.trim();
  const text = input.text.trim();
  if (!title && !text) return { ok: false, problem: "Write a title or a message to send." };

  const body: Record<string, unknown>[] = [];
  if (title) {
    body.push({ type: "TextBlock", text: title, weight: "Bolder", size: "Medium", wrap: true });
  }
  if (text) body.push({ type: "TextBlock", text, wrap: true });

  const payload = wrapAdaptiveCard({
    $schema: CARD_SCHEMA,
    type: "AdaptiveCard",
    version: TEAMS_CARD_VERSION,
    body,
  });
  return { ok: true, payload, warnings: sizeWarnings(payload) };
}

/** The size of the body as sent, in bytes of UTF-8. */
export function payloadBytes(payload: TeamsPayload): number {
  return new TextEncoder().encode(JSON.stringify(payload)).length;
}

function sizeWarnings(payload: TeamsPayload): string[] {
  const bytes = payloadBytes(payload);
  if (bytes <= TEAMS_MESSAGE_MAX_BYTES) return [];
  return [
    `The body is ${Math.ceil(bytes / 1024)} KB. Teams' limit for a webhook message is 28 KB, and a larger one fails in the workflow ("Request Entity too large") even though the URL answers 202.`,
  ];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** "1.10" > "1.6": versions compare part by part. */
function versionAbove(version: string, max: string): boolean {
  const a = version.split(".").map((part) => Number.parseInt(part, 10));
  const b = max.split(".").map((part) => Number.parseInt(part, 10));
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = Number.isFinite(a[i]) ? a[i] : 0;
    const y = Number.isFinite(b[i]) ? b[i] : 0;
    if (x !== y) return x > y;
  }
  return false;
}

/** Whether a card (or anything inside it) uses an action of this type. */
function usesAction(value: unknown, type: string, depth = 0): boolean {
  if (depth > 40) return false;
  if (Array.isArray(value)) return value.some((item) => usesAction(item, type, depth + 1));
  if (!isObject(value)) return false;
  if (value.type === type) return true;
  return Object.values(value).some((item) => usesAction(item, type, depth + 1));
}

function cardWarnings(card: unknown, index: number, count: number): string[] {
  const which = count > 1 ? `Card ${index + 1}` : "The card";
  if (!isObject(card)) {
    return [`${which} has no "content" object: put the Adaptive Card itself in "content".`];
  }
  const warnings: string[] = [];
  if (card.type !== "AdaptiveCard") {
    warnings.push(`${which}'s "content" should have "type": "AdaptiveCard".`);
  }
  if (typeof card.version !== "string") {
    warnings.push(`${which} has no "version". Give it one, such as "${TEAMS_CARD_VERSION}".`);
  } else if (versionAbove(card.version, TEAMS_CARD_VERSION_MAX)) {
    warnings.push(
      `${which} is version ${card.version}. Teams documents support for Adaptive Cards up to ${TEAMS_CARD_VERSION_MAX}; a later version may not render.`
    );
  }
  if (usesAction(card, "Action.Submit")) {
    warnings.push(
      `${which} uses Action.Submit, which cards posted through a webhook do not support. Use Action.OpenUrl, Action.ShowCard or Action.ToggleVisibility.`
    );
  }
  return warnings;
}

/** The message from JSON the person wrote: checked, warned about, and sent as written. */
export function buildTeamsJsonPayload(json: string): BuiltTeamsPayload {
  const parsed = parsePastedObject(json, '{"type": "message", "attachments": [...]}');
  if (!parsed.ok) return parsed;

  const payload = parsed.object;
  const warnings: string[] = [];

  if (payload.type === "AdaptiveCard") {
    warnings.push(
      'This is a bare Adaptive Card. The Workflows templates read cards from a message\'s "attachments", so without the envelope there is nothing for them to post, and the URL may still answer 202. Wrap it to send it in the envelope.'
    );
    warnings.push(...cardWarnings(payload, 0, 1));
  } else if (payload["@type"] === "MessageCard") {
    warnings.push(
      "This is a MessageCard, the older connector format. Workflows render it, but its HttpPOST buttons do not work. Adaptive Cards are the format to move to."
    );
  } else if (!Array.isArray(payload.attachments)) {
    warnings.push(
      'The envelope is missing: no "attachments" array. The "Send webhook alerts" templates post the cards in "attachments", so a body without them leaves the workflow nothing to post, and the URL may still answer 202.'
    );
  } else {
    if (payload.type !== "message") {
      warnings.push('The envelope should have "type": "message".');
    }
    const attachments = payload.attachments as unknown[];
    if (attachments.length === 0) {
      warnings.push('"attachments" is empty, so there is no card to post.');
    }
    attachments.forEach((attachment, index) => {
      const which = attachments.length > 1 ? `Attachment ${index + 1}` : "The attachment";
      if (!isObject(attachment)) {
        warnings.push(`${which} is not an object.`);
        return;
      }
      if (attachment.contentType !== ADAPTIVE_CARD_TYPE) {
        warnings.push(`${which} should have "contentType": "${ADAPTIVE_CARD_TYPE}".`);
        return;
      }
      warnings.push(...cardWarnings(attachment.content, index, attachments.length));
    });
  }

  warnings.push(...sizeWarnings(payload));
  return { ok: true, payload, warnings };
}

/** The request as Microsoft documents it, as a curl command. */
export function teamsCurl(url: string, payload: TeamsPayload): string {
  return curlCommand([
    "-H 'Content-Type: application/json'",
    `-d ${shellQuote(JSON.stringify(payload))}`,
    shellQuote(url),
  ]);
}

/** The error a workflow answers with: `{"error": {"code": ..., "message": ...}}`. */
export function readTeamsError(body: string): { code: string; message: string } | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isObject(parsed) || !isObject(parsed.error)) return null;
    const { code, message } = parsed.error;
    if (typeof code !== "string") return null;
    return { code, message: typeof message === "string" ? message : "" };
  } catch {
    return null;
  }
}

/** A Retry-After header in ms: seconds or an HTTP date; null when absent or unreadable. */
export function retryAfterMs(header: string | null, now = Date.now()): number | null {
  if (!header) return null;
  const value = header.trim();
  if (/^\d+(\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

const RUN_HISTORY =
  "open the workflow's run history (in Teams: the Workflows app, the workflow, its runs; or Power Automate, My flows) and read the step that failed";

/**
 * A refusal is most often the platform's, before the workflow ran, but a
 * workflow's own Response action can set any status and body (an error code
 * included) after steps that posted, so no answer proves nothing was posted.
 */
const MAY_HAVE_RUN =
  "If the workflow answers for itself (a Response action), steps before it may have run, so look in the channel too.";

/** What the workflow's answer to a send means. */
export function explainTeamsAnswer(answer: ProviderAnswer): AnswerExplanation {
  const { status } = answer;
  const error = readTeamsError(answer.body);
  const code = error?.code ?? null;

  if (status === 202) {
    return {
      outcome: "ok",
      title: "Accepted (202): the workflow started",
      detail: `The workflow answers 202 as soon as it receives a request, before it runs, so this means the request was accepted, not that a message was posted. Look in the channel or chat. If nothing appears within a minute, ${RUN_HISTORY}.`,
    };
  }
  if (status >= 200 && status < 300) {
    return {
      outcome: "ok",
      title: `Accepted (${status})`,
      detail: `The workflow answered for itself (it has a Response action), so it ran at least that far. Look in the channel or chat; if nothing appears, ${RUN_HISTORY}.`,
    };
  }

  if (status === 400) {
    return {
      outcome: "failed",
      title: code ? `${code} (400)` : "Bad request (400)",
      detail: `The workflow answered 400. Most often its trigger refused the body before running, because a trigger that validates its schema answers 400 to a body that does not match: check the envelope, "type": "message", and "attachments" with "contentType": "application/vnd.microsoft.card.adaptive" and the card in "content". A workflow with its own Response action can also answer 400 after earlier steps ran, so look in the channel too, and ${RUN_HISTORY} if a message appeared.`,
    };
  }

  if (status === 401 || status === 403) {
    if (code === "WorkflowNotFound") {
      return {
        outcome: "failed",
        title: `Workflow not found (${status})`,
        detail: `No workflow has the id in this URL: it was deleted, the URL is mistyped, or it is an old logic.azure.com URL whose flow moved to a powerplatform.com one. Copy the URL again from the workflow. ${MAY_HAVE_RUN}`,
      };
    }
    return {
      outcome: "failed",
      title: code
        ? `${code} (${status})`
        : status === 401
          ? "Unauthorized (401)"
          : "Forbidden (403)",
      detail: `The workflow refused the caller. Either the signature in the URL (sig=) is wrong or missing, so copy the whole URL again, or the trigger only accepts people in your organisation, who must send a Microsoft sign-in token: the template you picked decides who may call it. ${MAY_HAVE_RUN}`,
    };
  }

  if (status === 404) {
    return {
      outcome: "failed",
      title: code ? `${code} (404)` : "Not found (404)",
      detail: `Most often there is no workflow trigger at this address. Copy the URL again from the workflow; if the workflow was deleted, create a new one. ${MAY_HAVE_RUN}`,
    };
  }

  if (status === 413) {
    return {
      outcome: "failed",
      title: "Too large (413)",
      detail: `The body is too large. Teams' limit for a webhook message is 28 KB; trim the card. ${MAY_HAVE_RUN}`,
    };
  }

  if (status === 429) {
    return {
      outcome: "failed",
      title: "Throttled (429)",
      detail: `Power Automate is limiting calls to this workflow. Its documented limits include 4,500 trigger calls per 5 minutes on the Low plan, and 25 Flow bot posts per 5 minutes per connection. Wait and send again; the button is held for a while. ${MAY_HAVE_RUN}`,
    };
  }

  if (status >= 500) {
    return {
      outcome: "failed",
      title: `The workflow service had a problem (${status})`,
      detail: `The error is on Microsoft's side, or in the workflow itself (one with Response actions answers 502 when all of them were skipped). Wait a moment and send again; if it repeats, ${RUN_HISTORY}.`,
    };
  }

  return {
    outcome: "failed",
    title: code ? `${code} (${status})` : `The workflow answered ${status}`,
    detail:
      error?.message && error.message.length <= 300
        ? `The workflow did not accept the request: ${error.message}`
        : "The workflow did not accept the request.",
  };
}

/** The request left, but the browser could not read what came back. */
export function explainTeamsFailure(): AnswerExplanation {
  return {
    outcome: "unreadable",
    title: "The browser could not read the workflow's answer",
    detail:
      "Either the request did not get through (you are offline, or an extension, firewall or network filter blocks the workflow's host), or the answer came in a way a web page is not allowed to read. The workflow may still have run, so check the channel and the workflow's run history. To see the answer, run the curl command below in a terminal.",
  };
}

/** A working card message: the JSON tab's starting point and the page's card example. */
export const TEAMS_CARD_EXAMPLE = `{
  "type": "message",
  "attachments": [
    {
      "contentType": "application/vnd.microsoft.card.adaptive",
      "contentUrl": null,
      "content": {
        "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
        "type": "AdaptiveCard",
        "version": "1.4",
        "body": [
          {
            "type": "TextBlock",
            "text": "Deploy finished",
            "weight": "Bolder",
            "size": "Medium",
            "wrap": true
          },
          { "type": "TextBlock", "text": "main is live.", "wrap": true },
          {
            "type": "FactSet",
            "facts": [
              { "title": "Tests", "value": "412 passed" },
              { "title": "Build", "value": "2m 31s" }
            ]
          }
        ],
        "actions": [
          {
            "type": "Action.OpenUrl",
            "title": "Open the release",
            "url": "https://example.com/releases"
          }
        ]
      }
    }
  ]
}`;
