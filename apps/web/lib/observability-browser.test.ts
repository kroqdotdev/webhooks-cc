import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Event } from "@statoss/sdk";

const sdk = vi.hoisted(() => ({ init: vi.fn(), captureException: vi.fn() }));
vi.mock("@statoss/sdk", () => sdk);
const page = vi.hoisted(() => ({ translated: false }));
vi.mock("./translated-page", () => ({ pageWasTranslated: () => page.translated }));

import {
  isChunkLoadError,
  prepareBrowserEvent,
  reportBoundaryError,
  startBrowserObservability,
  tryReloadOnChunkError,
  withoutQuery,
} from "./observability-browser";
import { isHydrationMismatch, isNoise } from "./observability-browser-filter";

const ours = "https://webhooks.cc/_next/static/chunks/app-1a2b.js";

function exception(type: string, value: string, files: string[] = [ours]): Event {
  return {
    exception: {
      values: [{ type, value, stacktrace: { frames: files.map((abs_path) => ({ abs_path })) } }],
    },
  };
}

const list = (event: Event) => event.exception?.values ?? [];

beforeEach(() => {
  vi.clearAllMocks();
  page.translated = false;
});
afterEach(() => vi.unstubAllEnvs());

describe("isNoise", () => {
  it("keeps an error thrown by our bundles", () => {
    expect(isNoise(list(exception("TypeError", "x is undefined")))).toBe(false);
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
      expect(isNoise(list(exception(type, value)))).toBe(true);
    }
  });

  it("drops errors whose frames are all someone else's", () => {
    expect(
      isNoise(list(exception("TypeError", "boom", ["chrome-extension://abc/content.js"])))
    ).toBe(true);
    expect(
      isNoise(list(exception("TypeError", "boom", ["https://cdn.example.com/widget.js"])))
    ).toBe(true);
    expect(isNoise(list(exception("TypeError", "boom", [ours, "moz-extension://x/a.js"])))).toBe(
      true
    );
  });

  it("drops the rejection a Microsoft link scanner's browser raises", () => {
    const value =
      "Non-Error promise rejection captured with value: Object Not Found Matching Id:2, MethodName:update, ParamCount:4";
    expect(isNoise(list(exception("UnhandledRejection", value, [])))).toBe(true);
  });

  it("keeps an error without frames", () => {
    expect(isNoise(list(exception("Error", "Non-Error promise rejection", [])))).toBe(false);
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
    vi.advanceTimersByTime(2000);
    expect(reloadMock).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});

describe("prepareBrowserEvent", () => {
  it("strips query strings and fragments, and email addresses", () => {
    const event: Event = {
      ...exception("TypeError", "no user someone@example.com"),
      request: {
        url: "https://webhooks.cc/dashboard?endpoint=abc123#top",
        query_string: "endpoint=abc123",
        headers: { "User-Agent": "Firefox" },
      },
      breadcrumbs: {
        values: [
          { category: "fetch", data: { method: "GET", url: "/api/go/endpoint/abc?x=1" } },
          { category: "navigation", data: { from: "/go?slug=abc", to: "/dashboard#x" } },
          { category: "console", message: "sent to a@b.example" },
        ],
      },
    };
    expect(prepareBrowserEvent(event)).toEqual({
      exception: event.exception && {
        values: [{ ...event.exception.values[0], value: "no user [email]" }],
      },
      request: { url: "https://webhooks.cc/dashboard", headers: { "User-Agent": "Firefox" } },
      breadcrumbs: {
        values: [
          { category: "fetch", data: { method: "GET", url: "/api/go/endpoint/abc" } },
          { category: "navigation", data: { from: "/go", to: "/dashboard" } },
          { category: "console", message: "sent to [email]" },
        ],
      },
    });
  });

  it("keeps share tokens out of URLs and navigation breadcrumbs", () => {
    const token = "AbCdEfGhIjKlMnOpQrStUv";
    const event: Event = {
      ...exception("TypeError", `failed on /s/${token}`),
      request: { url: `https://webhooks.cc/s/${token}` },
      breadcrumbs: {
        values: [{ category: "navigation", data: { from: `/s/${token}`, to: "/" } }],
      },
    };
    const sent = JSON.stringify(prepareBrowserEvent(event));
    expect(sent).not.toContain(token);
    expect(sent).toContain("https://webhooks.cc/s/[token]");
  });

  it("keeps Discord and Slack webhook URLs out of breadcrumbs and messages", () => {
    // What the free tools under /tools call from the browser; both made up.
    const discord = "https://discord.com/api/webhooks/123456789012345678/abcDEF123_-xyz";
    const slack = "https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX";
    const event: Event = {
      ...exception("TypeError", `could not post to ${discord}?wait=true or ${slack}`),
      request: { url: "https://webhooks.cc/tools/discord-webhook-tester" },
      breadcrumbs: {
        values: [
          { category: "fetch", data: { method: "POST", url: `${discord}?wait=true` } },
          { category: "fetch", data: { method: "POST", url: slack } },
          { category: "xhr", data: { url: "https://discord.com/api/v10/webhooks/42/tok-en" } },
          { category: "console", message: `sent ${slack}` },
        ],
      },
    };
    const sent = JSON.stringify(prepareBrowserEvent(event));
    for (const secret of [
      "123456789012345678",
      "abcDEF123_-xyz",
      "T00000000",
      "B00000000",
      "XXXX",
    ]) {
      expect(sent).not.toContain(secret);
    }
    expect(sent).not.toContain("tok-en");
    expect(sent).toContain("https://discord.com/api/webhooks/[webhook]");
    expect(sent).toContain("https://hooks.slack.com/services/[webhook]");
    // The page's own address is not a webhook URL.
    expect(sent).toContain("https://webhooks.cc/tools/discord-webhook-tester");
  });

  it("drops noise", () => {
    expect(prepareBrowserEvent(exception("TypeError", "Failed to fetch"))).toBeNull();
  });

  it("drops a hydration mismatch only on a translated page", () => {
    const mismatch = exception(
      "Error",
      "Minified React error #418; visit https://react.dev/errors/418 for the full message"
    );
    expect(isHydrationMismatch(list(mismatch))).toBe(true);
    expect(prepareBrowserEvent(mismatch)).not.toBeNull();
    page.translated = true;
    expect(prepareBrowserEvent(mismatch)).toBeNull();
    // Other errors on a translated page are still ours.
    expect(prepareBrowserEvent(exception("TypeError", "x is undefined"))).not.toBeNull();
  });

  it("recognises the development build's hydration message", () => {
    expect(
      isHydrationMismatch(
        list(exception("Error", "Hydration failed because the server rendered text didn't match"))
      )
    ).toBe(true);
    expect(isHydrationMismatch(list(exception("Error", "Minified React error #4180")))).toBe(false);
  });

  it("withoutQuery leaves a plain URL alone", () => {
    expect(withoutQuery("/dashboard")).toBe("/dashboard");
    expect(withoutQuery("/a#b?c")).toBe("/a");
  });
});

describe("startBrowserObservability", () => {
  it("does nothing without a DSN", () => {
    vi.stubEnv("NEXT_PUBLIC_STATOSS_DSN", "");
    expect(startBrowserObservability()).toBe(false);
    expect(sdk.init).not.toHaveBeenCalled();
  });

  it("starts with the release and the filter", () => {
    vi.stubEnv("NEXT_PUBLIC_STATOSS_DSN", "https://key@ingest.example/8");
    vi.stubEnv("NEXT_PUBLIC_RELEASE", "webhooks-web@1.0.0");
    expect(startBrowserObservability()).toBe(true);
    expect(sdk.init).toHaveBeenCalledWith({
      dsn: "https://key@ingest.example/8",
      environment: "test",
      release: "webhooks-web@1.0.0",
      beforeSend: expect.any(Function),
    });
  });
});

describe("reportBoundaryError", () => {
  it("tags the boundary and the digest", () => {
    const error = Object.assign(new Error("render failed"), { digest: "42" });
    reportBoundaryError(error, "global");
    expect(sdk.captureException).toHaveBeenCalledWith(error, {
      tags: { boundary: "global", digest: "42" },
    });
  });
});
