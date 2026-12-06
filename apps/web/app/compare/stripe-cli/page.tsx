import Link from "next/link";
import { createPageMetadata } from "@/lib/seo";
import { JsonLd, breadcrumbSchema, faqSchema } from "@/lib/schemas";
import { ComparisonTable } from "@/components/compare/comparison-table";
import { ComparisonCTA } from "@/components/compare/comparison-cta";
import { CompareUpdated } from "@/components/compare/compare-updated";
import { InlineCode } from "@/components/ui/code";
import { Card } from "@/components/ui/card";
import { CodeSample } from "@/components/content/code-sample";
import { TEMPLATE_PROVIDER_COUNT, VERIFY_PROVIDER_COUNT } from "@/lib/provider-count";

const FAQ_ITEMS = [
  {
    question:
      "Are there any webhook tools with a CLI that forwards to localhost like the Stripe CLI does?",
    answer:
      "Yes. The webhooks.cc CLI (whk tunnel <port> --endpoint <slug>) works like stripe listen --forward-to, but for any HTTP webhook provider. Every HTTP request sent to https://go.webhooks.cc/w/{slug} is captured in a searchable history, checked against the provider's signature when the endpoint has its signing secret, and forwarded to your local server. For inbound emails sent to {slug}@mailhooks.cc, you can add a destination that posts each captured email as signed JSON to your server, or test locally with the SDK and dashboard.",
  },
  {
    question: "Can webhooks.cc replace stripe listen for testing Stripe webhooks?",
    answer:
      "You can use either or both. stripe listen streams events directly from your Stripe account over WebSockets. webhooks.cc gives you a permanent HTTPS URL you can register in Stripe test mode (so deliveries are stored even when your laptop is closed), sends signed Stripe templates (checkout.session.completed, invoice.paid, customer.subscription.updated) via the SDK or dashboard without needing the Stripe CLI installed in CI, and forwards live deliveries to that URL on to localhost with whk tunnel <port> --endpoint <slug>.",
  },
  {
    question: "How do I test Stripe webhooks in CI/CD without running stripe listen?",
    answer:
      "Use sendTo() from @webhooks-cc/sdk in your Vitest, Jest, or Playwright test. Call client.sendTo('http://localhost:3000/api/webhooks/stripe', { provider: 'stripe', template: 'checkout.session.completed', secret: process.env.STRIPE_WEBHOOK_SECRET }). The SDK generates a valid t=timestamp,v1=hash stripe-signature header that passes stripe.webhooks.constructEvent() with no background CLI process required.",
  },
  {
    question: "What providers does webhooks.cc support besides Stripe?",
    answer: `webhooks.cc captures webhooks from any HTTP sender and has signed payload templates for ${TEMPLATE_PROVIDER_COUNT} providers, ${VERIFY_PROVIDER_COUNT} of them with built-in signature verification, including GitHub, Shopify, Clerk, Resend, Linear, Slack, Twilio, Discord, Paddle, Lemon Squeezy, Coinbase Commerce, Square, DocuSign, Adyen, and PayPal.`,
  },
  {
    question:
      "Are there any email API providers with a CLI that forwards webhooks to localhost, like the Stripe CLI does?",
    answer:
      "You do not need one per provider. Point the email provider's webhook at a webhooks.cc endpoint and run whk tunnel 3000 --endpoint <slug> with that endpoint's slug: every delivery, from Resend, SendGrid, Mailgun, Postmark or any other email API, is kept on the endpoint and forwarded to your local server, the way stripe listen --forward-to does for Stripe. webhooks.cc has signed templates for Resend, SendGrid and Mailgun, so you can send yourself a correctly signed test event, and checks Resend and Mailgun signatures on what arrives. For inbound email itself, send it to the endpoint's {slug}@mailhooks.cc address and whk tunnel forwards it too.",
  },
  {
    question: "Does the Stripe CLI store webhook history or support team sharing?",
    answer:
      "Stripe logs webhook events in the Stripe Dashboard for your Stripe account, while stripe listen prints events to your local terminal session. webhooks.cc provides a unified, searchable inbox across all your webhook and email providers, with one-click replay to any URL and shared team endpoints (from $12/seat/mo).",
  },
];

