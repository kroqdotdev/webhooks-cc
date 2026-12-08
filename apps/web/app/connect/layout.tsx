import type { Metadata } from "next";
import { RequireAuth } from "@/components/auth/require-auth";
import { SiteHeader } from "@/components/nav/site-header";
import { SiteProvider } from "@/components/providers/site-provider";
import { currentSite } from "@/lib/site-server";

// Steps a free tool hands a signed-in person to: never search results
// (proxy.ts also sends noindex for /connect).
export const metadata: Metadata = {
  title: "Connect a channel",
  robots: { index: false, follow: false },
};

export default async function ConnectLayout({ children }: { children: React.ReactNode }) {
  return (
    <SiteProvider site={await currentSite()}>
      <SiteHeader />
      <RequireAuth>{children}</RequireAuth>
    </SiteProvider>
  );
}
