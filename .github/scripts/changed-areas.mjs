// Which CI jobs a pull request can affect. The `changes` jobs in ci.yml and
// codeql.yml run this and skip the rest.
//
// It fails open: a path no rule names runs everything, and so does anything
// but a pull request. Every push to main runs every job, so a rule that is
// too narrow is caught there, before a deploy (which wants a green main).
// The TypeScript jobs are not listed because they always run: the web and SDK
// tests read files from all over the repository.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const CRATES = ["cli", "receiver", "mx", "edge", "parser"];
export const AREAS = [...CRATES, "go", "python", "pytest_plugin"];
export const IMAGES = ["web", "receiver", "mx", "edge"];
const EVERYTHING = [...AREAS, ...IMAGES.map((image) => `image:${image}`)];
const WEB = "image:web";

// The first rule that matches a path decides. Tests that read files outside
// their own folder are why some paths name more than one area;
// changed-areas.test.mjs finds those reads in the Rust sources.
const RULES = [
  [/^apps\/cli-rs\//, ["cli"]],
  // One file copied into three crates; a receiver test compares the copies.
  [/^apps\/mx-rs\/src\/posthog\.rs$/, ["mx", "image:mx", "receiver"]],
  [/^apps\/edge-rs\/src\/posthog\.rs$/, ["edge", "image:edge", "receiver"]],
  [/^apps\/receiver-rs\//, ["receiver", "image:receiver"]],
  [/^apps\/mx-rs\//, ["mx", "image:mx"]],
  [/^apps\/edge-rs\//, ["edge", "image:edge"]],
  [/^crates\/tunnel\//, ["cli", "edge", "image:edge"]],
  // The web image builds the parser and ships it.
  [/^apps\/parser-rs\//, ["parser", WEB]],
  [/^packages\/sdk-go\//, ["go"]],
  [/^packages\/sdk-python\//, ["python", "pytest_plugin"]],
  [/^packages\/pytest-webhooks-cc\//, ["pytest_plugin"]],
  // The vectors every SDK and the receiver run, and the provider lists.
  [
    /^packages\/sdk\/(conformance\/|src\/templates\.ts$)/,
    ["cli", "receiver", "go", "python", "pytest_plugin", WEB],
  ],
  [/^apps\/web\/lib\/agent\/pow-vectors\.json$/, ["cli", "go", "python", WEB]],
  [/^apps\/web\/lib\/billing\/change\.ts$/, ["cli", WEB]],
  [/^(plugins\/|capabilities\.json$)/, ["cli", WEB]],
  [/^\.github\/workflows\/cli-release\.yml$/, ["cli"]],
  [
    /^\.github\/(ISSUE_TEMPLATE\/|assets\/|PULL_REQUEST_TEMPLATE\.md$|dependabot\.yml$|workflows\/[^/]*(publish|release|cla|dependency-review)[^/]*\.yml$)/,
    [],
  ],
  [/^(AGENTS|CLA|CLAUDE|CODE_OF_CONDUCT|CONTRIBUTING|README|SECURITY)\.md$/, []],
  [/^(supabase|infra)\//, []],
  [/^(apps\/web|content|packages\/(sdk|mcp|zapier-app|make-app))\//, [WEB]],
  [/^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|turbo\.json)$/, [WEB]],
  [/^eslint\.config\.js$/, []],
];

/** What the changed paths can affect: areas, and images as `image:<name>`. */
export function affected(paths) {
  const found = new Set();
  for (const path of paths) {
    const rule = RULES.find(([pattern]) => pattern.test(path));
    for (const area of rule ? rule[1] : EVERYTHING) found.add(area);
  }
  return found;
}

/** The crates CodeQL reads again: those whose own sources changed. */
export function crateSources(paths) {
  const found = new Set();
  for (const path of paths) {
    const crate = path.match(/^apps\/(cli|receiver|mx|edge|parser)-rs\//)?.[1];
    if (crate) found.add(crate);
    else if (path.startsWith("crates/tunnel/")) ["cli", "edge"].forEach((c) => found.add(c));
    else if (!RULES.some(([pattern]) => pattern.test(path))) return [...CRATES];
  }
  return CRATES.filter((crate) => found.has(crate));
}

export function outputs(paths) {
  const all = paths === null;
  const found = all ? new Set(EVERYTHING) : affected(paths);
  return {
    ...Object.fromEntries(AREAS.map((area) => [area, found.has(area)])),
    images: IMAGES.filter((image) => found.has(`image:${image}`)),
    crate_sources: all ? CRATES : crateSources(paths),
  };
}

// A pull request is checked out as its merge commit, whose first parent is the
// base branch. Renames are listed as a deletion and an addition.
function changedPaths() {
  if (process.env.GITHUB_EVENT_NAME !== "pull_request") return null;
  try {
    const diff = ["diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD"];
    const paths = execFileSync("git", diff, { encoding: "utf8" }).split("\0").filter(Boolean);
    return paths.length > 0 ? paths : null;
  } catch (error) {
    console.log(`::warning::Could not list the changed files, so every job runs: ${error.message}`);
    return null;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const result = outputs(changedPaths());
  const lines = Object.entries(result).map(
    ([key, value]) => `${key}=${typeof value === "boolean" ? value : JSON.stringify(value)}`
  );
  console.log(lines.join("\n"));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n");
}
