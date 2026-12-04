import { publicEnv } from "@/lib/env";
import { internalApiUrl } from "@/lib/internal-origin";
import { MARKDOWN_RESPONSE_HEADERS, hasRenderedMarkdownTwin } from "@/lib/markdown-negotiation";
import { pageHtmlToMarkdown } from "@/lib/page-markdown";

// The pages are static, but their HTML only exists once the server runs, so
// the twin is made on the first request and kept for a while.
export const dynamic = "force-dynamic";

const TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 300;
const cache = new Map<string, { body: string; expires: number }>();

function text(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** The twin of a redirect's target on this site, or null. */
function movedTwin(location: string | null): string | null {
  if (!location) return null;
  let target: URL;
  try {
    target = new URL(location, internalApiUrl());
  } catch {
    return null;
  }
  const ownOrigins = new Set([new URL(internalApiUrl()).origin]);
  try {
    ownOrigins.add(new URL(publicEnv().NEXT_PUBLIC_APP_URL).origin);
  } catch {
    // An unset or odd app URL only means a redirect there is not followed.
  }
  if (!ownOrigins.has(target.origin) || target.search) return null;
  return hasRenderedMarkdownTwin(target.pathname) ? `${target.pathname}.md` : null;
}

/**
 * A comparison, provider, tool, pricing or email testing page as markdown,
 * for agents: at <page>.md, or at the page's own URL for an Accept header
 * that prefers text/markdown (next.config.ts rewrites both here). The page is
 * read from this same server over loopback and its <main> converted
 * (lib/page-markdown.ts), so the twin always says what the page says.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  const pathname = `/${path.join("/")}`;
  if (!hasRenderedMarkdownTwin(pathname)) return text(404, "Not Found");

  const cached = cache.get(pathname);
  if (cached && cached.expires > Date.now()) {
    return new Response(cached.body, { headers: MARKDOWN_RESPONSE_HEADERS });
  }

  let response: Response;
  try {
    response = await fetch(`${internalApiUrl()}${pathname}`, {
      headers: { Accept: "text/html" },
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    console.warn(`[markdown-twin] ${pathname}: ${error instanceof Error ? error.name : "error"}`);
    return text(503, "The page could not be read. Try again.");
  }
  // Read every body to the end: a body left unread or cancelled can hold the
  // connection in the Next server.
  const html = await response.text();
  if (response.status === 404) return text(404, "Not Found");
  // A page that moved (a provider's old slug): send the agent to the twin of
  // where it went, or nowhere when that has no twin or is another site.
  if (response.status >= 300 && response.status < 400) {
    const moved = movedTwin(response.headers.get("location"));
    if (!moved) return text(404, "Not Found");
    return new Response(null, {
      status: 308,
      headers: { Location: moved, "Cache-Control": "no-store" },
    });
  }
  if (!response.ok) {
    console.warn(`[markdown-twin] ${pathname}: page answered ${response.status}`);
    return text(503, "The page could not be read. Try again.");
  }

  const body = pageHtmlToMarkdown(html, publicEnv().NEXT_PUBLIC_APP_URL, pathname);
  if (cache.size >= MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(pathname, { body, expires: Date.now() + TTL_MS });
  return new Response(body, { headers: MARKDOWN_RESPONSE_HEADERS });
}
