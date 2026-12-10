import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));

const { cliDownloadsTotal, npmDownloads, pypiDownloads } = await import("./analytics-packages");

function answering(bodies: Record<string, unknown>): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    const body = Object.entries(bodies).find(([prefix]) => url.startsWith(prefix))?.[1];
    if (body === undefined) return new Response("{}", { status: 404 });
    return Response.json(body);
  }) as typeof fetch;
}

describe("npmDownloads", () => {
  it("reads one day's count", async () => {
    const fetchImpl = answering({
      "https://api.npmjs.org/downloads/point/2026-12-08/@webhooks-cc/sdk": { downloads: 11 },
    });
    expect(await npmDownloads(fetchImpl, "@webhooks-cc/sdk", "2026-12-08")).toBe(11);
  });

  it("fails on an answer without a count, so the day is tried again", async () => {
    await expect(npmDownloads(answering({}), "@webhooks-cc/sdk", "2026-12-08")).rejects.toThrow(
      "answered 404"
    );
  });
});

describe("pypiDownloads", () => {
  const stats = (rows: { date: string; downloads: number }[]) =>
    answering({
      "https://pypistats.org/api/packages/webhooks-cc/overall": {
        data: rows.map((row) => ({ category: "without_mirrors", ...row })),
      },
    });

  it("reads the day's row", async () => {
    const fetchImpl = stats([
      { date: "2026-12-07", downloads: 85 },
      { date: "2026-12-08", downloads: 44 },
    ]);
    expect(await pypiDownloads(fetchImpl, "webhooks-cc", "2026-12-08")).toBe(44);
  });

  it("reads a missing day before the newest as none, and a later one as not counted yet", async () => {
    const fetchImpl = stats([
      { date: "2026-12-06", downloads: 3 },
      { date: "2026-12-08", downloads: 44 },
    ]);
    expect(await pypiDownloads(fetchImpl, "webhooks-cc", "2026-12-07")).toBe(0);
    await expect(pypiDownloads(fetchImpl, "webhooks-cc", "2026-12-09")).rejects.toThrow("no count");
  });
});

describe("cliDownloadsTotal", () => {
  it("adds the whk archives over every release and leaves the checksums out", async () => {
    const fetchImpl = answering({
      "https://api.github.com/repos/kroqdotdev/webhooks-cc/releases": [
        {
          tag_name: "v1.20.4",
          assets: [
            { name: "checksums.txt", download_count: 31 },
            { name: "whk-v1.20.4-x86_64-unknown-linux-gnu.tar.gz", download_count: 13 },
            { name: "whk_darwin_arm64.tar.gz", download_count: 1 },
          ],
        },
        { tag_name: "sdk-v1.22.0", assets: [] },
      ],
    });
    expect(await cliDownloadsTotal(fetchImpl)).toBe(14);
  });
});
