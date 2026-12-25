import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ANALYTICS_CONSENT_KEY,
  ANSWERED_HERE_KEY,
  CONSENT_UNANSWERED_ATTRIBUTE,
  earlyConsentScript,
  stopEarlyConsent,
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
  const session = new Map<string, string>();
  const attributes = new Set<string>();
  const listeners = new Set<(event: unknown) => void>();
  vi.stubGlobal("window", {});
  vi.stubGlobal("navigator", navigator);
  // As in a browser, its keys are what is stored, not its methods.
  const local = {
    getItem: (key: string) => {
      if (blocked === "all") throw new Error("SecurityError");
      return storage.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (blocked) throw new Error("QuotaExceededError");
      storage.set(key, value);
    },
    removeItem: (key: string) => storage.delete(key),
  };
  vi.stubGlobal(
    "localStorage",
    new Proxy(local, {
      ownKeys: () => [...storage.keys()],
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
    })
  );
  vi.stubGlobal("sessionStorage", {
    setItem: (key: string, value: string) => session.set(key, value),
  });
  vi.stubGlobal("requestAnimationFrame", (frame: () => void) => frame());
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
  if (vi.isFakeTimers()) vi.advanceTimersByTime(0);
  else await new Promise((resolve) => setTimeout(resolve));
  await Promise.resolve();
  return {
    shown: () => attributes.has(CONSENT_UNANSWERED_ATTRIBUTE),
    stored: () => storage.get(ANALYTICS_CONSENT_KEY),
    storage,
    answeredHere: () => session.get(ANSWERED_HERE_KEY),
    declinedAt: () => storage.get(`${ANALYTICS_CONSENT_KEY}_out_at`),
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
    expect(page.answeredHere()).toBeUndefined();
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
  ])("takes a click as posthog-js stores it, before React runs: %s", async (choice, value) => {
    const page = await visit();
    page.click();
    expect(page.shown()).toBe(true);
    expect(page.stored()).toBeUndefined();
    expect(page.answeredHere()).toBeUndefined();
    page.click(choice);
    expect(page.shown()).toBe(false);
    expect(page.stored()).toBe(value);
    // Even if the visitor leaves before React runs, a sign-in in this tab may save it.
    expect(page.answeredHere()).toBe("1");
    expect(page.declinedAt() !== undefined).toBe(choice === "denied");
  });

  it.each([
    ["granted", ["ph_phc_x_posthog", "theme"]],
    ["denied", ["theme"]],
  ])(
    "leaves PostHog's identifier from an accept in another tab only if accepted here too: %s",
    async (choice, kept) => {
      const page = await visit();
      page.storage.set("ph_phc_x_posthog", "{}").set("theme", "dark");
      page.click(choice);
      expect([...page.storage.keys()].filter((key) => !key.startsWith("whk_"))).toEqual(kept);
    }
  );

  it("stops listening once the component has taken over", async () => {
    const page = await visit();
    stopEarlyConsent();
    page.click("granted");
    expect(page.stored()).toBeUndefined();
  });

  it("stays when storage refuses the choice", async () => {
    const page = await visit({ blocked: "writes" });
    page.click("denied");
    expect(page.shown()).toBe(true);
    expect(page.answeredHere()).toBeUndefined();
  });
});
