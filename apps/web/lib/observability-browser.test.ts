import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const posthog = vi.hoisted(() => ({ captureBrowserError: vi.fn(), sendKeptErrors: vi.fn() }));
vi.mock("./observability-browser-posthog", () => posthog);

import {
  isChunkLoadError,
  reportBoundaryError,
  tryReloadOnChunkError,
} from "./observability-browser";
import {
  isHydrationMismatch,
  isNoise,
  type ReportedException,
} from "./observability-browser-filter";

const ours = "https://webhooks.cc/_next/static/chunks/app-1a2b.js";

function exception(type: string, value: string, files: string[] = [ours]): ReportedException[] {
  return [{ type, value, stacktrace: { frames: files.map((filename) => ({ filename })) } }];
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe("isNoise", () => {
  it("keeps an error thrown by our bundles", () => {
    expect(isNoise(exception("TypeError", "x is undefined"))).toBe(false);
  });

  it("drops network, browser and stale-tab failures", () => {
    for (const [type, value] of [
      ["TypeError", "Failed to fetch"],
      ["TypeError", "Load failed"],
      ["Error", "ResizeObserver loop completed with undelivered notifications."],
      ["Error", "Script error."],
      ["ChunkLoadError", "Loading chunk 123 failed."],
      ["AbortError", "The user aborted a request."],
      [
        "Error",
        "Module 39906 was instantiated because it was required from module 383185, but the module factory is not available.",
      ],
    ]) {
      expect(isNoise(exception(type, value))).toBe(true);
    }
  });

  it("drops errors whose frames are all someone else's", () => {
    expect(isNoise(exception("TypeError", "boom", ["chrome-extension://abc/content.js"]))).toBe(
      true
    );
    expect(isNoise(exception("TypeError", "boom", ["https://cdn.example.com/widget.js"]))).toBe(
      true
    );
    expect(isNoise(exception("TypeError", "boom", [ours, "moz-extension://x/a.js"]))).toBe(true);
  });

  it("drops the rejection a Microsoft link scanner's browser raises", () => {
    const value =
      "Non-Error promise rejection captured with value: Object Not Found Matching Id:2, MethodName:update, ParamCount:4";
    expect(isNoise(exception("UnhandledRejection", value, []))).toBe(true);
  });

  it("keeps an error without frames", () => {
    expect(isNoise(exception("Error", "Non-Error promise rejection", []))).toBe(false);
  });
});

describe("isChunkLoadError", () => {
  it("recognizes Webpack and Turbopack chunk load failures", () => {
    expect(isChunkLoadError(new Error("Loading chunk 456 failed"))).toBe(true);
    expect(
      isChunkLoadError(
        new Error(
          "Module 39906 was instantiated because it was required from module 383185, but the module factory is not available."
        )
      )
    ).toBe(true);
    expect(isChunkLoadError({ name: "ChunkLoadError", message: "something" })).toBe(true);
    expect(isChunkLoadError(new Error("Cannot read properties of undefined"))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });

  it("recognizes a lazy component that resolved to nothing, the other sign of mixed builds", () => {
    expect(
      isChunkLoadError(
        new Error(
          "Minified React error #306; visit https://react.dev/errors/306?args[]=undefined&args[]= for the full message or use the non-minified dev environment for full errors and additional helpful warnings."
        )
      )
    ).toBe(true);
    expect(
      isChunkLoadError(
        new Error(
          "Element type is invalid. Received a promise that resolves to: undefined. Lazy element type must resolve to a class or function."
        )
      )
    ).toBe(true);
    // Other React errors are ours to fix, not a reason to reload.
    expect(isChunkLoadError(new Error("Minified React error #3060; visit ..."))).toBe(false);
    expect(isChunkLoadError(new Error("Minified React error #418; visit ..."))).toBe(false);
  });
});

describe("tryReloadOnChunkError", () => {
  it("reloads and sets the throttle timestamp on a chunk load error", () => {
    const reloadMock = vi.fn();
    const storage: Record<string, string> = {};
    vi.stubGlobal("window", {
      location: { reload: reloadMock },
      sessionStorage: {
        getItem: (k: string) => storage[k] ?? null,
        setItem: (k: string, v: string) => {
          storage[k] = v;
        },
      },
    });

    const error = new Error("the module factory is not available");
    expect(tryReloadOnChunkError(error)).toBe(true);
    expect(reloadMock).toHaveBeenCalledTimes(1);

    // Second call immediately after is throttled
    expect(tryReloadOnChunkError(error)).toBe(false);
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it("reloads when sessionStorage holds a corrupted timestamp", () => {
    const reloadMock = vi.fn();
    const storage: Record<string, string> = { webhooks_chunk_reload: "not-a-number" };
    vi.stubGlobal("window", {
      location: { reload: reloadMock },
      sessionStorage: {
        getItem: (k: string) => storage[k] ?? null,
        setItem: (k: string, v: string) => {
          storage[k] = v;
        },
      },
    });

    const error = new Error("Loading chunk 1 failed");
    expect(tryReloadOnChunkError(error)).toBe(true);
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it("reloads when a lazy component resolved to nothing, after its report can leave", () => {
    vi.useFakeTimers();
    const reloadMock = vi.fn();
    vi.stubGlobal("window", {
      location: { reload: reloadMock },
      sessionStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    });

    expect(tryReloadOnChunkError(new Error("Minified React error #306; visit ..."))).toBe(true);
    expect(reloadMock).not.toHaveBeenCalled();
    // A page that crashed while starting has not loaded posthog-js yet.
    expect(posthog.sendKeptErrors).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    expect(reloadMock).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});

describe("isHydrationMismatch", () => {
  it("recognises React's report in production and development builds", () => {
    for (const value of [
      "Minified React error #418; visit https://react.dev/errors/418 for the full message",
      "Hydration failed because the server rendered text didn't match",
    ]) {
      expect(isHydrationMismatch(exception("Error", value))).toBe(true);
    }
    expect(isHydrationMismatch(exception("Error", "Minified React error #4180"))).toBe(false);
  });
});

describe("reportBoundaryError", () => {
  it("names the boundary and Next's digest", () => {
    const error = Object.assign(new Error("boom"), { digest: "123" });
    reportBoundaryError(error, "global");
    reportBoundaryError(new Error("plain"), "route");
    expect(posthog.captureBrowserError.mock.calls).toEqual([
      [error, { source: "boundary", boundary: "global", digest: "123" }],
      [new Error("plain"), { source: "boundary", boundary: "route" }],
    ]);
  });
});
