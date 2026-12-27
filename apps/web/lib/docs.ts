import fs from "fs/promises";
import path from "path";
import { parseFrontmatter } from "@/lib/frontmatter";

// -------------------------------------------------------------------
// Types
// -------------------------------------------------------------------

export interface DocFrontmatter {
  title: string;
  description: string;
  section: string;
  order: number;
  lastUpdated: string | Date;
  schema: "howto" | "faq" | "tech-article" | "none";
  keywords?: string[];
  /**
   * Path of the page search engines should treat as the original, when this
   * doc covers the same ground as a marketing page. Such docs stay out of
   * the sitemap.
   */
  canonical?: string;
  seo?: {
    ogTitle?: string;
    ogDescription?: string;
  };
}

export interface DocPage {
  slug: string;
  frontmatter: DocFrontmatter;
  content: string; // raw MDX content (without frontmatter)
}

// -------------------------------------------------------------------
// Content directory resolution
// -------------------------------------------------------------------

const CONTENT_DIR = path.resolve(process.cwd(), "../../content/docs");

// -------------------------------------------------------------------
// Read a single doc page
// -------------------------------------------------------------------

export async function getDocBySlug(slug: string): Promise<DocPage | null> {
  // A page is <slug>.mdx, or index.mdx in a directory of that name.
  const files = slug === "" ? ["index.mdx"] : [`${slug}.mdx`, path.join(slug, "index.mdx")];
  for (const file of files) {
    let raw: string;
    try {
      raw = await fs.readFile(path.join(CONTENT_DIR, file), "utf-8");
    } catch (err: unknown) {
      if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") continue;
      throw err;
    }
    const { data, content } = parseFrontmatter<DocFrontmatter>(raw);
    return { slug, frontmatter: data, content };
  }
  return null;
}

// -------------------------------------------------------------------
// Read frontmatter only (for metadata, sitemap, navigation)
// -------------------------------------------------------------------

export async function getDocFrontmatter(slug: string): Promise<DocFrontmatter | null> {
  const doc = await getDocBySlug(slug);
  return doc?.frontmatter ?? null;
}

// -------------------------------------------------------------------
// List all doc slugs (for sitemap, static generation)
// -------------------------------------------------------------------

export async function getAllDocSlugs(): Promise<string[]> {
  const slugs: string[] = [];

  async function walk(dir: string, prefix: string) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err: unknown) {
      if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") return;
      throw err;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), `${prefix}${entry.name}/`);
      } else if (entry.name.endsWith(".mdx") && !entry.name.startsWith("_")) {
        const name = entry.name.replace(/\.mdx$/, "");
        if (name === "index") {
          slugs.push(prefix.replace(/\/$/, "") || "");
        } else {
          slugs.push(`${prefix}${name}`);
        }
      }
    }
  }

  await walk(CONTENT_DIR, "");
  return slugs;
}
