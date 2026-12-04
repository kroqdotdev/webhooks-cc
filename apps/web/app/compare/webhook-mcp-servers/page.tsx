import Link from "next/link";
import { createPageMetadata } from "@/lib/seo";
import { JsonLd, breadcrumbSchema, faqSchema } from "@/lib/schemas";
import { ComparisonTable } from "@/components/compare/comparison-table";
import { ComparisonCTA } from "@/components/compare/comparison-cta";
import { CompareUpdated } from "@/components/compare/compare-updated";
import { AlternativesTable, SourceLinks } from "@/components/compare/alternatives-table";
import { Card } from "@/components/ui/card";
import { InlineCode } from "@/components/ui/code";
import { WEBHOOK_MCP_SERVERS as MCP } from "@/lib/compare-alternatives";
import { TEMPLATE_PROVIDER_COUNT, VERIFY_PROVIDER_COUNT } from "@/lib/provider-count";

const PATH = "/compare/webhook-mcp-servers";
const NAME = "Webhook MCP servers compared";

const FAQ_ITEMS = [
  {
    question: "Which MCP server should I use to test webhooks?",
    answer: `One backed by a capture service, so the agent gets a public URL to point a provider at and a tool that waits for what arrives. webhooks.cc's server does that for webhooks and email, sends signed test webhooks for ${TEMPLATE_PROVIDER_COUNT} providers, checks signatures for ${VERIFY_PROVIDER_COUNT}, and runs remote (one OAuth approval) or local (no account needed to start). If you already use Webhook.site, the community webhook-mcp-server wraps it; if your team is on Hooklistener, Webhook Relay or requestbin.net, use their server.`,
  },
  {
    question: "Can an AI agent receive webhooks?",
    answer:
      "Not on its own: MCP is request-driven, and the agent's machine usually has no public address. A webhook MCP server gives it one. The agent creates an endpoint, points the provider at its URL, and waits on a tool call that returns when the webhook arrives, with its headers and body.",
  },
  {
    question: "Do I need an account to use a webhook MCP server?",
    answer:
      "It depends on the server. webhooks.cc's local server starts in a sandbox without one (3 endpoints for 24 hours), and zebbern's webhook-mcp-server uses anonymous 7-day Webhook.site URLs. Hooklistener, Webhook Relay, Beeceptor and Hookdeck need an account with them, and requestbin.net's server needs an API key, which its free plan includes.",
  },
  {
    question: "Which webhook MCP servers can also catch email?",
    answer:
      "webhooks.cc (every endpoint on an account receives email, and wait_for_email returns it with its codes and links), Hooklistener (inboxes on its plans) and zebbern's webhook-mcp-server (a Webhook.site address at emailhook.site). requestbin.net, Webhook Relay, Beeceptor and Hookdeck do not document email in their MCP servers.",
  },
  {
    question: "Can a remote MCP server forward webhooks to localhost?",
    answer:
      "Not by itself, because a hosted server cannot reach your machine. Each service bridges it with something that runs locally: webhooks.cc with whk tunnel or its local MCP server, Hooklistener with its CLI, Webhook Relay with its relay agent. requestbin.net's replay and Webhook.site's actions run on their own servers, so they reach only public URLs.",
  },
];

const TOOLS = [
  { name: "webhooks.cc", ours: true },
  { name: "Hooklistener" },
  { name: "webhook-mcp-server" },
  { name: "requestbin.net" },
  { name: "Webhook Relay" },
];

