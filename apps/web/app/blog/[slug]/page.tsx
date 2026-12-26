import { cache } from "react";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { compileContentMDX } from "@/lib/content-mdx";
import { pickRelatedPosts } from "@/lib/blog-related";
import { createDynamicBlogPostMetadata } from "@/lib/seo";
import { BlogPostShell, type BlogPostData } from "@/components/blog/blog-post-shell";
import { extractHowToSteps } from "@/lib/mdx-schema-extract";
import { isBlogSlug } from "@/lib/blog-slug";
import { getPublishedBlogPostBySlug, listPublishedBlogPosts } from "@/lib/supabase/blog-posts";

export const revalidate = 3600;

// No posts are rendered at build time (the image is built without the
// database), but the empty list is what lets each post be cached on its first
// visit and revalidated hourly. Without generateStaticParams the route renders
// on every request and goes out as `private, no-cache, no-store`, so neither
// Cloudflare nor a crawler's cache keeps it.
export function generateStaticParams(): { slug: string }[] {
  return [];
}

interface PageProps {
  params: Promise<{ slug: string }>;
}

// A failed query throws rather than reading as "no such post": the answer is
// cached, so a database blip must not be kept as a 404 for an hour, and a
// failed revalidation keeps serving the page it had.
const getPost = cache(async (slug: string) => {
  if (!isBlogSlug(slug)) return null;
  return await getPublishedBlogPostBySlug(slug, { throwOnError: true });
});

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const post = await getPost(slug);
  if (!post) return {};
  return createDynamicBlogPostMetadata(post as BlogPostData);
}

export default async function BlogPostPage({ params }: PageProps) {
  const { slug } = await params;
  const post = await getPost(slug);
  if (!post) notFound();

  const [{ content, headings }, allPosts] = await Promise.all([
    compileContentMDX(post.content),
    listPublishedBlogPosts(),
  ]);

  const relatedPosts = pickRelatedPosts(post, allPosts).map((p) => ({
    slug: p.slug,
    title: p.title,
    description: p.description,
  }));

  const howToSteps = post.schemaType === "howto" ? extractHowToSteps(post.content) : undefined;

  return (
    <BlogPostShell
      post={post as BlogPostData}
      headings={headings}
      relatedPosts={relatedPosts}
      howToSteps={howToSteps}
    >
      {content}
    </BlogPostShell>
  );
}
