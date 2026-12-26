"use client";

import { useEffect, useState } from "react";
import { FileText, X } from "lucide-react";
import { SiteLink } from "@/components/nav/site-link";
import { POLICY_NOTICE, policyNoticeActive } from "@/lib/policy-notice";

/**
 * Tells signed-in people that the terms and privacy policy changed. Unlike
 * the announcements it shows on phones and on both sites, since it is a
 * notice rather than promotion. A dismissal lasts in that browser.
 */
export function PolicyUpdateNotice() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!policyNoticeActive()) return;
    try {
      if (localStorage.getItem(POLICY_NOTICE.id)) return;
    } catch {
      // Storage is blocked: show it, dismissal lasts for this page view.
    }
    setVisible(true);
  }, []);

  if (!visible) return null;

  function dismiss() {
    try {
      localStorage.setItem(POLICY_NOTICE.id, "1");
    } catch {
      // Storage is blocked.
    }
    setVisible(false);
  }

  return (
    <div className="bg-card border border-primary px-4 py-3">
      <div className="flex items-start gap-3">
        <FileText className="h-5 w-5 text-primary flex-shrink-0 mt-0.5" aria-hidden />
        <p className="flex-1 text-sm max-md:text-xs font-medium">
          <span className="font-bold">Updated:</span> our terms and privacy policy now say how we
          handle reports of abuse. If an endpoint is reported, or our checks flag it, the person
          handling it may read what your endpoints captured without asking you first. For support,
          we still read what you captured only when you allow it on a ticket.{" "}
          <SiteLink
            href={POLICY_NOTICE.href}
            className="underline font-medium text-foreground hover:opacity-80 whitespace-nowrap"
          >
            What changed &rarr;
          </SiteLink>
        </p>
        <button
          type="button"
          onClick={dismiss}
          className="p-2 -m-1.5 hover:opacity-70 transition-opacity flex-shrink-0"
          aria-label="Dismiss notice"
        >
          <X className="h-4 w-4 text-muted-foreground" />
        </button>
      </div>
    </div>
  );
}
