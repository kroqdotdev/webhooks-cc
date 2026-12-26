// Run with: node --test .github/scripts/changed-areas.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { AREAS, CRATES, IMAGES, affected, crateSources, outputs } from "./changed-areas.mjs";

const repo = path.resolve(import.meta.dirname, "../..");
const sorted = (set) => [...set].sort();

test("a web change runs no Rust, Go or Python job", () => {
  assert.deepEqual(sorted(affected(["apps/web/lib/site.ts", "content/docs/cli.mdx"])), [
    "image:web",
  ]);
  assert.deepEqual(crateSources(["apps/web/lib/site.ts"]), []);
});

test("a path no rule names runs everything", () => {
  for (const unknown of [
    ".github/workflows/ci.yml",
    ".github/scripts/changed-areas.mjs",
    "new/x",
  ]) {
    const result = outputs([unknown]);
    assert.ok(
      AREAS.every((area) => result[area]),
      unknown
    );
    assert.deepEqual(result.images, IMAGES);
    assert.deepEqual(result.crate_sources, CRATES);
  }
  assert.deepEqual(outputs(null), outputs(["new/x"]));
});

test("the tunnel crate reaches the CLI and the edge", () => {
  assert.deepEqual(sorted(affected(["crates/tunnel/src/lib.rs"])), ["cli", "edge", "image:edge"]);
  assert.deepEqual(crateSources(["crates/tunnel/src/lib.rs"]), ["cli", "edge"]);
});

test("a copy of posthog.rs also runs the receiver's comparison", () => {
  assert.ok(affected(["apps/mx-rs/src/posthog.rs"]).has("receiver"));
  assert.ok(affected(["apps/edge-rs/src/posthog.rs"]).has("receiver"));
});

test("shared vectors run every suite that reads them", () => {
  const found = affected(["packages/sdk/conformance/verify.json"]);
  for (const area of ["cli", "receiver", "go", "python"]) assert.ok(found.has(area), area);
});

// CodeQL checks out the folders of the crates on the list and nothing else, so
// a crate outside them would never be analyzed.
test("every crate in the repository is in a folder CodeQL reads", () => {
  const manifests = execFileSync("git", ["ls-files", "*Cargo.toml"], {
    cwd: repo,
    encoding: "utf8",
  });
  const folders = [...CRATES.map((crate) => `apps/${crate}-rs/`), "crates/tunnel/"];
  const unread = manifests
    .trim()
    .split("\n")
    .filter((manifest) => !folders.some((folder) => manifest.startsWith(folder)));
  assert.deepEqual(unread, []);
});

// A Rust test that starts reading another file outside its crate fails here
// until the rules name it.
test("every file a crate reads outside its folder runs that crate", () => {
  const sources = execFileSync("git", ["ls-files", "-z", "apps/*-rs/*.rs"], {
    cwd: repo,
    encoding: "utf8",
  });
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  let checked = 0;
  for (const source of sources.split("\0").filter(Boolean)) {
    const crate = source.match(/^apps\/(\w+)-rs\//)[1];
    const text = readFileSync(path.join(repo, source), "utf8");
    for (const [, target] of text.matchAll(/"\/?(?:\.\.\/)+([\w.][\w./-]*)"/g)) {
      // Relative depth differs per macro; match the tail against real files.
      const read = files.filter((file) =>
        [target, `apps/${target}`].some(
          (t) => file === t || file.startsWith(t.replace(/\/?$/, "/"))
        )
      );
      for (const file of read.filter((file) => !file.startsWith(`apps/${crate}-rs/`))) {
        assert.ok(
          affected([file]).has(crate),
          `${source} reads ${file}, which does not run ${crate}`
        );
        checked += 1;
      }
    }
  }
  assert.ok(checked > 5, `found only ${checked} reads; has the pattern stopped matching?`);
});
