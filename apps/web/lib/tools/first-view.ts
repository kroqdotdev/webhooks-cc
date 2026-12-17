/**
 * When a free tool's next step (components/tools/tool-parts.tsx) was actually
 * seen, rather than only rendered. It renders under the verdict, which may be
 * below the fold on a phone or scrolled past by the time an answer arrives, so
 * a render alone overstates how many people read it.
 *
 * "Seen" means that at least half of it, or of the screen, was filled by it
 * once: the second for a step taller than the viewport (large text on a short
 * screen), which can be a third in view and already fill the screen. A step
 * more than ten times the viewport is never reported, as no tenth of it is
 * crossed while it fills the screen. A browser without IntersectionObserver
 * never reports a view: an undercount there is better than counting renders
 * as views again.
 */

/** How much of the step must be in view to count. */
export const VIEW_THRESHOLD = 0.5;

/**
 * The ratios the observer reports at. Not only VIEW_THRESHOLD: a step too
 * tall to reach it would never be reported at all, so it is watched in steps
 * of a tenth and the screen it fills is checked each time.
 */
export const OBSERVED_RATIOS = Array.from({ length: 11 }, (_, i) => i / 10);

type ObserverConstructor = new (
  callback: IntersectionObserverCallback,
  options?: IntersectionObserverInit
) => Pick<IntersectionObserver, "observe" | "disconnect">;

/**
 * Calls `onView` the first time `element` is at least VIEW_THRESHOLD in view,
 * then stops watching. Returns the function that stops watching earlier (an
 * unmount).
 */
export function observeFirstView(
  element: Element,
  onView: () => void,
  Observer: ObserverConstructor | null = browserObserver()
): () => void {
  if (!Observer) return () => {};
  let done = false;
  const observer = new Observer(
    (entries) => {
      if (done) return;
      const seen = entries.some((entry) => entry.isIntersecting && isMostlyInView(entry));
      if (!seen) return;
      done = true;
      observer.disconnect();
      onView();
    },
    { threshold: OBSERVED_RATIOS }
  );
  observer.observe(element);
  return () => {
    done = true;
    observer.disconnect();
  };
}

function browserObserver(): ObserverConstructor | null {
  return typeof IntersectionObserver === "undefined" ? null : IntersectionObserver;
}

function isMostlyInView(
  entry: Pick<IntersectionObserverEntry, "intersectionRatio" | "intersectionRect" | "rootBounds">
): boolean {
  if (entry.intersectionRatio >= VIEW_THRESHOLD) return true;
  // A step taller than the screen counts once it fills half the screen.
  const viewport = entry.rootBounds?.height;
  return viewport !== undefined && entry.intersectionRect.height >= viewport * VIEW_THRESHOLD;
}

/**
 * Keys already reported since this document loaded. The chat testers load a
 * document of their own (lib/tools/own-document.ts), so for them this is once
 * per page view, and a step shown again after another send is not counted
 * twice. A tool reached by a client-side navigation (the webhook sender) keeps
 * the set, so a second visit in the same document is not counted again.
 */
const reported = new Set<string>();

/** True the first time a key is passed since this document loaded, false after. */
export function firstInPageView(key: string): boolean {
  if (reported.has(key)) return false;
  reported.add(key);
  return true;
}

/** For tests: forget what was reported. */
export function resetPageViews(): void {
  reported.clear();
}
