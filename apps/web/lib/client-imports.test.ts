import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Modules and packages that must never reach the browser, because of their
 * size: one import from a client component, however indirect, puts the whole
 * module in the bundle of every page that shows the component.
 */
const SERVER_ONLY: Record<string, string> = {
  "lib/changelog.ts": "the whole changelog; pass the version down from a server component",
  "lib/env.ts": "Zod with every variable's rules; read process.env.NEXT_PUBLIC_... instead",
  zod: "about 33 KB gzipped; validate on the server",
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

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
}

/** Every node of a file, in no particular order. */
function nodesOf(source: ts.SourceFile): ts.Node[] {
  const nodes: ts.Node[] = [source];
  // Grows while it is walked.
  for (const node of nodes) ts.forEachChild(node, (child) => void nodes.push(child));
  return nodes;
}

/** Whether every name an import or export takes is a type, so that nothing of it is left at run time. */
function onlyTypes(names: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>): boolean {
  return names.length > 0 && names.every((name) => name.isTypeOnly);
}

/** What a file loads at run time, as written. */
function specifiersOf(file: string): string[] {
  return nodesOf(parse(file)).flatMap((node) => {
    let from: ts.Expression | undefined;
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const erased =
        clause?.phaseModifier === ts.SyntaxKind.TypeKeyword ||
        (!clause?.name && named && ts.isNamedImports(named) && onlyTypes(named.elements));
      if (!erased) from = node.moduleSpecifier;
    } else if (ts.isExportDeclaration(node)) {
      const named = node.exportClause;
      const erased =
        node.isTypeOnly || (named && ts.isNamedExports(named) && onlyTypes(named.elements));
      if (!erased) from = node.moduleSpecifier;
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      from = node.arguments[0];
    }
    return from && ts.isStringLiteralLike(from) ? [from.text] : [];
  });
}

/** The app's own files a file loads, by path, and packages by name (`zod` for `zod/v4` too). */
function importsOf(file: string): string[] {
  return specifiersOf(file).flatMap((specifier) => {
    const base = specifier.startsWith("@/")
      ? path.join(ROOT, specifier.slice(2))
      : specifier.startsWith(".")
        ? path.resolve(path.dirname(file), specifier)
        : null;
    if (!base) {
      const [scope, name] = specifier.split("/");
      return [scope.startsWith("@") ? `${scope}/${name}` : scope];
    }
    const found = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]
      .map((suffix) => base + suffix)
      .find((candidate) => /\.tsx?$/.test(candidate) && existsSync(candidate));
    return found ? [found] : [];
  });
}

/** Links to the changelog page in a file, and whether each leaves out prefetching. */
function changelogLinks(source: ts.SourceFile): { line: number; prefetch: boolean }[] {
  return nodesOf(source).flatMap((node) => {
    if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return [];
    // A plain anchor prefetches nothing.
    if (node.tagName.getText(source) === "a") return [];
    const value = (name: string) => {
      const attribute = node.attributes.properties.find(
        (property): property is ts.JsxAttribute =>
          ts.isJsxAttribute(property) && property.name.getText(source) === name
      );
      const given = attribute?.initializer;
      return given && ts.isJsxExpression(given) ? given.expression : given;
    };
    const href = value("href");
    if (!href || !ts.isStringLiteralLike(href)) return [];
    if (new URL(href.text, "https://webhooks.cc").pathname !== "/changelog") return [];
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    return [{ line: line + 1, prefetch: value("prefetch")?.kind !== ts.SyntaxKind.FalseKeyword }];
  });
}

/** The shortest chain of imports from any of the files to the target, or null. */
function importChain(from: string[], target: string): string[] | null {
  const cameFrom = new Map<string, string | null>(from.map((file) => [file, null]));
  // A map goes on to what is added while it is walked.
  for (const file of cameFrom.keys()) {
    if (file === target) {
      const chain: string[] = [];
      for (let at: string | null = file; at; at = cameFrom.get(at) ?? null) chain.unshift(at);
      return chain.map((step) => (path.isAbsolute(step) ? path.relative(ROOT, step) : step));
    }
    if (!path.isAbsolute(file)) continue;
    for (const next of importsOf(file)) {
      if (!cameFrom.has(next)) cameFrom.set(next, file);
    }
  }
  return null;
}

describe("what client components import", () => {
  const clientFiles = SCAN_DIRS.flatMap((dir) => sourceFiles(path.join(ROOT, dir))).filter(
    (file) =>
      file !== path.join(ROOT, CHANGELOG_PAGE) &&
      /^["']use client["'];?$/m.test(readFileSync(file, "utf8"))
  );

  it("finds the client components and follows their imports", () => {
    expect(clientFiles.length).toBeGreaterThan(50);
    expect(importChain(clientFiles, path.join(ROOT, "lib/constants.ts"))).not.toBeNull();
  });

  it.each(Object.entries(SERVER_ONLY))("never reaches %s: %s", (name) => {
    const target = name.endsWith(".ts") ? path.join(ROOT, name) : name;
    if (target !== name) expect(existsSync(target)).toBe(true);
    expect(importChain(clientFiles, target)).toBeNull();
  });

  it("would see a package a client component imports itself", () => {
    expect(importChain(clientFiles, "posthog-js")).not.toBeNull();
    expect(importChain([path.join(ROOT, "lib/env.ts")], "zod")).toEqual(["lib/env.ts", "zod"]);
  });

  it("prefetches the changelog page from no link, which would fetch its text all the same", () => {
    const links = SCAN_DIRS.flatMap((dir) => sourceFiles(path.join(ROOT, dir)))
      .filter((file) => readFileSync(file, "utf8").includes("/changelog"))
      .flatMap((file) =>
        changelogLinks(parse(file)).map((link) => ({ file: path.relative(ROOT, file), ...link }))
      );
    expect(links.length).toBeGreaterThan(0);
    expect(links.filter((link) => link.prefetch)).toEqual([]);
  });

  it.each([
    ['<Link href="/changelog" />', true],
    ['<Link onClick={() => go()} href="/changelog">x</Link>', true],
    ['<Link className={a > b ? "c" : "d"} href={"/changelog#mcp"}>x</Link>', true],
    ['<Button render={<Link href="/changelog" />}>x</Button>', true],
    ['<Link onClick={() => go()} href="/changelog" prefetch={false}>x</Link>', false],
  ])("sees whether a changelog link prefetches: %s", (jsx, prefetch) => {
    const source = ts.createSourceFile("link.tsx", jsx, ts.ScriptTarget.Latest, true);
    expect(changelogLinks(source)).toEqual([{ line: 1, prefetch }]);
  });
});
