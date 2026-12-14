import type { Metadata, MetadataRoute } from "next";
import type { BlogPostData } from "@/components/blog/blog-post-shell";
import { TOOL_SLUGS } from "@/lib/tools/catalog";
import { COMPARE_PAIRS, type ComparePair } from "@/lib/compare-pairs";

export const SITE_URL = "https://webhooks.cc";
export const SITE_NAME = "webhooks.cc";
export const DEFAULT_PAGE_TITLE = "Webhook Testing Platform: CLI, SDK & MCP";
export const DEFAULT_PAGE_DESCRIPTION =
  "Capture and inspect webhooks and email in real time. Forward to localhost with the CLI, test in CI with the TypeScript, Python and Go SDKs, and automate workflows with the MCP server.";
export const DEFAULT_OG_IMAGE_PATH = "/og-image.jpg";

/**
 * A date as YYYY-MM-DD, for dateModified and <time dateTime>. Accepts a Date
 * or a string such as "2026-12-04" (the `updated` fields in the page data).
 */
export function isoDate(date: Date | string): string {
  return (typeof date === "string" ? new Date(`${date.slice(0, 10)}T00:00:00Z`) : date)
    .toISOString()
    .slice(0, 10);
}

/** A date as people read it on a page: "4 December 2026". */
export function longDate(date: Date | string): string {
  return new Date(`${isoDate(date)}T00:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

export const LAST_CONTENT_UPDATE = new Date("2026-07-05T00:00:00.000Z");

// Privacy policy, terms, and the subprocessor list usually change together.
const LEGAL_PAGES_UPDATED = new Date("2026-11-10T00:00:00.000Z");
// The privacy policy alone: shared previews and live tunnel answers.
const PRIVACY_UPDATED = new Date("2026-11-10T00:00:00.000Z");

// The staleness pass over the marketing pages: Python and Go SDKs, destinations,
// stored attachments, mailhooks.cc links, Devin Desktop in the MCP setup.
const MARKETING_PASS_UPDATED = new Date("2026-11-03T00:00:00.000Z");
// The home page's guides and tools links and its webhook tester copy.
const HOME_UPDATED = new Date("2026-12-04T00:00:00.000Z");
// Every compare page (the single-tool pages, the "X vs Y" pairs in
// lib/compare-pairs.ts and the index): each vendor fact rechecked on the
// vendor's own site, and the headings, tables and dates reworked, on
// 2026-12-04. The pages print this date and send it as dateModified
// (components/compare/compare-updated.tsx), so move it only after a recheck.
export const COMPARE_UPDATED = new Date("2026-12-04T00:00:00.000Z");

/**
 * The day a pair page's vendor facts were last checked: its own `checked` day
 * when the pair was reread after the last pass over every compare page.
 */
export function comparePairUpdated(pair: Pick<ComparePair, "checked">): Date {
  return pair.checked && pair.checked > COMPARE_UPDATED ? pair.checked : COMPARE_UPDATED;
}
// The rewrite of /email-testing that links to the mail comparisons.
const EMAIL_TESTING_UPDATED = new Date("2026-12-04T00:00:00.000Z");
// /pricing, its own page since it stopped redirecting to the landing page.
const PRICING_PAGE_UPDATED = new Date("2026-11-10T00:00:00.000Z");

export interface SitemapPageDefinition {
  path: string;
  changeFrequency: NonNullable<MetadataRoute.Sitemap[number]["changeFrequency"]>;
  priority: number;
  lastModified?: Date;
}

export const PUBLIC_SITEMAP_PAGES: readonly SitemapPageDefinition[] = [
  { path: "/", changeFrequency: "weekly", priority: 1, lastModified: HOME_UPDATED },
  // /go permanently redirects to / (the landing page is the guest dashboard now)
  // Individual /webhooks/[provider] pages are appended in app/sitemap.xml/route.ts
  { path: "/webhooks", changeFrequency: "monthly", priority: 0.8 },
  // Individual /share/[framework] pages are appended in lib/sitemap.ts, which
  // also dates this page by the newest of them.
  { path: "/share", changeFrequency: "monthly", priority: 0.8 },
  {
    path: "/email-testing",
    changeFrequency: "monthly",
    priority: 0.8,
    lastModified: EMAIL_TESTING_UPDATED,
  },
  {
    path: "/email-to-webhook",
    changeFrequency: "monthly",
    priority: 0.8,
    lastModified: MARKETING_PASS_UPDATED,
  },
  {
    path: "/for-teams",
    changeFrequency: "monthly",
    priority: 0.8,
    lastModified: MARKETING_PASS_UPDATED,
  },
  {
    path: "/pricing",
    changeFrequency: "monthly",
    priority: 0.9,
    lastModified: PRICING_PAGE_UPDATED,
  },
  // Docs pages are auto-generated from content/docs/ in app/sitemap.xml/route.ts
  {
    path: "/compare",
    changeFrequency: "monthly",
    priority: 0.7,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/webhook-site",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/ngrok",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/beeceptor",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/requestbin",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/hookdeck",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/svix",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/stripe-cli",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/smee",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/localtunnel",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/cloudflare-tunnel",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/pinggy",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/mailtrap",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/mailosaur",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/mailslurp",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  // Category pages: the servers and inboxes an AI agent can use.
  {
    path: "/compare/webhook-mcp-servers",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  {
    path: "/compare/ai-agent-email-inboxes",
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: COMPARE_UPDATED,
  },
  // /tools and each tool page are appended from lib/tools/catalog.ts in lib/sitemap.ts
  // The "X vs Y" pages: two other tools compared (lib/compare-pairs.ts).
  ...COMPARE_PAIRS.map((pair): SitemapPageDefinition => ({
    path: `/compare/${pair.slug}`,
    changeFrequency: "monthly",
    priority: 0.6,
    lastModified: comparePairUpdated(pair),
  })),
  // Blog pages are dynamically generated from Supabase in app/sitemap.xml/route.ts
  {
    path: "/installation",
    changeFrequency: "monthly",
    priority: 0.8,
    lastModified: MARKETING_PASS_UPDATED,
  },
  // /login is noindexed - excluded from sitemap intentionally
  { path: "/changelog", changeFrequency: "weekly", priority: 0.5 },
  { path: "/support", changeFrequency: "monthly", priority: 0.6 },
  { path: "/privacy", changeFrequency: "yearly", priority: 0.3, lastModified: PRIVACY_UPDATED },
  { path: "/terms", changeFrequency: "yearly", priority: 0.3, lastModified: LEGAL_PAGES_UPDATED },
  {
    path: "/subprocessors",
    changeFrequency: "yearly",
    priority: 0.3,
    lastModified: LEGAL_PAGES_UPDATED,
  },
];

interface PageMetadataInput {
  title: string;
  description: string;
  path: string;
  noIndex?: boolean;
  keywords?: readonly string[];
  /** Canonical path when it differs from `path`. */
  canonical?: string;
}

/** The size of every generated Open Graph image (lib/og/image.tsx). */
export const OG_IMAGE_SIZE = { width: 1200, height: 630 } as const;

/**
 * The compare pages, by the last part of their path. The sitemap list above
 * is the one place every compare page is already named, so a page added
 * there gets its generated image with no other step.
 */
export const COMPARE_PAGE_SLUGS: readonly string[] = PUBLIC_SITEMAP_PAGES.flatMap((page) => {
  const match = /^\/compare\/([a-z0-9-]+)$/.exec(page.path);
  return match ? [match[1]] : [];
});

/**
 * The path of a page's generated Open Graph image, or null for a page that
 * shares the static one. Each path is answered by an `opengraph-image` route
 * beside the page (app/compare, app/webhooks, app/share, app/tools, app/blog/[slug]).
 */
export function generatedOgImagePath(path: string): string | null {
  if (path === "/compare" || path === "/webhooks" || path === "/share" || path === "/tools") {
    return `${path}/opengraph-image`;
  }
  const [, section, slug, ...rest] = path.split("/");
  if (!slug || rest.length > 0) return null;
  if (section === "compare") {
    return COMPARE_PAGE_SLUGS.includes(slug) ? `${path}/opengraph-image` : null;
  }
  if (section === "tools") {
    return TOOL_SLUGS.includes(slug) ? `${path}/opengraph-image` : null;
  }
  // Provider pages, framework pages and blog posts only ask for metadata once they exist.
  if (section === "webhooks" || section === "share" || section === "blog") {
    return `${path}/opengraph-image`;
  }
  return null;
}

type SocialImages = NonNullable<NonNullable<Metadata["openGraph"]>["images"]>;

/** `openGraph.images` and `twitter.images` for a page: its own image, or the shared one. */
function socialImages(path: string, title: string): SocialImages {
  const generated = generatedOgImagePath(path);
  if (!generated) return [DEFAULT_OG_IMAGE_PATH];
  return [{ url: generated, ...OG_IMAGE_SIZE, type: "image/png", alt: title }];
}

function toAbsoluteUrl(path: string): string {
  if (path === "/") {
    return SITE_URL;
  }

  return `${SITE_URL}${path}`;
}

export function createPageMetadata({
  title,
  description,
  path,
  noIndex = false,
  keywords,
  canonical = path,
}: PageMetadataInput): Metadata {
  const absoluteUrl = toAbsoluteUrl(path);
  const images = socialImages(path, title);

  return {
    title,
    description,
    alternates: {
      canonical,
    },
    openGraph: {
      type: "website",
      locale: "en_US",
      url: absoluteUrl,
      siteName: SITE_NAME,
      title,
      description,
      images,
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images,
    },
    robots: {
      index: !noIndex,
      follow: !noIndex,
    },
    keywords: keywords ? [...keywords] : undefined,
  };
}

export function createDynamicBlogPostMetadata(post: BlogPostData): Metadata {
  const rawTitle = post.seoTitle || post.title;
  const title = rawTitle.replace(/ \| webhooks\.cc$/i, "");
  const description = post.seoDescription || post.description;
  const canonical = post.canonicalUrl ?? `/blog/${post.slug}`;
  const absoluteUrl = toAbsoluteUrl(`/blog/${post.slug}`);
  const publishedTime = post.publishedAt ? new Date(post.publishedAt).toISOString() : undefined;
  const modifiedTime = new Date(post.updatedAt).toISOString();
  const images = socialImages(`/blog/${post.slug}`, title);

  return {
    title,
    description,
    alternates: {
      canonical,
    },
    openGraph: {
      type: "article",
      locale: "en_US",
      url: absoluteUrl,
      siteName: SITE_NAME,
      title,
      description,
      images,
      publishedTime,
      modifiedTime,
      section: post.category,
      tags: [...post.tags],
      authors: [post.authorName],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images,
    },
    robots: {
      index: true,
      follow: true,
    },
    keywords: [...new Set([...post.keywords, ...post.tags.map((t) => t.toLowerCase())])],
    authors: [{ name: post.authorName, url: SITE_URL }],
  };
}
