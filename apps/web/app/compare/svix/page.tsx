import Link from "next/link";
import { createPageMetadata } from "@/lib/seo";
import { JsonLd, breadcrumbSchema, faqSchema } from "@/lib/schemas";
import { ComparisonTable } from "@/components/compare/comparison-table";
import { ComparisonCTA } from "@/components/compare/comparison-cta";
import { CompareUpdated } from "@/components/compare/compare-updated";
import { InlineCode } from "@/components/ui/code";
import { Card } from "@/components/ui/card";
import { TEMPLATE_PROVIDER_COUNT } from "@/lib/provider-count";

const FAQ_ITEMS = [
  {
    question: "What is the difference between webhooks.cc and Svix?",
    answer: `Svix is webhook infrastructure: its core product dispatches outbound webhooks to your customers with retries and an embeddable App Portal, alongside Svix Ingest for managed incoming webhook queuing and Svix Play for basic browser inspection. webhooks.cc is a developer testing platform built for local development and CI/CD: it gives you endpoints that capture webhooks and inbound emails, generates signed test payloads for ${TEMPLATE_PROVIDER_COUNT} providers, forwards HTTP webhooks to localhost via whk tunnel, and provides SDKs for TypeScript, Python and Go with waitFor() assertions and an MCP server for AI coding agents.`,
  },
  {
    question: "webhooks.cc vs Svix Play and Svix Ingest: how do they compare for webhook testing?",
    answer:
      "Svix Play is Svix's free browser-based request bin for viewing incoming HTTP requests, while Svix Ingest is production ingestion infrastructure that receives third-party webhooks (such as Stripe or GitHub) and forwards them into your backend. webhooks.cc focuses on developer and CI testing: it combines an instant capture URL with CLI tunneling to localhost (whk tunnel), 32-provider signature generation and verification, inbound email capture (@mailhooks.cc), SDKs with waitFor() matchers for Vitest, Jest, Playwright, pytest and go test, and an MCP server for AI coding agents (remote with OAuth, or the local package with 104 tools).",
  },
  {
    question: "Can webhooks.cc verify Svix and Standard Webhooks signatures?",
    answer:
      "Yes. Both the webhooks.cc dashboard and @webhooks-cc/sdk verify Standard Webhooks (webhook-id, webhook-timestamp, webhook-signature) and Svix headers (svix-id, svix-timestamp, svix-signature) used by providers like Clerk and Resend, alongside 30 other provider signing schemes including Stripe, GitHub, Shopify, Slack, Discord Ed25519, and PayPal RSA-SHA256.",
  },
  {
    question: "Can I use webhooks.cc and Svix together?",
    answer:
      "Yes. Teams that use Svix to send outbound webhooks to customers often point test destinations in Svix at a webhooks.cc endpoint so their CI suite can assert that outbound events are delivered, properly signed with svix-signature, and formatted as expected.",
  },
  {
    question: "How does pricing compare between webhooks.cc and Svix?",
    answer:
      "webhooks.cc has every Pro feature except buying extra requests, reserved preview names and passwords on previews on its Free tier (50 requests/day), costs $8/month for Pro (100,000 requests/month) and $29/month for Business (250,000 requests/month, attachment parsing, custom inbound domains and file drops), and bills Teams at $12/seat/month with pooled quota ($35/seat/month for Team Business). Svix offers open-source self-hosting and Svix Play for basic inspection, while hosted Svix Cloud plans start at $20/month (Basic) and $490/month (Professional) after the free developer tier.",
  },
];

