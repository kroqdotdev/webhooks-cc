"use client";

import { useCallback, useEffect, useState } from "react";
import { trackToolRateLimited } from "@/lib/analytics";
import {
  holdFor,
  loadSendLimit,
  recordSend,
  saveSendLimit,
  waitBeforeSend,
  type SendLimitState,
} from "@/lib/tools/send-limit";

export interface SendLimit {
  /** How long until the next send may go, in ms; 0 when it may go now. Ticks down. */
  wait: number;
  /**
   * How long a provider's own hold (its 429) has left, in ms: part of `wait`,
   * and what a check that posts nothing still waits for, since the provider
   * refuses it too.
   */
  held: number;
  /** The provider's hold read again now, from every tab's record (and shown). */
  heldNow: () => number;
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
  const [{ wait, held }, setTimes] = useState({ wait: 0, held: 0 });
  const show = useCallback((state: SendLimitState, now: number) => {
    setTimes({ wait: waitBeforeSend(state, now), held: Math.max(0, state.heldUntil - now) });
  }, []);

  const refresh = useCallback(() => {
    show(loadSendLimit(tool), Date.now());
  }, [tool, show]);

  useEffect(() => {
    refresh();
    // Another tab's send or a provider's hold it recorded shows here at once.
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith("webhooks_tool_sends:")) refresh();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [refresh]);

  const heldNow = useCallback(() => {
    const now = Date.now();
    const state = loadSendLimit(tool);
    show(state, now);
    return Math.max(0, state.heldUntil - now);
  }, [tool, show]);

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
      show(state, now);
      trackToolRateLimited(tool, "ours");
      return false;
    }
    const next = recordSend(state, now);
    saveSendLimit(tool, next);
    show(next, now);
    return true;
  }, [tool, show]);

  const hold = useCallback(
    (ms: number) => {
      const now = Date.now();
      const next = holdFor(loadSendLimit(tool), now, ms);
      saveSendLimit(tool, next);
      show(next, now);
      trackToolRateLimited(tool, "provider");
    },
    [tool, show]
  );

  return { wait, held, heldNow, take, hold };
}