const ROWS = [
  ["Runs as", "Remote (OAuth) or local (npx)", "Remote", "Local (uvx)", "Local (npx)", "Remote"],
  [
    "Account to start",
    "No: the local server has a sandbox",
    "Yes, free plan works",
    "No: anonymous 7-day URLs",
    "API key, free plan includes one",
    "Yes, free plan works",
  ],
  [
    "Backend",
    "webhooks.cc",
    "Hooklistener",
    "Webhook.site (not affiliated)",
    "requestbin.net",
    "Webhook Relay",
  ],
  ["Inbound email", "Yes", "Yes", "Yes, at emailhook.site", "Not documented", "Not documented"],
  [
    "Signed provider test webhooks",
    `${TEMPLATE_PROVIDER_COUNT} providers`,
    "Replays re-signed for Stripe, GitHub, Slack",
    "Unsigned test requests",
    "Unsigned hand-built requests via replay (Pro)",
    "Through an input; signing not documented",
  ],
  [
    "Signature checks",
    `${VERIFY_PROVIDER_COUNT} providers and any HMAC header`,
    "Stripe, GitHub, Slack (stored secret, paid)",
    "Not documented",
    "Not documented",
    "HMAC match in output rules",
  ],
  [
    "Forward to localhost",
    "Local server, or whk tunnel",
    "Replay to its CLI tunnel",
    "No: Webhook.site runs its actions on its own servers",
    "No: replay runs on its servers and blocks private addresses",
    "Internal outputs with its relay agent",
  ],
  ["Licence", "MIT", "Hosted; not stated", "MIT", "MIT", "Not stated"],
  [
    "Tools",
    "104 local, 101 remote",
    "69 to 73 (its pages differ)",
    "31",
    "13",
    "Over 60 listed by name, no total stated",
  ],
] as const;

export const metadata = createPageMetadata({
  title: "Webhook MCP Servers Compared: Which to Use",
  description:
    "MCP servers that let an AI agent receive and test webhooks, compared: webhooks.cc, Hooklistener, Webhook.site's community server, requestbin.net, Webhook Relay.",
  path: PATH,
  keywords: [
    "webhook mcp server",
    "mcp server for testing webhooks",
    "webhook mcp",
    "mcp webhook",
    "webhook.site mcp",
    "hooklistener mcp",
    "requestbin mcp",
    "ai agent receive webhooks",
  ],
});

