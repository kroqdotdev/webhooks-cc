// The blog's slug rules (blog-slug.ts) and its cache clearing (blog-revalidate.ts).
import { beforeEach, describe, expect, it, vi } from "vitest";

const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({ revalidatePath }));

import { isBlogSlug, isMalformedBlogPostPath } from "./blog-slug";
import { revalidateBlogPost } from "./blog-revalidate";

describe("isBlogSlug", () => {
  it("takes lowercase words joined by single hyphens", () => {
    expect(isBlogSlug("test-stripe-webhooks-locally")).toBe(true);
    expect(isBlogSlug("mcp")).toBe(true);
  });

  it("refuses anything else", () => {
    for (const slug of [
      "",
      "Upper",
      "a--b",
      "-a",
      "a-",
      "a_b",
      "a.php",
      "%3Cx%3E",
      "a".repeat(121),
    ]) {
      expect(isBlogSlug(slug)).toBe(false);
    }
  });
});

describe("isMalformedBlogPostPath", () => {
  it("flags a post path or share image whose slug cannot exist", () => {
    expect(isMalformedBlogPostPath("/blog/wp-login.php")).toBe(true);
    expect(isMalformedBlogPostPath("/blog/Admin/opengraph-image")).toBe(true);
  });

  it("leaves real shapes, the index and previews to the routes", () => {
    for (const path of [
      "/blog",
      "/blog/",
      "/blog/test-stripe-webhooks",
      "/blog/test-stripe-webhooks/opengraph-image",
      "/blog/preview/Some_Draft",
      "/blog/a/b/c",
    ]) {
      expect(isMalformedBlogPostPath(path)).toBe(false);
    }
  });
});

describe("revalidateBlogPost", () => {
  beforeEach(() => revalidatePath.mockClear());

  it("clears the post's literal paths without a type, so their tags match", () => {
    revalidateBlogPost("hello-world");
    expect(revalidatePath.mock.calls).toEqual([
      ["/blog", "page"],
      ["/blog/hello-world"],
      ["/blog/hello-world/opengraph-image"],
      ["/blog/[slug]", "page"],
    ]);
  });

  it("never pairs a literal post path with a page or layout type", () => {
    revalidateBlogPost("hello-world");
    for (const [path, type] of revalidatePath.mock.calls) {
      if (path.startsWith("/blog/") && !path.includes("[")) expect(type).toBeUndefined();
    }
  });
});
