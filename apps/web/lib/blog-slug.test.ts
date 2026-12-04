import { describe, expect, it } from "vitest";
import { isBlogSlug, isMalformedBlogPostPath } from "./blog-slug";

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
