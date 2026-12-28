import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = join(__dirname, "../public/install.sh");

// The body quotes a tag_name of its own, as release notes may.
const release = {
  url: "https://api.github.com/repos/kroqdotdev/webhooks-cc/releases/1",
  tag_name: "v1.2.3",
  name: "whk 1.2.3",
  body: 'Reads "tag_name": "v9.9.9" from the release',
  mentions_count: 1,
};

describe("install.sh", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "install-sh-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    ["one line", JSON.stringify(release)],
    ["many lines", JSON.stringify(release, null, 2)],
  ])("reads the version from a release answer on %s", (_, answer) => {
    writeFileSync(join(dir, "release.json"), answer);
    // Stands in for curl: gives the release, and fails every download after it.
    writeFileSync(
      join(dir, "curl"),
      `#!/bin/sh\ncase "$*" in *api.github.com*) cat "${dir}/release.json" ;; *) exit 22 ;; esac\n`
    );
    chmodSync(join(dir, "curl"), 0o755);

    const run = spawnSync("sh", [SCRIPT], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, WHK_INSTALL_DIR: dir },
    });

    expect(run.stdout).toContain("Preparing install for whk v1.2.3 (");
  });
});
