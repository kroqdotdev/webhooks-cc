import { signInHref, signUpHref } from "@/lib/signup-source";
import { GITHUB_REPO_URL, STARS_FLOOR } from "@/lib/github";
import { GitHubIcon } from "@/components/ui/icons";
import Link from "next/link";
import { CookieSettingsLink } from "@/components/providers/cookie-consent";
import { SiteHeader } from "@/components/nav/site-header";
import { StartFreeCTA } from "@/components/landing/start-free-cta";
import {
  Zap,
  Eye,
  Terminal,
  ArrowRight,
  Check,
  Bot,
  Reply,
  Users,
  Star,
  Mail,
  Webhook,
} from "lucide-react";
import { InstallCards } from "@/components/landing/install-cards";
import { FAQAccordion } from "@/components/landing/faq-accordion";
import { PricingCTA } from "@/components/landing/pricing-cta";
import { PricingPlans } from "@/components/landing/pricing-plans";
import { IS_IT_FREE_FAQ, TEAM_QUOTA_FAQ } from "@/lib/pricing-faq";
import { LandingDashboard } from "@/components/landing/landing-dashboard";
import { ProviderStrip } from "@/components/landing/provider-strip";
import { createPageMetadata } from "@/lib/seo";
import { TEMPLATE_PROVIDER_COUNT } from "@/lib/provider-count";
import { TOOLS, toolPath } from "@/lib/tools/catalog";
import { mailhooksUrl } from "@/lib/mailhooks-seo";
import {
  JsonLd,
  softwareApplicationSchema,
  websiteSchema,
  faqSchema,
  howToSchema,
  type FAQItem,
} from "@/lib/schemas";
import { createClient } from "@supabase/supabase-js";
import { Card } from "@/components/ui/card";
import { CodeBox } from "@/components/ui/code";

export const revalidate = 600; // re-render landing page every 10 min to pick up fresh site_stats

export const metadata = createPageMetadata({
  title: "Webhook Tester: Free Online Webhook URL, CLI, SDK & MCP",
  description:
    "Get a live webhook URL the moment you land, no signup. Inspect requests live, sign up free for 50 requests/day, and let AI agents start without an account.",
  path: "/",
  keywords: [
    "webhook tester",
    "free webhook url",
    "webhook testing",
    "test webhooks online",
    "instant webhook url",
    "webhook inspector",
    "webhook debugger",
    "capture webhooks",
    "webhook to localhost",
    "free webhook testing tool",
  ],
});

interface GitHubRepoResponse {
  stargazers_count: number;
}