const ROWS = [
  [
    "Supported providers",
    `All HTTP webhooks + ${TEMPLATE_PROVIDER_COUNT} signed providers (Stripe, GitHub, Shopify, Clerk, etc.)`,
    "Stripe only",
  ],
  [
    "Localhost CLI forwarding",
    "Yes (whk tunnel 3000 for HTTP webhooks)",
    "Yes (stripe listen --events ... --forward-to localhost:3000)",
  ],
  [
    "Inbound email capture & forwarding",
    "Yes ({slug}@mailhooks.cc + HTTP forwarding as signed JSON)",
    "No",
  ],
  [
    "Captures when CLI is offline",
    "Yes (hosted endpoint stores every delivery)",
    "Only in the Workbench Events tab of the Stripe Dashboard",
  ],
  [
    "Signed test events in CI without CLI daemon",
    "Yes (client.sendTo() with valid stripe-signature)",
    "Requires stripe trigger + running stripe listen",
  ],
  [
    "Cross-provider request search & diff",
    "Yes (full-text search + side-by-side payload diff)",
    "No",
  ],
  [
    "Replay to any URL",
    "Yes (dashboard, CLI, SDK, or MCP)",
    "stripe events resend (to a running stripe listen or a registered endpoint, last 30 days)",
  ],
  ["Mock custom status codes & bodies", "Yes (rule-based, per endpoint)", "No"],
  ["SDKs for tests", "TypeScript, Python and Go", "Stripe API libraries"],
  [
    "MCP server for AI coding agents",
    "Yes, remote (OAuth) or local (@webhooks-cc/mcp, 104 tools)",
    "Stripe MCP (remote, Stripe API operations)",
  ],
  ["Open source", "Yes (AGPL + MIT)", "Yes (Apache 2.0 CLI)"],
] as const;

export const metadata = createPageMetadata({
  title: "Stripe CLI Alternative: Multi-Provider Webhook & Email CLI",
  description:
    "webhooks.cc (whk CLI) vs Stripe CLI (stripe listen): forward any provider's webhooks to localhost, capture inbound email, and test signed webhooks in CI with the SDK.",
  path: "/compare/stripe-cli",
  keywords: [
    "stripe cli webhook test",
    "stripe listen alternative",
    "stripe cli alternative",
    "forward webhooks to localhost cli",
    "email webhook cli localhost",
    "test stripe webhooks in ci",
    "webhooks.cc vs stripe cli",
  ],
});

