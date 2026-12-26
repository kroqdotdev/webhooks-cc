import Link from "next/link";
import { createPageMetadata } from "@/lib/seo";
import { ComparisonTable } from "@/components/compare/comparison-table";
import { ComparisonCTA } from "@/components/compare/comparison-cta";
import { CompareFaq } from "@/components/compare/compare-faq";
import { CompareFrame } from "@/components/compare/compare-frame";
import { SeeAlso } from "@/components/compare/see-also";
import { WhenToChoose } from "@/components/compare/when-to-choose";
import { InlineCode } from "@/components/ui/code";
import { Card } from "@/components/ui/card";

const FAQ_ITEMS = [
  {
    question: "What is a good Pinggy alternative for webhook testing?",
    answer:
      "webhooks.cc, when webhooks are the reason you want a tunnel. An endpoint has a fixed URL that captures and keeps every request, whk tunnel --endpoint <slug> forwards each one to localhost, and the SDKs for TypeScript, Python and Go assert on what arrived in CI. Pinggy is the better fit for a plain tunnel with nothing to install, or for TCP and UDP.",
  },
  {
    question: "What is the difference between webhooks.cc and Pinggy?",
    answer:
      "Pinggy is a localhost tunnel you start with one ssh command (HTTP, TCP and TLS; UDP through its CLI), with a Web Debugger that shows and replays live traffic. webhooks.cc is a webhook testing tool whose CLI also tunnels and shares: it stores every webhook whether or not your machine is on, replays it to any URL, and answers senders with mock responses or your local app's own answer.",
  },
  {
    question: "How do the free plans compare?",
    answer:
      "Pinggy's free plan lists a 60-minute tunnel timeout, random subdomains and unlimited data transfer, across HTTP, TCP, UDP and TLS, with request inspection and replay. webhooks.cc's free plan gives whk share a random name ending in -free for 2 hours at a time with 1 GB a month, and captures 50 webhooks a day, kept for 7 days. Pinggy's figures are from pinggy.io in December 2026.",
  },
  {
    question: "Does webhooks.cc work without installing anything, like Pinggy's ssh command?",
    answer:
      "No. Sharing and tunneling use the whk CLI, installed once and signed in with whk auth login. Capturing webhooks needs nothing installed: an endpoint URL works from the browser, the REST API, the SDKs or the MCP server.",
  },
  {
    question: "Can webhooks.cc tunnel TCP or UDP like Pinggy?",
    answer:
      "No. whk share serves web pages over HTTPS and whk tunnel carries webhooks; there are no TCP, UDP or TLS tunnels. For SSH, a database or a game server, Pinggy is the right tool.",
  },
  {
    question: "Which is cheaper for a link that stays the same?",
    answer:
      "Pinggy: Pro is $3 a seat a month billed monthly, or $2.50 billed yearly, and includes one persistent subdomain and custom domain per seat. webhooks.cc Pro is $8 a month with 3 reserved names on sharehooks.cc and 25 GB of shared data, and the same plan raises webhook capture to 100,000 requests a month with 31-day history.",
  },
];

