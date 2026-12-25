import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANALYTICS_CONSENT_KEY,
  CONSENT_UNANSWERED_ATTRIBUTE,
  earlyConsentScript,
} from "@/lib/analytics-consent-early";

/** The component's effects, collected instead of run: there is no DOM here to mount it in. */
const effects = vi.hoisted((): (() => void)[] => []);
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: (effect: () => void) => effects.push(effect),
}));

/** What every tab of this browser shares. */
const storage = new Map<string, string>();
const stored = () => storage.get(ANALYTICS_CONSENT_KEY);

/** As posthog-js does, this reads the choice from storage each time. */
const optIn = vi.hoisted(() => vi.fn());
const optOut = vi.hoisted(() => vi.fn());
vi.mock("posthog-js", () => ({
  default: {
    get_explicit_consent_status: () =>
      stored() === "1" ? "granted" : stored() === "0" ? "denied" : "pending",
    opt_in_capturing: optIn,
    opt_out_capturing: optOut,
    capture: vi.fn(),
    identify: vi.fn(),
    reset: vi.fn(),
  },
}));

const auth = vi.hoisted(() => ({ user: null as { id: string } | null }));
vi.mock("@/components/providers/supabase-auth-provider", () => ({
  useAuth: () => ({ isLoading: false, user: auth.user }),
}));
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: {
      getSession: async () => ({ data: { session: { user: auth.user, access_token: "token" } } }),
    },
  }),
}));

const { CookieConsent } = await import("./cookie-consent");
const { resetAccountConsentSync } = await import("@/lib/analytics-account-consent");

describe("the cookie banner in a page's HTML", () => {
  const html = renderToStaticMarkup(<CookieConsent />);

  it("is there with both answers, for the script after it to show", () => {
    expect(html).toContain("Analytics, for us only");
    expect(html).toContain('data-consent-choice="denied"');
    expect(html).toContain('data-consent-choice="granted"');
  });

  it("is hidden until that script shows it, so not at all without JavaScript", () => {
    const [tag] = html.match(/<div [^>]*role="dialog"[^>]*>/) ?? [""];
    const banner = tag.match(/class="([^"]*)"/)?.[1].split(" ");
    expect(banner).toContain("hidden");
    expect(banner).toContain(`in-${CONSENT_UNANSWERED_ATTRIBUTE}:block`);
  });

  it("announces nothing yet", () => {
    expect(html).toMatch(/<p aria-live="polite" class="sr-only"><\/p>/);
  });
});

describe("the hand-over from the script to React", () => {
  type Choice = "granted" | "denied";
  /** The script's click listener, while it has one. */
  const clicks = new Set<(event: unknown) => void>();
  /** The account's saved answer, and what this browser saved to it. */
  let account: { consent: Choice | null; savedAt: string | null; now: string };
  const saved: unknown[] = [];
  const page = { cookie: "" };

  /** A click in this tab, before or after React runs, as only the script hears it. */
  const click = (choice: Choice) => {
    for (const listener of clicks) {
      listener({ target: { closest: () => ({ getAttribute: () => choice }) } });
    }
  };
  const inAnotherTab = (choice: Choice) =>
    void storage.set(ANALYTICS_CONSENT_KEY, choice === "granted" ? "1" : "0");
  /** React runs: the component mounts, and everything it started settles. */
  const hydrate = async () => {
    effects.length = 0;
    renderToStaticMarkup(<CookieConsent />);
    for (const effect of [...effects]) effect();
    await vi.runAllTimersAsync();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    storage.clear();
    clicks.clear();
    saved.length = 0;
    auth.user = null;
    page.cookie = "";
    account = { consent: null, savedAt: null, now: new Date().toISOString() };
    resetAccountConsentSync();
    optIn.mockReset().mockImplementation(() => inAnotherTab("granted"));
    optOut.mockReset().mockImplementation(() => inAnotherTab("denied"));
    const session = new Map<string, string>();
    for (const [name, map] of [
      ["localStorage", storage],
      ["sessionStorage", session],
    ] as const) {
      vi.stubGlobal(name, {
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: unknown) => map.set(key, String(value)),
        removeItem: (key: string) => map.delete(key),
      });
    }
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("requestAnimationFrame", (frame: () => void) => frame());
    vi.stubGlobal("window", {
      location: { protocol: "http:" },
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal(
      "document",
      Object.assign(page, {
        fonts: { ready: Promise.resolve() },
        documentElement: { setAttribute: () => {}, removeAttribute: () => {} },
        addEventListener: (_: string, listener: (event: unknown) => void) => clicks.add(listener),
        removeEventListener: (_: string, listener: (event: unknown) => void) =>
          clicks.delete(listener),
      })
    );
    vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
      if (init.method === "PUT") saved.push(JSON.parse(String(init.body)).consent);
      return Response.json(account);
    });
    new Function(earlyConsentScript("sb-api-auth-token"))();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each<[Choice, string]>([
    ["granted", "1"],
    ["denied", "0"],
  ])("keeps an answer given before it: %s", async (choice, value) => {
    click(choice);
    await hydrate();
    expect(stored()).toBe(value);
  });

  it.each<[Choice, Choice, string]>([
    ["granted", "denied", "0"],
    ["denied", "granted", "1"],
  ])(
    "leaves a later answer from another tab alone: %s here, then %s",
    async (here, there, value) => {
      click(here);
      inAnotherTab(there);
      await hydrate();
      expect(stored()).toBe(value);
      expect(optIn).not.toHaveBeenCalled();
      expect(optOut).not.toHaveBeenCalled();
    }
  );

  it.each<[Choice, Choice, string]>([
    ["granted", "denied", "0"],
    ["denied", "granted", "1"],
  ])(
    "takes the later answer here over another tab's: %s there, then %s",
    async (there, here, value) => {
      inAnotherTab(there);
      click(here);
      await hydrate();
      expect(stored()).toBe(value);
    }
  );

  it.each<[Choice, Choice]>([
    ["granted", "denied"],
    ["denied", "granted"],
  ])(
    "a decline wins when a site switch lands in between: %s here, %s carried",
    async (here, carried) => {
      click(here);
      page.cookie = `whk_consent_carry=${carried}`;
      await hydrate();
      expect(stored()).toBe("0");
    }
  );

  it.each<[Choice, Choice]>([
    ["granted", "denied"],
    ["denied", "granted"],
  ])(
    "a decline wins when a sign-in in another tab brings the account's answer: %s here, %s saved",
    async (here, consent) => {
      click(here);
      auth.user = { id: "user-1" };
      account = { ...account, consent, savedAt: account.now };
      await hydrate();
      expect(stored()).toBe("0");
      expect(saved).toEqual([]);
    }
  );

  it("saves the answer that stands on an account that has none", async () => {
    click("granted");
    inAnotherTab("denied");
    auth.user = { id: "user-1" };
    await hydrate();
    expect(saved).toEqual(["denied"]);
  });

  it("saves an accept given in this tab before it on an account that has none", async () => {
    click("granted");
    auth.user = { id: "user-1" };
    await hydrate();
    expect(saved).toEqual(["granted"]);
  });

  it("leaves the buttons to React from then on", async () => {
    await hydrate();
    click("granted");
    expect(stored()).toBeUndefined();
  });
});
