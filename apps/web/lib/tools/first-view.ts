/**
 * When a free tool's next step (components/tools/tool-parts.tsx) was actually
 * seen, rather than only rendered. It renders under the verdict, which may be
 * below the fold on a phone or scrolled past by the time an answer arrives, so
 * a render alone overstates how many people read it.
 *
 * "Seen" means at least half of it was inside the viewport once. A browser
 * without IntersectionObserver never reports a view: an undercount there is
 * better than counting renders as views again.
 */

/** How much of the step must be in view to count. */
export const VIEW_THRESHOLD = 0.5;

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
  Observer: ObserverConstructor | undefined = typeof IntersectionObserver === "undefined"
    ? undefined
    : IntersectionObserver
): () => void {
  if (!Observer) return () => {};
  let done = false;
  const observer = new Observer(
    (entries) => {
      if (done) return;
      const seen = entries.some(
        (entry) => entry.isIntersecting && entry.intersectionRatio >= VIEW_THRESHOLD
      );
      if (!seen) return;
      done = true;
      observer.disconnect();
      onView();
    },
    { threshold: VIEW_THRESHOLD }
  );
  observer.observe(element);
  return () => {
    done = true;
    observer.disconnect();
  };
}

/**
 * Keys already reported in this page view. A tool page is a document of its
 * own (lib/tools/own-document.ts), so this starts empty on every page load,
 * while a step shown again after another send in the same page is not counted
 * twice.
 */
const reported = new Set<string>();

/** True the first time a key is passed in this page view, false after. */
export function firstInPageView(key: string): boolean {
  if (reported.has(key)) return false;
  reported.add(key);
  return true;
}

/** For tests: forget what was reported. */
export function resetPageViews(): void {
  reported.clear();
}
