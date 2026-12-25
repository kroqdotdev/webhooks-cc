import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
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

/** Files that name the changelog's path for search engines, not for a link. */
const CHANGELOG_METADATA = ["app/changelog/layout.tsx", "lib/seo.ts", "lib/sitemap.ts"];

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

function parse(file: string, text = readFileSync(file, "utf8")): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
}

/** Whether a file opens with the `"use client"` directive. */
function isClientFile(source: ts.SourceFile): boolean {
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    if (statement.expression.text === "use client") return true;
  }
  return false;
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
function specifiersOf(source: ts.SourceFile): string[] {
  return nodesOf(source).flatMap((node) => {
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
    } else if (ts.isExternalModuleReference(node)) {
      from = node.expression;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        node.expression.getText(source) === "require")
    ) {
      from = node.arguments[0];
    }
    return from && ts.isStringLiteralLike(from) ? [from.text] : [];
  });
}

/** The source file a path without its extension stands for. */
function sourceAt(base: string): string | undefined {
  return ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]
    .map((suffix) => base + suffix)
    .find((candidate) => /\.tsx?$/.test(candidate) && existsSync(candidate));
}

/** Where a package is installed for the code in a directory, looked up as Node does. */
function packageDir(name: string, from: string): string | undefined {
  const dir = path.join(from, "node_modules", name);
  if (existsSync(path.join(dir, "package.json"))) return realpathSync(dir);
  const parent = path.dirname(from);
  return parent === from ? undefined : packageDir(name, parent);
}

/** The packages a package says it needs: all of them, since which of its files are used is not read. */
function dependenciesOf(dir: string): string[] {
  const { dependencies = {} } = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  return Object.keys(dependencies).flatMap((name) => packageDir(name, dir) ?? []);
}

/**
 * What a file or an installed package loads: source files by path, packages by
 * their directory. This repository's own packages are followed into their
 * source, so that one file of theirs that needs Zod does not count for all.
 */
function importsOf(from: string): string[] {
  if (statSync(from).isDirectory()) return dependenciesOf(from);
  return specifiersOf(parse(from)).flatMap((specifier) => {
    if (specifier.startsWith("@/")) return sourceAt(path.join(ROOT, specifier.slice(2))) ?? [];
    if (specifier.startsWith("."))
      return sourceAt(path.resolve(path.dirname(from), specifier)) ?? [];
    const parts = specifier.split("/");
    const name = parts.splice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    const dir = packageDir(name, path.dirname(from));
    if (!dir) return [];
    const own = !dir.includes("node_modules");
    return (own && sourceAt(path.join(dir, "src", parts.join("/") || "index"))) || dir;
  });
}

/** A file or package as people name it. */
function nameOf(step: string): string {
  return step.split("/node_modules/").at(-1)!.replace(`${ROOT}/`, "");
}

/** Whether a string is the changelog's address, on this site or in full. */
function isChangelog(text: string): boolean {
  // Not "./changelog", which is a file.
  if (!/^(\/|https?:)/.test(text) || !URL.canParse(text, "https://webhooks.cc")) return false;
  const { hostname, pathname } = new URL(text, "https://webhooks.cc");
  return hostname === "webhooks.cc" && pathname === "/changelog";
}

/** An attribute's value, without the braces. */
function attribute(element: ts.JsxOpeningLikeElement, name: string): ts.Expression | undefined {
  const found = element.attributes.properties.find(
    (property): property is ts.JsxAttribute =>
      ts.isJsxAttribute(property) && property.name.getText() === name
  );
  const given = found?.initializer;
  return given && ts.isJsxExpression(given) ? given.expression : given;
}

/**
 * The lines that may prefetch the changelog page: every one that names its
 * address, except in the `href` of a plain anchor or of a link with
 * `prefetch={false}`. An address kept in a variable or a list, or given to
 * `router.prefetch`, counts too, because what becomes of it is not followed.
 */
function changelogPrefetches(source: ts.SourceFile): number[] {
  return nodesOf(source).flatMap((node) => {
    if (!ts.isStringLiteralLike(node) && !ts.isTemplateHead(node)) return [];
    if (!isChangelog(node.text)) return [];
    const at = ts.findAncestor(node, ts.isJsxAttribute);
    if (at?.name.getText() === "href") {
      const element = at.parent.parent;
      if (element.tagName.getText() === "a") return [];
      if (attribute(element, "prefetch")?.kind === ts.SyntaxKind.FalseKeyword) return [];
    }
    return [source.getLineAndCharacterOfPosition(node.getStart()).line + 1];
  });
}

/** Kept between the tests, which all walk much the same files. */
const importsRead = new Map<string, string[]>();

/** The shortest chain of imports from any of the files to the named file or package, or null. */
function importChain(from: string[], target: string): string[] | null {
  const cameFrom = new Map<string, string | null>(from.map((file) => [file, null]));
  // A map goes on to what is added while it is walked.
  for (const file of cameFrom.keys()) {
    if (nameOf(file) === target) {
      const chain: string[] = [];
      for (let at: string | null = file; at; at = cameFrom.get(at) ?? null) chain.unshift(at);
      return chain.map(nameOf);
    }
    const imports = importsRead.get(file) ?? importsOf(file);
    importsRead.set(file, imports);
    for (const next of imports) {
      if (!cameFrom.has(next)) cameFrom.set(next, file);
    }
  }
  return null;
}