async function getStarCount(): Promise<number | null> {
  try {
    const res = await fetch("https://api.github.com/repos/kroqdotdev/webhooks-cc", {
      next: { revalidate: 3600 },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as GitHubRepoResponse;
    return typeof data?.stargazers_count === "number" ? data.stargazers_count : null;
  } catch {
    return null;
  }
}

interface SiteStats {
  total_webhooks: number;
  total_endpoints: number;
  total_users: number;
}

// Untyped client for site_stats (not in generated Database type yet).
// Cached at module scope so it's reused across renders.
let _statsClient: ReturnType<typeof createClient> | null = null;
function getStatsClient() {
  if (_statsClient) return _statsClient;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  _statsClient = createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  return _statsClient;
}

function isSiteStats(value: unknown): value is SiteStats {
  const stats = value as Partial<SiteStats> | null;
  return (
    typeof stats?.total_webhooks === "number" &&
    typeof stats.total_endpoints === "number" &&
    typeof stats.total_users === "number"
  );
}

// The Docker image is built without the service-role key, so the page
// prerendered into it would ship without the counters until the first
// revalidation, up to ten minutes after the build. Without the key, read the
// public stats route of the deployment the build is for instead. A failure
// is logged so it shows up in the build log rather than as a page without
// counters.
async function getPublicSiteStats(): Promise<SiteStats | null> {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL;
  if (!appUrl) return null;
  try {
    const res = await fetch(new URL("/api/stats", appUrl), {
      next: { revalidate },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      console.warn(`[landing] /api/stats at ${appUrl} returned ${res.status}; no counters`);
      return null;
    }
    const data: unknown = await res.json();
    if (isSiteStats(data)) return data;
    console.warn(`[landing] /api/stats at ${appUrl} returned an unexpected shape; no counters`);
    return null;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[landing] could not read /api/stats at ${appUrl}: ${reason}; no counters`);
    return null;
  }
}

async function getSiteStats(): Promise<SiteStats | null> {
  try {
    const supabase = getStatsClient();
    if (!supabase) return getPublicSiteStats();
    const { data, error } = await supabase
      .from("site_stats")
      .select("total_webhooks, total_endpoints, total_users")
      .eq("id", 1)
      .single();
    if (error || !data) return null;
    return data as SiteStats;
  } catch {
    return null;
  }
}

// The guides the home page links to: the walkthroughs people search for.
const LANDING_GUIDES = [
  {
    href: "/docs/guides/test-stripe-webhooks",
    title: "Test Stripe webhooks locally",
    summary: "Signed checkout and invoice events on localhost and in CI.",
  },
  {
    href: "/docs/guides/test-github-webhooks",
    title: "Test GitHub webhooks",
    summary: "Signed push, pull request and ping events for your handler.",
  },
  {
    href: "/docs/guides/test-shopify-webhooks",
    title: "Test Shopify webhooks",
    summary: "Signed order and product events without a Shopify admin.",
  },
  {
    href: "/docs/guides/test-webhooks-locally",
    title: "Test webhooks on localhost",
    summary: "Capture, forward, replay and debug without deploying.",
  },
  {
    href: "/docs/guides/verify-webhook-signatures",
    title: "Verify webhook signatures",
    summary: "HMAC-SHA256, Ed25519 and RSA checks, provider by provider.",
  },
  {
    href: "/docs/guides/test-signup-emails-playwright",
    title: "Playwright email testing",
    summary: "Signup, magic link and password reset emails in end-to-end tests.",
  },
] as const;

const LANDING_FAQ: FAQItem[] = [
  {
    question: "What is a webhook tester?",
    answer: `A webhook tester gives you a URL that records every HTTP request sent to it, so you can see exactly what a service such as Stripe or GitHub sends: the method, headers, body and query string. webhooks.cc is a free webhook tester that also captures email, forwards requests to localhost with the whk CLI, sends signed test webhooks for ${TEMPLATE_PROVIDER_COUNT} providers, and lets tests and coding agents wait for a request through its SDKs and MCP server.`,
  },
  {
    question: "Do I need an account to test webhooks?",
    answer:
      "No. This page gives you a live guest webhook URL the moment you arrive: 25 requests, valid for 12 hours, no signup. When you want to keep it, create a free account, one click with GitHub or Google or a short email-and-password sign-up: your endpoint becomes permanent and you get 50 requests/day, unlimited endpoints, and 7-day history.",
  },
  {
    question: "What do I get when I sign up free?",
    answer:
      "Everything on the free plan, no credit card: one click via GitHub or Google, or sign up with an email and password (confirm the email and you are in). You keep your guest endpoint and get 50 requests/day, unlimited endpoints, 7-day request history, mock responses, request replay, signed provider test webhooks, email capture, forwarding, and full CLI, SDK & MCP access.",
  },
  {
    question: "Can webhooks.cc receive emails?",
    answer:
      "Yes. Every endpoint on a free or paid account has an email address, your-slug@mailhooks.cc. Emails show up next to your webhooks with the one-time code and link picked out and the SPF, DKIM and DMARC results. Layouts can read fields, line items and CSV, Excel or PDF attachments out of each email, and destinations post it to your server as signed JSON, to Slack or Discord, or to Google Sheets. An email counts as one request. Guest endpoints receive HTTP requests only. mailhooks.cc is the mail-first front door to the same account.",
  },
  {
    question: "How do I test webhooks locally?",
    answer:
      "Run whk tunnel 3000. The CLI creates a public endpoint and forwards every incoming webhook to your local port, with method, headers, and body intact. No port forwarding or ngrok needed.",
  },
  {
    question: "What is a webhook CLI tunnel?",
    answer:
      "A tunnel streams HTTP requests from a public URL to your local machine. webhooks.cc creates the endpoint, receives the webhook, and replays it to localhost over SSE. Your local server handles it as if the sender called it directly.",
  },
  {
    question: "How do I test webhooks in TypeScript, Python or Go?",
    answer:
      "Install @webhooks-cc/sdk, create an endpoint, and call client.requests.waitFor() with composable matchers. Assert on method, headers, or body fields. Works with Vitest, Jest, and any Node.js test runner. The Python SDK (pip install webhooks-cc, with pytest fixtures) and the Go SDK (go get webhooks.cc/go) have the same waits, matchers and signed sends.",
  },
  {
    question: "Can I send signed Stripe, GitHub, Shopify, and Twilio webhooks?",
    answer: `Yes. Use the Send button in the dashboard and select a provider template. webhooks.cc generates realistic payloads and signature headers for ${TEMPLATE_PROVIDER_COUNT} providers so you can test your verification code end-to-end.`,
  },
  {
    question: "How do I inspect webhook payloads?",
    answer:
      "Send a webhook to your endpoint URL and open the dashboard. Each request shows method, headers, body (auto-formatted JSON and XML), query parameters, IP, and timestamp. Export as JSON or CSV.",
  },
  IS_IT_FREE_FAQ,
  TEAM_QUOTA_FAQ,
  {
    question: "How do I connect an AI coding agent?",
    answer:
      "Add the remote MCP server at https://webhooks.cc/mcp to Claude Code, Cursor, VS Code, Codex, claude.ai or ChatGPT and approve it once in your browser, with no key or code to copy. Your agent creates endpoints, sends signed test webhooks and inspects what arrives, through natural language. To send straight to a handler on your machine, run the local server with npx @webhooks-cc/mcp instead.",
  },
];

const FOOTER_PROVIDERS = [
  { href: "/webhooks/stripe", label: "Stripe webhooks" },
  { href: "/webhooks/github", label: "GitHub webhooks" },
  { href: "/webhooks/shopify", label: "Shopify webhooks" },
  { href: "/webhooks/slack", label: "Slack webhooks" },
  { href: "/webhooks/paypal", label: "PayPal webhooks" },
  { href: "/webhooks", label: "All providers" },
];

/**
 * Counts shown under the hero only once they help: a small number reads as a
 * weakness next to "the fastest way to test webhooks". Webhooks captured is
 * large from early on, so it has no floor.
 */
const SOCIAL_PROOF_FLOOR = { users: 1000, endpoints: 1000 };

export default async function Home() {
  const [stars, stats] = await Promise.all([getStarCount(), getSiteStats()]);

  return (
    // group/landing: sections that only make sense to a guest hide once the signed-in band shows.
    <main className="group/landing min-h-screen">
      <JsonLd data={websiteSchema()} />
      <JsonLd data={softwareApplicationSchema()} />
      <JsonLd data={faqSchema(LANDING_FAQ)} />
      <JsonLd
        data={howToSchema({
          name: "How to test a webhook in seconds",
          description:
            "Get a live webhook URL without an account, point any service at it, and inspect every request in a real-time dashboard.",
          totalTime: "PT1M",
          steps: [
            {
              name: "Get a URL",
              text: "Open webhooks.cc: a live guest webhook URL is created the moment the page loads. One click with GitHub or Google makes it permanent, or sign up with an email and password.",
            },
            {
              name: "Point your service",
              text: "Configure Stripe, GitHub, or any service to send webhooks to your URL.",
            },
            {
              name: "See what arrives",
              text: "Headers, body, and query params appear live in the dashboard. Forward to localhost or assert in tests.",
            },
          ],
        })}
      />

      <SiteHeader
        mobileLinks={[
          { href: "/webhooks", label: "Providers" },
          { href: "/compare", label: "Compare" },
        ]}
      >
        <nav
          aria-label="Sections"
          className="hidden lg:flex items-center gap-4 text-sm font-medium"
        >
          <Link href="/webhooks" className="text-muted-foreground hover:text-foreground">
            Providers
          </Link>
          <Link href="/compare" className="text-muted-foreground hover:text-foreground">
            Compare
          </Link>
        </nav>
      </SiteHeader>

      {/* Hero: the landing screen IS the dashboard, webhook.site style */}
      {/* A signed-in visitor gets a compact band instead of the full-height frame. */}
      <section className="h-[calc(100svh-3.5rem-var(--ann-h,0px))] has-[[data-landing-signed-in]]:h-auto flex flex-col">
        {/* Title strip inside the app chrome: the page's H1 lives here */}
        <div className="shrink-0 border-b bg-muted px-4 py-3 md:py-5 text-center">
          <h1 className="text-2xl md:text-4xl font-bold tracking-tight leading-tight">
            The fastest way to <span className="text-primary">test webhooks</span>
          </h1>
          <p className="hidden md:block group-has-[[data-landing-signed-in]]/landing:hidden! text-base text-muted-foreground mt-2">
            webhooks.cc is a free webhook tester: point any service at the URL below and watch each
            request arrive. No signup, no credit card.{" "}
            <Link
              href={signUpHref("page:/")}
              className="font-bold text-foreground hover:text-primary"
            >
              Sign up free
            </Link>{" "}
            to keep it.
          </p>
        </div>

        {/* The dashboard fills the rest of the first viewport: a real endpoint, created on page load */}
        <div className="flex-1 min-h-[440px] has-[[data-landing-signed-in]]:flex-none has-[[data-landing-signed-in]]:min-h-0">
          <LandingDashboard />
        </div>
      </section>

      {/* One-click free upgrade: first thing below the app screen (guests only) */}
      <section className="py-16 px-4 group-has-[[data-landing-signed-in]]/landing:hidden">
        <div className="max-w-6xl mx-auto flex flex-col items-center gap-8">
          <div className="text-center max-w-2xl">
            <h2 className="text-3xl md:text-4xl font-bold mb-3">One click keeps your endpoint</h2>
            <p className="text-lg text-muted-foreground">
              The URL above is a guest endpoint. Sign in with GitHub or Google (a single click) or
              with an email and password, no credit card, and it becomes a permanent free endpoint
              with everything below.
            </p>
          </div>

          <div className="grid md:grid-cols-2 gap-6 w-full max-w-3xl">
            <Card>
              <p className="text-xs font-bold text-muted-foreground mb-3">
                Guest URL: what you have now
              </p>
              <ul className="space-y-2 text-sm">
                {[
                  "25 requests total",
                  "Expires after 12 hours",
                  "One endpoint, this browser only",
                ].map((item) => (
                  <li key={item} className="flex items-center gap-2 text-muted-foreground">
                    <span className="h-1.5 w-1.5 bg-muted-foreground shrink-0" aria-hidden />
                    {item}
                  </li>
                ))}
              </ul>
            </Card>

            <Card className="border-primary relative">
              <div className="absolute -top-3 right-4 md:-right-3 bg-primary text-primary-foreground px-3 py-1 text-sm font-bold border rounded-md shadow-surface">
                1 click away
              </div>
              <p className="text-xs font-bold text-muted-foreground mb-3">
                Free account: GitHub, Google, or email
              </p>
              <ul className="space-y-2 text-sm">
                {[
                  "Keep this exact endpoint, forever",
                  "50 requests/day, unlimited endpoints",
                  "7-day request history",
                  "Mock responses & request replay",
                  "An email address for every endpoint",
                  "Signed Stripe, GitHub, Shopify test webhooks",
                  "CLI tunnel, plus full SDK & MCP access",
                ].map((item) => (
                  <li key={item} className="flex items-center gap-2">
                    <Check className="h-4 w-4 text-primary shrink-0" />
                    {item}
                  </li>
                ))}
              </ul>
            </Card>
          </div>

          <StartFreeCTA size="lg" align="center" goCta={null} />
          <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-sm text-muted-foreground">
            {stats && stats.total_users >= SOCIAL_PROOF_FLOOR.users ? (
              <span className="font-semibold">
                <span className="text-foreground">{stats.total_users.toLocaleString()}</span>{" "}
                developers
              </span>
            ) : null}
            {stats && stats.total_endpoints >= SOCIAL_PROOF_FLOOR.endpoints ? (
              <span className="font-semibold">
                <span className="text-foreground">{stats.total_endpoints.toLocaleString()}</span>{" "}
                endpoints created
              </span>
            ) : null}
            {stats && stats.total_webhooks > 0 ? (
              <span className="font-semibold">
                <span className="text-foreground">{stats.total_webhooks.toLocaleString()}</span>{" "}
                webhooks captured
              </span>
            ) : null}
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold hover:text-foreground"
            >
              <GitHubIcon aria-hidden className="inline-block h-3.5 w-3.5 -mt-0.5 mr-1.5" />
              Open source
              {typeof stars === "number" && stars >= STARS_FLOOR ? (
                <>
                  {" "}
                  &middot; <Star className="inline-block h-3.5 w-3.5 -mt-0.5" />{" "}
                  <span className="text-foreground">{stars.toLocaleString()}</span> on GitHub
                </>
              ) : (
                <>: star it on GitHub</>
              )}
            </a>
          </div>
        </div>
      </section>

      {/* How it works */}
      <section className="py-20 px-4 bg-muted">
        <div className="max-w-6xl mx-auto">
          <h2 className="text-3xl md:text-4xl font-bold mb-12">How the webhook tester works</h2>
          <div className="grid md:grid-cols-3 gap-8">
            {[
              {
                step: "1",
                title: "Get a URL",
                description:
                  "One click on this page gives you one, no account needed. GitHub or Google makes it permanent, or sign up with an email and password.",
              },
              {
                step: "2",
                title: "Point your service",
                description:
                  "Configure Stripe, GitHub, or any service to send webhooks to your URL.",
              },
              {
                step: "3",
                title: "See what arrives",
                description:
                  "Headers, body and query params show up live. Forward to localhost or assert in tests.",
              },
            ].map((item) => (
              <div key={item.step} className="flex gap-4">
                <div className="w-10 h-10 border rounded-md bg-primary text-primary-foreground flex items-center justify-center font-bold text-lg shrink-0 shadow-surface">
                  {item.step}
                </div>
                <div>
                  <h3 className="font-bold text-lg mb-1">{item.title}</h3>
                  <p className="text-muted-foreground text-sm">{item.description}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Features */}
      <section className="py-20 px-4">
        <div className="max-w-6xl mx-auto">
          <h2 className="text-3xl md:text-4xl font-bold mb-4">
            Webhook tools that fit how you build
          </h2>
          <p className="text-xl text-muted-foreground mb-12 max-w-2xl">
            Use the dashboard, the CLI, the SDK, or your AI agent. Same webhooks, your workflow.
          </p>

          {/* Phones show the titles only, two to a row, to keep the page short. */}
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3 md:gap-6 max-md:[&_.ui-card>p]:hidden max-md:[&_h3]:text-base max-md:[&_h3]:mb-0">
            <Card interactive>
              <div className="w-12 h-12 border rounded-md flex items-center justify-center mb-4 shadow-surface bg-muted">
                <Eye className="h-6 w-6 text-foreground" />
              </div>
              <h3 className="font-bold text-xl mb-2">See requests the moment they arrive</h3>
              <p className="text-muted-foreground">
                Headers, body, query params: formatted, searchable, and exportable as JSON or CSV.
                Live updates, no refresh needed.
              </p>
            </Card>

            <Card interactive>
              <div className="w-12 h-12 border rounded-md flex items-center justify-center mb-4 shadow-surface bg-muted">
                <Zap className="h-6 w-6 text-foreground" />
              </div>
              <h3 className="font-bold text-xl mb-2">Send signed provider test webhooks</h3>
              <p className="text-muted-foreground">
                Realistic payloads with correct signature headers for{" "}
                <Link href="/webhooks/stripe" className="text-primary font-bold hover:underline">
                  Stripe
                </Link>
                ,{" "}
                <Link href="/webhooks/github" className="text-primary font-bold hover:underline">
                  GitHub
                </Link>
                ,{" "}
                <Link href="/webhooks/shopify" className="text-primary font-bold hover:underline">
                  Shopify
                </Link>
                , and{" "}
                <Link href="/webhooks" className="text-primary font-bold hover:underline">
                  30+ more
                </Link>
                . Test your verification code end-to-end.
              </p>
            </Card>

            <Card interactive>
              <div className="w-12 h-12 border rounded-md bg-muted flex items-center justify-center mb-4 shadow-surface">
                <Reply className="h-6 w-6" />
              </div>
              <h3 className="font-bold text-xl mb-2">Return custom mock responses</h3>
              <p className="text-muted-foreground">
                Set status codes, headers, and body per endpoint, pick one by rules, and fill in{" "}
                <code className="font-mono font-bold">{"{{ placeholders }}"}</code> from the
                request. Changes take effect instantly, with no deploy and no restart.
              </p>
            </Card>

            <Card interactive>
              <div className="w-12 h-12 border rounded-md flex items-center justify-center mb-4 shadow-surface bg-muted">
                <Terminal className="h-6 w-6 text-foreground" />
              </div>
              <h3 className="font-bold text-xl mb-2">Forward to localhost. Assert in CI.</h3>
              <p className="text-muted-foreground">
                <code className="font-mono font-bold">whk tunnel</code> forwards webhooks to your
                local port. The TypeScript, Python and Go SDKs wait for events and assert payload
                shape in your test suite.
              </p>
            </Card>

            <Card interactive>
              <div className="w-12 h-12 border rounded-md flex items-center justify-center mb-4 shadow-surface bg-muted">
                <Bot className="h-6 w-6 text-foreground" />
              </div>
              <h3 className="font-bold text-xl mb-2">Let your AI agent debug webhooks</h3>
              <p className="text-muted-foreground">
                Connect Claude Code, Cursor, VS Code, Codex, claude.ai or ChatGPT to the remote MCP
                server with one approval. Your agent creates endpoints, sends tests, and inspects
                requests through natural language.
              </p>
            </Card>

            <Card interactive>
              <div className="w-12 h-12 border rounded-md flex items-center justify-center mb-4 shadow-surface bg-muted">
                <Users className="h-6 w-6 text-foreground" />
              </div>
              <h3 className="font-bold text-xl mb-2">
                Collaborate with your team{" "}
                <span className="inline-block text-xs bg-secondary text-secondary-foreground px-2 py-0.5 border rounded-md align-middle shadow-surface">
                  Teams
                </span>
              </h3>
              <p className="text-muted-foreground">
                Invite members, share endpoints, and debug webhooks together. Create teams with
                scoped roles and a shared endpoint view.
              </p>
            </Card>
          </div>
          <div className="mt-16">
            <h3 className="text-2xl md:text-3xl font-bold mb-3">Catch the emails too</h3>
            <p className="text-lg text-muted-foreground mb-8 max-w-2xl">
              Every endpoint on an account also has an email address. Test the emails your app
              sends, or turn inbound mail into signed JSON, Google Sheets rows or chat messages.
              Reading orders, bookings or reports out of mail and its attachments? Start at{" "}
              <a href={mailhooksUrl("/")} className="text-primary font-bold hover:underline">
                mailhooks.cc
              </a>
              , the mail-first side of the same account.
            </p>

            <div className="grid md:grid-cols-2 gap-6">
              <Card interactive className="block group" render={<Link href="/email-testing" />}>
                <div className="w-12 h-12 border rounded-md flex items-center justify-center mb-4 shadow-surface bg-muted">
                  <Mail className="h-6 w-6 text-foreground" />
                </div>
                <h4 className="font-bold text-xl mb-2 group-hover:text-primary transition-colors">
                  Test signup, login and reset emails
                </h4>
                <p className="text-muted-foreground mb-4">
                  Read one-time codes and magic links, preview the HTML safely, and check SPF, DKIM
                  and DMARC. Add a <code className="font-mono font-bold">+tag</code> per test run.
                </p>
                <span className="text-sm font-bold">
                  Email testing
                  <ArrowRight className="inline-block ml-1 h-4 w-4" />
                </span>
              </Card>

              <Card interactive className="block group" render={<Link href="/email-to-webhook" />}>
                <div className="w-12 h-12 border rounded-md flex items-center justify-center mb-4 shadow-surface bg-muted">
                  <Webhook className="h-6 w-6 text-foreground" />
                </div>
                <h4 className="font-bold text-xl mb-2 group-hover:text-primary transition-colors">
                  Turn inbound email into a webhook
                </h4>
                <p className="text-muted-foreground mb-4">
                  Every email posted to your URL as parsed JSON, signed with Standard Webhooks
                  headers and retried for about a day until your server accepts it.
                </p>
                <span className="text-sm font-bold">
                  Email to webhook
                  <ArrowRight className="inline-block ml-1 h-4 w-4" />
                </span>
              </Card>
            </div>
          </div>
        </div>
      </section>

      {/* Providers */}
      <ProviderStrip />

      {/* Workflow: install + code */}
      <section className="py-20 px-4">
        <div className="max-w-6xl mx-auto">
          <h2 className="text-3xl md:text-4xl font-bold mb-4">From terminal to test suite</h2>
          <p className="text-xl text-muted-foreground max-w-2xl">
            Install the CLI, an SDK, or the MCP server, then script every part of the webhook
            lifecycle.
          </p>

          <InstallCards />

          <CodeBox className="mt-6 overflow-x-auto">
            <pre className="text-sm md:text-base">
              <code>
                <span className="text-muted-foreground"># Send manually with curl</span>
                {"\n"}
                <span className="text-primary">$</span> curl -X POST https://go.webhooks.cc/w/abc123
                \{"\n"}
                {"  "}-H{" "}
                <span className="text-code-string">&quot;Content-Type: application/json&quot;</span>{" "}
                \{"\n"}
                {"  "}-d{" "}
                <span className="text-code-string">
                  &apos;{`{"event": "payment.success", "amount": 4999}`}&apos;
                </span>
                {"\n\n"}
                <span className="text-muted-foreground">
                  # Or send a signed provider template in TypeScript
                </span>
                {"\n"}
                <span className="text-code-keyword">
                  await
                </span> client.endpoints.sendTemplate(slug, {"{"}
                {"\n"}
                {"  "}provider: <span className="text-code-string">&quot;stripe&quot;</span>,{"\n"}
                {"  "}template:{" "}
                <span className="text-code-string">&quot;checkout.session.completed&quot;</span>,
                {"\n"}
                {"  "}secret: <span className="text-code-string">&quot;whsec_test_123&quot;</span>,
                {"\n"}
                {"}"});
                {"\n\n"}
                <span className="text-muted-foreground"># Wait for it in your tests</span>
                {"\n"}
                <span className="text-code-keyword">const</span> req ={" "}
                <span className="text-code-keyword">await</span> client.requests.waitFor(slug, {"{"}{" "}
                {"\n"}
                {"  "}timeout: <span className="text-code-string">&quot;30s&quot;</span>,{"\n"}
                {"  "}match: matchHeader(
                <span className="text-code-string">&quot;stripe-signature&quot;</span>),{"\n"}
                {"}"});
              </code>
            </pre>
          </CodeBox>
        </div>
      </section>

      {/* Pricing */}
      <section id="pricing" className="py-20 px-4 scroll-mt-20">
        <div className="max-w-6xl mx-auto">
          <div className="mb-12 max-w-2xl">
            <h2 className="text-3xl md:text-4xl font-bold mb-4">Straightforward pricing</h2>
            <p className="text-xl text-muted-foreground">
              Every plan has the full toolset. Pro raises the limits; Business adds attachment
              parsing, more layouts, custom domains, file drops and longer retention. Add Teams when
              you need to work together.
            </p>
          </div>

          <PricingPlans />
          <p className="mt-6">
            <Link
              href="/pricing"
              className="inline-flex items-center gap-1 font-bold text-primary hover:underline"
            >
              Extra requests, annual billing and pricing questions
              <ArrowRight className="h-4 w-4" aria-hidden />
            </Link>
          </p>
        </div>
      </section>

      {/* Compare */}
      <section className="py-20 px-4 bg-muted">
        <div className="max-w-6xl mx-auto">
          <h2 className="text-3xl md:text-4xl font-bold mb-4">See how we compare</h2>
          <p className="text-xl text-muted-foreground mb-12 max-w-2xl">
            Honest, developer-focused comparisons against popular alternatives.
          </p>

          {/* Phones show three comparisons and a link to the rest. */}
          <div className="grid md:grid-cols-3 gap-6 max-md:[&>*:nth-child(n+4)]:hidden">
            {[
              {
                href: "/compare/webhook-site",
                title: "vs Webhook.site",
                summary: "SDKs, MCP, and email parsing vs established browser-based inspection.",
              },
              {
                href: "/compare/ngrok",
                title: "vs ngrok",
                summary: "Webhook testing platform vs general-purpose tunnel.",
              },
              {
                href: "/compare/requestbin",
                title: "vs RequestBin",
                summary: "Focused webhook testing vs Pipedream Workflows, closing in March 2027.",
              },
              {
                href: "/compare/hookdeck",
                title: "vs Hookdeck",
                summary: "Development testing tool vs production webhook infrastructure.",
              },
              {
                href: "/compare/beeceptor",
                title: "vs Beeceptor",
                summary: "Webhook inspection + SDK + MCP vs API mocking-first workflows.",
              },
              {
                href: "/compare/smee",
                title: "vs Smee.io",
                summary: "Full testing platform vs the Probot team's lightweight webhook proxy.",
              },
              {
                href: "/compare/mailtrap",
                title: "vs Mailtrap",
                summary: "Real addresses with waits and code extraction vs a sandbox SMTP inbox.",
              },
              {
                href: "/compare/mailosaur",
                title: "vs Mailosaur",
                summary: "Email testing on a free plan vs a paid email and SMS testing suite.",
              },
              {
                href: "/compare/mailslurp",
                title: "vs MailSlurp",
                summary: "One tool for webhooks and email vs an inbox API with SMS and IMAP.",
              },
            ].map((item) => (
              <Card
                interactive
                key={item.href}
                className="block transition-colors hover:bg-muted group"
                render={<Link href={item.href} />}
              >
                <h3 className="font-bold text-xl mb-2">{item.title}</h3>
                <p className="text-muted-foreground mb-4">{item.summary}</p>
                <span className="inline-flex items-center text-sm font-semibold group-hover:underline">
                  Read comparison
                  <ArrowRight className="ml-1 h-4 w-4" />
                </span>
              </Card>
            ))}
          </div>
          <Link
            href="/compare"
            className="md:hidden mt-6 inline-flex items-center gap-1 font-bold text-primary hover:underline"
          >
            All comparisons
            <ArrowRight className="h-4 w-4" />
          </Link>
        </div>
      </section>

      {/* Guides and free tools: the pages people search for by name */}
      <section className="py-20 px-4">
        <div className="max-w-6xl mx-auto grid gap-12 lg:grid-cols-[3fr_2fr]">
          <div>
            <h2 className="text-3xl md:text-4xl font-bold mb-4">Guides</h2>
            <p className="text-lg text-muted-foreground mb-8 max-w-2xl">
              Step-by-step walkthroughs with code you can run.
            </p>
            <ul className="grid sm:grid-cols-2 gap-x-8 border-t">
              {LANDING_GUIDES.map((guide) => (
                <li key={guide.href} className="border-b">
                  <Link href={guide.href} className="group block py-4">
                    <span className="font-bold group-hover:text-primary transition-colors">
                      {guide.title}
                    </span>
                    <span className="block text-sm text-muted-foreground mt-1">
                      {guide.summary}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h2 className="text-3xl md:text-4xl font-bold mb-4">Free tools</h2>
            <p className="text-lg text-muted-foreground mb-8">
              Most run in your browser. The webhook sender and the Zapier tester send your request
              through our server, which does not store or log it.
            </p>
            <ul className="border-t">
              {TOOLS.map((tool) => (
                <li key={tool.slug} className="border-b">
                  {/* A full page load: each tool needs its own address's CSP (lib/tools/csp.ts). */}
                  <a href={toolPath(tool.slug)} className="group block py-4">
                    <span className="font-bold group-hover:text-primary transition-colors">
                      {tool.name}
                    </span>
                    <span className="block text-sm text-muted-foreground mt-1">{tool.summary}</span>
                  </a>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      {/* FAQ */}
      <section id="faq" className="py-20 px-4 scroll-mt-20">
        <div className="max-w-3xl mx-auto">
          <h2 className="text-3xl md:text-4xl font-bold mb-4">Questions</h2>
          <p className="text-xl text-muted-foreground mb-10">
            Common questions about webhooks.cc, answered.
          </p>
          <FAQAccordion items={LANDING_FAQ} />
        </div>
      </section>

      {/* CTA */}
      <section className="py-20 px-4">
        <div className="max-w-6xl mx-auto">
          <Card interactive className="bg-foreground text-background text-center py-16">
            <h2 className="text-3xl md:text-4xl font-bold mb-4">
              Your next webhook is one URL away
            </h2>
            <p className="text-xl opacity-80 mb-8 max-w-xl mx-auto">
              Create an endpoint, point your service at it, and see what arrives. Free forever.
            </p>
            <div className="flex justify-center">
              <PricingCTA inverted />
            </div>
            <p className="text-sm opacity-80 mt-6">
              No credit card &middot; or scroll up for a guest URL, no account needed
            </p>
          </Card>
        </div>
      </section>

      {/* Footer */}
      <footer className="border-t py-12 px-4">
        <div className="max-w-6xl mx-auto">
          <div className="grid md:grid-cols-3 lg:grid-cols-5 gap-8">
            <div>
              <p className="font-bold text-lg mb-4">webhooks.cc</p>
              <p className="text-muted-foreground text-sm">
                Webhook testing tools for developers. Inspect, forward, test, and automate.
              </p>
            </div>
            <div>
              <p className="font-bold mb-4">Product</p>
              <ul className="space-y-0.5 text-sm">
                <li>
                  <Link
                    href="/docs"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Documentation
                  </Link>
                </li>
                <li>
                  <Link
                    href="/installation"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Installation
                  </Link>
                </li>
                <li>
                  <Link
                    href="/email-testing"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Email testing
                  </Link>
                </li>
                <li>
                  <Link
                    href="/email-to-webhook"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Email to webhook
                  </Link>
                </li>
                <li>
                  <Link
                    href="/share"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Share localhost
                  </Link>
                </li>
                <li>
                  <Link
                    href="/pricing"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Pricing
                  </Link>
                </li>
                <li>
                  <Link
                    href="/for-teams"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Teams
                  </Link>
                </li>
                <li>
                  <Link
                    href="/compare"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Compare
                  </Link>
                </li>
                <li>
                  <Link
                    href="/tools"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Free tools
                  </Link>
                </li>
                {TOOLS.map((tool) => (
                  <li key={tool.slug}>
                    <a
                      href={toolPath(tool.slug)}
                      className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                    >
                      {tool.name}
                    </a>
                  </li>
                ))}
                <li>
                  <Link
                    href={signInHref("page:/")}
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Dashboard
                  </Link>
                </li>
                <li>
                  <Link
                    href="/changelog"
                    prefetch={false}
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Changelog
                  </Link>
                </li>
              </ul>
            </div>
            <div>
              <p className="font-bold mb-4">Providers</p>
              <ul className="space-y-0.5 text-sm">
                {FOOTER_PROVIDERS.map((item) => (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                    >
                      {item.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <p className="font-bold mb-4">Resources</p>
              <ul className="space-y-0.5 text-sm">
                <li>
                  <Link
                    href="/docs/cli"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    CLI Reference
                  </Link>
                </li>
                <li>
                  <Link
                    href="/docs/sdk"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    SDK Reference
                  </Link>
                </li>
                <li>
                  <Link
                    href="/docs/mcp"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    MCP Server
                  </Link>
                </li>
                <li>
                  <Link
                    href="/docs/support"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Support and Security
                  </Link>
                </li>
                <li>
                  <Link
                    href="/blog"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Blog
                  </Link>
                </li>
              </ul>
            </div>
            <div>
              <p className="font-bold mb-4">Legal</p>
              <ul className="space-y-0.5 text-sm">
                <li>
                  <Link
                    href="/privacy"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Privacy Policy
                  </Link>
                </li>
                <li>
                  <Link
                    href="/terms"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Terms of Service
                  </Link>
                </li>
                <li>
                  <Link
                    href="/subprocessors"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Subprocessors
                  </Link>
                </li>
                <li>
                  <CookieSettingsLink className="inline-block py-1.5 text-muted-foreground hover:text-foreground" />
                </li>
                <li>
                  <Link
                    href="/support"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                  >
                    Support
                  </Link>
                </li>
                <li>
                  <a
                    href="https://status.webhooks.cc"
                    className="inline-block py-1.5 text-muted-foreground hover:text-foreground"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Status
                  </a>
                </li>
              </ul>
            </div>
          </div>
          <div className="border-t mt-12 pt-8 text-center text-muted-foreground text-sm">
            <p>&copy; {new Date().getFullYear()} webhooks.cc. All rights reserved.</p>
          </div>
        </div>
      </footer>
    </main>
  );
}
