import { createServerClient } from "@supabase/ssr";
import { NextRequest, NextResponse } from "next/server";
import { serverSupabaseUrl, sessionCookieName } from "@/lib/supabase/session-cookie";
import { NAV_SECTIONS } from "@/lib/docs-nav";
import { layoutTemplate } from "@/lib/layout-templates";
import { malformedApiId, malformedApiIdResponse } from "@/lib/api-path-ids";
import { imgSrcDirective } from "@/lib/csp-img-src";
import { toolConnectSources } from "@/lib/tools/csp";
import {
  MARKDOWN_TWIN_HEADER,
  isMarkdownTwinPath,
  negotiatesMarkdown,
} from "@/lib/markdown-negotiation";
import {
  MAILHOOKS_MISSING_HEADER,
  MAILHOOKS_PAGES,
  SITE_HEADER,
  existsOnWebhooks,
  mailhooksOrigin,
  servedOnMailhooks,
  siteForHost,
  siteOrigin,
  webhooksOrigin,
} from "@/lib/site";
import { withoutTrailingPunctuation } from "@/lib/link-punctuation";
import { isMalformedBlogPostPath } from "@/lib/blog-slug";

/**
 * Proxy: markdown twins, Supabase session refresh, security headers.
 *
 * 1. Refuses Server Action probes and POST requests outside /api.
 * 2. Marks requests that prefer a page's markdown twin (next.config.ts rewrites them).
 * 3. On a page load, checks the Supabase session (see refreshSession).
 * 4. Sets Content-Security-Policy and related headers on every response.
 *
 * Before all of that it settles the site (lib/site.ts): mailhooks.cc answers
 * only its own paths and sends the rest to webhooks.cc, and the pages behind
 * its host rewrites (app/mailhooks) are not served on webhooks.cc. A page
 * link opened with the punctuation after it goes to the page without it
 * (lib/link-punctuation.ts).
 */

function sanitizeCspOrigin(raw: string | undefined, fallback: string): string {
  const value = raw || fallback;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return fallback;
  }
}