const ROWS = [
  [
    "Primary focus",
    "Inbound webhook & email testing platform",
    "Outbound webhook delivery + Svix Ingest & Svix Play",
  ],
  [
    "Webhook capture & history",
    "Yes, searchable history + full headers/body",
    "Svix Play for basic bin; delivery logs in Svix Cloud / Ingest",
  ],
  [
    "Provider signature verification",
    "32 providers (Stripe, GitHub, Svix, Clerk, Discord, etc.)",
    "Standard Webhooks / Svix + major providers in Svix Ingest",
  ],
  [
    "Signed test payload templates",
    `${TEMPLATE_PROVIDER_COUNT} providers (send signed events in 1 click or SDK)`,
    "Example events for your own event types (App Portal Testing tab)",
  ],
  ["CLI tunnel to localhost", "Yes (whk tunnel)", "Yes (svix listen for Play endpoints)"],
  [
    "Mock responses",
    "Yes, rule-based status, headers & body",
    "Forced status codes, echoed body, random failures (Play API)",
  ],
  ["Request replay", "Yes, to any URL from dashboard, CLI, or SDK", "Resend delivery attempts"],
  [
    "CI test assertions (waitFor)",
    "Yes (TypeScript, Python and Go SDKs)",
    "No assertion SDK (Play has a polling API)",
  ],
  ["Inbound email capture", "Yes ({slug}@mailhooks.cc + OTP extraction)", "No"],
  [
    "MCP server for AI agents",
    "Yes, for testing: remote (OAuth) or local (104 tools)",
    "Dashboard MCP for your Svix environment, App Portal MCP for your customers",
  ],
  ["Outbound customer portal", "No", "Yes (core Svix feature)"],
  ["Open source", "Yes (AGPL + MIT)", "Yes (MIT server + libraries)"],
  [
    "Team collaboration",
    "From $12/seat/mo, pooled quota",
    "Unlimited team members on every plan, Free included",
  ],
] as const;

export const metadata = createPageMetadata({
  title: "Svix Alternative for Webhook Testing: vs Svix Play (2026)",
  description:
    "Compare webhooks.cc vs Svix, Svix Ingest, and Svix Play: webhook capture, 32-provider signature verification, CLI tunnel to localhost, CI SDK, and MCP.",
  path: "/compare/svix",
  keywords: [
    "svix alternative",
    "svix vs webhooks.cc",
    "svix play alternative",
    "svix ingest alternative",
    "svix webhook testing",
    "standard webhooks tester",
    "webhook testing tools",
  ],
});

