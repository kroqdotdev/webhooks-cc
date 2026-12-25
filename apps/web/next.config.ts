import { readFileSync } from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";
import { CLI_MINIMUM_HEADER, CLI_MINIMUM_VERSION } from "./lib/cli-minimum-version";
import {
  MALFORMED_ROUTER_STATE,
  ROUTER_STATE_HEADER,
  ROUTER_STATE_REFUSED_PATH,
} from "./lib/router-state-header";

// auth.md discovery URL. Mirrors lib/agent/metadata.ts buildAuthMdUrl(), but
// resolved here from raw env because next.config runs outside the app's lazy
// publicEnv() loader. Same default as lib/env.ts (NEXT_PUBLIC_APP_URL).
const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "https://webhooks.cc";

// The browser's release in error reports, like the server's (lib/observability-start.ts):
// the version the deploy wrote into lib/changelog-release.json, "dev" without one.
const webVersion: string =
  JSON.parse(readFileSync(path.join(__dirname, "lib/changelog-release.json"), "utf8")).version ??
  "dev";
const gitSha = process.env.GIT_SHA?.trim().slice(0, 12);

// Discovery relations sent on every response (RFC 8288), so agents that only
// read headers still find them: auth.md for agent registration (no registered
// IANA relation exists, so the spec's filename is the relation, matching the
// <link rel="auth.md"> in app/layout.tsx) and the RFC 9727 API catalog. A
// later rule's Link replaces an earlier one, so every rule that sets Link
// below builds on these.
const discoveryLinks = [
  `<${appUrl}/auth.md>; rel="auth.md"`,
  `<${appUrl}/.well-known/api-catalog>; rel="api-catalog"`,
];
const linkHeader = (...extra: string[]) => [...discoveryLinks, ...extra].join(", ");
// The markdown twin of a page (lib/markdown-negotiation.ts).
const markdownTwin = (pathname: string) =>
  `<${appUrl}${pathname}>; rel="alternate"; type="text/markdown"`;
// The same URL answers with HTML or markdown, so caches must key on Accept.
// This reaches the markdown responses; Next replaces Vary on the pages it
// renders, so the HTML variant only gets it from the edge.
const varyAccept = { key: "Vary", value: "Accept" };
// Set by proxy.ts on a request that prefers markdown; the name is
// MARKDOWN_TWIN_HEADER in lib/markdown-negotiation.ts.
const prefersMarkdown = [{ type: "header" as const, key: "x-markdown-twin", value: "1" }];

// The router's own fetches of a page (RSC payloads) must never come from the
// browser's HTTP cache. Next marks a prerendered page "s-maxage=...,
// stale-while-revalidate=<a year>" and its `_rsc` URL is the same in every
// build, so after a deploy Chromium served the previous build's payload once.
// Decoding it loads the old build's chunks, and Turbopack keeps the first
// factory it sees for a module id: a module shared by both builds stayed the
// old one, and the next page's new export of it (PaidPlanCTA) came back
// undefined, React error #306. Next only sets Cache-Control when none is set.
const rscRequest = [{ type: "header" as const, key: "rsc", value: "1" }];
const noStore = {
  key: "Cache-Control",
  value: "private, no-cache, no-store, max-age=0, must-revalidate",
};

