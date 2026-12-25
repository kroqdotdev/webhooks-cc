import type { Metadata } from "next";
import { mailhooksOrigin } from "@/lib/site";
import { IBM_Plex_Mono, IBM_Plex_Sans } from "next/font/google";
import "./globals.css";
import {
  DEFAULT_OG_IMAGE_PATH,
  DEFAULT_PAGE_DESCRIPTION,
  DEFAULT_PAGE_TITLE,
  SITE_NAME,
  SITE_URL,
} from "@/lib/seo";
import { JsonLd, organizationSchema } from "@/lib/schemas";
import { ThemeProvider } from "@/components/providers/theme-provider";
import { PostHogProvider } from "@/components/providers/posthog-provider";
import { MaintenanceBanner } from "@/components/maintenance-banner";
import { ChatHandoffSweep } from "@/components/tools/chat-handoff-sweep";
import { AnnouncementBanner } from "@/components/announcement-banner";
import { ANNOUNCEMENTS, BANNER_HEIGHT, NO_BANNER_PATH_SOURCE } from "@/lib/announcements";
import { buildAuthMdUrl } from "@/lib/agent/metadata";
import { earlyConsentScript } from "@/lib/analytics-consent-early";
import { sessionCookieName } from "@/lib/supabase/session-cookie";

// Font variables live on <html>; globals.css names them in --font-sans and --font-mono.
const plexSans = IBM_Plex_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-plex-sans",
});

const plexMono = IBM_Plex_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-plex-mono",
});

const googleSiteVerification =
  process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION || process.env.GOOGLE_SITE_VERIFICATION;
const bingSiteVerification =
  process.env.NEXT_PUBLIC_BING_SITE_VERIFICATION || process.env.BING_SITE_VERIFICATION;

// The announcement banner is webhooks.cc's: its offset is never reserved on mailhooks.cc.
const mailhooksUrl = mailhooksOrigin();
const MAILHOOKS_HOST = mailhooksUrl ? new URL(mailhooksUrl).hostname : null;

/** A string as a JavaScript literal that is safe inside an inline script element. */
function scriptLiteral(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export const metadata: Metadata = {
  title: {
    default: DEFAULT_PAGE_TITLE,
    template: "%s | webhooks.cc",
  },
  description: DEFAULT_PAGE_DESCRIPTION,
  metadataBase: new URL(SITE_URL),
  alternates: {
    canonical: "/",
    types: {
      "application/rss+xml": `${SITE_URL}/feed.xml`,
    },
  },
  applicationName: SITE_NAME,
  openGraph: {
    type: "website",
    locale: "en_US",
    url: SITE_URL,
    siteName: SITE_NAME,
    title: DEFAULT_PAGE_TITLE,
    description: DEFAULT_PAGE_DESCRIPTION,
    images: [DEFAULT_OG_IMAGE_PATH],
  },
  twitter: {
    card: "summary_large_image",
    title: DEFAULT_PAGE_TITLE,
    description: DEFAULT_PAGE_DESCRIPTION,
    images: [DEFAULT_OG_IMAGE_PATH],
  },
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "16x16 32x32" },
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
  robots: {
    index: true,
    follow: true,
  },
  verification:
    googleSiteVerification || bingSiteVerification
      ? {
          ...(googleSiteVerification ? { google: googleSiteVerification } : {}),
          ...(bingSiteVerification ? { other: { "msvalidate.01": bingSiteVerification } } : {}),
        }
      : undefined,
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${plexSans.variable} ${plexMono.variable}`}
      suppressHydrationWarning
    >
      <head>
        <link
          rel="alternate"
          type="application/rss+xml"
          title="webhooks.cc Blog"
          href="/feed.xml"
        />
        {/* Proactive auth.md discovery (WorkOS agent-registration protocol). No
            registered IANA relation exists, so we use the self-descriptive
            rel="auth.md" mirroring the spec's canonical filename. */}
        <link
          rel="auth.md"
          type="text/markdown"
          title="Agent registration (auth.md)"
          href={buildAuthMdUrl()}
        />
        {/* next-themes sets the mode from storage; where storage throws (site data
            blocked) it sets nothing, so a dark system would paint light first. */}
        <script
          dangerouslySetInnerHTML={{
            __html: `try{localStorage.getItem("theme")}catch(e){if(matchMedia("(prefers-color-scheme: dark)").matches)document.documentElement.classList.add("dark")}`,
          }}
        />
        {ANNOUNCEMENTS.length > 0 && (
          <script
            dangerouslySetInnerHTML={{
              __html: `(function(){${MAILHOOKS_HOST ? `if(location.hostname===${scriptLiteral(MAILHOOKS_HOST)})return;` : ""}if(new RegExp(${scriptLiteral(NO_BANNER_PATH_SOURCE)}).test(location.pathname)||matchMedia('(max-width: 639px)').matches)return;var d=null;try{d=localStorage.getItem(${scriptLiteral(ANNOUNCEMENTS[0].id)})}catch(e){}if(!d)document.documentElement.style.setProperty('--ann-h','${BANNER_HEIGHT}')})();`,
            }}
          />
        )}
        <JsonLd data={organizationSchema()} />
      </head>
      <body className="font-sans">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[100] focus:bg-background focus:border focus:border-border focus:px-4 focus:py-2 focus:font-bold"
        >
          Skip to content
        </a>
        <PostHogProvider>
          <ThemeProvider>
            <noscript>
              <div
                style={{
                  padding: "1rem",
                  fontFamily: "var(--font-sans), sans-serif",
                  lineHeight: 1.5,
                }}
              >
                <strong>webhooks.cc</strong>: Webhook testing tools with CLI, TypeScript SDK, and
                MCP server. Start at{" "}
                <a href="https://webhooks.cc/docs" style={{ textDecoration: "underline" }}>
                  /docs
                </a>
                .
              </div>
            </noscript>
            <ChatHandoffSweep />
            <MaintenanceBanner />
            <AnnouncementBanner />
            {/* The skip link's target is rendered right after the site header (SiteHeader). */}
            {children}
          </ThemeProvider>
        </PostHogProvider>
        {/* Right after the cookie banner, the provider's last element: shows it where nothing
            has answered it yet, before React runs. */}
        {process.env.NEXT_PUBLIC_POSTHOG_KEY && (
          <script dangerouslySetInnerHTML={{ __html: earlyConsentScript(sessionCookieName()) }} />
        )}
      </body>
    </html>
  );
}