export default function CompareWebhookMcpServersPage() {
  return (
    <main className="min-h-screen pt-12 pb-20 px-4">
      <JsonLd
        data={breadcrumbSchema([
          { name: "Home", path: "/" },
          { name: "Compare", path: "/compare" },
          { name: NAME, path: PATH },
        ])}
      />
      <JsonLd data={faqSchema(FAQ_ITEMS)} />

      <article className="max-w-4xl mx-auto">
        <CompareUpdated path={PATH} name="MCP servers for testing webhooks, compared" />
        <h1 className="text-4xl md:text-5xl font-bold mb-4">
          MCP servers for testing webhooks, compared
        </h1>
        <p className="text-lg text-muted-foreground mb-4">
          An AI agent cannot receive a webhook by itself: MCP is request-driven, and the
          agent&apos;s machine has no public address. A webhook MCP server gives it one, backed by a
          capture service: the agent makes an endpoint, points the provider at it, and waits for
          what arrives. They differ in where they run, whether you need an account, and whether they
          handle email, signed test webhooks and signature checks.
        </p>
        <p className="text-muted-foreground mb-10">
          webhooks.cc makes one of them, so read this with that in mind. Everything about the other
          servers comes from their own docs and repositories, linked under each table.
        </p>

        <h2 className="text-2xl font-bold mb-4">Webhook MCP servers at a glance</h2>
        <AlternativesTable
          alternatives={[
            MCP.webhooksCc,
            MCP.hooklistener,
            MCP.zebbernWebhookSite,
            MCP.requestbinNet,
            MCP.webhookRelay,
            MCP.beeceptor,
            MCP.hookdeck,
          ]}
          className="mb-10"
        />

        <h2 className="text-2xl font-bold mb-4">What each server can do</h2>
        <ComparisonTable tools={TOOLS} rows={ROWS} dense className="mb-3" />
        <p className="text-sm text-muted-foreground mb-10">
          &quot;Not documented&quot; means we did not find it in the server&apos;s own docs or
          repository. Beeceptor (API mocking) and Hookdeck (production event traffic) are left out
          of this table because their servers do a different job. Sources, read on 4 December 2026:{" "}
          <SourceLinks
            links={[
              ["Hooklistener pricing", "https://www.hooklistener.com/pricing"],
              ["Hooklistener's MCP tools", "https://docs.hooklistener.com/mcp/available-tools"],
              ["Webhook.site Custom Actions", "https://docs.webhook.site/custom-actions.html"],
              ["requestbin.net pricing", "https://requestbin.net/pricing"],
              ["requestbin.net replay", "https://requestbin.net/docs/features/replay"],
              [
                "requestbin.net's MCP server package",
                "https://www.npmjs.com/package/@requestbin/mcp-server",
              ],
              ["Webhook Relay pricing", "https://webhookrelay.com/pricing/"],
              ["Beeceptor pricing", "https://beeceptor.com/pricing/"],
              ["Hookdeck pricing", "https://hookdeck.com/pricing"],
            ]}
          />
          .
        </p>

        <ComparisonCTA compact />

        <h2 className="text-2xl font-bold mb-4">How to choose</h2>
        <div className="space-y-4 mb-10">
          <Card>
            <h3 className="text-lg font-bold mb-2">The agent should test a webhook handler</h3>
            <p className="text-muted-foreground">
              It needs to send a realistic, correctly signed webhook and see what your handler does
              with it. webhooks.cc&apos;s <InlineCode>send_webhook</InlineCode> sends{" "}
              {TEMPLATE_PROVIDER_COUNT} providers&apos; events signed with your secret, and{" "}
              <InlineCode>verify_signature</InlineCode> checks a captured request for{" "}
              {VERIFY_PROVIDER_COUNT} of them. Hooklistener re-signs replays for Stripe, GitHub and
              Slack.
            </p>
          </Card>
          <Card>
            <h3 className="text-lg font-bold mb-2">The agent should read signup or login email</h3>
            <p className="text-muted-foreground">
              webhooks.cc, Hooklistener and zebbern&apos;s Webhook.site server catch email.
              webhooks.cc&apos;s <InlineCode>wait_for_email</InlineCode> returns the email with its
              one-time codes and links already picked out, so the agent can finish a signup flow in
              one step. For a whole comparison of inboxes, see{" "}
              <Link
                href="/compare/ai-agent-email-inboxes"
                className="text-primary font-bold hover:underline"
              >
                email inboxes for AI agents
              </Link>
              .
            </p>
          </Card>
          <Card>
            <h3 className="text-lg font-bold mb-2">You do not want to sign up anywhere yet</h3>
            <p className="text-muted-foreground">
              webhooks.cc&apos;s local server (<InlineCode>npx -y @webhooks-cc/mcp</InlineCode>)
              starts in a sandbox with 3 endpoints for 24 hours, and zebbern&apos;s server uses
              anonymous Webhook.site URLs that last 7 days. Both run on your machine.
            </p>
          </Card>
          <Card>
            <h3 className="text-lg font-bold mb-2">Your team already uses a webhook service</h3>
            <p className="text-muted-foreground">
              Use its server: Hooklistener, Webhook Relay, requestbin.net, Beeceptor and Hookdeck
              each have one for their own service, so the agent sees the same endpoints and history
              your team does.
            </p>
          </Card>
        </div>

        <h2 className="text-2xl font-bold mb-4">Frequently asked questions</h2>
        <div className="space-y-4 mb-6">
          {FAQ_ITEMS.map((item) => (
            <Card key={item.question}>
              <h3 className="font-bold mb-2">{item.question}</h3>
              <p className="text-muted-foreground text-sm">{item.answer}</p>
            </Card>
          ))}
        </div>

        <p className="text-sm text-muted-foreground mb-0">
          See also:{" "}
          <Link href="/docs/mcp" className="font-semibold hover:text-primary transition-colors">
            webhooks.cc MCP server docs
          </Link>
          {" · "}
          <Link
            href="/compare/webhook-site"
            className="font-semibold hover:text-primary transition-colors"
          >
            Webhook.site alternative
          </Link>
          {" · "}
          <Link href="/compare" className="font-semibold hover:text-primary transition-colors">
            All comparisons
          </Link>
        </p>

        <ComparisonCTA />
      </article>
    </main>
  );
}
