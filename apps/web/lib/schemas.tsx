import { DEFAULT_OG_IMAGE_PATH, SITE_NAME, SITE_URL, isoDate } from "./seo";
import { TEMPLATE_PROVIDER_COUNT } from "./provider-count";
import type { BlogPostData } from "@/components/blog/blog-post-shell";

// --- JsonLd component ---

export function JsonLd({ data }: { data: Record<string, unknown> }) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{
        __html: JSON.stringify(data).replace(/</g, "\\u003c"),
      }}
    />
  );
}

// --- Organization ---

export function organizationSchema() {
  return {
    "@context": "https://schema.org",
    "@type": "Organization",
    name: "webhooks.cc",
    url: SITE_URL,
    logo: `${SITE_URL}/icon.png`,
    // Profiles that exist and name the project, so search engines and
    // assistants tie the packages they meet in registries to the site.
    sameAs: [
      "https://github.com/kroqdotdev/webhooks-cc",
      "https://github.com/kroqdotdev",
      "https://www.npmjs.com/package/@webhooks-cc/sdk",
      "https://www.npmjs.com/package/@webhooks-cc/mcp",
      "https://pypi.org/project/webhooks-cc/",
      "https://pypi.org/project/pytest-webhooks-cc/",
      "https://pkg.go.dev/webhooks.cc/go",
      "https://glama.ai/mcp/servers/kroqdotdev/webhooks-cc",
      "https://mailhooks.cc",
    ],
    description:
      "Webhook and email testing tools for developers. Capture, inspect, forward, and test webhooks and email with a dashboard, CLI, SDKs for TypeScript, Python and Go, and an MCP server for AI agents.",
  };
}

// --- WebSite ---

/** The site itself, on the home page only: Google takes the site name in results from it. */
export function websiteSchema() {
  return {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: SITE_NAME,
    alternateName: ["Webhooks.cc", "webhooks cc"],
    url: SITE_URL,
  };
}

// --- WebPage / TechArticle ---

/**
 * A page with the date its content last changed or its facts were last
 * checked, as dateModified. Pass only an honest date: the one the page also
 * prints. TechArticle suits guides and references; WebPage the rest.
 */
export function webPageSchema(params: {
  path: string;
  name: string;
  description?: string;
  dateModified: Date | string;
  type?: "WebPage" | "TechArticle";
}) {
  const url = params.path === "/" ? SITE_URL : `${SITE_URL}${params.path}`;
  return {
    "@context": "https://schema.org",
    "@type": params.type ?? "WebPage",
    ...(params.type === "TechArticle" ? { headline: params.name } : { name: params.name }),
    ...(params.description && { description: params.description }),
    url,
    mainEntityOfPage: url,
    dateModified: isoDate(params.dateModified),
    inLanguage: "en-US",
    isPartOf: { "@type": "WebSite", name: SITE_NAME, url: SITE_URL },
    publisher: { "@type": "Organization", name: SITE_NAME, url: SITE_URL },
  };
}

// --- SoftwareApplication ---

export function softwareApplicationSchema() {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "webhooks.cc",
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Web",
    url: SITE_URL,
    downloadUrl: `${SITE_URL}/installation`,
    description:
      "Webhook and email testing tools for developers. Capture and inspect webhooks and email, forward to localhost with the CLI or to your servers, Slack, Discord and Google Sheets, test programmatically with the TypeScript, Python and Go SDKs, and connect AI agents via the MCP server.",
    featureList: [
      "Webhook capture and inspection",
      "Email capture at an address per endpoint",
      "Mock responses with rules and placeholders",
      `Signed test webhooks for ${TEMPLATE_PROVIDER_COUNT} providers`,
      "Signature verification",
      "CLI tunneling to localhost",
      "Forwarding to up to 10 destinations per endpoint",
      "Email parsing with layouts, including CSV, Excel and PDF attachments",
      "SDKs for TypeScript, Python and Go",
      "Remote and local MCP server for AI agents",
      "Real-time SSE streaming",
      "Request replay",
      "Team endpoint sharing",
    ],
    author: {
      "@type": "Organization",
      name: "webhooks.cc",
      url: SITE_URL,
    },
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    },
  };
}

// --- FAQPage ---

export interface FAQItem {
  question: string;
  answer: string;
}

export function faqSchema(items: FAQItem[]) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: items.map((item) => ({
      "@type": "Question",
      name: item.question,
      acceptedAnswer: {
        "@type": "Answer",
        text: item.answer,
      },
    })),
  };
}

// --- HowTo ---

export interface HowToStep {
  name: string;
  text: string;
  url?: string;
}

export function howToSchema(params: {
  name: string;
  description: string;
  steps: HowToStep[];
  totalTime?: string;
}) {
  return {
    "@context": "https://schema.org",
    "@type": "HowTo",
    name: params.name,
    description: params.description,
    ...(params.totalTime && { totalTime: params.totalTime }),
    step: params.steps.map((step, i) => ({
      "@type": "HowToStep",
      position: i + 1,
      name: step.name,
      text: step.text,
      ...(step.url && { url: step.url }),
    })),
  };
}

// --- BreadcrumbList ---

export interface BreadcrumbItem {
  name: string;
  path: string;
}

export function breadcrumbSchema(items: BreadcrumbItem[]) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: item.name,
      item: `${SITE_URL}${item.path}`,
    })),
  };
}

// --- VideoObject ---

export function videoObjectSchema() {
  return {
    "@context": "https://schema.org",
    "@type": "VideoObject",
    name: "webhooks.cc Teams Feature Demo",
    description:
      "Demo of team collaboration features: creating a team, inviting members, and sharing webhook endpoints in real time.",
    thumbnailUrl: `${SITE_URL}${DEFAULT_OG_IMAGE_PATH}`,
    contentUrl: `${SITE_URL}/video/TeamsFeature.mp4`,
    uploadDate: "2026-03-01",
  };
}

// --- BlogPosting ---

export function blogPostingSchema(post: BlogPostData) {
  const datePublished = post.publishedAt
    ? new Date(post.publishedAt).toISOString()
    : new Date(post.updatedAt).toISOString();
  const dateModified = new Date(post.updatedAt).toISOString();
  const url = `${SITE_URL}/blog/${post.slug}`;

  return {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: (post.seoTitle || post.title).replace(/ \| webhooks\.cc$/i, ""),
    description: post.seoDescription || post.description,
    url,
    mainEntityOfPage: url,
    datePublished,
    dateModified,
    articleSection: post.category,
    keywords: [...new Set([...post.keywords, ...post.tags.map((t) => t.toLowerCase())])],
    inLanguage: "en-US",
    isAccessibleForFree: true,
    image: `${SITE_URL}${DEFAULT_OG_IMAGE_PATH}`,
    author: {
      "@type": "Organization",
      name: post.authorName,
      url: SITE_URL,
    },
    publisher: {
      "@type": "Organization",
      name: "webhooks.cc",
      url: SITE_URL,
      logo: {
        "@type": "ImageObject",
        url: `${SITE_URL}/icon.png`,
      },
    },
  };
}
