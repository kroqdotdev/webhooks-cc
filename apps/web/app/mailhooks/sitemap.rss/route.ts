import { mailhooksSitemap } from "@/lib/sitemap";

export const dynamic = "force-static";

/** mailhooks.cc's sitemap as RSS 2.0 (next.config.ts serves it at the mail host's /sitemap.rss). */
export function GET(): Response {
  return mailhooksSitemap("rss");
}
