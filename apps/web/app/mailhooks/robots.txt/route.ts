import { mailhooksUrl } from "@/lib/mailhooks-seo";

export const dynamic = "force-static";

/** mailhooks.cc's robots.txt (next.config.ts serves it at the mail host's /robots.txt). */
export function GET() {
  const body = [
    "User-agent: *",
    "Allow: /",
    // The private pages stay crawlable, as on webhooks.cc (public/robots.txt),
    // so crawlers read their noindex instead of listing the bare URL.
    "Disallow: /api/",
    "",
    `Sitemap: ${mailhooksUrl("/sitemap.xml")}`,
    `Sitemap: ${mailhooksUrl("/sitemap.txt")}`,
    `Sitemap: ${mailhooksUrl("/sitemap.rss")}`,
    // Google never downloads sitemaps hosted on our .cc domains but reads a copy on
    // sauerdev.com (same owner); listing it here grants the cross-site permission.
    "Sitemap: https://sauerdev.com/sitemaps/mailhooks.cc.xml",
    "",
  ].join("\n");
  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      // Without its own header a static route gets s-maxage=31536000, and Cloudflare
      // kept an old copy of this file for days (the proxy, which sets headers on
      // other routes, skips robots.txt). Four hours, like webhooks.cc's robots.txt.
      "Cache-Control": "public, max-age=14400",
    },
  });
}
