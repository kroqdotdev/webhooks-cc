import { mailhooksSitemap } from "@/lib/sitemap";

export const dynamic = "force-static";

/** mailhooks.cc's sitemap as plain text (next.config.ts serves it at the mail host's /sitemap.txt). */
export function GET(): Response {
  return mailhooksSitemap("txt");
}
