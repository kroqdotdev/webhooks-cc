"use client";

import { useCallback, useState, useSyncExternalStore } from "react";

/**
 * Tailwind's `md`, where the dashboard goes from one pane to two. In rem like
 * Tailwind's own: they part when the browser's default font size is not 16px,
 * and the pane mounted would be the one CSS hides.
 */
export const TWO_PANES = "(min-width: 48rem)";

/** Whether the query matches, or null while the server's markup is on screen. */
export function useMediaQuery(query: string): boolean | null {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    [query]
  );
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => null
  );
}

/**
 * Which of the dashboard's layouts to mount: side by side (`md` and up), or
 * the phone's list or detail. CSS shows only one, and the hidden one would
 * render everything a second time. One that was on screen stays mounted, so
 * turning a phone does not drop a note being typed or the place in the list.
 */
export function useMountedPanes(): { twoPanes: boolean; onePane: boolean } {
  const wide = useMediaQuery(TWO_PANES);
  const [seen, setSeen] = useState({ twoPanes: false, onePane: false });
  const mounted = {
    twoPanes: seen.twoPanes || wide !== false,
    onePane: seen.onePane || wide !== true,
  };
  // Only a known width counts as seen; the server's markup holds both.
  if (wide !== null && !(wide ? seen.twoPanes : seen.onePane)) {
    setSeen({ ...seen, [wide ? "twoPanes" : "onePane"]: true });
  }
  return mounted;
}
