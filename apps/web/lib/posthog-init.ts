import posthog from "posthog-js";
import { analyticsBeforeSend, documentTitleIsPrivate } from "@/lib/analytics-redact";
import { identifyPendingUser } from "@/lib/analytics";
import { ANALYTICS_CONSENT_KEY } from "@/lib/analytics-consent-early";
import {
  prepareBrowserException,
  sendBrowserErrorsWith,
} from "@/lib/observability-browser-posthog";
import { siteForHost } from "@/lib/site";

let started = false;

/**
 * Starts posthog-js, once. The PostHog provider calls it on every page; a page
 * that crashed before the provider could run reaches it through
 * `observability-browser-posthog.ts`, so its error is still sent.
 */
export function initPostHog(): void {
  const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  if (!key || started) return;
  started = true;
  posthog.init(key, {
    api_host: process.env.NEXT_PUBLIC_POSTHOG_HOST,
    ui_host: "https://eu.posthog.com",
    persistence: "localStorage",
    // Nothing is stored in the browser until the visitor accepts in the
    // cookie banner. Until then, and after a decline, events are sent
    // cookieless: PostHog counts visitors with a daily hash and keeps no
    // identifier here. Do Not Track and Global Privacy Control count as a
    // decline. The choice itself is kept under ANALYTICS_CONSENT_KEY.
    cookieless_mode: "on_reject",
    opt_out_capturing_by_default: true,
    opt_out_capturing_persistence_type: "localStorage",
    consent_persistence_name: ANALYTICS_CONSENT_KEY,
    respect_dnt: true,
    capture_pageleave: true,
    autocapture: {
      dom_event_allowlist: ["click"],
      element_allowlist: ["a", "button"],
    },
    defaults: "2026-01-30",
    // URLs lose share tokens, slugs and every unlisted query parameter, a
    // title naming an endpoint is replaced; nothing at all is sent from the
    // operations center. Errors that are not ours are dropped too.
    before_send: (event) =>
      prepareBrowserException(
        analyticsBeforeSend(event, window.location.pathname, documentTitleIsPrivate(document))
      ),
    // Ours: lib/observability-browser-posthog.ts. This one would send each error twice.
    capture_exceptions: false,
    loaded: (ph) => {
      // Which of the two sites an event came from (lib/site.ts).
      ph.register({ site: siteForHost(window.location.host) });
      if (process.env.NODE_ENV === "development") ph.debug();
      // The session may have been reported before init, with the choice unreadable.
      identifyPendingUser();
      // Errors since the page started, and every one from here on.
      sendBrowserErrorsWith((error, properties) => ph.captureException(error, properties));
    },
  });
}