const ROWS = [
  ["Primary purpose", "Webhook testing, with a tunnel and share links", "Localhost tunnels"],
  [
    "Share a local site at a public link",
    "whk share 3000, after installing the CLI",
    "ssh -p 443 -R0:localhost:3000 free.pinggy.io, nothing to install",
  ],
  [
    "Free link",
    "A random -free name on sharehooks.cc",
    "A random name on run.pinggy-free.link, new on reconnect",
  ],
  ["Free session length", "2 hours", "60 minutes"],
  ["Free data", "1 GB a month", "Unlimited data transfer"],
  ["Notice page for browsers on free", "Yes, once a week per browser", "Yes, once per browser"],
  [
    "Stable names, paid",
    "Pro ($8/mo): 3 reserved names, 25 GB a month",
    "Pro ($3/mo per seat): 1 persistent subdomain and custom domain per seat",
  ],
  ["Your own domain", "No (inbound email only, on Business)", "Yes, on Pro"],
  [
    "Restricting who gets in",
    "Passwords on Pro and up (whk share --password)",
    "Basic auth, bearer key and IP whitelist",
  ],
  ["Protocols", "HTTP for webhooks and web pages, plus email; no TCP", "HTTP(S), TCP, UDP and TLS"],
  [
    "Webhook capture & history",
    "Yes, stored and searchable: dashboard, CLI, SDK, MCP",
    "Live traffic in the Web Debugger",
  ],
  [
    "A webhook sent while your machine is off",
    "Captured; replay it when you are back",
    "The tunnel must be running to receive it",
  ],
  [
    "Webhook sender gets your local app's answer",
    "Yes, with whk tunnel --live, and the request is kept",
    "Yes, the tunnel proxies the response",
  ],
  [
    "Request replay",
    "Yes, to any URL, from stored history",
    "Yes, replay or modify and replay in the Web Debugger",
  ],
  ["Mock responses", "Yes, rule-based per endpoint", "Not documented"],
  [
    "SDKs",
    "TypeScript, Python and Go, for test assertions",
    "Node.js and Python, for opening tunnels",
  ],
  ["CI test assertions", "Yes (waitFor + matchers)", "No"],
  [
    "MCP server for AI agents",
    "Yes, for testing: remote (OAuth) or local",
    "Yes, local, to open and manage tunnels; plus an agent skill",
  ],
  ["Team collaboration", "From $12/seat/mo, shared endpoints", "Teams on Pro, priced per seat"],
  ["Price", "Free; Pro $8/mo; Business $29/mo", "Free; Pro $3/mo per seat; Enterprise custom"],
] as const;

export const metadata = createPageMetadata({
  title: "Pinggy Alternative with Webhook History and Testing (2026)",
  description:
    "webhooks.cc vs Pinggy: stored webhook history, replay and CI assertions with a CLI tunnel and share links, against one-command SSH tunnels for HTTP, TCP and TLS.",
  path: "/compare/pinggy",
  keywords: [
    "pinggy alternative",
    "pinggy alternatives",
    "webhooks.cc vs pinggy",
    "pinggy free plan limits",
    "pinggy webhooks",
    "localhost tunnel alternative",
    "share localhost",
  ],
});

