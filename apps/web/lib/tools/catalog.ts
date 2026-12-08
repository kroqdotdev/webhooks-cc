/**
 * The free browser tools under /tools (webhooks.cc only). This list is the
 * one place they are named: the index page, the sitemap, the Open Graph
 * images and the Content-Security-Policy exceptions in proxy.ts all read it.
 *
 * Each tool runs in the visitor's browser. What a person types (a webhook
 * URL, a secret, a message) is a credential or their own content, and never
 * reaches our servers: there is no API route behind any of them.
 */

export interface ToolPage {
  slug: string;
  /** The name on the index card and in breadcrumbs. */
  name: string;
  /** The page title, which is what search results show. */
  title: string;
  description: string;
  /** One or two sentences for the index card. */
  summary: string;
  /** The line under the title on the Open Graph image. */
  ogSubtitle: string;
  /**
   * The provider origins the page's script may call, added to connect-src on
   * that page only (lib/tools/csp.ts). Empty for a tool that makes no
   * requests to another site. A `https://*.` source is allowed only where the
   * provider hands out webhook URLs on many subdomains of its own domain.
   */
  connectSources: readonly string[];
  /** When the page's content last changed (YYYY-MM-DD); the sitemap lastmod. */
  updated: string;
}

export const TOOLS_PATH = "/tools";

export const TOOLS: readonly ToolPage[] = [
  {
    slug: "discord-webhook-tester",
    name: "Discord webhook tester",
    title: "Discord Webhook Tester & Checker: Send a Message",
    description:
      "Send a message, embeds, an avatar or a forum thread to a Discord webhook URL from your browser, or paste raw JSON. Discord's answer explained: 401, 404, 429.",
    summary:
      "Post a message or an embed to a Discord webhook URL, or check that the URL still works without posting anything.",
    ogSubtitle: "Send a test message, read Discord's answer",
    connectSources: ["https://discord.com"],
    updated: "2026-12-08",
  },
  {
    slug: "slack-webhook-tester",
    name: "Slack webhook tester",
    title: "Slack Webhook Tester: Test an Incoming Webhook Online",
    description:
      "Test a Slack incoming webhook URL online: send a test message or Block Kit JSON from your browser and see Slack's answer explained, from invalid_payload to no_service.",
    summary:
      "Test a Slack incoming webhook: post a message or Block Kit JSON and read what Slack answers, with the matching curl command.",
    ogSubtitle: "Test an incoming webhook, read Slack's answer",
    connectSources: ["https://hooks.slack.com"],
    updated: "2026-12-08",
  },
  {
    slug: "webhook-signature-checker",
    name: "Webhook signature checker",
    title: "Webhook Signature Checker: HMAC Calculator",
    description:
      "Compute an HMAC-SHA256, SHA-1 or SHA-512 signature in your browser, or check a request the way Stripe, GitHub, Shopify, Slack and DocuSign sign theirs.",
    summary:
      "Compute an HMAC signature, or check a request's signature headers the way Stripe, GitHub, Shopify, DocuSign and other providers sign them.",
    ogSubtitle: "HMAC in your browser, with provider presets",
    connectSources: [],
    updated: "2026-11-12",
  },
  {
    slug: "telegram-webhook-checker",
    name: "Telegram webhook checker",
    title: "Telegram Webhook Checker: getWebhookInfo & setWebhook Online",
    description:
      "Check a Telegram bot's webhook with getWebhookInfo from your browser: its URL, pending updates and the last error explained. Set or delete it, with a secret token generator.",
    summary:
      "See where a Telegram bot's updates go and why they fail, then set or delete its webhook with a secret token.",
    ogSubtitle: "getWebhookInfo, setWebhook and deleteWebhook",
    connectSources: ["https://api.telegram.org"],
    updated: "2026-12-08",
  },
  {
    slug: "microsoft-teams-webhook-tester",
    name: "Microsoft Teams webhook tester",
    title: "Microsoft Teams Webhook Tester: Send an Adaptive Card",
    description:
      "Send a test message or Adaptive Card to a Microsoft Teams Workflows webhook URL from your browser, and read what Teams answered.",
    summary:
      "Post a test message or an Adaptive Card to a Teams Workflows webhook and read the answer, with the matching curl command.",
    ogSubtitle: "Send an Adaptive Card, read Teams' answer",
    connectSources: ["https://*.logic.azure.com", "https://*.environment.api.powerplatform.com"],
    updated: "2026-12-08",
  },
  {
    slug: "google-chat-webhook-tester",
    name: "Google Chat webhook tester",
    title: "Google Chat Webhook Tester: Send a Message or Card",
    description:
      "Test a Google Chat webhook from your browser: send a message or a card, start or reply in a thread with threadKey, and read Google's answer explained, from 403 to 429.",
    summary:
      "Post a message or a card to a Google Chat space through its incoming webhook, reply in a thread, and read what Google answers.",
    ogSubtitle: "Send a message or card, read Google's answer",
    connectSources: ["https://chat.googleapis.com"],
    updated: "2026-12-08",
  },
];

export const TOOL_SLUGS: readonly string[] = TOOLS.map((tool) => tool.slug);

export function toolPath(slug: string): string {
  return `${TOOLS_PATH}/${slug}`;
}

export function getTool(slug: string): ToolPage | null {
  return TOOLS.find((tool) => tool.slug === slug) ?? null;
}

/** The tool with this slug; throws for a slug the catalogue does not have. */
export function requireTool(slug: string): ToolPage {
  const tool = getTool(slug);
  if (!tool) throw new Error(`No tool named ${slug}`);
  return tool;
}

/** The newest `updated` among the tools: when the index page last changed. */
export function toolsLastModified(): Date {
  const newest = TOOLS.reduce(
    (latest, tool) => (tool.updated > latest ? tool.updated : latest),
    ""
  );
  return new Date(`${newest}T00:00:00.000Z`);
}
