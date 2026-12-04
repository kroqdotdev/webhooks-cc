/**
 * The "alternatives at a glance" tables on the compare pages: one row per
 * tool someone weighs for the job, so a page answers "X alternatives" (a
 * list) as well as "X alternative". Webhook testers go on /compare/webhook-site
 * and /compare/requestbin, email testing tools on the Mailtrap, Mailosaur and
 * MailSlurp pages. Every fact comes from the tool's own site or repository,
 * read on COMPARE_UPDATED (lib/seo.ts); the URLs are in `source`.
 */
export interface ToolAlternative {
  name: string;
  /** Our own comparison page for the tool, when there is one. */
  compareHref?: string;
  /** What it is, in a few words. */
  what: string;
  /** What it costs to start, and whether it needs an account. */
  start: string;
  /** The one fact that decides most choices. */
  note: string;
  source: { label: string; href: string };
}

export const WEBHOOK_TESTER_ALTERNATIVES = {
  webhooksCc: {
    name: "webhooks.cc",
    what: "Webhook and email capture with SDKs, a CLI tunnel and an MCP server",
    start:
      "Guest URL without signup; free plan of 50 requests a day with every Pro feature except buying extra requests, reserved preview names and passwords on previews",
    note: "Open source (AGPL and MIT); Pro $8 a month",
    source: { label: "webhooks.cc pricing", href: "https://webhooks.cc/pricing" },
  },
  hookdeckInspect: {
    name: "Hookdeck Inspect",
    compareHref: "/compare/hookdeck",
    what: "Hookdeck's free webhook test URL",
    start: "No account; one POST to inspect.hookdeck.com creates a URL",
    note: "Requests kept 3 days without an account; forwards to localhost with the Hookdeck CLI",
    source: { label: "Hookdeck Inspect docs", href: "https://hookdeck.com/docs/inspect" },
  },
  beeceptor: {
    name: "Beeceptor",
    compareHref: "/compare/beeceptor",
    what: "API mocking with request inspection",
    start: "Free plan, 50 requests a day per endpoint",
    note: "Individual $10 and Team $25 a month",
    source: { label: "Beeceptor pricing", href: "https://beeceptor.com/pricing/" },
  },
  svixPlay: {
    name: "Svix Play",
    compareHref: "/compare/svix",
    what: "Svix's browser webhook tester and debugger",
    start: "Free, no signup",
    note: "Localhost testing goes through the Svix CLI",
    source: { label: "Svix Play", href: "https://www.svix.com/play/" },
  },
  webhookSite: {
    name: "Webhook.site",
    compareHref: "/compare/webhook-site",
    what: "Hosted request and email inspector",
    start: "Free URL without an account, expires after a week and takes 50 requests",
    note: "Basic $9, Pro $19, Enterprise $69 a month",
    source: { label: "Webhook.site pricing", href: "https://webhook.site/pricing" },
  },
  pipedreamRequestBin: {
    name: "RequestBin (Pipedream)",
    compareHref: "/compare/requestbin",
    what: "Pipedream's workflow platform, where requestbin.com now redirects",
    start: "Closed to new signups and subscriptions",
    note: "Workflows shut down on 31 March 2027; their data is deleted by 30 April 2027",
    source: { label: "Pipedream Workflows docs", href: "https://pipedream.com/docs/workflows" },
  },
  postBin: {
    name: "PostBin",
    what: "Request bins with an API, at postb.in",
    start: "Free, no account",
    note: "Each bin expires after 30 minutes",
    source: { label: "PostBin", href: "https://www.postb.in/" },
  },
  requestBinNet: {
    name: "requestbin.net",
    what: "HTTP request bins and DNS testing; a separate service, not Pipedream's",
    start: "Free to start",
    note: "Unrelated to Pipedream's RequestBin, so the shutdown does not apply to it",
    source: { label: "requestbin.net", href: "https://requestbin.net/" },
  },
  webhookSiteSelfHosted: {
    name: "Webhook.site, self-hosted",
    what: "The MIT edition of Webhook.site, run on your own server",
    start: "Free; you run and update it",
    note: "Leaves out Custom Actions",
    source: {
      label: "Webhook.site on GitHub",
      href: "https://github.com/webhooksite/webhook.site",
    },
  },
  webhookTester: {
    name: "webhook-tester",
    what: "A self-hosted webhook tester (tarampampam/webhook-tester)",
    start: "Free; MIT licence, you run it",
    note: "v2.3.0, released 13 April 2026",
    source: {
      label: "webhook-tester on GitHub",
      href: "https://github.com/tarampampam/webhook-tester",
    },
  },
} as const satisfies Record<string, ToolAlternative>;

