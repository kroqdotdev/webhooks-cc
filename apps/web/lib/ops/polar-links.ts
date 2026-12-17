/**
 * Links into Polar's own dashboard for staff: a subscription, a customer.
 * The dashboard's addresses name the organisation by its slug, which no
 * setting here holds, so it is read once per process from Polar's API with
 * the access token (an organisation token sees only its own organisation)
 * and kept. Sandbox or production follows POLAR_SANDBOX, as the client does.
 * Without a token, or when Polar cannot be read, there are no links; nothing
 * else depends on them.
 */

import { POLAR_API_VERSION } from "../polar";

const SLUG_TTL_MS = 6 * 60 * 60 * 1000;
const FAILED_TTL_MS = 5 * 60 * 1000;
const LOOKUP_TIMEOUT_MS = 5_000;

let cached: { slug: string | null; until: number } | null = null;
let pending: Promise<string | null> | null = null;

function sandbox(): boolean {
  return process.env.POLAR_SANDBOX === "true";
}

/** The dashboard's origin for this deployment's Polar environment. */
export function polarDashboardOrigin(): string {
  return sandbox() ? "https://sandbox.polar.sh" : "https://polar.sh";
}

/** The dashboard pages for one organisation, as Polar's own routes name them. */
export function polarDashboardUrls(slug: string) {
  const base = `${polarDashboardOrigin()}/dashboard/${encodeURIComponent(slug)}`;
  return {
    subscription: (id: string) => `${base}/sales/subscriptions/${encodeURIComponent(id)}`,
    customer: (id: string) => `${base}/customers/${encodeURIComponent(id)}`,
  };
}

async function lookupSlug(): Promise<string | null> {
  const token = process.env.POLAR_ACCESS_TOKEN;
  if (!token) return null;
  const api = sandbox() ? "https://sandbox-api.polar.sh" : "https://api.polar.sh";
  try {
    const response = await fetch(`${api}/v1/organizations/?limit=1`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Polar-Version": POLAR_API_VERSION,
      },
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      cache: "no-store",
    });
    if (!response.ok) {
      // Read to the end: Next's fetch tees bodies, and a cancel never settles.
      await response.arrayBuffer().catch(() => undefined);
      return null;
    }
    const body = (await response.json()) as { items?: { slug?: unknown }[] };
    const slug = body.items?.[0]?.slug;
    return typeof slug === "string" && /^[a-z0-9][a-z0-9-]{0,99}$/i.test(slug) ? slug : null;
  } catch {
    return null;
  }
}

/** The organisation's slug, or null. Never throws. */
export async function polarOrganizationSlug(now = Date.now()): Promise<string | null> {
  if (cached && cached.until > now) return cached.slug;
  if (!pending) {
    pending = lookupSlug().then((slug) => {
      cached = { slug, until: Date.now() + (slug ? SLUG_TTL_MS : FAILED_TTL_MS) };
      pending = null;
      return slug;
    });
  }
  return pending;
}

/** For tests. */
export function resetPolarSlugCache(): void {
  cached = null;
  pending = null;
}
