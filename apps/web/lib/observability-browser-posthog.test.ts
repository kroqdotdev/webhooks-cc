import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const page = vi.hoisted(() => ({ translated: false }));
vi.mock("./translated-page", () => ({ pageWasTranslated: () => page.translated }));
const init = vi.hoisted(() => ({ initPostHog: vi.fn() }));
vi.mock("./posthog-init", () => init);

import {
  admitBrowserError,
  captureBrowserError,
  prepareBrowserException,
  resetBrowserErrors,
  sendBrowserErrorsWith,
  startBrowserErrorCapture,
} from "./observability-browser-posthog";

const ours = "https://webhooks.cc/_next/static/chunks/app-1a2b.js";

/** An error as a browser makes one, with its stack in `file`. */
function thrown(message: string, file = ours): Error {
  return Object.assign(new Error(message), {
    stack: `Error: ${message}\n    at run (${file}:1:2)`,
  });
}

function exceptionEvent(type: string, value: string, files: string[] = [ours]) {
  return {
    uuid: "u1",
    event: "$exception",
    properties: {
      $exception_list: [
        { type, value, stacktrace: { frames: files.map((filename) => ({ filename })) } },
      ],
    },
  };
}

beforeEach(() => {
  resetBrowserErrors();
  init.initPostHog.mockClear();
  page.translated = false;
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "phc_test");
  vi.stubEnv("NEXT_PUBLIC_RELEASE", "webhooks-web@1.0.0");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("captureBrowserError", () => {
  it("keeps errors until posthog-js is there, then sends them as they come", () => {
    const early = thrown("while starting");
    captureBrowserError(early, { source: "uncaught" });
    const send = vi.fn();
    sendBrowserErrorsWith(send);
    const common = { service: "webhooks-browser", release: "webhooks-web@1.0.0" };
    expect(send.mock.calls).toEqual([[early, { source: "uncaught", ...common }]]);
    const later = thrown("later");
    captureBrowserError(later, { source: "boundary", boundary: "global" });
    expect(send).toHaveBeenLastCalledWith(later, {
      source: "boundary",
      boundary: "global",
      ...common,
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("starts posthog-js itself when the page crashed before doing so", async () => {
    captureBrowserError(thrown("hydration crashed"), {});
    await vi.advanceTimersByTimeAsync(4_999);
    expect(init.initPostHog).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(init.initPostHog).toHaveBeenCalledTimes(1));
  });

  it("leaves posthog-js alone when it started by itself", async () => {
    captureBrowserError(thrown("early"), {});
    sendBrowserErrorsWith(vi.fn());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(init.initPostHog).not.toHaveBeenCalled();
  });

  it("does nothing without a key and never throws", () => {
    const send = vi.fn(() => {
      throw thrown("blocked");
    });
    sendBrowserErrorsWith(send);
    expect(() => captureBrowserError(thrown("a"), {})).not.toThrow();
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "");
    captureBrowserError(thrown("b"), {});
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("errors that are not ours", () => {
  it("never use up the limit", () => {
    const send = vi.fn();
    sendBrowserErrorsWith(send);
    for (let i = 0; i < 20; i++) {
      captureBrowserError(thrown(`extension ${i}`, "chrome-extension://abc/content.js"), {});
      captureBrowserError(thrown(`widget ${i}`, "https://other.example/widget.js"), {});
      captureBrowserError({ type: "error", message: "Script error." }, {});
    }
    captureBrowserError(new TypeError("Failed to fetch"), {});
    expect(send).not.toHaveBeenCalled();
    const own = thrown("no answer from https://other.example/x.js");
    captureBrowserError(own, {});
    expect(send.mock.calls.map(([error]) => error)).toEqual([own]);
  });

  it("are told apart by the stack's frames, not by a URL in the message", () => {
    const send = vi.fn();
    sendBrowserErrorsWith(send);
    const quoted = "GET chrome-extension://abc/x.js failed";
    const renamed = Object.assign(new Error("Could not load"), {
      stack: `Error: ${quoted}\n    at run (${ours}:1:2)`,
    });
    const firefox = Object.assign(new Error("in Firefox"), {
      stack: `run@${ours}:1:2\n@${ours}:3:4`,
    });
    const bare = Object.assign(new Error("Now this"), { stack: `Error: ${quoted}` });
    for (const error of [renamed, firefox, bare]) captureBrowserError(error, {});
    captureBrowserError(
      Object.assign(new Error("theirs"), { stack: "run@moz-extension://abc/x.js:1:2" }),
      {}
    );
    expect(send.mock.calls.map(([error]) => error)).toEqual([renamed, firefox, bare]);
  });

  it("never throw while being looked at", () => {
    const send = vi.fn();
    sendBrowserErrorsWith(send);
    const hostile = Object.create(null);
    expect(() => captureBrowserError(hostile, {})).not.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("admitBrowserError", () => {
  it("lets one of each error a minute through, ten in all", () => {
    expect(admitBrowserError(new Error("a"), 0)).toBe(true);
    expect(admitBrowserError(new Error("a"), 59_999)).toBe(false);
    expect(admitBrowserError(new Error("a"), 60_000)).toBe(true);
    for (let i = 0; i < 9; i++) expect(admitBrowserError(new Error(`e${i}`), 60_000)).toBe(true);
    expect(admitBrowserError(new Error("one more"), 60_000)).toBe(false);
    expect(admitBrowserError(new Error("one more"), 120_000)).toBe(true);
  });
});

describe("startBrowserErrorCapture", () => {
  it("listens for uncaught errors and rejections", () => {
    const listeners: Record<string, (event: unknown) => void> = {};
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners[type] = fn;
      },
    });
    const send = vi.fn();
    sendBrowserErrorsWith(send);
    expect(startBrowserErrorCapture()).toBe(true);
    const uncaught = thrown("uncaught");
    listeners.error({ error: uncaught });
    listeners.unhandledrejection({ reason: "a string" });
    expect(send.mock.calls.map(([error, { source }]) => [error, source])).toEqual([
      [uncaught, "uncaught"],
      ["a string", "unhandledrejection"],
    ]);
  });

  it("stays off without a key", () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "");
    expect(startBrowserErrorCapture()).toBe(false);
  });
});

describe("prepareBrowserException", () => {
  it("leaves other events alone", () => {
    const event = { event: "$pageview", properties: { title: "a@b.example" } };
    expect(prepareBrowserException(event)).toBe(event);
    expect(prepareBrowserException(null)).toBeNull();
  });

  it("drops noise, and a hydration mismatch only on a translated page", () => {
    expect(prepareBrowserException(exceptionEvent("TypeError", "Failed to fetch"))).toBeNull();
    expect(
      prepareBrowserException(exceptionEvent("TypeError", "boom", ["chrome-extension://a/b.js"]))
    ).toBeNull();
    const mismatch = exceptionEvent("Error", "Minified React error #418; visit x");
    expect(prepareBrowserException(mismatch)).not.toBeNull();
    page.translated = true;
    expect(prepareBrowserException(mismatch)).toBeNull();
  });

  it("removes addresses, queries, share tokens and webhook URLs", () => {
    const token = "AbCdEfGhIjKlMnOpQrStUv";
    // What the free tools under /tools call from the browser; all made up.
    const hook = "https://discord.com/api/webhooks/123456789012345678/abcDEF123_-xyz?wait=true";
    const slack = "https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX";
    const sent = JSON.stringify(
      prepareBrowserException(
        exceptionEvent("TypeError", `a@b.example /go?slug=abc /s/${token} ${hook} ${slack}`)
      )
    );
    for (const secret of [
      "a@b.example",
      "slug=abc",
      token,
      "abcDEF123_-xyz",
      "T00000000",
      "XXXX",
    ]) {
      expect(sent).not.toContain(secret);
    }
    expect(sent).toContain(ours);
  });
});
