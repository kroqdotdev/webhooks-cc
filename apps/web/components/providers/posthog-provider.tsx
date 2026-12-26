"use client";

import { useEffect } from "react";
import { initPostHog } from "@/lib/posthog-init";
import { CookieConsent } from "@/components/providers/cookie-consent";

const POSTHOG_KEY = process.env.NEXT_PUBLIC_POSTHOG_KEY;

export function PostHogProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    initPostHog();
  }, []);

  return (
    <>
      {children}
      {POSTHOG_KEY ? <CookieConsent /> : null}
    </>
  );
}