function shouldNoIndexPath(pathname: string): boolean {
  if (pathname === "/login") return true;
  // /support itself is a public page; a ticket or the form is not.
  if (pathname.startsWith("/support/")) return true;
  const privatePrefixes = [
    "/dashboard",
    "/account",
    "/endpoints",
    "/api",
    "/auth",
    "/cli/verify",
    "/approve",
    "/teams",
    "/agent/claim",
    "/blog/preview",
    // Shared request snapshots: links people pass around, never search results.
    "/s",
    // The OAuth consent page and the remote MCP server.
    "/oauth",
    "/mcp",
    // Staff only. Never listed in robots.txt or the sitemap, which would advertise it.
    "/ops",
    // The abuse report form: reached from previews and security.txt, not searches.
    "/report",
    // Where Polar sends a person after paying a checkout link.
    "/checkout",
    // The step a free chat tester hands a signed-in person to.
    "/connect",
  ];
  return privatePrefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

const MAILHOOKS_PAGE_SET: ReadonlySet<string> = new Set(MAILHOOKS_PAGES);

/** Every doc's path, from the docs nav (lib/docs-nav.test.ts keeps it equal to content/docs). */
const DOC_PATHS: ReadonlySet<string> = new Set(
  NAV_SECTIONS.flatMap((section) => section.items.map((item) => item.href)).filter(
    (href) => href === "/docs" || href.startsWith("/docs/")
  )
);

/**
 * A path under /docs that is no doc. mailhooks.cc's docs are prerendered
 * under app/mailhooks, and Next answers a slug it did not prerender with the
 * root 404 (webhooks.cc's), so the proxy marks these for mailhooks.cc's own.
 * Markdown twins (/docs/<slug>.md) are left to their own route.
 */
function unknownDoc(pathname: string): boolean {
  if (!pathname.startsWith("/docs/") || isMarkdownTwinPath(pathname)) return false;
  return !DOC_PATHS.has(pathname.replace(/\/+$/, ""));
}

/**
 * A path below one of mailhooks.cc's own pages that is no page: /parse/<sender>
 * for a sender the catalogue does not have, or anything below the pages that
 * have nothing below them. Those get mailhooks.cc's 404 from the missing
 * rewrite (uncacheable) instead of being rendered or answered by the root 404.
 */
function unknownMailhooksPage(pathname: string): boolean {
  const [, first, ...rest] = pathname.split("/");
  if (rest.length === 0 || !MAILHOOKS_PAGE_SET.has(`/${first}`)) return false;
  if (first !== "parse") return true;
  if (rest.length > 1) return true;
  let sender = rest[0];
  try {
    sender = decodeURIComponent(sender);
  } catch {
    return true;
  }
  return layoutTemplate(sender) === null;
}

/**
 * A page loaded into the browser's window: not a fetch, a client navigation,
 * a prefetch or router.refresh(), which Next makes with fetch(). Next strips
 * its own RSC headers before the proxy runs, so the browser's Sec-Fetch-Dest
 * tells them apart, and without it (an old browser) an Accept that asks for
 * HTML, which Next's fetches do not send.
 */
function isDocumentLoad(request: NextRequest): boolean {
  if (request.method !== "GET") return false;
  const dest = request.headers.get("sec-fetch-dest");
  if (dest) return dest === "document";
  return (request.headers.get("accept") ?? "").includes("text/html");
}

/**
 * Refreshes a session on a page load when its access token has expired (or
 * is about to), and clears the cookies of one whose refresh GoTrue refuses.
 * getSession() calls GoTrue only then, so a signed-in page load otherwise
 * costs nothing here.
 *
 * A page load's refresh is made here, over the private network, because
 * cookies the server sets live their full 400 days, while Safari caps cookies
 * a script writes at 7; and a refresh from the browser goes through the CDN,
 * whose error pages auth-js can mistake for a refused refresh. A tab left
 * open still refreshes in the browser. A session ended elsewhere while its
 * token is still fresh is the browser's to notice (lib/session-check.ts).
 *
 * Only on page loads: no server component reads the session. The routes that
 * do (/auth/*, and the device login and approvals routes through
 * lib/device-session.ts) check and refresh it themselves, and every other API
 * route reads a bearer token.
 */
async function refreshSession(request: NextRequest, pathname: string): Promise<NextResponse> {
  let supabaseResponse = NextResponse.next({ request });
  if (
    !isDocumentLoad(request) ||
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/_next") ||
    pathname.startsWith("/auth/callback") ||
    pathname.startsWith("/auth/confirm") ||
    pathname.startsWith("/auth/switch")
  ) {
    return supabaseResponse;
  }
  // @supabase/ssr hands the no-cache headers over with the first cookies it
  // sets only; a refresh followed by a refused session sets cookies twice.
  let noCache: Record<string, string> = {};

  // At the internal address, under the browser's cookie name
  // (lib/supabase/session-cookie.ts): through the public address the check
  // left the host and came back through the CDN, hundreds of milliseconds.
  const supabase = createServerClient(
    serverSupabaseUrl(),
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookieOptions: { name: sessionCookieName() },
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet, headers) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          );
          // A response that sets a session cookie must not be cached.
          noCache = { ...noCache, ...headers };
          for (const [name, value] of Object.entries(noCache)) {
            supabaseResponse.headers.set(name, value);
          }
        },
      },
    }
  );

  // The auth handoff routes skipped above set their own cookies:
  // /auth/callback exchanges the OAuth code, /auth/confirm verifies an email
  // token hash and /auth/switch carries a session over from the other site
  // (lib/site-switch.ts).
  await supabase.auth.getSession();

  return supabaseResponse;
}

