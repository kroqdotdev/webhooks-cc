import { beforeEach, describe, expect, it, vi } from "vitest";
import { firstInPageView, observeFirstView, resetPageViews, VIEW_THRESHOLD } from "./first-view";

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
  function deliver(isIntersecting: boolean, intersectionRatio: number) {
    const state = instances[instances.length - 1];
    state.callback(
      [{ isIntersecting, intersectionRatio } as IntersectionObserverEntry],
      {} as IntersectionObserver
    );
  }
  return { Fake, instances, deliver };
}

const element = {} as Element;

describe("observeFirstView", () => {
  it("watches the element at the view threshold", () => {
    const { Fake, instances } = fakeObserver();
    observeFirstView(element, () => {}, Fake);
    expect(instances).toHaveLength(1);
    expect(instances[0].observed).toEqual([element]);
    expect(instances[0].options).toEqual({ threshold: VIEW_THRESHOLD });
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
    const stop = observeFirstView(element, onView, undefined);
    stop();
    expect(onView).not.toHaveBeenCalled();
  });
});

describe("firstInPageView", () => {
  beforeEach(() => resetPageViews());

  it("is true once per key in a page view", () => {
    expect(firstInPageView("discord-webhook-tester")).toBe(true);
    expect(firstInPageView("discord-webhook-tester")).toBe(false);
    expect(firstInPageView("slack-webhook-tester")).toBe(true);
  });
});
