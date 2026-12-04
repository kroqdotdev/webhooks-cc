/**
 * A blog post's slug: lowercase words joined by single hyphens, as every post
 * has. The API refuses any other slug, and proxy.ts answers 404 for a post
 * path that does not have this shape before the page renders, so a scan of
 * random paths never writes cached 404 pages to disk (app/blog/[slug] caches
 * what it renders, a 404 included).
 */
export const BLOG_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const BLOG_SLUG_MAX = 120;

export function isBlogSlug(slug: string): boolean {
  return slug.length <= BLOG_SLUG_MAX && BLOG_SLUG_PATTERN.test(slug);
}

const BLOG_POST_PATH = /^\/blog\/([^/]+)(?:\/opengraph-image)?\/?$/;

/** True for /blog/<x> or its share image when <x> cannot be a post's slug. */
export function isMalformedBlogPostPath(pathname: string): boolean {
  const match = BLOG_POST_PATH.exec(pathname);
  if (!match || match[1] === "preview") return false;
  return !isBlogSlug(match[1]);
}