export default function ComparePinggyPage() {
  return (
    <CompareFrame
      path="/compare/pinggy"
      breadcrumb="webhooks.cc vs Pinggy"
      heading="Pinggy alternative: webhooks.cc vs Pinggy"
      faq={FAQ_ITEMS}
    >
      <p className="text-lg text-muted-foreground mb-10">
        Pinggy opens HTTP, TCP and TLS tunnels to localhost with one ssh command and nothing to
        install, and UDP tunnels with its CLI. webhooks.cc starts from the webhook instead: it
        captures every request at a fixed URL, keeps it, forwards it to your machine and lets a test
        assert on it, and its CLI can also{" "}
        <Link href="/share" className="text-primary font-bold hover:underline">
          share localhost
        </Link>{" "}
        at a public link. If you are looking for a Pinggy alternative for webhook work, this is how
        the two compare.
      </p>

      {/* Feature table */}
      <h2 className="text-2xl font-bold mb-4">Feature comparison</h2>
      <ComparisonTable
        tools={[{ name: "webhooks.cc", ours: true }, { name: "Pinggy" }]}
        rows={ROWS}
        className="mb-3"
      />
      <p className="text-sm text-muted-foreground mb-10">
        Pinggy as listed on pinggy.io and in its docs in December 2026. Pinggy Pro is $3 a seat a
        month billed monthly, or $2.50 a seat a month billed yearly; &quot;not documented&quot;
        means we did not find it there. Check its pricing before you buy.
      </p>

      <ComparisonCTA compact />

      {/* Key differences */}
      <h2 className="text-2xl font-bold mb-4">Key differences</h2>
      <div className="space-y-6 mb-10">
        <Card>
          <h3 className="text-lg font-bold mb-2">A tunnel, or a place webhooks are kept</h3>
          <p className="text-muted-foreground">
            Pinggy passes each request to your local port and shows it in its Web Debugger while the
            tunnel runs, where you can replay it or change it and replay. On the free plan the
            address changes whenever the tunnel reconnects, so a provider&apos;s webhook settings
            have to follow. A webhooks.cc endpoint keeps one URL and captures every request whether
            or not anything is running, for 7 days on Free and 31 on Pro;{" "}
            <InlineCode>{"whk tunnel 3000 --endpoint <slug>"}</InlineCode> forwards each one to
            localhost (without <InlineCode>--endpoint</InlineCode>, each run makes a new endpoint),
            and{" "}
            <Link href="/docs/live-tunnel" className="font-semibold hover:text-primary">
              whk tunnel --live
            </Link>{" "}
            gives the sender your app&apos;s own answer.
          </p>
        </Card>

        <Card>
          <h3 className="text-lg font-bold mb-2">Sharing a local site</h3>
          <p className="text-muted-foreground">
            Pinggy needs no download: an ssh command prints a public URL, with basic auth, a bearer
            key or an IP whitelist to restrict it. Its free tunnels end after 60 minutes, carry
            unlimited data and show browsers a screening page once; Pro, at $3 a month per seat,
            keeps a persistent subdomain and takes your own domain.{" "}
            <Link href="/docs/share" className="font-semibold hover:text-primary">
              whk share
            </Link>{" "}
            uses the whk CLI: Free shares run 2 hours at a time on a random name ending in -free,
            with 1 GB a month and a notice page once a week per browser; Pro ($8 a month) keeps 3
            reserved names, adds passwords and 25 GB a month. Shares serve web pages only.
          </p>
        </Card>

        <Card>
          <h3 className="text-lg font-bold mb-2">Testing and CI</h3>
          <p className="text-muted-foreground">
            webhooks.cc provides SDKs for TypeScript, Python and Go with{" "}
            <InlineCode>waitFor()</InlineCode>: create an endpoint, trigger your integration, and
            assert on the captured webhook in your test suite, with no tunnel open in CI. It also
            sends signed test webhooks, checks provider signatures and returns mock responses.
            Pinggy&apos;s Node.js and Python SDKs open tunnels from code, and its MCP server lets an
            agent start and manage them.
          </p>
        </Card>

        <Card>
          <h3 className="text-lg font-bold mb-2">Scope</h3>
          <p className="text-muted-foreground">
            Pinggy tunnels more than the web: TCP for SSH and databases, UDP for games and VoIP, and
            TLS passed through untouched, with persistent ports on Pro. webhooks.cc carries HTTP
            only, and adds email capture on the same endpoint. If you need a port rather than a
            webhook URL or a page, Pinggy is the right tool.
          </p>
        </Card>
      </div>

      <WhenToChoose
        webhooksCc={[
          "A webhook URL that stays the same and keeps what arrives",
          "History you can search and replay days later",
          "SDK assertions on webhooks in CI",
          "Mock responses returned to the webhook sender",
          "Several reserved share names in one plan",
          "Email captured at its own address next to your webhooks",
        ]}
        other="Pinggy"
        otherNeeds={[
          "A tunnel from one ssh command, with nothing to install",
          "TCP, UDP or TLS tunnels",
          "Your own domain on the tunnel",
          "The lowest price for one persistent address",
          "Unlimited data transfer on a free tunnel",
        ]}
      />

      <CompareFaq items={FAQ_ITEMS} />

      <SeeAlso
        links={[
          ["/compare/ngrok", "ngrok alternative"],
          ["/compare/cloudflare-tunnel", "Cloudflare Tunnel alternative"],
          ["/compare/localtunnel", "LocalTunnel alternative"],
          ["/compare/ngrok-vs-localtunnel", "ngrok vs LocalTunnel"],
        ]}
      />

      {/* CTA */}
      <ComparisonCTA />
    </CompareFrame>
  );
}
