/**
 * Where an account was signed up from, so the server's `account_signed_up`
 * event (lib/analytics-reporter.ts) can say which page or tool a signup came
 * from. Most visitors browse in PostHog's cookieless mode until they accept
 * the banner, so the browser cannot link a page view to the account made
 * minutes later; the source travels with the sign-up instead.
 *
 * A source is a short label, never a URL or anything personal: `page:` and a
 * path of a public page (`page:/webhooks/stripe`), `tool:` and a free tool's
 * slug, or a fixed name. It rides in the sign-up link (`from`), in the OAuth
 * callback address and in an email sign-up's user metadata, and is written
 * once on the auth user: `app_metadata.signup_source` for an OAuth sign-up
 * (lib/supabase/signup-source.ts), `user_metadata.signup_source` for an email
 * one, which GoTrue stores from the sign-up call.
 */

const SOURCE_PATTERN = /^[a-z0-9][a-z0-9:/._-]{0,99}$/;

/** The source as a label we keep, or null for anything else. */
export function parseSignupSource(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (!SOURCE_PATTERN.test(value)) return null;
  // A path segment of dots, or a double slash, is never one of our pages.
  if (value.includes("..") || value.includes("//")) return null;
  // A page source from a link is held to the same rule as one made here.
  if (value.startsWith("page:")) return `page:${publicPath(value.slice("page:".length))}`;
  return value;
}

/**
 * The sections whose pages are public and named by their path alone, so the
 * whole path is a fair label: the marketing, SEO and docs pages on both
 * sites. Any other route (a share link /s/{token}, a checkout link, a support
 * ticket, a blog preview) can carry an id or a token in its path, so only its
 * first segment, the route's name, is kept.
 */
const PUBLIC_SECTIONS: ReadonlySet<string> = new Set([
  "ai-setup",
  "blog",
  "changelog",
  "cli",
  "compare",
  "custom-domains",
  "docs",
  "email-testing",
  "email-to-webhook",
  "file-drops",
  "for-teams",
  "google-sheets",
  "guides",
  "installation",
  "integrations",
  "parse",
  "pricing",
  "privacy",
  "share",
  "subprocessors",
  "terms",
  "tools",
  "webhooks",
]);

/** The path itself for a public page, otherwise only its route's name. */
function publicPath(pathname: string): string {
  const path = pathname.replace(/\/+$/, "") || "/";
  const segments = path.split("/");
  const section = segments[1] ?? "";
  const isPublic =
    path === "/" ||
    (PUBLIC_SECTIONS.has(section) && !(section === "blog" && segments[2] === "preview"));
  return isPublic ? path : `/${section}`;
}

/** The source for a page: `page:` and its path, or only its route's name when the path is not a public page's. */
export function pageSignupSource(pathname: string): string | null {
  return parseSignupSource(`page:${pathname}`);
}

/** The source for a free tool under /tools. */
export function toolSignupSource(slug: string): string {
  return `tool:${slug}`;
}

/**
 * The sign-up page with a source and, optionally, where to go once signed in.
 * An invalid source is left out rather than sent.
 */
export function signUpHref(from?: string | null, redirect?: string): string {
  const params = new URLSearchParams({ mode: "sign-up" });
  const source = parseSignupSource(from);
  if (source) params.set("from", source);
  if (redirect) params.set("redirect", redirect);
  return `/login?${params.toString()}`;
}

/**
 * The sign-in page with the page it was opened from. An OAuth sign-in from it
 * can make an account, and then the source is kept (app/auth/callback); for an
 * existing account a sign-in never records one (shouldRecordSignupSource).
 */
export function signInHref(from?: string | null, redirect?: string): string {
  const params = new URLSearchParams();
  const source = parseSignupSource(from);
  if (source) params.set("from", source);
  if (redirect) params.set("redirect", redirect);
  const query = params.toString();
  return query ? `/login?${query}` : "/login";
}

/**
 * The source a visit to the sign-in page names: the link's own `from`, else
 * the page a sign-in was asked for (`redirect`, cut to its route's name when it
 * is not a public page), else "login" for a visit to the page itself.
 */
export function loginPageSource(from: string | null, redirect: string | null): string {
  const named = parseSignupSource(from);
  if (named) return named;
  const path = redirect?.split(/[?#]/)[0];
  const asked = path?.startsWith("/") && !path.startsWith("//") ? pageSignupSource(path) : null;
  return asked ?? "login";
}

/** How long after its creation an account still takes a source from a sign-in. */
export const SIGNUP_SOURCE_WINDOW_MS = 15 * 60 * 1000;

/**
 * Whether a sign-in should record the source on the account: only for an
 * account made moments ago that has none yet, so an existing person signing
 * in from a tool never has their source rewritten.
 */
export function shouldRecordSignupSource(
  user: {
    created_at?: string | null;
    app_metadata?: Record<string, unknown> | null;
    user_metadata?: Record<string, unknown> | null;
  },
  now = Date.now()
): boolean {
  if (typeof user.app_metadata?.signup_source === "string") return false;
  if (typeof user.user_metadata?.signup_source === "string") return false;
  const created = user.created_at ? Date.parse(user.created_at) : NaN;
  if (Number.isNaN(created)) return false;
  return now - created >= 0 && now - created <= SIGNUP_SOURCE_WINDOW_MS;
}
