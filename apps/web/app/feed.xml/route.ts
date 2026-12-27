import { SITE_NAME, SITE_URL } from "@/lib/seo";
import { escapeXml } from "@/lib/sitemap";
import { listPublishedBlogPosts } from "@/lib/supabase/blog-posts";

export const dynamic = "force-dynamic";

export async function GET() {
  const posts = await listPublishedBlogPosts();

  const lastBuildDate = posts[0]
    ? new Date(posts[0].updatedAt).toUTCString()
    : new Date().toUTCString();

  const items = posts
    .map((post) => {
      const url = `${SITE_URL}/blog/${post.slug}`;
      const pubDate = post.publishedAt
        ? new Date(post.publishedAt).toUTCString()
        : new Date(post.updatedAt).toUTCString();
      return `<item>
  <title>${escapeXml(post.title)}</title>
  <link>${url}</link>
  <guid>${url}</guid>
  <pubDate>${pubDate}</pubDate>
  <description>${escapeXml(post.seoDescription || post.description)}</description>
  <category>${escapeXml(post.category)}</category>
</item>`;
    })
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
<channel>
  <title>${escapeXml(`${SITE_NAME} Blog`)}</title>
  <link>${SITE_URL}/blog</link>
  <description>${escapeXml(
    "Practical webhook guides for local development, CI assertions, and AI-assisted debugging workflows."
  )}</description>
  <language>en-us</language>
  <lastBuildDate>${lastBuildDate}</lastBuildDate>
  <atom:link href="${SITE_URL}/feed.xml" rel="self" type="application/rss+xml" xmlns:atom="http://www.w3.org/2005/Atom" />
${items}
</channel>
</rss>`;

  return new Response(xml, {
    headers: {
      "Content-Type": "application/rss+xml; charset=utf-8",
      "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=86400",
    },
  });
}
