"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Back from a Polar checkout at `?capacity=<what>` and the panel's own
 * `anchor`: the purchase lands with Polar's webhook a little later, so
 * `reload` runs again after each of `delays` (read once, on mount). Answers
 * what was bought until it is dismissed. The latest `reload` is called, so a
 * token refreshed meanwhile neither stops the reloads nor reads with the old
 * token.
 */
export function useCheckoutReturn(anchor: string, delays: number[], reload: () => void) {
  const [returned, setReturned] = useState<string | null>(null);
  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  });

  // The return is remembered, so an effect run again (React's development
  // double run) still sets the reloads after the URL was tidied.
  const fromCheckout = useRef(false);
  const delaysRef = useRef(delays);
  useEffect(() => {
    if (!fromCheckout.current) {
      const params = new URLSearchParams(window.location.search);
      const capacity = params.get("capacity");
      if (!capacity || window.location.hash !== `#${anchor}`) return;
      fromCheckout.current = true;
      setReturned(capacity);
      params.delete("capacity");
      const query = params.toString();
      window.history.replaceState(
        null,
        "",
        `${window.location.pathname}${query ? `?${query}` : ""}#${anchor}`
      );
    }
    const timers = delaysRef.current.map((ms) => setTimeout(() => reloadRef.current(), ms));
    return () => timers.forEach(clearTimeout);
  }, [anchor]);

  return { returned, dismiss: () => setReturned(null) };
}
