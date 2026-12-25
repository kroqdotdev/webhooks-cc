import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ANALYTICS_CONSENT_KEY,
  CONSENT_UNANSWERED_ATTRIBUTE,
  earlyConsentScript,
  takeEarlyChoice,
} from "./analytics-consent-early";

const SESSION = "sb-api-auth-token";

interface Visit {
  stored?: string;
  cookie?: string;
  navigator?: { doNotTrack?: string; globalPrivacyControl?: boolean };
  /** Fonts that never finish loading. */
  fontsStuck?: boolean;
  /** Storage that throws: on every use, or only on writes. */
  blocked?: "all" | "writes";
}

/** Runs the script in a made-up page; `shown` is whether the banner shows before React runs. */
async function visit({ stored, cookie = "", navigator = {}, fontsStuck, blocked }: Visit = {}) {
  const storage = new Map(stored === undefined ? [] : [[ANALYTICS_CONSENT_KEY, stored]]);
  const attributes = new Set<string>();
  const listeners = new Set<(event: unknown) => void>();
  vi.stubGlobal("window", {});
  vi.stubGlobal("navigator", navigator);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => {
      if (blocked === "all") throw new Error("SecurityError");
      return storage.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (blocked) throw new Error("QuotaExceededError");
      storage.set(key, value);
    },
  });
  vi.stubGlobal("document", {
    cookie,
    fonts: { ready: fontsStuck ? new Promise(() => {}) : Promise.resolve() },
    documentElement: {
      setAttribute: (name: string) => attributes.add(name),
      removeAttribute: (name: string) => attributes.delete(name),
    },
    addEventListener: (_: string, listener: (event: unknown) => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: (event: unknown) => void) =>
      listeners.delete(listener),
  });
  new Function(earlyConsentScript(SESSION))();
  await Promise.resolve();
  return {
    shown: () => attributes.has(CONSENT_UNANSWERED_ATTRIBUTE),
    stored: () => storage.get(ANALYTICS_CONSENT_KEY),
    /** A click on a button with this choice, or on anything else. */
    click: (choice?: string) => {
      const button = choice && { getAttribute: () => choice };
      for (const listener of listeners) listener({ target: { closest: () => button ?? null } });
    },
  };
}

describe("the banner before React runs", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows to a visitor nobody has answered for", async () => {
    expect((await visit()).shown()).toBe(true);
    expect((await visit({ navigator: { doNotTrack: "0" }, cookie: "theme=dark" })).shown()).toBe(
      true
    );
  });

  it.each<[string, Visit]>([
    ["accepted here", { stored: "1" }],
    ["declined here", { stored: "0" }],
    ["Do Not Track", { navigator: { doNotTrack: "1" } }],
    ["Global Privacy Control", { navigator: { globalPrivacyControl: true } }],
    ["a choice carried over https", { cookie: "a=1; __Host-whk_consent_carry=denied" }],
    ["a choice carried over http", { cookie: "whk_consent_carry=granted" }],
    ["a session", { cookie: `a=1; ${SESSION}=base64-x` }],
    ["a session in several cookies", { cookie: `${SESSION}.0=base64-x; ${SESSION}.1=y` }],
    ["storage blocked", { blocked: "all" }],
  ])("stays hidden with %s", async (_, state) => {
    const page = await visit(state);
    expect(page.shown()).toBe(false);
    page.click("granted");
    expect(page.stored()).toBe(state.stored);
    expect(takeEarlyChoice()).toBeNull();
  });

  it("waits for the fonts, but not for long, and never comes back once answered", async () => {
    vi.useFakeTimers();
    try {
      const page = await visit({ fontsStuck: true });
      expect(page.shown()).toBe(false);
      vi.advanceTimersByTime(500);
      expect(page.shown()).toBe(true);

      const answered = await visit();
      answered.click("denied");
      vi.advanceTimersByTime(500);
      expect(answered.shown()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is not held back by a sign-in that never finished", async () => {
    expect((await visit({ cookie: `${SESSION}-code-verifier=x` })).shown()).toBe(true);
  });

  it.each([
    ["granted", "1"],
    ["denied", "0"],
  ])("takes a click as posthog-js stores it, and hands it over once: %s", async (choice, value) => {
    const page = await visit();
    page.click();
    expect(page.shown()).toBe(true);
    expect(page.stored()).toBeUndefined();
    page.click(choice);
    expect(page.shown()).toBe(false);
    expect(page.stored()).toBe(value);
    expect(takeEarlyChoice()).toBe(choice);
    expect(takeEarlyChoice()).toBeNull();
  });

  it("stops listening once the component has taken over", async () => {
    const page = await visit();
    expect(takeEarlyChoice()).toBeNull();
    page.click("granted");
    expect(page.stored()).toBeUndefined();
  });

  it("stays when storage refuses the choice", async () => {
    const page = await visit({ blocked: "writes" });
    page.click("denied");
    expect(page.shown()).toBe(true);
    expect(takeEarlyChoice()).toBeNull();
  });
});
