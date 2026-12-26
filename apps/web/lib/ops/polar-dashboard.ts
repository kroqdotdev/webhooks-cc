import { createPolarClient, loggablePolarError } from "@/lib/polar";
import { reportError } from "@/lib/observability";
import { withDeadline } from "@/lib/supabase/call-timeout";

/*
 * Links into Polar's own dashboard for a customer or a subscription, so staff
 * reach the record behind an account in one click. The dashboard's paths
 * name the organization by its slug, which the access token can read; the
 * sandbox has its own dashboard host with the same paths.
 */

const CACHE_MS = 60 * 60_000;
/** A failed read is tried again after a minute, so one Polar error does not hide the links for an hour. */
const FAILED_CACHE_MS = 60_000;
/** Pages wait for the slug, and the links are not worth the client's own 30 seconds. */
const LOOKUP_TIMEOUT_MS = 5_000;
let cached: { slug: string | null; at: number } | null = null;
let pending: Promise<string | null> | null = null;

export function polarDashboardHost(sandbox = process.env.POLAR_SANDBOX === "true"): string {
  return sandbox ? "https://sandbox.polar.sh" : "https://polar.sh";
}

/** The organization's slug, read once an hour; null when Polar is not set up or refuses. */
export async function polarOrganizationSlug(): Promise<string | null> {
  if (!process.env.POLAR_ACCESS_TOKEN) return null;
  if (cached && Date.now() - cached.at < (cached.slug ? CACHE_MS : FAILED_CACHE_MS)) {
    return cached.slug;
  }
  pending ??= readSlug().finally(() => (pending = null));
  return pending;
}

async function readSlug(): Promise<string | null> {
  let slug: string | null = null;
  try {
    const page = await withDeadline(
      LOOKUP_TIMEOUT_MS,
      createPolarClient().organizations.list({ limit: 1 }),
      () => null
    );
    slug = page?.items[0]?.slug ?? null;
  } catch (error) {
    reportError("[ops] reading the Polar organization failed", loggablePolarError(error));
  }
  cached = { slug, at: Date.now() };
  return slug;
}

export interface PolarLinks {
  customerUrl: string | null;
  subscriptionUrl: string | null;
}

export function polarLinks(
  slug: string | null,
  ids: { customerId?: string | null; subscriptionId?: string | null },
  host = polarDashboardHost()
): PolarLinks {
  if (!slug) return { customerUrl: null, subscriptionUrl: null };
  const base = `${host}/dashboard/${encodeURIComponent(slug)}`;
  return {
    customerUrl: ids.customerId ? `${base}/customers/${encodeURIComponent(ids.customerId)}` : null,
    subscriptionUrl: ids.subscriptionId
      ? `${base}/sales/subscriptions/${encodeURIComponent(ids.subscriptionId)}`
      : null,
  };
}