export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;

  // The web app has no Server Actions, and every POST route lives under /api
  // or is the remote MCP server (app/mcp, bearer tokens only).
  // Refusing Next-Action probes and POSTs to page routes here keeps Next's
  // action handler from running (which throws InvariantError when RSC: 1 is
  // also set) and skips the session refresh round-trip on scanner traffic.
  const isApiPath = pathname === "/api" || pathname.startsWith("/api/");
  const isMcpPath = pathname === "/mcp" || pathname.startsWith("/mcp/");
  if (
    request.headers.has("next-action") ||
    (request.method === "POST" && !isApiPath && !isMcpPath)
  ) {
    return new NextResponse("Not Found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  // A row's id that is no UUID names no row: 404 before a route hands it to
  // Postgres, which would fail the query (lib/api-path-ids.ts).
  if (isApiPath && malformedApiId(pathname)) {
    const response = malformedApiIdResponse();
    response.headers.set("X-Robots-Tag", "noindex, nofollow");
    return response;
  }

  // A blog post path whose slug no post can have: 404 before the page renders,
  // because the page caches what it renders, a 404 included (lib/blog-slug.ts).
  if (isMalformedBlogPostPath(pathname)) {
    return new NextResponse("Not Found", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  }

  // --- Site ---
  // Permanent redirects (308, as AGENTS.md describes): the paths mailhooks.cc
  // serves have settled, and a page it adds later only meets a cached
  // redirect to webhooks.cc's copy of the same path, which still serves it.
  // The header is ours to set, like the markdown marker below.
  request.headers.delete(SITE_HEADER);
  request.headers.delete(MAILHOOKS_MISSING_HEADER);
  const site = siteForHost(request.headers.get("host") ?? request.nextUrl.host);
  // "/account/api-keys." from a sentence, "/docs/layouts)" from parentheses:
  // no page ends that way, so send the reader to the page they meant. Reads
  // only, never the API or the MCP server, whose callers get the 404.
  const isRead = request.method === "GET" || request.method === "HEAD";
  const trimmed =
    isRead && !isApiPath && !isMcpPath && !pathname.startsWith("/_next/")
      ? withoutTrailingPunctuation(pathname)
      : null;
  if (trimmed) {
    const origin = new URL(siteOrigin(site)).origin;
    // One leading slash: "//evil.com." would otherwise resolve to another host.
    const own = trimmed.replace(/^[/\\]+/, "/");
    const target = new URL(`${own}${request.nextUrl.search}`, origin);
    return NextResponse.redirect(target.origin === origin ? target : new URL("/", origin), 308);
  }
  // A path mailhooks.cc does not serve goes to webhooks.cc only when webhooks.cc
  // has it; anything else is mailhooks.cc's own 404 (app/mailhooks/not-found.tsx).
  let missingOnMailhooks = false;
  if (site === "mailhooks" && !servedOnMailhooks(pathname)) {
    if (existsOnWebhooks(pathname)) {
      return NextResponse.redirect(`${webhooksOrigin()}${pathname}${request.nextUrl.search}`, 308);
    }
    missingOnMailhooks = true;
  }
  // app/mailhooks is where the host rewrites lead, not an address of its own:
  // on mailhooks.cc /mailhooks/pricing is /pricing, so an unknown page under
  // it ends at mailhooks.cc's 404 like any other instead of the root one.
  if (site === "mailhooks" && (pathname === "/mailhooks" || pathname.startsWith("/mailhooks/"))) {
    // One leading slash: "//evil.com" or "/\\evil.com" would resolve to another host.
    const own = pathname.slice("/mailhooks".length).replace(/^[/\\]+/, "/") || "/";
    const origin = new URL(mailhooksOrigin()!).origin;
    const target = new URL(`${own}${request.nextUrl.search}`, origin);
    return NextResponse.redirect(target.origin === origin ? target : new URL("/", origin), 307);
  }
  // Under mailhooks.cc's own pages only the catalogue's senders exist.
  if (site === "mailhooks" && (unknownMailhooksPage(pathname) || unknownDoc(pathname))) {
    missingOnMailhooks = true;
  }
  if (site === "webhooks" && (pathname === "/mailhooks" || pathname.startsWith("/mailhooks/"))) {
    const mail = mailhooksOrigin();
    if (!mail) {
      return new NextResponse("Not Found", {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    return NextResponse.redirect(
      `${mail}${pathname.slice("/mailhooks".length) || "/"}${request.nextUrl.search}`,
      307
    );
  }
  request.headers.set(SITE_HEADER, site);

  // --- Markdown for agents ---
  // A page asked for with an Accept header that prefers text/markdown is
  // marked for the next.config.ts rewrite to its markdown twin, and a twin's
  // own URL needs nothing (lib/markdown-negotiation.ts). Twins are public,
  // so neither refreshes the session; nor does the MCP server, which reads
  // only bearer tokens.
  // The marker is ours to set: a client sending it could otherwise get a
  // page's markdown under its HTML URL.
  request.headers.delete(MARKDOWN_TWIN_HEADER);

  let response: NextResponse;
  if (missingOnMailhooks) {
    // Marked for the next.config.ts rewrite to mailhooks.cc's own 404.
    const headers = new Headers(request.headers);
    headers.set(MAILHOOKS_MISSING_HEADER, "1");
    response = NextResponse.next({ request: { headers } });
  } else if (isRead && negotiatesMarkdown(pathname, request.headers.get("accept"))) {
    const headers = new Headers(request.headers);
    headers.set(MARKDOWN_TWIN_HEADER, "1");
    response = NextResponse.next({ request: { headers } });
  } else if (isMcpPath || isMarkdownTwinPath(pathname)) {
    response = NextResponse.next({ request: { headers: request.headers } });
  } else {
    response = await refreshSession(request, pathname);
  }

  // --- Security headers ---
  const webhookOrigin = sanitizeCspOrigin(
    process.env.NEXT_PUBLIC_WEBHOOK_URL,
    "https://go.webhooks.cc"
  );

  const supabaseOrigin = sanitizeCspOrigin(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    "https://api1.webhooks.cc"
  );

  // WebSocket origin from Supabase URL for Realtime
  let supabaseWsOrigin: string;
  try {
    const url = new URL(supabaseOrigin);
    supabaseWsOrigin = `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`;
  } catch {
    supabaseWsOrigin = "wss://api1.webhooks.cc";
  }

  const isDev = process.env.NODE_ENV === "development";
  const edgeSetsSecurityHeaders = process.env.EDGE_SETS_SECURITY_HEADERS === "true";

  const directives = [
    "default-src 'self'",
    // challenges.cloudflare.com: Cloudflare Turnstile on the report form (/report).
    `script-src 'self' 'unsafe-inline' 'unsafe-eval' https://eu-assets.i.posthog.com https://f.webhooks.cc https://challenges.cloudflare.com`,
    "style-src 'self' 'unsafe-inline'",
    imgSrcDirective(),
    "font-src 'self'",
    // The last part is empty except on the two free tools that call a provider
    // from the browser, each allowed its one origin (lib/tools/csp.ts).
    [
      `connect-src 'self' ${supabaseOrigin} ${supabaseWsOrigin} ${webhookOrigin} https://eu-assets.i.posthog.com https://f.webhooks.cc https://ingest.statoss.com`,
      ...(site === "webhooks" ? toolConnectSources(pathname) : []),
    ].join(" "),
    "frame-src 'self' https://challenges.cloudflare.com",
    "object-src 'none'",
    "worker-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ];

  if (!isDev) {
    directives.push("upgrade-insecure-requests");
  }

  response.headers.set("Content-Security-Policy", directives.join("; "));

  if (!edgeSetsSecurityHeaders) {
    if (!isDev) {
      response.headers.set(
        "Strict-Transport-Security",
        "max-age=63072000; includeSubDomains; preload"
      );
    }
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  }

  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");

  if (shouldNoIndexPath(pathname)) {
    response.headers.set("X-Robots-Tag", "noindex, nofollow");
  } else if (isMarkdownTwinPath(pathname)) {
    // The HTML page is the one to index; its links still count.
    response.headers.set("X-Robots-Tag", "noindex");
  }

  return response;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon\\.ico|robots\\.txt|sitemap\\.(?:xml|txt|rss)).*)",
  ],
};