export const EMAIL_TESTING_ALTERNATIVES = {
  webhooksCc: {
    name: "webhooks.cc",
    what: "Real test addresses; the SDKs wait for the email and pick out codes and links",
    start: "Free plan, 50 emails a day, no card",
    note: "Pro $8 a month; captures webhooks on the same endpoint",
    source: { label: "webhooks.cc pricing", href: "https://webhooks.cc/pricing" },
  },
  mailtrapSandbox: {
    name: "Mailtrap Email Sandbox",
    compareHref: "/compare/mailtrap",
    what: "A fake SMTP server that traps what your app sends, with HTML and spam checks",
    start: "Free plan, 50 test emails a month and 1 sandbox",
    note: "Basic $17, Team $42, Business $123, Enterprise $498 a month",
    source: { label: "Mailtrap pricing", href: "https://mailtrap.io/pricing/" },
  },
  mailosaur: {
    name: "Mailosaur",
    compareHref: "/compare/mailosaur",
    what: "Email and SMS testing at real test addresses, with codes and links picked out",
    start: "14-day free trial; Personal from $20 a month, billed annually",
    note: "Core from $50 a month billed annually; SMS and Email Previews cost extra",
    source: { label: "Mailosaur pricing", href: "https://mailosaur.com/pricing" },
  },
  mailslurp: {
    name: "MailSlurp",
    compareHref: "/compare/mailslurp",
    what: "An inbox API for email and SMS tests",
    start: "Free plan: 250 emails received and 100 inboxes a month, temporary inboxes only",
    note: "Starter $19.99, Pro $69, Growth $199 a month",
    source: { label: "MailSlurp pricing", href: "https://www.mailslurp.com/pricing/" },
  },
  mailpit: {
    name: "Mailpit",
    what: "A self-hosted SMTP testing server with a web UI and an API (axllent/mailpit)",
    start: "Free; MIT licence, you run it",
    note: "Maintained: v1.34.1 released 30 November 2026",
    source: { label: "Mailpit on GitHub", href: "https://github.com/axllent/mailpit" },
  },
  mailhog: {
    name: "MailHog",
    what: "A self-hosted SMTP testing server with a web UI and an API",
    start: "Free; MIT licence, you run it",
    note: "Last release v1.0.1, 11 August 2020",
    source: { label: "MailHog on GitHub", href: "https://github.com/mailhog/MailHog" },
  },
} as const satisfies Record<string, ToolAlternative>;

/**
 * MCP servers an agent can use to receive and test webhooks
 * (/compare/webhook-mcp-servers). Each from the server's own docs, repository
 * or registry page.
 */
