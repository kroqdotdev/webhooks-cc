import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Modules that must never reach the browser, because of their size: one import
 * from a client component, however indirect, puts the whole module in the
 * bundle of every page that shows the component.
 */
const SERVER_ONLY: Record<string, string> = {
  "lib/changelog.ts": "the whole changelog; pass the version down from a server component",
  "lib/env.ts": "Zod with every variable's rules; read process.env.NEXT_PUBLIC_... instead",
};

/** The changelog page filters what it shows in the browser, so it carries the text itself. */
const CHANGELOG_PAGE = "app/changelog/page.tsx";

const ROOT = path.resolve(__dirname, "..");
const SCAN_DIRS = ["app", "components", "hooks", "lib"];
const TEST_FILE = /\.test\.tsx?$/;

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry) && !TEST_FILE.test(entry) ? [full] : [];
  });
}

/** The app's own files a source file loads at run time; type-only imports are erased. */
function importsOf(file: string): string[] {
  const source = readFileSync(file, "utf8");
  const statements =
    /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[\w*{][^;"']*?\sfrom\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']/g;
  return [...source.matchAll(statements)].flatMap((match) => {
    const specifier = match[1] ?? match[2];
    const base = specifier.startsWith("@/")
      ? path.join(ROOT, specifier.slice(2))
      : specifier.startsWith(".")
        ? path.resolve(path.dirname(file), specifier)
        : null;
    if (!base) return [];
    const found = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]
      .map((suffix) => base + suffix)
      .find((candidate) => /\.tsx?$/.test(candidate) && existsSync(candidate));
    return found ? [found] : [];
  });
}

/** The shortest chain of imports from any of the files to the target, or null. */
function importChain(from: string[], target: string): string[] | null {
  const cameFrom = new Map<string, string | null>(from.map((file) => [file, null]));
  const queue = [...from];
  for (let file = queue.shift(); file; file = queue.shift()) {
    if (file === target) {
      const chain: string[] = [];
      for (let at: string | null = file; at; at = cameFrom.get(at) ?? null) chain.unshift(at);
      return chain.map((step) => path.relative(ROOT, step));
    }
    for (const next of importsOf(file)) {
      if (cameFrom.has(next)) continue;
      cameFrom.set(next, file);
      queue.push(next);
    }
  }
  return null;
}

describe("what client components import", () => {
  const clientFiles = SCAN_DIRS.flatMap((dir) => sourceFiles(path.join(ROOT, dir))).filter(
    (file) =>
      file !== path.join(ROOT, CHANGELOG_PAGE) &&
      /^(?:\s|\/\/.*|\/\*[\s\S]*?\*\/)*["']use client["']/.test(readFileSync(file, "utf8"))
  );

  it("finds the client components and follows their imports", () => {
    expect(clientFiles.length).toBeGreaterThan(50);
    expect(importChain(clientFiles, path.join(ROOT, "lib/constants.ts"))).not.toBeNull();
  });

  it.each(Object.entries(SERVER_ONLY))("never reaches %s: %s", (file) => {
    const target = path.join(ROOT, file);
    expect(existsSync(target)).toBe(true);
    expect(importChain(clientFiles, target)).toBeNull();
  });

  it("prefetches the changelog page from no link, which would fetch its text all the same", () => {
    const links = SCAN_DIRS.flatMap((dir) => sourceFiles(path.join(ROOT, dir))).flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/<Link\s[^>]*href="\/changelog"[^>]*>/g)].map(
        ([tag]) => ({
          file: path.relative(ROOT, file),
          prefetch: !tag.includes("prefetch={false}"),
        })
      )
    );
    expect(links.length).toBeGreaterThan(0);
    expect(links.filter((link) => link.prefetch)).toEqual([]);
  });
});
