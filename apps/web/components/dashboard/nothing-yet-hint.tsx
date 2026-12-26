"use client";

import { useEffect, useState } from "react";
import { SiteLink } from "@/components/nav/site-link";
import { Card } from "@/components/ui/card";

/** How long the waiting screen waits before it lists why nothing has arrived. */
export const NOTHING_YET_AFTER_MS = 90_000;

/**
 * Shown once an endpoint has waited a while with nothing: most new accounts
 * that never capture a request copied the URL and waited for a provider that
 * never sent, so this names the usual reasons and the one-click way to see a
 * request arrive. The screen goes away with the first request.
 */
export function NothingYetHint({ slug }: { slug: string }) {
  const [shown, setShown] = useState(false);
  // The caller keys it by endpoint, so another endpoint starts the wait again.
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), NOTHING_YET_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  return shown ? <NothingYetList slug={slug} /> : null;
}

/** The reasons themselves, without the wait. */
export function NothingYetList({ slug }: { slug: string }) {
  return (
    <Card render={<section aria-labelledby="nothing-yet" />} className="p-5! space-y-2 text-sm">
      <h2 id="nothing-yet" className="font-bold tracking-normal">
        Nothing yet?
      </h2>
      <ul className="list-disc pl-5 space-y-1.5 text-muted-foreground">
        <li>
          Most providers send only after the URL is saved in their webhook settings and an event
          happens, such as a payment or a push. Many have a button there that sends a test event
          now.
        </li>
        <li>
          Check that the provider has the whole URL, including{" "}
          <span className="ph-no-capture font-mono text-foreground">/w/{slug}</span>.
        </li>
        <li>
          <span className="font-semibold text-foreground">Send test request</span> above shows a
          request arriving here in a second, without the provider.
        </li>
      </ul>
      <p className="text-muted-foreground">
        Setting up a provider?{" "}
        <SiteLink href="/webhooks" className="underline font-medium text-foreground">
          Find its steps
        </SiteLink>
        .
      </p>
    </Card>
  );
}
