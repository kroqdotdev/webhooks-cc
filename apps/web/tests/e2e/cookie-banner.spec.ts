import { test, expect, type BrowserContext, type Page } from "@playwright/test";

/**
 * The cookie banner is painted with the page, from its HTML, and answers before
 * React runs (lib/analytics-consent-early.ts). Needs a production build with
 * NEXT_PUBLIC_POSTHOG_KEY (any value; point NEXT_PUBLIC_POSTHOG_HOST at nothing
 * to send nowhere). The signed-in half is analytics-consent.spec.ts.
 */

test.skip(!process.env.NEXT_PUBLIC_POSTHOG_KEY, "no cookie banner without a PostHog key");

const KEY = "whk_analytics_consent";
const banner = (page: Page) => page.getByRole("dialog", { name: "Analytics, for us only" });
const stored = (page: Page) => page.evaluate((key) => window.localStorage.getItem(key), KEY);
/** Where PostHog keeps its identifier in this browser, only after an accept. */
const identifiers = (page: Page) =>
  page.evaluate(() => Object.keys(localStorage).filter((key) => /^ph_.*_posthog$/.test(key)));

/** Holds every script file back, as a slow connection does, until the returned call. */
async function holdScripts(context: BrowserContext | Page): Promise<() => void> {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await context.route(/\/_next\/static\/.*\.js/, async (route) => {
    await released;
    await route.continue().catch(() => {});
  });
  return release;
}

/** Records whether the banner is ever visible in any frame from the first on. */
async function watchBanner(context: BrowserContext) {
  await context.addInitScript(() => {
    const seen = window as Window & { __bannerSeen?: boolean };
    const look = () => {
      const dialog = document.querySelector('[aria-labelledby="cookie-consent-title"]');
      if (dialog && getComputedStyle(dialog).display !== "none") seen.__bannerSeen = true;
      requestAnimationFrame(look);
    };
    look();
  });
}
const bannerSeen = (page: Page) =>
  page.evaluate(() => (window as Window & { __bannerSeen?: boolean }).__bannerSeen === true);

test("shows before any script has loaded, and stays put when React takes over", async ({
  page,
  context,
}) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && /hydrat|#4\d\d/i.test(message.text())) {
      errors.push(message.text());
    }
  });
  page.on("pageerror", (error) => errors.push(error.message));
  const release = await holdScripts(context);
  await page.goto("/docs", { waitUntil: "commit" });
  await expect(banner(page)).toBeVisible();
  const before = await banner(page).boundingBox();
  await banner(page).evaluate((element) => element.setAttribute("data-same-node", ""));

  release();
  // Filled by React: a screen reader hears of the banner once.
  await expect(page.locator('p[aria-live="polite"]')).toHaveText("Analytics, for us only");
  await expect(banner(page)).toHaveAttribute("data-same-node", "");
  expect(await banner(page).boundingBox()).toEqual(before);
  expect(errors).toEqual([]);
});

for (const [name, value] of [
  ["Accept", "1"],
  ["Decline", "0"],
] as const) {
  test(`${name} works before React does, and holds on the next page`, async ({ page, context }) => {
    const release = await holdScripts(context);
    await page.goto("/docs", { waitUntil: "commit" });
    // By keyboard: the button is a plain one in the page.
    await banner(page).getByRole("button", { name }).press("Enter");
    await expect(banner(page)).toBeHidden();
    expect(await stored(page)).toBe(value);

    release();
    await page.waitForLoadState("load");
    await page.waitForTimeout(1000);
    await expect(banner(page)).toBeHidden();
    expect(await stored(page)).toBe(value);
    // Given in this tab, so a sign-in here may save it on the account.
    expect(
      await page.evaluate(() => window.sessionStorage.getItem("whk_consent_answered_here"))
    ).toBe("1");

    await watchBanner(context);
    await page.goto("/pricing");
    await page.waitForTimeout(1000);
    expect(await bannerSeen(page)).toBe(false);
  });
}

