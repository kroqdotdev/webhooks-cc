import { ogImageNotFound, ogImageResponse } from "@/lib/og/image";
import {
  getWebhookProviderPage,
  webhooksOf,
  WEBHOOK_PROVIDER_SLUGS,
} from "@/lib/webhook-provider-pages";

// One Open Graph image per provider page, all made at build time like the pages.
export const dynamicParams = false;

export function generateStaticParams() {
  return WEBHOOK_PROVIDER_SLUGS.map((provider) => ({ provider }));
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ provider: string }> }
) {
  const { provider } = await params;
  const page = getWebhookProviderPage(provider);
  if (!page) return ogImageNotFound();

  return ogImageResponse({
    kind: "Webhooks",
    // A page that leaves "test" to its tool under /tools says what it does instead.
    title: (page.seo?.tool && page.seo.h1) || `Test ${webhooksOf(page.label)}`,
    subtitle: page.inSdk
      ? "Free endpoint, signed samples, signature checks"
      : "Free endpoint, live inspector, replay to localhost",
    path: `/webhooks/${page.slug}`,
  });
}
