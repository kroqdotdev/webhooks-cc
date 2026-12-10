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

/**
 * A download source that has not counted the day yet, or did not answer:
 * not ours to fix, so the reporter logs it and tries the day again rather
 * than reporting an error.
 */
export class PackageSourceError extends Error {}

async function getJson(fetchImpl: Fetch, url: string): Promise<unknown> {
  const host = new URL(url).host;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new PackageSourceError(
      `${host} did not answer: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (!response.ok) throw new PackageSourceError(`${host} answered ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new PackageSourceError(`${host} answered something other than JSON`);
  }
}

/**
 * npm's counts for one UTC day. npm answers 0 for a day it has not counted
 * yet, so the newest day it has counted is read first (`last-day`, whose
 * `end` is that day) and an earlier one is not ready.
 */
export async function npmDownloads(
  fetchImpl: Fetch,
  packages: readonly string[],
  day: string
): Promise<PackageDownloads[]> {
  const latest = (await getJson(
    fetchImpl,
    `https://api.npmjs.org/downloads/point/last-day/${packages[0]}`
  )) as { end?: unknown };
  if (typeof latest.end !== "string" || latest.end < day) {
    throw new PackageSourceError(`npm has not counted ${day} yet`);
  }
  const rows: PackageDownloads[] = [];
  for (const pkg of packages) {
    const body = (await getJson(
      fetchImpl,
      `https://api.npmjs.org/downloads/point/${day}/${pkg}`
    )) as { downloads?: unknown };
    if (typeof body.downloads !== "number") {
      throw new PackageSourceError(`npm has no count for ${pkg} on ${day}`);
    }
    rows.push({ source: "npm", package: pkg, downloads: body.downloads });
  }
  return rows;
}

/**
 * PyPI's counts for one UTC day, from pypistats.org, without mirrors (which
 * download everything and say nothing about use). pypistats lists only days
 * with downloads, so a package with no row for a day pypistats has counted
 * had none; whether it has counted the day is read from the newest day over
 * every package, since a little-used one can go days without a row.
 */
export async function pypiDownloads(
  fetchImpl: Fetch,
  packages: readonly string[],
  day: string
): Promise<PackageDownloads[]> {
  const stats: { pkg: string; data: { category?: string; date?: string; downloads?: number }[] }[] =
    [];
  for (const pkg of packages) {
    const body = (await getJson(
      fetchImpl,
      `https://pypistats.org/api/packages/${pkg}/overall?mirrors=false`
    )) as { data?: { category?: string; date?: string; downloads?: number }[] };
    stats.push({ pkg, data: body.data ?? [] });
  }
  const newest = stats
    .flatMap((entry) => entry.data)
    .reduce((latest, row) => (row.date && row.date > latest ? row.date : latest), "");
  if (newest < day) throw new PackageSourceError(`pypistats has not counted ${day} yet`);
  return stats.map(({ pkg, data }) => {
    const row = data.find((entry) => entry.date === day && entry.category === "without_mirrors");
    return {
      source: "pypi" as const,
      package: pkg,
      downloads: typeof row?.downloads === "number" ? row.downloads : 0,
    };
  });
}

/** A `whk` archive, under either of the names each release gives it; never a checksum or signature. */
function isCliArchive(name: string | undefined): boolean {
  return !!name && name.startsWith("whk") && /\.(tar\.gz|tgz|zip)$/.test(name);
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
        if (isCliArchive(asset.name) && typeof asset.download_count === "number") {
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

/**
 * Every package's downloads on a UTC day, each source on its own: `rows`
 * from the sources that have counted the day, `pending` for those that have
 * not or did not answer, so one late source never holds back the others.
 */
export async function downloadsOn(
  fetchImpl: Fetch,
  day: string
): Promise<{ rows: PackageDownloads[]; pending: PackageSourceError[] }> {
  const rows: PackageDownloads[] = [];
  const pending: PackageSourceError[] = [];
  const sources = [
    () => npmDownloads(fetchImpl, NPM_PACKAGES, day),
    () => pypiDownloads(fetchImpl, PYPI_PACKAGES, day),
  ];
  for (const source of sources) {
    try {
      rows.push(...(await source()));
    } catch (error) {
      if (!(error instanceof PackageSourceError)) throw error;
      pending.push(error);
    }
  }
  const cli = await cliDownloadsOn(day);
  if (cli !== null) rows.push({ source: "github", package: CLI_PACKAGE, downloads: cli });
  return { rows, pending };
}
