"use client";

import { useCallback, useEffect, useState } from "react";
import { trackToolRateLimited } from "@/lib/analytics";
import {
  holdFor,
  loadSendLimit,
  recordSend,
  saveSendLimit,
  waitBeforeSend,
} from "@/lib/tools/send-limit";

export interface SendLimit {
  /** How long until the next send may go, in ms; 0 when it may go now. Ticks down. */
  wait: number;
  /**
   * Call before a send: records it and returns true, or returns false (and
   * counts the hold for analytics) while the page must wait.
   */
  take: () => boolean;
  /** A provider asked to slow down for `ms` (Discord's retry_after, a Retry-After header). */
  hold: (ms: number) => void;
}

/**
 * The page's own limit on sends to a webhook (lib/tools/send-limit.ts), for a
 * tester's send button: disable it while `wait` is above zero and say how
 * long with `describeWait(wait)`. A check that posts nothing need not take.
 */
export function useSendLimit(tool: string): SendLimit {
  const [wait, setWait] = useState(0);

  const refresh = useCallback(() => {
    setWait(waitBeforeSend(loadSendLimit(tool), Date.now()));
  }, [tool]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    if (wait <= 0) return;
    const timer = window.setTimeout(refresh, Math.min(wait, 1_000));
    return () => window.clearTimeout(timer);
  }, [wait, refresh]);

  const take = useCallback(() => {
    const now = Date.now();
    const state = loadSendLimit(tool);
    const pending = waitBeforeSend(state, now);
    if (pending > 0) {
      setWait(pending);
      trackToolRateLimited(tool, "ours");
      return false;
    }
    const next = recordSend(state, now);
    saveSendLimit(tool, next);
    setWait(waitBeforeSend(next, now));
    return true;
  }, [tool]);

  const hold = useCallback(
    (ms: number) => {
      const now = Date.now();
      const next = holdFor(loadSendLimit(tool), now, ms);
      saveSendLimit(tool, next);
      setWait(waitBeforeSend(next, now));
      trackToolRateLimited(tool, "provider");
    },
    [tool]
  );

  return { wait, take, hold };
}
