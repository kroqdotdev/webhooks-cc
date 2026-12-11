import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));

const { cliDownloadsTotal, npmDownloads, PackageSourceError, pypiDownloads } =
  await import("./analytics-packages");

function answering(bodies: Record<string, unknown>): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    const body = Object.entries(bodies).find(([prefix]) => url.startsWith(prefix))?.[1];
    if (body === undefined) return new Response("{}", { status: 404 });
    return Response.json(body);
  }) as typeof fetch;
}

describe("npmDownloads", () => {
  const PACKAGES = ["@webhooks-cc/sdk", "@webhooks-cc/mcp"];

  it("reads each package's count once npm has counted the day", async () => {
    const fetchImpl = answering({
      "https://api.npmjs.org/downloads/point/last-day/@webhooks-cc/sdk": { end: "2026-12-09" },
      "https://api.npmjs.org/downloads/point/2026-12-08/@webhooks-cc/sdk": { downloads: 11 },
      "https://api.npmjs.org/downloads/point/2026-12-08/@webhooks-cc/mcp": { downloads: 4 },
    });
    expect(await npmDownloads(fetchImpl, PACKAGES, "2026-12-08")).toEqual([
      { source: "npm", package: "@webhooks-cc/sdk", downloads: 11 },
      { source: "npm", package: "@webhooks-cc/mcp", downloads: 4 },
    ]);
  });

  it("waits for a day npm has not counted, whose count it would give as 0", async () => {
    const fetchImpl = answering({
      "https://api.npmjs.org/downloads/point/last-day/@webhooks-cc/sdk": { end: "2026-12-07" },
      "https://api.npmjs.org/downloads/point/2026-12-08/": { downloads: 0 },
    });
    await expect(npmDownloads(fetchImpl, PACKAGES, "2026-12-08")).rejects.toThrow(
      PackageSourceError
    );
  });

  it("calls an error answer the source's, not ours", async () => {
    await expect(npmDownloads(answering({}), PACKAGES, "2026-12-08")).rejects.toThrow(
      PackageSourceError
    );
  });
});

describe("pypiDownloads", () => {
  const stats = (rows: Record<string, { date: string; downloads: number }[]>) =>
    answering(
      Object.fromEntries(
        Object.entries(rows).map(([pkg, data]) => [
          `https://pypistats.org/api/packages/${pkg}/overall`,
          { data: data.map((row) => ({ category: "without_mirrors", ...row })) },
        ])
      )
    );

  it("reads the day's rows, and a package without one had none that day", async () => {
    const fetchImpl = stats({
      "webhooks-cc": [
        { date: "2026-12-07", downloads: 85 },
        { date: "2026-12-08", downloads: 44 },
      ],
      // A little-used package has no row for a day pypistats has counted.
      "pytest-webhooks-cc": [{ date: "2026-12-06", downloads: 2 }],
    });
    expect(
      await pypiDownloads(fetchImpl, ["webhooks-cc", "pytest-webhooks-cc"], "2026-12-08")
    ).toEqual([
      { source: "pypi", package: "webhooks-cc", downloads: 44 },
      { source: "pypi", package: "pytest-webhooks-cc", downloads: 0 },
    ]);
  });

  it("waits for a day after the newest any package has", async () => {
    const fetchImpl = stats({
      "webhooks-cc": [{ date: "2026-12-08", downloads: 44 }],
      "pytest-webhooks-cc": [],
    });
    await expect(
      pypiDownloads(fetchImpl, ["webhooks-cc", "pytest-webhooks-cc"], "2026-12-09")
    ).rejects.toThrow(PackageSourceError);
  });
});

describe("cliDownloadsTotal", () => {
  it("adds the whk archives over every release and leaves checksums and signatures out", async () => {
    const fetchImpl = answering({
      "https://api.github.com/repos/kroqdotdev/webhooks-cc/releases": [
        {
          tag_name: "v1.20.4",
          assets: [
            { name: "checksums.txt", download_count: 31 },
            { name: "whk-v1.20.4-x86_64-unknown-linux-gnu.tar.gz", download_count: 13 },
            { name: "whk_darwin_arm64.tar.gz", download_count: 1 },
            { name: "whk_windows_amd64.zip", download_count: 2 },
            { name: "whk-v1.20.4-x86_64-unknown-linux-gnu.tar.gz.sha256", download_count: 9 },
          ],
        },
        { tag_name: "sdk-v1.22.0", assets: [] },
      ],
    });
    expect(await cliDownloadsTotal(fetchImpl)).toBe(16);
  });
});