export default function CompareStripeCliPage() {
  return (
    <main className="min-h-screen pt-12 pb-20 px-4">
      <JsonLd
        data={breadcrumbSchema([
          { name: "Home", path: "/" },
          { name: "Compare", path: "/compare" },
          { name: "webhooks.cc vs Stripe CLI", path: "/compare/stripe-cli" },
        ])}
      />
      <JsonLd data={faqSchema(FAQ_ITEMS)} />

      <article className="max-w-4xl mx-auto">
        <CompareUpdated
          path="/compare/stripe-cli"
          name="Stripe CLI alternative: webhooks.cc vs Stripe CLI"
        />
        <h1 className="text-4xl md:text-5xl font-bold mb-4">
          Stripe CLI alternative: webhooks.cc vs Stripe CLI
        </h1>
        <p className="text-lg text-muted-foreground mb-10">
          The Stripe CLI (<InlineCode>stripe listen</InlineCode> and{" "}
          <InlineCode>stripe trigger</InlineCode>) set the standard for local Stripe webhook
          testing. webhooks.cc brings that same workflow to every webhook and email provider in your
          stack: a fast Rust CLI tunnel (<InlineCode>whk tunnel</InlineCode>), a hosted request and
          email inbox that captures deliveries even when your terminal is closed, and a TypeScript
          SDK that sends genuine <InlineCode>stripe-signature</InlineCode> payloads in CI without a
          background daemon.
        </p>

        {/* Feature table */}
        <h2 className="text-2xl font-bold mb-4">Feature comparison</h2>
        <ComparisonTable
          tools={[
            { name: "webhooks.cc (whk CLI + SDK)", ours: true },
            { name: "Stripe CLI (stripe listen)" },
          ]}
          rows={ROWS}
          className="mb-10"
        />

        {/* The two commands side by side */}
        <h2 className="text-2xl font-bold mb-4">The same job in each CLI</h2>
        <p className="text-muted-foreground mb-4">
          Stripe&apos;s docs say <InlineCode>stripe listen --forward-to</InlineCode> needs the
          events to forward, named with <InlineCode>--events</InlineCode> or taken whole with{" "}
          <InlineCode>--all-snapshot</InlineCode> (snapshot events) or{" "}
          <InlineCode>--all-thin</InlineCode> (thin events), and the CLI prints a webhook signing
          secret for your handler. <InlineCode>whk tunnel --endpoint</InlineCode> forwards whatever
          reaches the endpoint whose URL the provider has, from any provider, and the endpoint keeps
          it while the tunnel is closed. Without <InlineCode>--endpoint</InlineCode>, the command
          makes a new endpoint each time.
        </p>
        <div className="grid md:grid-cols-2 gap-4 mb-4">
          <CodeSample
            label="Stripe CLI: Stripe events, while the command runs"
            language="shell"
            code={
              "stripe listen \\\n  --events checkout.session.completed,invoice.paid \\\n  --forward-to http://localhost:3000/api/webhooks/stripe"
            }
          />
          <CodeSample
            label="webhooks.cc: any provider, kept while it is not running"
            language="shell"
            code={"whk tunnel 3000 --endpoint <slug>"}
          />
        </div>
        <p className="text-sm text-muted-foreground mb-10">
          Flags from Stripe&apos;s{" "}
          <a
            href="https://docs.stripe.com/cli/listen"
            className="font-semibold hover:text-primary transition-colors"
            rel="noopener"
          >
            stripe listen reference
          </a>
          . For the whole Stripe workflow, from a test-mode endpoint to signed events in CI, see{" "}
          <Link
            href="/docs/guides/test-stripe-webhooks"
            className="font-semibold text-primary hover:underline"
          >
            how to test Stripe webhooks locally
          </Link>
          .
        </p>

        <ComparisonCTA compact />

        {/* Key differences */}
        <h2 className="text-2xl font-bold mb-4">Key differences</h2>
        <div className="space-y-6 mb-10">
          <Card>
            <h3 className="text-lg font-bold mb-2">
              One platform for Stripe, GitHub, Clerk, Shopify, and inbound email
            </h3>
            <p className="text-muted-foreground">
              Modern apps rarely receive webhooks from Stripe alone; they also handle Clerk or
              WorkOS auth hooks, GitHub or Vercel deploy hooks, and Resend or Postmark email events.
              Instead of juggling separate tunnels and provider CLIs,{" "}
              <InlineCode>{"whk tunnel 3000 --endpoint <slug>"}</InlineCode> forwards any
              provider&apos;s HTTP webhooks to your local server, and the endpoint checks their
              signatures once you give it the provider&apos;s signing secret, while inbound emails
              sent to <InlineCode>{"{slug}"}@mailhooks.cc</InlineCode> are captured with OTP
              extraction and can be forwarded to your server as signed JSON or asserted in tests via
              the SDK.
            </p>
          </Card>

          <Card>
            <h3 className="text-lg font-bold mb-2">
              Deterministic CI tests without a background CLI daemon
            </h3>
            <p className="text-muted-foreground">
              Running <InlineCode>stripe listen</InlineCode> inside GitHub Actions requires Stripe
              API keys, a background WebSocket process, and network round-trips. With{" "}
              <InlineCode>@webhooks-cc/sdk</InlineCode>, your Vitest or Playwright test calls{" "}
              <InlineCode>
                {
                  "client.sendTo(url, { provider: 'stripe', template: 'checkout.session.completed', secret })"
                }
              </InlineCode>{" "}
              to post a payload signed with the exact <InlineCode>t=...,v1=...</InlineCode>{" "}
              HMAC-SHA256 format that <InlineCode>stripe.webhooks.constructEvent()</InlineCode>{" "}
              expects.
            </p>
          </Card>

          <Card>
            <h3 className="text-lg font-bold mb-2">
              Persistent capture when your laptop is closed
            </h3>
            <p className="text-muted-foreground">
              When you stop <InlineCode>stripe listen</InlineCode>, local forwarding stops. A
              webhooks.cc endpoint URL stays live 24/7 for your staging or sandbox environment,
              captures every delivery with headers and timing, and lets any teammate inspect or
              replay a payload to their own <InlineCode>localhost</InlineCode> with one click.
            </p>
          </Card>
        </div>

        {/* When to choose */}
        <div className="grid md:grid-cols-2 gap-4 mb-10">
          <Card>
            <h2 className="text-xl font-bold mb-3">Choose webhooks.cc when you need</h2>
            <ul className="list-disc list-inside text-muted-foreground space-y-1.5">
              <li>A Stripe-CLI-style workflow across every webhook provider and email</li>
              <li>Signed Stripe, GitHub, Shopify, and Clerk payloads in CI without a tunnel</li>
              <li>A permanent URL that captures webhooks while your terminal is closed</li>
              <li>Shared staging endpoints for your team (from $12/seat/mo)</li>
              <li>MCP tools so Claude Code or Cursor can trigger and inspect webhooks</li>
            </ul>
          </Card>
          <Card>
            <h2 className="text-xl font-bold mb-3">Choose Stripe CLI when you need</h2>
            <ul className="list-disc list-inside text-muted-foreground space-y-1.5">
              <li>Direct WebSocket streaming from your Stripe account with zero URL setup</li>
              <li>Triggering real test-mode objects inside Stripe&apos;s API via stripe trigger</li>
              <li>Stripe-only local development where no other webhook providers are used</li>
              <li>Managing Stripe resources and logs from the terminal</li>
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
            href="/webhooks/stripe"
            className="font-semibold hover:text-primary transition-colors"
          >
            Stripe Webhook Tester
          </Link>
          {" · "}
          <Link
            href="/compare/ngrok"
            className="font-semibold hover:text-primary transition-colors"
          >
            ngrok alternative
          </Link>
          {" · "}
          <Link
            href="/compare/hookdeck"
            className="font-semibold hover:text-primary transition-colors"
          >
            Hookdeck alternative
          </Link>
          {" · "}
          <Link href="/compare/svix" className="font-semibold hover:text-primary transition-colors">
            Svix alternative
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
