import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Downloads of what we publish, per day, for the daily analytics report
 * (lib/analytics-reporter.ts, migration 00124): the npm packages, the Python
 * packages, and the `whk` archives on GitHub releases, which the install
 * script and the Homebrew tap fetch too. Go modules have no public download
 * counts, so the Go SDK is not here. Only public statistics are read; nothing
 * about an account or a person is sent anywhere.
 */

export interface PackageDownloads {
  source: "npm" | "pypi" | "github";
  package: string;
  downloads: number;
}

export const NPM_PACKAGES = ["@webhooks-cc/sdk", "@webhooks-cc/mcp"] as const;
export const PYPI_PACKAGES = ["webhooks-cc", "pytest-webhooks-cc"] as const;
/** The repository whose releases carry the `whk` archives. */
export const CLI_REPOSITORY = "kroqdotdev/webhooks-cc";
/** How the CLI's downloads are named in the report. */
export const CLI_PACKAGE = "whk";

const TIMEOUT_MS = 15_000;
const USER_AGENT = "webhooks.cc analytics";

type Fetch = typeof fetch;

async function getJson(fetchImpl: Fetch, url: string): Promise<unknown> {
  const response = await fetchImpl(url, {
    headers: { accept: "application/json", "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  return response.json();
}

/** npm's count for one package and UTC day. */
export async function npmDownloads(fetchImpl: Fetch, pkg: string, day: string): Promise<number> {
  const body = (await getJson(
    fetchImpl,
    `https://api.npmjs.org/downloads/point/${day}/${pkg}`
  )) as { downloads?: unknown };
  if (typeof body.downloads !== "number") throw new Error(`npm has no count for ${day}`);
  return body.downloads;
}

/**
 * PyPI's count for one package and UTC day, from pypistats.org, without
 * mirrors (which download everything and say nothing about use). A day
 * pypistats has not counted yet is an error, so the period is tried again.
 */
export async function pypiDownloads(fetchImpl: Fetch, pkg: string, day: string): Promise<number> {
  const body = (await getJson(
    fetchImpl,
    `https://pypistats.org/api/packages/${pkg}/overall?mirrors=false`
  )) as { data?: { category?: string; date?: string; downloads?: number }[] };
  const row = (body.data ?? []).find(
    (entry) => entry.date === day && entry.category === "without_mirrors"
  );
  if (!row) {
    // pypistats lists only days with downloads: a day before its newest one
    // with no row had none.
    const newest = (body.data ?? []).reduce(
      (latest, entry) => (entry.date && entry.date > latest ? entry.date : latest),
      ""
    );
    if (newest > day) return 0;
    throw new Error(`pypistats has no count for ${day} yet`);
  }
  return typeof row.downloads === "number" ? row.downloads : 0;
}

/**
 * The running total of `whk` archive downloads over every release (the
 * checksum files left out). GitHub gives only totals, so the report takes a
 * snapshot each day and counts the difference.
 */
export async function cliDownloadsTotal(fetchImpl: Fetch): Promise<number> {
  let total = 0;
  for (let page = 1; page <= 10; page++) {
    const releases = (await getJson(
      fetchImpl,
      `https://api.github.com/repos/${CLI_REPOSITORY}/releases?per_page=100&page=${page}`
    )) as { tag_name?: string; assets?: { name?: string; download_count?: number }[] }[];
    for (const release of releases) {
      for (const asset of release.assets ?? []) {
        if (asset.name?.startsWith("whk") && typeof asset.download_count === "number") {
          total += asset.download_count;
        }
      }
    }
    if (releases.length < 100) return total;
  }
  return total;
}

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Takes today's snapshot of the CLI's running total, once a day. A snapshot
 * taken early on a day stands for the end of the one before.
 */
export async function snapshotCliDownloads(fetchImpl: Fetch, today: string): Promise<void> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("package_download_snapshots")
    .select("day")
    .eq("source", "github")
    .eq("package", CLI_PACKAGE)
    .eq("day", today)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (data) return;
  const total = await cliDownloadsTotal(fetchImpl);
  const { error: insertError } = await admin
    .from("package_download_snapshots")
    .upsert(
      { source: "github", package: CLI_PACKAGE, day: today, total },
      { onConflict: "source,package,day", ignoreDuplicates: true }
    );
  if (insertError) throw new Error(insertError.message);
}

/**
 * The CLI's downloads on `day`: the snapshot taken the next day less the
 * one taken that day. Null when either is missing (the app was not running).
 */
export async function cliDownloadsOn(day: string): Promise<number | null> {
  const { data, error } = await createAdminClient()
    .from("package_download_snapshots")
    .select("day, total")
    .eq("source", "github")
    .eq("package", CLI_PACKAGE)
    .in("day", [day, addDays(day, 1)]);
  if (error) throw new Error(error.message);
  const start = data?.find((row) => row.day === day)?.total;
  const end = data?.find((row) => row.day === addDays(day, 1))?.total;
  if (start === undefined || end === undefined) return null;
  // A deleted release takes its downloads with it; never a negative day.
  return Math.max(0, Number(end) - Number(start));
}

/** Every package's downloads on a UTC day; throws when a source has no answer yet. */
export async function downloadsOn(fetchImpl: Fetch, day: string): Promise<PackageDownloads[]> {
  const rows: PackageDownloads[] = [];
  for (const pkg of NPM_PACKAGES) {
    rows.push({ source: "npm", package: pkg, downloads: await npmDownloads(fetchImpl, pkg, day) });
  }
  for (const pkg of PYPI_PACKAGES) {
    rows.push({
      source: "pypi",
      package: pkg,
      downloads: await pypiDownloads(fetchImpl, pkg, day),
    });
  }
  const cli = await cliDownloadsOn(day);
  if (cli !== null) rows.push({ source: "github", package: CLI_PACKAGE, downloads: cli });
  return rows;
}
