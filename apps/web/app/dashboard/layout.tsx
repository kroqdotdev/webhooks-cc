import type { Metadata } from "next";
import { RequireAuth } from "@/components/auth/require-auth";
import { SiteHeader } from "@/components/nav/site-header";
import { siteHeaderTop } from "@/lib/announcements";
import { EndpointSwitcher } from "@/components/dashboard/endpoint-switcher";
import { DashboardEndpointsProvider } from "@/components/dashboard/endpoints-provider";
import { NewEndpointDialog } from "@/components/dashboard/new-endpoint-dialog";
import { DashboardAnnouncement } from "@/components/dashboard/teams-callout";
import { PolicyUpdateNotice } from "@/components/dashboard/policy-update-notice";
import { QuotaBanner } from "@/components/dashboard/quota-banner";
import { SiteProvider } from "@/components/providers/site-provider";
import { Toaster } from "@/components/ui/toaster";
import { createPageMetadata } from "@/lib/seo";
import { SITES } from "@/lib/site";
import { currentSite } from "@/lib/site-server";

export async function generateMetadata(): Promise<Metadata> {
  const site = SITES[await currentSite()];
  return {
    ...createPageMetadata({
      title: "Dashboard",
      description: "Private dashboard for viewing endpoints and captured requests.",
      path: "/dashboard",
      noIndex: true,
    }),
    title: { absolute: `Dashboard | ${site.name}` },
  };
}

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <SiteProvider site={await currentSite()}>
      <RequireAuth>
        {/* One list of endpoints for the header's switcher and the page. */}
        <DashboardEndpointsProvider>
          {/* The fixed banners leave a spacer above this frame, so the frame gives up
          their height rather than pushing its own header under them, and its
          header is its first child, so it starts below the banners.
          Positioned and clipped, the frame holds absolutely placed elements in
          its panes that have no nearer positioned ancestor, such as sr-only
          labels, which would otherwise stretch the page and let it scroll.
          Clipped rather than hidden: an overflow-hidden box is still a scroll
          container, which scrollIntoView (the settings nav) would scroll, with
          no way for a person to scroll it back. */}
          <div
            className="relative flex flex-col overflow-clip"
            style={{ height: `calc(100vh - ${siteHeaderTop()})` }}
          >
            <SiteHeader compact>
              <EndpointSwitcher />
              <NewEndpointDialog />
            </SiteHeader>
            <QuotaBanner />
            <PolicyUpdateNotice />
            <DashboardAnnouncement />
            <main aria-label="Dashboard" className="flex-1 flex flex-col min-h-0 overflow-hidden">
              {children}
            </main>
          </div>
          {/* The endpoint bar's send results; the one page with toasts. */}
          <Toaster />
        </DashboardEndpointsProvider>
      </RequireAuth>
    </SiteProvider>
  );
}
