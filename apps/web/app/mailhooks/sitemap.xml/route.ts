import { mailhooksSitemap } from "@/lib/sitemap";

export const dynamic = "force-static";

/** mailhooks.cc's sitemap as XML (next.config.ts serves it at the mail host's /sitemap.xml). */
export function GET(): Response {
  return mailhooksSitemap("xml");
}
