import type { Metadata } from "next";
import { SiteProvider } from "@/components/providers/site-provider";
import { createPageMetadata } from "@/lib/seo";
import { currentSite } from "@/lib/site-server";

export const metadata: Metadata = createPageMetadata({
  title: "Checkout",
  description: "Pay for a plan or add-on an agent or tool prepared for your webhooks.cc account.",
  path: "/checkout",
  noIndex: true,
});

export default async function CheckoutLinkLayout({ children }: { children: React.ReactNode }) {
  return <SiteProvider site={await currentSite()}>{children}</SiteProvider>;
}
