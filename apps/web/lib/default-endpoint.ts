/**
 * The endpoint /dashboard opens by itself, the first favourite or else the
 * newest, kept in this browser so that the next visit can ask for its
 * requests before the list of endpoints is there (dashboard-early-reads.ts).
 * Only a guess, and never proof of anything: the API decides who may read it.
 * Apart from the reads because every page forgets it when a session ends
 * (supabase-auth-provider.tsx).
 */
const KEY = "dashboard_endpoint";
// As getWebhookUrl() in lib/constants.ts has it, which would bring the whole
// environment's validation along to every page.
const SLUG = /^[a-zA-Z0-9_-]{1,50}$/;

export function isValidSlug(slug: string): boolean {
  return SLUG.test(slug);
}

/** Keeps the endpoint for the next visit; none forgets it. */
export function rememberDefaultEndpoint(slug: string | undefined): void {
  try {
    if (slug) localStorage.setItem(KEY, slug);
    else localStorage.removeItem(KEY);
  } catch {
    // No storage: the next visit reads the two one after the other.
  }
}

export function rememberedDefaultEndpoint(): string | null {
  try {
    const slug = localStorage.getItem(KEY);
    return slug && isValidSlug(slug) ? slug : null;
  } catch {
    return null;
  }
}
