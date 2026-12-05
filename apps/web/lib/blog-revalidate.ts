import { revalidatePath } from "next/cache";

/**
 * Clears the cached blog pages a change to one post touches.
 *
 * A literal path takes no type: with "page", Next turns `/blog/<slug>` into
 * the tag `/blog/<slug>/page`, which no cached page carries (a post's page is
 * tagged `/blog/[slug]/page` and `/blog/<slug>`), so nothing would clear.
 * `/blog` is its own route file, so its "page" tag matches.
 *
 * Every post's page is cleared too, since any change (a new post, an edit,
 * an unpublish, a delete) can reach the related-post lists on other posts.
 */
export function revalidateBlogPost(slug: string) {
  revalidatePath("/blog", "page");
  // The post's page and share image may hold a 404 cached from before it existed.
  revalidatePath(`/blog/${slug}`);
  revalidatePath(`/blog/${slug}/opengraph-image`);
  revalidatePath("/blog/[slug]", "page");
}
