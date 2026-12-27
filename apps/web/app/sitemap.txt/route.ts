import { webhooksSitemap } from "@/lib/sitemap";

export const revalidate = 3600;

/** webhooks.cc's sitemap as plain text (lib/sitemap.ts serves the same URLs in every format). */
export function GET(): Promise<Response> {
  return webhooksSitemap("txt");
}