export default function CompareSvixPage() {
  return (
    <main className="min-h-screen pt-12 pb-20 px-4">
      <JsonLd
        data={breadcrumbSchema([
          { name: "Home", path: "/" },
          { name: "Compare", path: "/compare" },
          { name: "webhooks.cc vs Svix", path: "/compare/svix" },
        ])}
      />
      <JsonLd data={faqSchema(FAQ_ITEMS)} />

      <article className="max-w-4xl mx-auto">
        <CompareUpdated path="/compare/svix" name="Svix alternative: webhooks.cc vs Svix" />
        <h1 className="text-4xl md:text-5xl font-bold mb-4">
          Svix alternative: webhooks.cc vs Svix
        </h1>
        <p className="text-lg text-muted-foreground mb-10">
          Svix is production webhook infrastructure: its core platform sends outbound webhooks to
          your customers, paired with Svix Ingest for receiving production webhooks and Svix Play as
          a free browser request bin. webhooks.cc is a developer testing platform built for
          capturing, verifying, replaying, and asserting on webhooks and inbound email across{" "}
          {TEMPLATE_PROVIDER_COUNT}
          providers in local development and CI/CD.
        </p>

        {/* Feature table */}
        <h2 className="text-2xl font-bold mb-4">Feature comparison</h2>
        <ComparisonTable
          tools={[{ name: "webhooks.cc", ours: true }, { name: "Svix / Svix Ingest / Svix Play" }]}
          rows={ROWS}
          className="mb-10"
        />

        <ComparisonCTA compact />

        {/* Key differences */}
        <h2 className="text-2xl font-bold mb-4">Key differences</h2>
        <div className="space-y-6 mb-10">
          <Card>
            <h3 className="text-lg font-bold mb-2">
              Developer testing platform vs production webhook infrastructure
            </h3>
            <p className="text-muted-foreground">
              Svix is built first for production webhook delivery: dispatching your product&apos;s
              outbound webhooks to customer endpoints (with an embeddable App Portal) and ingesting
              production events via Svix Ingest. webhooks.cc is built specifically for local
              development, staging, and CI testing: it generates properly signed test payloads and
              verifies signatures for 32 providers out of the box (including Svix&apos;s own{" "}
              <InlineCode>svix-signature</InlineCode> and <InlineCode>webhook-signature</InlineCode>{" "}
              headers).
            </p>
          </Card>

          <Card>
            <h3 className="text-lg font-bold mb-2">CI/CD assertions vs manual browser bins</h3>
            <p className="text-muted-foreground">
              Svix Play gives you a browser bin for quick manual checks, similar to RequestBin.
              webhooks.cc adds <InlineCode>@webhooks-cc/sdk</InlineCode> with{" "}
              <InlineCode>withEndpoint()</InlineCode>, <InlineCode>waitFor()</InlineCode>, and{" "}
              <InlineCode>sendTo()</InlineCode> so your Vitest, Jest, or Playwright suite can verify
              webhook handlers deterministically in CI without running a tunnel.
            </p>
          </Card>

          <Card>
            <h3 className="text-lg font-bold mb-2">AI agent MCP server and email capture</h3>
            <p className="text-muted-foreground">
              Every webhooks.cc endpoint also receives email at{" "}
              <InlineCode>{"{slug}"}@mailhooks.cc</InlineCode> with automatic OTP and magic-link
              extraction, and the <InlineCode>@webhooks-cc/mcp</InlineCode> server exposes 104
              testing tools to Claude Code, Cursor, and Codex (creating endpoints, sending signed
              provider templates, waiting for deliveries, and replaying to localhost), and the
              remote server at webhooks.cc/mcp connects with one OAuth approval. Svix offers a
              Dashboard MCP that connects a coding agent to your own Svix environment and an App
              Portal MCP that lets its customers&apos; users inspect, resend and recover messages;
              neither captures inbound email.
            </p>
          </Card>
        </div>

        {/* When to choose */}
        <div className="grid md:grid-cols-2 gap-4 mb-10">
          <Card>
            <h2 className="text-xl font-bold mb-3">Choose webhooks.cc when you need</h2>
            <ul className="list-disc list-inside text-muted-foreground space-y-1.5">
              <li>Capture, inspect, and replay inbound webhooks from any provider</li>
              <li>Send signed Stripe, GitHub, Shopify, Clerk, or Svix test templates</li>
              <li>Automated webhook and signup-email assertions in CI tests</li>
              <li>CLI localhost forwarding (whk tunnel) with stored history</li>
              <li>MCP tools for AI coding agents (Claude Code, Cursor, Codex)</li>
            </ul>
          </Card>
          <Card>
            <h2 className="text-xl font-bold mb-3">Choose Svix when you need</h2>
            <ul className="list-disc list-inside text-muted-foreground space-y-1.5">
              <li>An outbound webhook delivery service for your own SaaS product</li>
              <li>An embeddable portal where your customers manage their endpoints</li>
              <li>Managed production webhook queuing and retries (Svix Dispatch / Ingest)</li>
              <li>A quick unauthenticated browser bin (Svix Play) with no test SDK needed</li>
            </ul>
          </Card>
        </div>

        {/* FAQ */}
        <h2 className="text-2xl font-bold mb-4">Frequently asked questions</h2>
        <div className="space-y-4 mb-4">
          {FAQ_ITEMS.map((item) => (
            <Card key={item.question}>
              <h3 className="font-bold mb-2">{item.question}</h3>
              <p className="text-muted-foreground text-sm">{item.answer}</p>
            </Card>
          ))}
        </div>

        {/* More comparisons */}
        <p className="text-sm text-muted-foreground mb-0">
          See also:{" "}
          <Link
            href="/compare/hookdeck"
            className="font-semibold hover:text-primary transition-colors"
          >
            Hookdeck alternative
          </Link>
          {" · "}
          <Link
            href="/compare/stripe-cli"
            className="font-semibold hover:text-primary transition-colors"
          >
            Stripe CLI alternative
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

        {/* CTA */}
        <ComparisonCTA />
      </article>
    </main>
  );
}