test("an answer counts as given in this tab even if the visitor leaves before React runs", async ({
  page,
  context,
}) => {
  await holdScripts(context);
  await page.goto("/docs", { waitUntil: "commit" });
  await banner(page).getByRole("button", { name: "Accept" }).click();
  await expect(banner(page)).toBeHidden();
  expect(await page.evaluate(() => sessionStorage.getItem("whk_consent_answered_here"))).toBe("1");
});

for (const [here, there, value] of [
  ["Accept", "Decline", "0"],
  ["Decline", "Accept", "1"],
] as const) {
  test(`${here} before React runs gives way to a later ${there} in another tab`, async ({
    page,
    context,
  }) => {
    const release = await holdScripts(page);
    await page.goto("/docs", { waitUntil: "commit" });
    await expect(banner(page)).toBeVisible();

    // Open and unanswered there too, before the first answer.
    const other = await context.newPage();
    await other.goto("/pricing");
    await expect(other.locator('p[aria-live="polite"]')).toHaveText("Analytics, for us only");

    await banner(page).getByRole("button", { name: here }).click();
    await banner(other).getByRole("button", { name: there }).click();
    expect(await stored(other)).toBe(value);

    release();
    await page.waitForLoadState("load");
    await page.waitForTimeout(1500);
    expect(await stored(page)).toBe(value);
    await expect(banner(page)).toBeHidden();
    expect(await identifiers(page)).toHaveLength(value === "1" ? 1 : 0);
  });
}

test("a decline before React runs removes what an accept in another tab stored", async ({
  page,
  context,
}) => {
  await holdScripts(page);
  await page.goto("/docs", { waitUntil: "commit" });
  await expect(banner(page)).toBeVisible();

  const other = await context.newPage();
  await other.goto("/pricing");
  await expect(other.locator('p[aria-live="polite"]')).toHaveText("Analytics, for us only");
  await banner(other).getByRole("button", { name: "Accept" }).click();
  await expect.poll(() => identifiers(other)).toHaveLength(1);

  await banner(page).getByRole("button", { name: "Decline" }).click();
  expect(await identifiers(page)).toEqual([]);
  // The visitor leaves, and nothing brings it back: not the tab that accepted either.
  await page.close();
  await other.locator('header a[href="/"]').first().click();
  await expect(other).toHaveURL("/");
  await other.waitForTimeout(1500);
  expect(await stored(other)).toBe("0");
  expect(await identifiers(other)).toEqual([]);
});

test("never flashes for a browser that asks not to be tracked", async ({ page, context }) => {
  await context.addInitScript(() =>
    Object.defineProperty(navigator, "globalPrivacyControl", { get: () => true })
  );
  await watchBanner(context);
  await page.goto("/privacy");
  await page.waitForTimeout(1000);
  expect(await bannerSeen(page)).toBe(false);
  await page.getByRole("button", { name: "Cookie settings" }).first().click();
  await expect(page.getByRole("dialog", { name: "Analytics stay off" })).toBeFocused();
});

test("waits for the account's answer when there is a session", async ({ page, context }) => {
  const supabase = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "http://localhost:8000");
  await context.addCookies([
    {
      name: `sb-${supabase.hostname.split(".")[0]}-auth-token.0`,
      value: "base64-not-a-session",
      domain: new URL(test.info().project.use.baseURL!).hostname,
      path: "/",
    },
  ]);
  const release = await holdScripts(context);
  await page.goto("/docs", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(300);
  await expect(banner(page)).toBeHidden();
  release();
  // This one was no session after all, so nothing else answers.
  await expect(banner(page)).toBeVisible();
});

test("can be opened again from Cookie settings, with focus on it", async ({ page }) => {
  await page.goto("/privacy");
  await banner(page).getByRole("button", { name: "Decline" }).click();
  await expect(banner(page)).toBeHidden();
  await page.getByRole("button", { name: "Cookie settings" }).first().click();
  await expect(banner(page)).toBeFocused();
  await banner(page).getByRole("button", { name: "Accept" }).click();
  await expect(banner(page)).toBeHidden();
  expect(await stored(page)).toBe("1");
});

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false });
  test("never shows, since it could not be answered", async ({ page }) => {
    await page.goto("/docs");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(banner(page)).toBeHidden();
  });
});
