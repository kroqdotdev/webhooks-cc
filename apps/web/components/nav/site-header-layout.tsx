import { SiteHeader } from "@/components/nav/site-header";

/** The layout of a public section: the site header above its pages. */
export function SiteHeaderLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <SiteHeader />
      {children}
    </>
  );
}