export const WEBHOOK_MCP_SERVERS = {
  webhooksCc: {
    name: "webhooks.cc (@webhooks-cc/mcp)",
    what: "Webhook and email capture, signed provider test webhooks and signature checks",
    start:
      "Remote server with OAuth, or local with npx and a sandbox that needs no account; free plan 50 requests a day",
    note: "MIT; captures email too; the local server sends to localhost",
    source: { label: "webhooks.cc MCP docs", href: "https://webhooks.cc/docs/mcp" },
  },
  hooklistener: {
    name: "Hooklistener",
    what: "Hosted MCP server for Hooklistener's webhook, email and realtime endpoints",
    start: "Remote only; a Hooklistener account (the free plan keeps 50 requests for 1 day)",
    note: "Signature checks for Stripe, GitHub and Slack need a stored secret, a paid feature; Pro $12 a month",
    source: { label: "Hooklistener MCP", href: "https://www.hooklistener.com/mcp" },
  },
  zebbernWebhookSite: {
    name: "webhook-mcp-server (zebbern)",
    what: "Community MCP server for Webhook.site, not affiliated with it",
    start: "Local with uvx; no account on anonymous 7-day Webhook.site URLs",
    note: "MIT, 31 tools, v3.0.0 of 3 September 2026; email at emailhook.site",
    source: {
      label: "webhook-mcp-server on GitHub",
      href: "https://github.com/zebbern/webhook-mcp-server",
    },
  },
  requestbinNet: {
    name: "requestbin.net (@requestbin/mcp-server)",
    what: "MCP server for requestbin.net bins, replay and mock APIs",
    start: "Local with npx; an API key, available on its free plan",
    note: "MIT, 13 tools, v0.3.0 of 23 May 2026",
    source: {
      label: "requestbin.net MCP server docs",
      href: "https://requestbin.net/docs/features/mcp-server",
    },
  },
  webhookRelay: {
    name: "Webhook Relay",
    what: "Hosted MCP server for Webhook Relay's buckets, forwarding and logs",
    start: "Remote; a Webhook Relay account (MCP on every plan, free 150 webhooks a month)",
    note: "Forwards to localhost through its relay agent",
    source: { label: "Webhook Relay MCP docs", href: "https://webhookrelay.com/docs/mcp/" },
  },
  beeceptor: {
    name: "Beeceptor",
    what: "Hosted MCP server for Beeceptor's mock servers and request history",
    start: "Remote; a Beeceptor account (AI agent access limited on Free)",
    note: "Built for API mocking rather than webhook capture",
    source: { label: "Beeceptor MCP docs", href: "https://beeceptor.com/docs/mcp-agentic-mode/" },
  },
  hookdeck: {
    name: "Hookdeck",
    what: "Hosted MCP server for Hookdeck's Event Gateway and Outpost",
    start: "Remote; a Hookdeck account (free Developer plan, 10,000 events)",
    note: "For looking into production event traffic, not catching test webhooks",
    source: { label: "Hookdeck MCP docs", href: "https://hookdeck.com/docs/mcp" },
  },
} as const satisfies Record<string, ToolAlternative>;

/**
 * Inboxes an AI agent can use through MCP (/compare/ai-agent-email-inboxes).
 * Each from the vendor's own docs, pricing page or package page.
 */
export const AGENT_EMAIL_INBOXES = {
  webhooksCc: {
    name: "webhooks.cc",
    what: "Test addresses that receive your app's email; codes and links picked out",
    start: "Free plan, 50 emails a day; remote or local MCP server",
    note: "Receives only; the same endpoint captures webhooks",
    source: { label: "webhooks.cc MCP docs", href: "https://webhooks.cc/docs/mcp" },
  },
  agentMail: {
    name: "AgentMail",
    what: "An inbox the agent sends and receives from, with threads",
    start: "Free: 3 inboxes, 3,000 emails a month; Developer $20 a month",
    note: "Remote MCP server with 47 tools; custom domains on every plan",
    source: { label: "AgentMail MCP docs", href: "https://docs.agentmail.to/integrations/mcp" },
  },
  mailtrapAgentInbox: {
    name: "Mailtrap Agent Inbox",
    what: "Inbound email for agents: a webhook, parsed JSON, replies",
    start: "Free: 4,000 emails a month, shared with sending; Basic $15 a month",
    note: "Local MCP server (npx mcp-mailtrap); billed under Email Live Sending; replies capped at 20 on a hosted inbox, none on your own domain",
    source: { label: "Mailtrap Agent Inbox", href: "https://mailtrap.io/agent-inbox/" },
  },
  mailSlurp: {
    name: "MailSlurp",
    what: "Test inboxes that can also send and reply",
    start: "Free: 250 emails received a month, temporary inboxes; Starter $19.99 a month",
    note: "Remote MCP server; sending to outside addresses from Pro ($69)",
    source: { label: "MailSlurp MCP docs", href: "https://www.mailslurp.com/docs/mcp/" },
  },
  receiverEmail: {
    name: "receiver.email",
    what: "Inbound-only test addresses with codes and links extracted",
    start: "Free: 500 emails a month, 7-day retention; Starter $19 a month",
    note: "Remote or local MCP server with 4 tools; no own domain yet",
    source: { label: "receiver.email MCP docs", href: "https://www.receiver.email/docs/mcp" },
  },
  mailosaur: {
    name: "Mailosaur",
    compareHref: "/compare/mailosaur",
    what: "Email and SMS testing with codes and links picked out",
    start: "14-day free trial; Personal from $20 a month, billed annually",
    note: "MCP server on Core, Enterprise and Custom plans (Core from $50 a month, billed annually)",
    source: { label: "Mailosaur pricing", href: "https://mailosaur.com/pricing" },
  },
} as const satisfies Record<string, ToolAlternative>;