describe("what client components import", () => {
  const files = SCAN_DIRS.flatMap((dir) => sourceFiles(path.join(ROOT, dir)));
  const clientFiles = files.filter(
    (file) => file !== path.join(ROOT, CHANGELOG_PAGE) && isClientFile(parse(file))
  );
  // Next puts this one in every page, without a directive.
  clientFiles.push(path.join(ROOT, "instrumentation-client.ts"));

  it("finds the client components and follows their imports", () => {
    expect(clientFiles.length).toBeGreaterThan(50);
    expect(importChain(clientFiles, "lib/constants.ts")).not.toBeNull();
    expect(importChain(clientFiles.slice(-1), "lib/translated-page.ts")).not.toBeNull();
  });

  it.each(Object.entries(SERVER_ONLY))("never reaches %s: %s", (name) => {
    if (name.endsWith(".ts")) expect(existsSync(path.join(ROOT, name))).toBe(true);
    expect(importChain(clientFiles, name)).toBeNull();
  });

  it("would see a package, however it gets there", () => {
    expect(importChain(clientFiles, "posthog-js")).not.toBeNull();
    expect(importChain([path.join(ROOT, "lib/env.ts")], "zod")).toEqual(["lib/env.ts", "zod"]);
    // Through one of our own packages, and through one from npm.
    const hosted = [path.join(ROOT, "lib/mcp/hosted.ts")];
    expect(importChain(hosted, "zod")).not.toBeNull();
    const mcp = packageDir("@webhooks-cc/mcp", ROOT)!;
    expect(importChain([path.join(mcp, "src/tools.ts")], "zod")).not.toBeNull();
    expect(importChain([packageDir("@modelcontextprotocol/server", ROOT)!], "zod")).toEqual([
      "@modelcontextprotocol/server",
      "zod",
    ]);
  });

  it.each([
    ['"use client";', true],
    ["'use client'", true],
    ['"use client"; // the picker', true],
    ['/* the picker */ "use strict"; "use client";', true],
    ['import x from "y"; "use client";', false],
    ['// "use client"', false],
  ])("knows a client component by its directive: %s", (text, client) => {
    expect(isClientFile(parse("file.tsx", text))).toBe(client);
  });

  it.each([
    ['import x from "y";', ["y"]],
    ['import "y";', ["y"]],
    ['import x = require("y");', ["y"]],
    ['const x = require("y");', ["y"]],
    ['const x = await import("y");', ["y"]],
    ['export * from "y";', ["y"]],
    ['import type { X } from "y"; import { type Z } from "y"; export type { W } from "y";', []],
  ])("reads what is left of an import at run time: %s", (text, specifiers) => {
    expect(specifiersOf(parse("file.ts", text))).toEqual(specifiers);
  });

  it("prefetches the changelog page from nowhere, which would fetch its text all the same", () => {
    const naming = files
      .filter((file) => !CHANGELOG_METADATA.includes(nameOf(file)))
      .map((file) => ({ file, text: readFileSync(file, "utf8") }))
      .filter(({ text }) => text.includes("/changelog"));
    expect(naming.map(({ file }) => nameOf(file))).toContain(
      "components/settings/settings-shell.tsx"
    );
    const prefetches = naming.flatMap(({ file, text }) =>
      changelogPrefetches(parse(file, text)).map((line) => `${nameOf(file)}:${line}`)
    );
    expect(prefetches).toEqual([]);
  });

  it.each([
    ['<Link href="/changelog" />', true],
    ['<Link onClick={() => go()} href="/changelog">x</Link>', true],
    ['<Link className={a > b ? "c" : "d"} href={"/changelog#mcp"}>x</Link>', true],
    ['<Button render={<Link href="/changelog" />}>x</Button>', true],
    ["<Link href={`/changelog#${track}`}>x</Link>", true],
    ['<Link href={{ pathname: "/changelog" }}>x</Link>', true],
    ['const page = "/changelog"; <Link href={page}>x</Link>', true],
    ['const links = [{ label: "Changelog", href: "/changelog" }];', true],
    ['router.prefetch("/changelog");', true],
    ['<Link onClick={() => go()} href="/changelog" prefetch={false}>x</Link>', false],
    ['<Link href={{ pathname: "/changelog" }} prefetch={false}>x</Link>', false],
    ['<a href="/changelog">x</a>', false],
    ['<a href="https://docs.example.com/changelog">x</a>', false],
    ['import { APP_VERSION } from "./changelog";', false],
  ])("sees whether the changelog may be prefetched: %s", (jsx, prefetch) => {
    expect(changelogPrefetches(parse("link.tsx", jsx))).toEqual(prefetch ? [1] : []);
  });
});
