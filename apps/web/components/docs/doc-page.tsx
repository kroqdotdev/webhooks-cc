import { notFound } from "next/navigation";
import { compileMDX } from "next-mdx-remote/rsc";
import rehypePrettyCode from "rehype-pretty-code";
import { prettyCodeOptions } from "@/lib/code-highlight";
import rehypeSlug from "rehype-slug";
import remarkGfm from "remark-gfm";
import { getAllDocSlugs, getDocBySlug } from "@/lib/docs";
import { SITE_URL, createPageMetadata } from "@/lib/seo";
import { mdxComponents } from "@/components/docs/mdx-components";
import { PrevNextNav } from "@/components/docs/prev-next";
import { DocsCTA } from "@/components/docs/docs-cta";
import { getPrevNext } from "@/lib/docs-nav";
import { rehypeExtractHeadings } from "@/lib/rehype-extract-headings";
import { TableOfContents, type TocItem } from "@/components/docs/toc";
import { MovedAnchors } from "@/components/docs/moved-anchors";
import { MOVED_ANCHORS } from "@/lib/docs-moved-anchors";
import { JsonLd, faqSchema, howToSchema, webPageSchema } from "@/lib/schemas";
import { UpdatedDate } from "@/components/content/updated-date";
import { extractFaqItems, extractHowToSteps } from "@/lib/mdx-schema-extract";
import type { Metadata } from "next";

/**
 * One doc page, shown on webhooks.cc at /docs/* (app/docs) and on mailhooks.cc
 * at the same paths (app/mailhooks/docs, through next.config.ts's host
 * rewrites). The content is one copy with one canonical URL on webhooks.cc;
 * mailhooks.cc only serves it under its own header and footer.
 */

export interface DocPageProps {
  params: Promise<{ slug?: string[] }>;
}

export async function docStaticParams(): Promise<{ slug: string[] }[]> {
  const slugs = await getAllDocSlugs();
  return slugs.map((slug) => ({
    slug: slug ? slug.split("/") : [],
  }));
}

/**
 * The page's metadata. `absoluteCanonical` makes the canonical URL absolute on
 * webhooks.cc, for mailhooks.cc, whose metadataBase is its own origin.
 */
export async function docMetadata(
  { params }: DocPageProps,
  { absoluteCanonical = false }: { absoluteCanonical?: boolean } = {}
): Promise<Metadata> {
  const { slug } = await params;
  const slugPath = slug?.join("/") ?? "";
  const doc = await getDocBySlug(slugPath);

  if (!doc) return {};

  const { frontmatter: fm } = doc;
  const path = slugPath ? `/docs/${slugPath}` : "/docs";
  const canonical = fm.canonical ?? path;
  return createPageMetadata({
    title: fm.seo?.ogTitle ?? fm.title,
    description: fm.seo?.ogDescription ?? fm.description,
    path,
    keywords: fm.keywords,
    canonical:
      absoluteCanonical && canonical.startsWith("/") ? `${SITE_URL}${canonical}` : canonical,
  });
}

export async function DocPage({ params }: DocPageProps) {
  const { slug } = await params;
  const slugPath = slug?.join("/") ?? "";
  const doc = await getDocBySlug(slugPath);

  if (!doc) notFound();

  const { content, frontmatter: fm } = doc;

  const headings: TocItem[] = [];

  const { content: mdxContent } = await compileMDX({
    source: content,
    components: mdxComponents,
    options: {
      mdxOptions: {
        remarkPlugins: [remarkGfm],
        rehypePlugins: [
          rehypeSlug,
          rehypeExtractHeadings(headings),
          [rehypePrettyCode, prettyCodeOptions],
        ],
      },
    },
  });

  const href = slugPath ? `/docs/${slugPath}` : "/docs";
  const { prev, next } = getPrevNext(href);

  // Build JSON-LD from frontmatter schema field
  let schemaData: Record<string, unknown> | null = null;
  // A how-to page can carry an FAQ too; its questions get their own node.
  const faqItems = extractFaqItems(content);
  const extraFaqData = fm.schema === "howto" && faqItems.length > 0 ? faqSchema(faqItems) : null;
  if (fm.schema === "faq") {
    if (faqItems.length > 0) {
      schemaData = faqSchema(faqItems);
    }
  } else if (fm.schema === "howto") {
    const steps = extractHowToSteps(content);
    if (steps.length > 0) {
      schemaData = howToSchema({
        name: fm.title,
        description: fm.description,
        steps,
      });
    }
  }

  return (
    <div
      className={
        // The page streams, so a long one paints before the table of contents
        // has arrived: with fixed columns the article does not narrow when it does.
        headings.length >= 3
          ? "xl:grid xl:grid-cols-[minmax(0,48rem)_12rem] xl:gap-10"
          : "flex gap-10"
      }
    >
      {schemaData && <JsonLd data={schemaData} />}
      {extraFaqData && <JsonLd data={extraFaqData} />}
      {/* A page whose canonical is another page (a duplicate of a guide) leaves
          the article node to that page, so the markup never names two URLs. */}
      {fm.lastUpdated && !fm.canonical && (
        <JsonLd
          data={webPageSchema({
            path: href,
            name: fm.title,
            description: fm.description,
            dateModified: fm.lastUpdated,
            type: "TechArticle",
          })}
        />
      )}
      {MOVED_ANCHORS[slugPath] && <MovedAnchors anchors={MOVED_ANCHORS[slugPath]} />}
      <TableOfContents headings={headings}>
        <article className="max-w-3xl flex-1 min-w-0">
          <h1 className="text-3xl md:text-4xl font-bold mb-4">{fm.title}</h1>
          <p className="text-lg text-muted-foreground mb-2">{fm.description}</p>
          {fm.lastUpdated && <UpdatedDate date={fm.lastUpdated} className="font-normal mb-10" />}
          {!fm.lastUpdated && <div className="mb-6" />}
          <div className="docs-content">{mdxContent}</div>
          <PrevNextNav prev={prev} next={next} />
          <DocsCTA />
        </article>
      </TableOfContents>
    </div>
  );
}
