import { beforeEach, describe, expect, it, vi } from "vitest";
import { firstInPageView, OBSERVED_RATIOS, observeFirstView, resetPageViews } from "./first-view";

/** An IntersectionObserver stand-in whose entries the test delivers by hand. */
function fakeObserver() {
  const instances: {
    callback: IntersectionObserverCallback;
    options?: IntersectionObserverInit;
    observed: Element[];
    disconnected: boolean;
  }[] = [];
  class Fake {
    private readonly state: (typeof instances)[number];
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.state = { callback, options, observed: [], disconnected: false };
      instances.push(this.state);
    }
    observe(element: Element) {
      this.state.observed.push(element);
    }
    disconnect() {
      this.state.disconnected = true;
    }
  }
  /** An entry for a step `visible` px of `height` px in view, in a viewport of `viewport` px. */
  function deliver(
    isIntersecting: boolean,
    intersectionRatio: number,
    visible = 0,
    viewport = 800
  ) {
    const state = instances[instances.length - 1];
    state.callback(
      [
        {
          isIntersecting,
          intersectionRatio,
          intersectionRect: { height: visible } as DOMRectReadOnly,
          rootBounds: { height: viewport } as DOMRectReadOnly,
        } as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver
    );
  }
  return { Fake, instances, deliver };
}

const element = {} as Element;

describe("observeFirstView", () => {
  it("watches the element in steps fine enough to see a tall step fill the screen", () => {
    const { Fake, instances } = fakeObserver();
    observeFirstView(element, () => {}, Fake);
    expect(instances).toHaveLength(1);
    expect(instances[0].observed).toEqual([element]);
    expect(instances[0].options).toEqual({ threshold: OBSERVED_RATIOS });
    expect(OBSERVED_RATIOS).toContain(0.5);
  });

  it("reports nothing while the step is out of view or barely in it", () => {
    const { Fake, deliver } = fakeObserver();
    const onView = vi.fn();
    observeFirstView(element, onView, Fake);
    deliver(false, 0);
    deliver(true, 0.2);
    expect(onView).not.toHaveBeenCalled();
  });

  it("reports once when half of it comes into view, then stops watching", () => {
    const { Fake, instances, deliver } = fakeObserver();
    const onView = vi.fn();
    observeFirstView(element, onView, Fake);
    deliver(true, 0.5);
    deliver(true, 1);
    expect(onView).toHaveBeenCalledTimes(1);
    expect(instances[0].disconnected).toBe(true);
  });

  it("counts a step taller than the screen once it fills half the screen", () => {
    const { Fake, deliver } = fakeObserver();
    const onView = vi.fn();
    observeFirstView(element, onView, Fake);
    // 200 of a 1,000 px step, in a 500 px viewport: under half the screen.
    deliver(true, 0.2, 200, 500);
    expect(onView).not.toHaveBeenCalled();
    // 450 of it: most of the screen, though under half the step.
    deliver(true, 0.45, 450, 500);
    expect(onView).toHaveBeenCalledTimes(1);
  });

  it("reports nothing after it was stopped", () => {
    const { Fake, instances, deliver } = fakeObserver();
    const onView = vi.fn();
    const stop = observeFirstView(element, onView, Fake);
    stop();
    deliver(true, 1);
    expect(onView).not.toHaveBeenCalled();
    expect(instances[0].disconnected).toBe(true);
  });

  it("never reports a view without IntersectionObserver", () => {
    const onView = vi.fn();
    const stop = observeFirstView(element, onView, null);
    stop();
    expect(onView).not.toHaveBeenCalled();
  });
});

describe("firstInPageView", () => {
  beforeEach(() => resetPageViews());

  it("is true once per key until the document loads again", () => {
    expect(firstInPageView("discord-webhook-tester")).toBe(true);
    expect(firstInPageView("discord-webhook-tester")).toBe(false);
    expect(firstInPageView("slack-webhook-tester")).toBe(true);
  });
});
