"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  acceptAnalytics,
  analyticsConsent,
  applyCarriedConsent,
  browserDeclinesTracking,
  declineAnalytics,
  OPEN_COOKIE_SETTINGS_EVENT,
  openCookieSettings,
} from "@/lib/analytics-consent";
import { takeEarlyChoice } from "@/lib/analytics-consent-early";
import {
  markConsentAnsweredHere,
  saveAccountConsent,
  syncAccountConsent,
} from "@/lib/analytics-account-consent";
import { useAuth } from "@/components/providers/supabase-auth-provider";
import { createClient } from "@/lib/supabase/client";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

const BANNER_TITLE = "Analytics, for us only";

/** The session's token, only while it is still the given account's. */
async function currentAccessToken(userId: string): Promise<string | null> {
  try {
    const { data } = await createClient().auth.getSession();
    return data.session?.user.id === userId ? data.session.access_token : null;
  } catch {
    return null;
  }
}

/**
 * Applies a choice made in the banner. False when storage refused the write
 * (private modes, full quota): then the choice did not stick, and the banner
 * stays to say so by staying.
 */
function applyChoice(accept: boolean): boolean {
  if (accept) acceptAnalytics();
  else declineAnalytics();
  markConsentAnsweredHere();
  return analyticsConsent() === (accept ? "granted" : "denied");
}

/**
 * Whether the banner shows: `early` from the page's HTML until it is known
 * whether anything has answered it, when the script after it decides
 * (lib/analytics-consent-early.ts).
 */
type Phase = "early" | "open" | "closed";

/**
 * The analytics choice, asked once per site and browser, and again from any
 * "Cookie settings" link. Signed in, the choice is also saved on the account
 * and answers the banner in its other browsers (lib/analytics-account-consent.ts),
 * so in a browser with a session the banner waits for the account before it
 * opens. Anywhere else it is painted with the page, from its HTML, and its
 * buttons work before React does. Without JavaScript it stays hidden.
 * Accept and Decline carry the same weight; the banner never blocks the page.
 * Everything else the site stores (the session, theme and style picks) is
 * needed to run it and is not asked about.
 */
export function CookieConsent() {
  const [phase, setPhase] = useState<Phase>("early");
  const open = phase === "open";
  // Focus moves to the banner only when someone opened it from Cookie
  // settings; on a page load it is announced instead of taking focus.
  const [focusOnOpen, setFocusOnOpen] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  // Opened from a Cookie settings link, rather than because nothing answered it yet.
  const openedByHand = useRef(false);
  const { isLoading, user } = useAuth();
  const userId = user?.id ?? null;

  // After PostHogProvider's own effect has run posthog.init, as below, but
  // before the session is known: a click made before React ran is applied now.
  useEffect(() => {
    const timer = setTimeout(() => {
      const choice = takeEarlyChoice();
      if (choice && applyChoice(choice === "granted")) setPhase("closed");
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    // Wait until the session is known: a signed-in browser is answered by its
    // account first.
    if (isLoading) return;
    let cancelled = false;
    // After PostHogProvider's own effect has run posthog.init, which sets up
    // where the choice is read from. A switch from the other site may have
    // brought the answer along.
    const timer = setTimeout(() => {
      applyCarriedConsent();
      void (async () => {
        if (userId) {
          const token = await currentAccessToken(userId);
          if (token) await syncAccountConsent(userId, token);
        }
        if (cancelled) return;
        const pending = analyticsConsent() === "pending";
        // Opened from Cookie settings stays open; otherwise the banner is
        // there exactly while nothing has answered it.
        setPhase((was) =>
          (was === "open" && openedByHand.current) || pending ? "open" : "closed"
        );
      })();
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isLoading, userId]);

  useEffect(() => {
    const reopen = () => {
      openedByHand.current = true;
      setFocusOnOpen(true);
      setPhase("open");
    };
    window.addEventListener(OPEN_COOKIE_SETTINGS_EVENT, reopen);
    return () => window.removeEventListener(OPEN_COOKIE_SETTINGS_EVENT, reopen);
  }, []);

  useEffect(() => {
    if (open && focusOnOpen) dialogRef.current?.focus();
  }, [open, focusOnOpen]);

  // There from the first HTML and filled once React runs, because a screen
  // reader announces what changes in a live region, not what it was loaded with.
  const announcement = (
    <p aria-live="polite" className="sr-only">
      {open && !focusOnOpen ? BANNER_TITLE : null}
    </p>
  );
  if (phase === "closed") return announcement;

  // Reachable only from Cookie settings: the banner never opens by itself here.
  if (open && browserDeclinesTracking()) {
    return (
      <Card
        className="fixed bottom-4 left-4 right-4 z-[60] p-5 outline-none sm:right-auto sm:max-w-md"
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        aria-live="polite"
        aria-labelledby="cookie-consent-title"
      >
        <p id="cookie-consent-title" className="font-bold">
          Analytics stay off
        </p>
        <p className="mt-2 text-sm text-muted-foreground">
          Your browser asks sites not to track you (Do Not Track or Global Privacy Control), so we
          keep nothing in this browser and only count visits. Turn that setting off to choose here.
        </p>
        <div className="mt-4 flex justify-end">
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              openedByHand.current = false;
              setPhase("closed");
            }}
          >
            Close
          </Button>
        </div>
      </Card>
    );
  }

  const choose = (accept: boolean) => {
    if (!applyChoice(accept)) return;
    openedByHand.current = false;
    setPhase("closed");
    if (userId) {
      void saveAccountConsent(
        userId,
        () => currentAccessToken(userId),
        accept ? "granted" : "denied"
      );
    }
  };

  return (
    <>
      {announcement}
      <Card
        className={cn(
          "fixed bottom-4 left-4 right-4 z-[60] p-5 outline-none sm:right-auto sm:max-w-md",
          phase === "early" && "hidden in-data-consent-unanswered:block"
        )}
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        data-nosnippet
        aria-labelledby="cookie-consent-title"
        aria-describedby="cookie-consent-text"
      >
        <p id="cookie-consent-title" className="font-bold">
          {BANNER_TITLE}
        </p>
        <p id="cookie-consent-text" className="mt-2 text-sm text-muted-foreground">
          We use PostHog to see how webhooks.cc is used, so we can improve it. Accept to let it keep
          an anonymous identifier in this browser. Decline and we only count visits without storing
          anything. Signed in, your choice is saved to your account, so your other devices do not
          ask again. Either way, we never sell or share your data. See our{" "}
          <a href="/privacy#analytics" className="underline hover:text-foreground">
            Privacy Policy
          </a>
          .
        </p>
        <div className="mt-4 grid grid-cols-2 gap-3">
          <Button
            variant="outline"
            size="sm"
            data-consent-choice="denied"
            onClick={() => choose(false)}
          >
            Decline
          </Button>
          <Button size="sm" data-consent-choice="granted" onClick={() => choose(true)}>
            Accept
          </Button>
        </div>
      </Card>
    </>
  );
}

/** A footer or policy link that opens the banner again. */
export function CookieSettingsLink({ className }: { className?: string }) {
  // Without a PostHog key there is no banner to open.
  if (!process.env.NEXT_PUBLIC_POSTHOG_KEY) return null;
  return (
    <button type="button" className={className} onClick={openCookieSettings}>
      Cookie settings
    </button>
  );
}