// mailhooks.cc (lib/site.ts): its own pages live in app/mailhooks and are
// served at its root by host. A host match ignores the port.
function hostnameOf(value: string | undefined): string | null {
  try {
    return value ? new URL(value).hostname : null;
  } catch {
    return null;
  }
}
const mailhooksHost = hostnameOf(process.env.NEXT_PUBLIC_MAILHOOKS_URL);
// The value is a regular expression: every special character is escaped
// (a hostname has dots), so it matches the host exactly.
const onMailhooks = mailhooksHost
  ? [{ type: "host" as const, value: mailhooksHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") }]
  : [];
// A mailhooks.cc path neither site serves, marked by proxy.ts
// (MAILHOOKS_MISSING_HEADER in lib/site.ts), gets mailhooks.cc's own 404.
// Only on the mail host, and only on paths proxy.ts runs for (the lookahead
// is its matcher's): there the proxy has dropped any marker a client sent,
// so nobody can ask for the 404 page in place of a script or an icon.
const missingOnMailhooks = [
  ...onMailhooks,
  { type: "header" as const, key: "x-whk-missing", value: "1" },
];
const proxiedPaths =
  "/:path((?!_next/static|_next/image|favicon\\.ico|robots\\.txt|sitemap\\.(?:xml|txt|rss)).*)";
// The docs on mailhooks.cc: the same pages as webhooks.cc's, under its own
// header and footer (app/mailhooks/docs), canonical on webhooks.cc.
const mailhooksDocsRewrites = mailhooksHost
  ? [
      { source: "/docs", has: onMailhooks, destination: "/mailhooks/docs" },
      { source: "/docs/:path+", has: onMailhooks, destination: "/mailhooks/docs/:path+" },
    ]
  : [];
const mailhooksRewrites = mailhooksHost
  ? [
      { source: proxiedPaths, has: missingOnMailhooks, destination: "/mailhooks/missing" },
      { source: "/", has: onMailhooks, destination: "/mailhooks" },
      { source: "/pricing", has: onMailhooks, destination: "/mailhooks/pricing" },
      { source: "/parse", has: onMailhooks, destination: "/mailhooks/parse" },
      { source: "/guides", has: onMailhooks, destination: "/mailhooks/guides" },
      { source: "/parse/:path*", has: onMailhooks, destination: "/mailhooks/parse/:path*" },
      // The feature pages (lib/mailhooks-features.ts).
      ...["/google-sheets", "/file-drops", "/custom-domains", "/ai-setup", "/integrations"].map(
        (source) => ({ source, has: onMailhooks, destination: `/mailhooks${source}` })
      ),
      { source: "/robots.txt", has: onMailhooks, destination: "/mailhooks/robots.txt" },
      // The same sitemap as XML, plain text and RSS (lib/sitemap.ts).
      ...["/sitemap.xml", "/sitemap.txt", "/sitemap.rss"].map((source) => ({
        source,
        has: onMailhooks,
        destination: `/mailhooks${source}`,
      })),
    ]
  : [];

const nextConfig: NextConfig = {
  output: "standalone",
  env: {
    NEXT_PUBLIC_RELEASE: `webhooks-web@${webVersion}${gitSha ? `+${gitSha}` : ""}`,
  },
  // Browser source maps only for a build that hands them to PostHog or StatOSS
  // and then deletes them (apps/web/Dockerfile); they are never served.
  productionBrowserSourceMaps: process.env.BROWSER_SOURCEMAPS === "1",
  // Pin the tracing root to the monorepo root. Without this, Next walks up
  // past the repo looking for a lockfile and a stray ~/package.json makes the
  // standalone output land under .next/standalone/<home-relative-path>/,
  // breaking the post-build public/static copy in the build script.
  outputFileTracingRoot: path.join(__dirname, "../.."),
  // lib/agent-skills.ts reads the plugin's skills from the repository at
  // runtime when a route is not prerendered, like lib/docs.ts reads
  // content/docs (which the Dockerfile copies instead).
  outputFileTracingIncludes: {
    "/.well-known/agent-skills/**": ["../../plugins/webhooks-cc/skills/**/*.md"],
    // The fonts of the generated Open Graph images (lib/og/image.tsx). A blog
    // post's image is rendered at request time, so the files must be in the
    // standalone output; the other images are made at build time.
    "/blog/**": ["./assets/og/*"],
  },
  transpilePackages: ["@webhooks-cc/sdk"],
  // Polar's SDK (from 1.1) imports its Outpost client lazily, and that client
  // imports OpenTelemetry exporters and ioredis, optional peers we never
  // install because we never use Outpost. Bundling follows the lazy import
  // and fails on the missing modules; loaded by Node at runtime instead, the
  // chunk is only read if Outpost is used.
  serverExternalPackages: ["@polar-sh/sdk"],
  experimental: {
    // simple-icons is a huge barrel package; rewrite named imports to direct
    // per-icon paths so client bundles only carry the icons actually used.
    optimizePackageImports: ["simple-icons"],
    // Off: with it, `next dev` asks Next's advisory service on every start
    // and writes a block into apps/web/AGENTS.md telling coding agents to
    // follow its upgrade reminders. Upgrades go through Dependabot and a
    // reviewed PR, and Dependabot alerts cover the advisories.
    agentUpgrade: false,
  },
  async headers() {
    return [
      {
        // The discovery relations on every response. Complements the HTML
        // <link> elements and the RFC 9728 WWW-Authenticate challenge on 401s.
        source: "/:path*",
        headers: [{ key: "Link", value: linkHeader() }],
      },
      {
        // The oldest whk the API supports; a CLI below it updates itself.
        source: "/api/:path*",
        headers: [{ key: CLI_MINIMUM_HEADER, value: CLI_MINIMUM_VERSION }],
      },
      {
        // Pages with a markdown twin (proxy.ts) point to it and vary on Accept.
        source: "/",
        headers: [{ key: "Link", value: linkHeader(markdownTwin("/index.md")) }, varyAccept],
      },
      {
        source: "/docs",
        headers: [{ key: "Link", value: linkHeader(markdownTwin("/docs.md")) }, varyAccept],
      },
      {
        // Every docs page except the .md URLs themselves; :path is filled
        // into the header value.
        source: "/docs/:path((?!.*\\.md$).+)",
        headers: [{ key: "Link", value: linkHeader(markdownTwin("/docs/:path.md")) }, varyAccept],
      },
      {
        // The framework share guides too, except their .md URLs.
        source: "/share/:path((?!.*\\.md$)(?!opengraph-image$)[^/]+)",
        headers: [{ key: "Link", value: linkHeader(markdownTwin("/share/:path.md")) }, varyAccept],
      },
      {
        // The pages whose twin is their rendered HTML (app/page.md).
        source: "/:page(email-testing|compare|webhooks|tools)",
        headers: [{ key: "Link", value: linkHeader(markdownTwin("/:page.md")) }, varyAccept],
      },
      {
        // mailhooks.cc has its own /pricing, without a twin.
        source: "/pricing",
        ...(onMailhooks.length > 0 ? { missing: onMailhooks } : {}),
        headers: [{ key: "Link", value: linkHeader(markdownTwin("/pricing.md")) }, varyAccept],
      },
      {
        source: "/:section(compare|webhooks|tools)/:slug((?!opengraph-image$)[a-z0-9-]+)",
        headers: [
          { key: "Link", value: linkHeader(markdownTwin("/:section/:slug.md")) },
          varyAccept,
        ],
      },
      {
        // The auth.md v0.1 routes are deprecated (RFC 9745); the routes set
        // Deprecation and Sunset. `:path*` matches the bare /api/agent/auth too.
        source: "/api/agent/auth/:path*",
        headers: [{ key: "Link", value: linkHeader(`<${appUrl}/auth.md>; rel="deprecation"`) }],
      },
      {
        // Explicit X-Robots-Tag header at the Next.js router layer in addition
        // to proxy.ts and layout metadata so crawlers always see noindex.
        source: "/dashboard/:path*",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
      {
        // GoTrue fetches its email templates from here, through Cloudflare.
        // no-transform keeps Cloudflare's rewrites out of them: its email
        // obfuscation turned support@webhooks.cc into a "[email protected]"
        // link plus a script, which would have gone out in the email.
        source: "/email-templates/:file",
        headers: [{ key: "Cache-Control", value: "public, max-age=0, no-transform" }],
      },
      {
        // Every page's RSC payload, prefetch or navigation (see noStore above).
        source: "/:path*",
        has: rscRequest,
        headers: [noStore],
      },
    ];
  },
  async rewrites() {
    return {
      // Markdown twins (lib/markdown-negotiation.ts). These run after
      // proxy.ts, which marks the requests that prefer markdown, and stay
      // inside the server, unlike a proxy.ts rewrite to an absolute URL.
      beforeFiles: [
        // mailhooks.cc's pages come first: its root is not webhooks.cc's.
        ...mailhooksRewrites,
        // Next drops the trailing slash from /.well-known/agent-skills/, so the
        // directory URL is the one clients end up at; it serves the index.
        {
          source: "/.well-known/agent-skills",
          destination: "/.well-known/agent-skills/index.json",
        },
        // A route segment cannot end in ".md", so the docs twins live
        // under /docs.md; an index page's twin is its directory's.
        { source: "/docs/index.md", destination: "/docs.md" },
        { source: "/docs/:path(.+)/index.md", destination: "/docs.md/:path" },
        { source: "/docs/:path(.+)\\.md", destination: "/docs.md/:path" },
        { source: "/", has: prefersMarkdown, destination: "/index.md" },
        { source: "/docs", has: prefersMarkdown, destination: "/docs.md" },
        { source: "/docs/:path(.+)", has: prefersMarkdown, destination: "/docs.md/:path" },
        { source: "/share/:path([^/]+)\\.md", destination: "/share.md/:path" },
        { source: "/share/:path([^/]+)", has: prefersMarkdown, destination: "/share.md/:path" },
        // Pages whose twin is their rendered HTML (app/page.md). mailhooks.cc's
        // /pricing was rewritten to its own page above, so it never gets here.
        {
          source: "/:page(pricing|email-testing|compare|webhooks|tools)\\.md",
          destination: "/page.md/:page",
        },
        {
          source: "/:section(compare|webhooks|tools)/:slug([a-z0-9-]+)\\.md",
          destination: "/page.md/:section/:slug",
        },
        {
          source: "/:page(pricing|email-testing|compare|webhooks|tools)",
          has: prefersMarkdown,
          destination: "/page.md/:page",
        },
        {
          source: "/:section(compare|webhooks|tools)/:slug((?!opengraph-image$)[a-z0-9-]+)",
          has: prefersMarkdown,
          destination: "/page.md/:section/:slug",
        },
        // mailhooks.cc's docs come after the twins, so an agent asking it for
        // markdown gets the same twin as on webhooks.cc.
        ...mailhooksDocsRewrites,
        // An RSC request whose router state header is not what Next's client
        // writes would fail the render as a 500; it gets a 400 instead
        // (lib/router-state-header.ts). beforeFiles rewrites chain, each later
        // rule matching the path an earlier one rewrote to, so this comes last:
        // whatever the rules above made of the path, no later one renders it.
        {
          // "(.*)" rather than "*", which would leave out the root.
          source: "/:path(.*)",
          has: [
            ...rscRequest,
            { type: "header" as const, key: ROUTER_STATE_HEADER, value: MALFORMED_ROUTER_STATE },
          ],
          destination: ROUTER_STATE_REFUSED_PATH,
        },
      ],
    };
  },
  async redirects() {
    return [
      {
        // webhooks.cc/go is the Go SDK's import path, so a browser opening it
        // gets the Go SDK docs, as every path below it does
        // (app/go/[[...path]]/route.ts). The go command's ?go-get=1 lookups
        // skip this and reach that route. (/go was once the guest dashboard,
        // retired when the landing page became it.)
        source: "/go",
        missing: [{ type: "query", key: "go-get" }],
        destination: "/docs/sdk/go",
        permanent: true,
      },
      ...(onMailhooks.length
        ? [
            {
              // The catalogue is called Layouts, so people try /layouts for it.
              source: "/layouts",
              has: onMailhooks,
              destination: "/parse",
              permanent: false,
            },
          ]
        : []),
      // Addresses people guess: sign-up opens the form, and the docs home is the quick start.
      { source: "/signup", destination: "/login?mode=sign-up", permanent: false },
      { source: "/docs/quickstart", destination: "/docs", permanent: true },
      // Provider pages live under /webhooks; articles linked them from /docs/providers.
      { source: "/docs/providers/:provider", destination: "/webhooks/:provider", permanent: true },
      // The interactive API explorer was retired; the REST API docs cover it.
      { source: "/api-explorer", destination: "/docs/api", permanent: true },
      {
        // The sitemap index and its child sitemaps were folded into one /sitemap.xml.
        source: "/sitemap-index.xml",
        destination: "/sitemap.xml",
        permanent: true,
      },
      {
        source: "/sitemaps/:file",
        destination: "/sitemap.xml",
        permanent: true,
      },
      {
        // Devs and LLMs guess both /webhooks/amazon-sns and /webhooks/aws-sns;
        // canonical slug in webhook-provider-pages.ts is aws-sns.
        source: "/webhooks/amazon-sns",
        destination: "/webhooks/aws-sns",
        permanent: true,
      },
      {
        // Legacy/guessed comparison paths seen in Search Console.
        source: "/compare/webhooks-cc",
        destination: "/compare",
        permanent: true,
      },
      {
        source: "/compare/webhooks-cc-vs-webhook-site",
        destination: "/compare/webhook-site",
        permanent: true,
      },
      {
        // Docs guides folded into the /compare pages, which cover the same ground.
        source: "/docs/guides/ngrok-vs-webhooks-cc",
        destination: "/compare/ngrok",
        permanent: true,
      },
      {
        source: "/docs/guides/webhook-site-vs-webhooks-cc",
        destination: "/compare/webhook-site",
        permanent: true,
      },
      {
        source: "/docs/guides/webhook-testing-tools",
        destination: "/compare",
        permanent: true,
      },
      {
        // Blog posts merged into the docs guides on the same topic. Their rows
        // are unpublished, so they also leave /blog and the sitemap.
        source: "/blog/webhook-testing-cicd-typescript",
        destination: "/docs/guides/webhook-testing-ci-cd",
        permanent: true,
      },
      {
        source: "/blog/test-stripe-webhooks-locally-2026",
        destination: "/docs/guides/test-stripe-webhooks",
        permanent: true,
      },
      {
        // Written before whk share and live tunnels, and aimed at the same
        // search as /compare/ngrok, which is the page kept up to date. Its
        // row is unpublished when this ships, like the two above.
        source: "/blog/ngrok-alternative-webhook-testing-2026",
        destination: "/compare/ngrok",
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
