/**
 * Analytics sees URLs everywhere (page views, referrers, autocaptured link
 * targets, the initial URL on the person) and several of ours carry secrets:
 * share links hold their token in the path (/s/{token}), the dashboard names
 * the open endpoint's slug (a guest slug is enough to read its captures),
 * Polar's checkout return adds a customer session token, and auth flows put
 * codes and tokens in the query or the fragment. So every string in an
 * event's properties is rewritten: share paths as StatOSS events are
 * (lib/observability-redact.ts), and every query parameter that is not on
 * the list below dropped, along with any fragment. A Discord or Slack webhook
 * URL (the free tools under /tools call them from the browser) is a
 * credential in a path, and loses it the same way.
 */

import { REDACTED_SHARE_PATH, redactSharePaths, redactWebhookUrls } from "./observability-redact";

export { REDACTED_SHARE_PATH };

/** Query parameters analytics keeps: campaign attribution and a few of our own flags. */
const KEPT_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "gclid",
  "gbraid",
  "wbraid",
  "msclkid",
  "fbclid",
  "ref",
  "tab",
  "upgraded",
  "subscribed",
  "capacity",
  "template",
  // The signature checker's preset, a provider id (/tools/webhook-signature-checker).
  "scheme",
  "error",
  "error_code",
]);

// A URL or an absolute path, then its query and/or fragment.
const URL_TAIL = /(https?:\/\/[^\s"'<>?#]*|(?<![\w.~-])\/[^\s"'<>?#]*)([?#][^\s"'<>]*)/g;

function keptQuery(tail: string): string {
  const hash = tail.indexOf("#");
  const query = (hash === -1 ? tail : tail.slice(0, hash)).replace(/^\?/, "");
  if (!query) return "";
  const kept = query.split("&").filter((pair) => {
    const name = pair.split("=", 1)[0];
    try {
      return KEPT_PARAMS.has(decodeURIComponent(name));
    } catch {
      return false;
    }
  });
  return kept.length > 0 ? `?${kept.join("&")}` : "";
}

/**
 * The text with share tokens, webhook URL secrets, unlisted query parameters
 * and fragments taken out of its URLs.
 */
export function redactUrls(text: string): string {
  return redactWebhookUrls(redactSharePaths(text)).replace(
    URL_TAIL,
    (_match, base: string, tail: string) => base + keptQuery(tail)
  );
}

function redactValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") return redactUrls(value);
  if (depth > 6 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = redactValue(item, depth + 1);
  return out;
}

/** Event fields that are ours or PostHog's own ids, never a URL. */
const UNTOUCHED_KEYS = new Set(["uuid", "event", "timestamp"]);

/**
 * posthog-js before_send: the same event with its URLs cleaned. The person
 * fields ($set, $set_once, which carry the initial URL and referrer) sit
 * beside `properties`, not in it, so every field is cleaned.
 */
export function redactAnalyticsEvent<T extends object | null>(event: T): T {
  if (!event) return event;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event)) {
    out[key] = UNTOUCHED_KEYS.has(key) ? value : redactValue(value, 0);
  }
  const properties = out.properties;
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    const props = properties as Record<string, unknown>;
    if (props.$heatmap_data) props.$heatmap_data = redactHeatmapKeys(props.$heatmap_data);
  }
  return out as T;
}

/**
 * posthog-js keys heatmap points by the page's full URL (location.href), so
 * the URL sits in an object key, which redactValue leaves alone. Each key is
 * cleaned like any URL, and points whose keys clean to the same URL are
 * merged.
 */
function redactHeatmapKeys(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const out: Record<string, unknown> = {};
  for (const [url, points] of Object.entries(data)) {
    const key = redactUrls(url);
    const before = out[key];
    out[key] =
      Array.isArray(before) && Array.isArray(points) ? [...before, ...points] : (points ?? before);
  }
  return out;
}

/**
 * Pages whose events are never sent: the operations center shows other
 * people's accounts and tickets, so nothing there is captured or recorded.
 */
export function isUntrackedPath(pathname: string): boolean {
  return pathname === "/ops" || pathname.startsWith("/ops/");
}

/**
 * The dashboard names each tab after the open endpoint, its name or else its
 * slug (app/dashboard/page.tsx), and posthog-js sends the document title with
 * page views. A page marks such a title with ph-no-capture, which also keeps
 * it out of session recordings; while the document's title is one of those,
 * events carry this generic one instead. The element is what counts, not the
 * path: on a client-side navigation the page view can be sent before the next
 * page's title replaces the dashboard's.
 */
// The layout's own title for the dashboard, so the page views group with it.
export const PRIVATE_TITLE = "Dashboard";

const TITLE_KEYS = ["title", "$title"];

/** Whether the document's title is one a page marked as naming an endpoint. */
export function documentTitleIsPrivate(doc: Pick<Document, "head"> | undefined): boolean {
  const title = doc?.head?.querySelector("title");
  return title?.classList.contains("ph-no-capture") ?? false;
}

function withPrivateTitle<T extends object>(event: T): T {
  const properties = (event as { properties?: unknown }).properties;
  if (!properties || typeof properties !== "object") return event;
  const props = { ...(properties as Record<string, unknown>) };
  for (const key of TITLE_KEYS) if (typeof props[key] === "string") props[key] = PRIVATE_TITLE;
  return { ...event, properties: props };
}

/**
 * before_send for the browser: drops staff pages, then cleans URLs, and
 * replaces a title that names an endpoint.
 */
export function analyticsBeforeSend<T extends object | null>(
  event: T,
  pathname: string,
  titleIsPrivate = false
): T | null {
  if (isUntrackedPath(pathname)) return null;
  const cleaned = redactAnalyticsEvent(event);
  return cleaned && titleIsPrivate ? withPrivateTitle(cleaned) : cleaned;
}
