import { test, expect, type Page, type Request } from "@playwright/test";
import {
  createTestUser,
  deleteTestUser,
  signInTestUser,
  admin,
  type TestUser,
} from "./helpers/auth";
import { enrollAuthenticator } from "./helpers/staff-session";
import { sessionCookieName } from "@/lib/supabase/session-cookie";

/**
 * The list of endpoints and the first page of requests are read before the
 * page is ready to ask for them (lib/dashboard-early-reads.ts), the second
 * for the endpoint the page will probably open. Whatever it guesses, and
 * whoever is signed in, the page must show what it always showed.
 */

const users: TestUser[] = [];

test.afterAll(async () => {
  for (const user of users) await deleteTestUser(user.id);
});

async function newUser(): Promise<TestUser> {
  const user = await createTestUser();
  users.push(user);
  return user;
}

async function makeEndpoint(user: TestUser, name: string): Promise<string> {
  const { data, error } = await admin
    .from("endpoints")
    .insert({
      slug: `e2e-early-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      user_id: user.id,
    })
    .select("slug")
    .single();
  if (error) throw error;
  return data.slug;
}

async function capture(slug: string, path: string): Promise<void> {
  const { error } = await admin.rpc("capture_webhook", {
    p_slug: slug,
    p_method: "POST",
    p_path: path,
    p_headers: { "content-type": "application/json" },
    p_body: "{}",
    p_query_params: {},
    p_content_type: "application/json",
    p_ip: "192.0.2.10",
    p_received_at: new Date().toISOString(),
  });
  if (error) throw error;
}

const row = (page: Page, path: string) =>
  page.getByRole("option").filter({ hasText: path }).filter({ visible: true });

/** The list reads of a page load, each with its endpoint and whether it was a full one. */
function watchReads(page: Page) {
  const reads: { slug: string; full: boolean }[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    const slug = /^\/api\/endpoints\/([^/]+)\/requests$/.exec(url.pathname)?.[1];
    if (slug) reads.push({ slug, full: !url.searchParams.has("have") });
  });
  return reads;
}

/** How often the page asks for its list of endpoints. */
function watchLists(page: Page) {
  const lists: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/endpoints" && request.method() === "GET") {
      lists.push(request.url());
    }
  });
  return lists;
}

/** One list a visit; a development server's React runs every effect twice, and so asks once more. */
async function listsPerVisit(page: Page) {
  return (await page.locator("nextjs-portal").count()) ? 2 : 1;
}

/** Holds the answer with the list of endpoints until the returned function is called. */
async function holdEndpoints(page: Page): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/endpoints", async (route) => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response }).catch(() => {});
  });
  return release;
}

/** Opens the dashboard once, so that this browser remembers what it opened. */
async function visitOnce(page: Page, user: TestUser, path: string) {
  await signInTestUser(page, user, "/dashboard");
  await expect(row(page, path)).toBeVisible({ timeout: 15000 });
}

test("a first visit reads the list once, after the endpoints", async ({ page }) => {
  const user = await newUser();
  const slug = await makeEndpoint(user, "first");
  await capture(slug, "/first");
  const reads = watchReads(page);
  const lists = watchLists(page);
  await visitOnce(page, user, "/first");
  // Long enough for the live connection to be joined.
  await page.waitForTimeout(3000);
  expect(reads).toEqual([{ slug, full: true }]);
  expect(lists).toHaveLength(await listsPerVisit(page));
});

test("a return visit reads the requests beside the endpoints, and misses nothing until it is live", async ({
  page,
}) => {
  const user = await newUser();
  const slug = await makeEndpoint(user, "again");
  await capture(slug, "/before");
  await visitOnce(page, user, "/before");

  const release = await holdEndpoints(page);
  const reads = watchReads(page);
  const lists = watchLists(page);
  const answered = page.waitForResponse((response) => response.url().includes(`/${slug}/requests`));
  await page.goto("/dashboard");
  await (await answered).finished();
  // Read already, though the page does not know its endpoints yet; and one
  // that arrives now is in neither that answer nor any live signal.
  await expect(row(page, "/before")).toHaveCount(0);
  await capture(slug, "/between");
  release();
  await expect(row(page, "/before")).toBeVisible({ timeout: 15000 });
  await expect(row(page, "/between")).toBeVisible({ timeout: 15000 });
  expect(reads).toEqual([
    { slug, full: true },
    { slug, full: false },
  ]);
  // One more when the held answer took longer than the page waits for an early read.
  expect(lists.length).toBeLessThanOrEqual((await listsPerVisit(page)) + 1);
});

test("the endpoint in the address is read early without having been here", async ({ page }) => {
  const user = await newUser();
  await makeEndpoint(user, "default");
  const linked = await makeEndpoint(user, "linked");
  await capture(linked, "/linked");
  const release = await holdEndpoints(page);
  const answered = page.waitForResponse((response) =>
    response.url().includes(`/${linked}/requests`)
  );
  const opened = signInTestUser(page, user, `/dashboard?endpoint=${linked}`);
  await answered;
  release();
  await opened;
  await expect(row(page, "/linked")).toBeVisible({ timeout: 15000 });
});

for (const [what, change] of [
  ["deleted", (slug: string) => admin.from("endpoints").delete().eq("slug", slug)],
  [
    "no longer the one it opens",
    async (slug: string) => {
      const { data } = await admin.from("endpoints").select("user_id").eq("slug", slug).single();
      return admin
        .from("endpoints")
        .update({ user_id: users.find((user) => user.id !== data!.user_id)!.id })
        .eq("slug", slug);
    },
  ],
] as const) {
  test(`a remembered endpoint that is ${what} gives way to the right list`, async ({ page }) => {
    const user = await newUser();
    await newUser();
    const other = await makeEndpoint(user, "other");
    await capture(other, "/other");
    const old = await makeEndpoint(user, "old");
    await capture(old, "/old");
    await signInTestUser(page, user, "/dashboard");
    // The newest is listed first, and so opens by itself.
    await expect(row(page, "/old")).toBeVisible({ timeout: 15000 });

    const { error } = await change(old);
    if (error) throw error;
    const reads = watchReads(page);
    await page.goto("/dashboard");
    await expect(row(page, "/other")).toBeVisible({ timeout: 15000 });
    await expect(row(page, "/old")).toHaveCount(0);
    expect(reads[0]).toEqual({ slug: old, full: true });

    // From then on the right one is remembered.
    reads.length = 0;
    await page.goto("/dashboard");
    await expect(row(page, "/other")).toBeVisible({ timeout: 15000 });
    expect(reads.map((read) => read.slug)).not.toContain(old);
  });
}

test("another account in the same browser never sees the first one's list", async ({ page }) => {
  const ada = await newUser();
  const bob = await newUser();
  const hers = await makeEndpoint(ada, "ada");
  const his = await makeEndpoint(bob, "bob");
  await capture(hers, "/ada-only");
  await capture(his, "/bob-only");
  await visitOnce(page, ada, "/ada-only");

  const reads = watchReads(page);
  const guesses: Request[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === `/api/endpoints/${hers}/requests`) {
      guesses.push(request);
    }
  });
  let seen = 0;
  await page.context().clearCookies();
  await signInTestUser(page, bob, "/dashboard");
  await expect
    .poll(
      async () => {
        seen += await row(page, "/ada-only").count();
        return row(page, "/bob-only").count();
      },
      { timeout: 15000, intervals: [50] }
    )
    .toBeGreaterThan(0);
  expect(seen).toBe(0);
  // Signed in over the first without a sign-out: the remembered endpoint is
  // guessed once, and refused.
  expect(guesses.length).toBeLessThanOrEqual(1);
  for (const guess of guesses) {
    // The answer can come after the list, or never when the page gave the read up.
    const answer = await guess.response();
    if (answer) expect(answer.status()).toBe(404);
  }
  expect(reads.some((read) => read.slug === his)).toBe(true);
  // A link to the first account's endpoint opens the second one's own.
  await page.goto(`/dashboard?endpoint=${hers}`);
  await expect(row(page, "/bob-only")).toBeVisible({ timeout: 15000 });
  await expect(row(page, "/ada-only")).toHaveCount(0);
});

/** Fails the test if anything of `path` was ever in the document. */
async function neverShows(page: Page, path: string): Promise<() => Promise<void>> {
  await page.addInitScript((text) => {
    new MutationObserver(() => {
      if (document.documentElement.textContent?.includes(text)) sessionStorage.setItem(text, "1");
    }).observe(document, { childList: true, subtree: true, characterData: true });
  }, path);
  return async () => {
    expect(await page.evaluate((text) => sessionStorage.getItem(text), path)).toBeNull();
  };
}

/** Another tab of the same browser, signed in through `page`'s cookies. */
async function otherTab(page: Page): Promise<Page> {
  const tab = await page.context().newPage();
  await tab.goto("/account");
  await expect(tab.getByRole("main").getByText("E2E Test User")).toBeVisible({ timeout: 15000 });
  return tab;
}

async function signOutIn(tab: Page) {
  await tab.locator("header").getByRole("button").last().click();
  await tab.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(tab).toHaveURL(/\/(login)?$/, { timeout: 10000 });
}

test("signing out and in as someone else between the early read and its use shows only theirs", async ({
  page,
}) => {
  const ada = await newUser();
  const bob = await newUser();
  const hers = await makeEndpoint(ada, "ada");
  const his = await makeEndpoint(bob, "bob");
  await capture(hers, "/ada-only");
  await capture(his, "/bob-only");
  await visitOnce(page, ada, "/ada-only");
  const tab = await otherTab(page);

  // Both of Ada's answers are held back while her session ends.
  const release = await holdEndpoints(page);
  const check = await neverShows(page, "/ada-only");
  const answered = page.waitForResponse((response) => response.url().includes(`/${hers}/requests`));
  await page.goto("/dashboard");
  await (await answered).finished();
  await signOutIn(tab);
  await expect(page).toHaveURL(/\/login/, { timeout: 15000 });
  await tab.goto("/login");
  await tab.getByLabel("Email", { exact: true }).fill(bob.email);
  await tab.getByLabel("Password", { exact: true }).fill(bob.password);
  await tab.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(tab).toHaveURL(/\/dashboard/, { timeout: 20000 });
  release();
  if (!/\/dashboard/.test(page.url())) await page.goto("/dashboard");
  await expect(row(page, "/bob-only")).toBeVisible({ timeout: 15000 });
  await check();
});

async function sessionCookies(page: Page) {
  return (await page.context().cookies())
    .filter((cookie) => cookie.name.startsWith(sessionCookieName()))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function sessionOf(page: Page) {
  const value = (await sessionCookies(page)).map((cookie) => cookie.value).join("");
  return JSON.parse(
    Buffer.from(decodeURIComponent(value).replace(/^base64-/, ""), "base64url").toString()
  );
}

/** Loads the dashboard as if the server, which renews an expired session first, had not. */
async function loadUnrenewed(page: Page) {
  // Chrome no longer takes a page answered from here for a local one.
  await page.context().grantPermissions(["local-network-access"]);
  await page.route("**/dashboard", async (route) => {
    if (route.request().resourceType() !== "document") return route.continue();
    const headers = { ...route.request().headers(), "sec-fetch-dest": "empty" };
    await route.fulfill({ response: await route.fetch({ headers }) });
  });
}

/** Leaves the browser an expired session, for itself to find. */
async function expireSession(page: Page, user: TestUser) {
  await loadUnrenewed(page);
  const cookies = await sessionCookies(page);
  const session = await sessionOf(page);
  expect(session.user.id).toBe(user.id);
  session.expires_at = Math.floor(Date.now() / 1000) - 60;
  const { name, domain, path } = cookies[0];
  await page.context().clearCookies();
  await page.context().addCookies([
    {
      name: name.replace(/\.\d+$/, "") + ".0",
      value: `base64-${Buffer.from(JSON.stringify(session)).toString("base64")}`,
      domain,
      path,
    },
  ]);
}

function watchRefreshes(page: Page) {
  const refreshes: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("grant_type=refresh_token")) refreshes.push(request.url());
  });
  return refreshes;
}

test("an expired session is renewed once, and what is read early uses the new one", async ({
  page,
}) => {
  const user = await newUser();
  await capture(await makeEndpoint(user, "expired"), "/kept");
  await visitOnce(page, user, "/kept");
  await expireSession(page, user);
  const refreshes = watchRefreshes(page);
  const reads = watchReads(page);
  const lists = watchLists(page);
  const refused: string[] = [];
  page.on("response", (response) => {
    if (response.status() === 401) refused.push(response.url());
  });
  await page.goto("/dashboard");
  await expect(row(page, "/kept")).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(1000);
  expect(refreshes).toHaveLength(1);
  expect(lists).toHaveLength(await listsPerVisit(page));
  expect(reads.filter((read) => read.full)).toHaveLength(1);
  expect(refused).toEqual([]);
});

test("two tabs that find the session expired together both stay signed in", async ({ page }) => {
  const user = await newUser();
  await capture(await makeEndpoint(user, "tabs"), "/both");
  await visitOnce(page, user, "/both");
  const second = await page.context().newPage();
  await expireSession(page, user);
  await loadUnrenewed(second);
  const refreshes = [watchRefreshes(page), watchRefreshes(second)];
  await Promise.all([page.goto("/dashboard"), second.goto("/dashboard")]);
  for (const tab of [page, second]) {
    await expect(row(tab, "/both")).toBeVisible({ timeout: 15000 });
  }
  for (const asked of refreshes) expect(asked.length).toBeLessThanOrEqual(1);
  // What the two left behind is a session that still works.
  await page.unroute("**/dashboard");
  await page.goto("/dashboard");
  await expect(row(page, "/both")).toBeVisible({ timeout: 15000 });
});

test("a session ended elsewhere shows nothing and goes to sign in, with the way back", async ({
  page,
}) => {
  const user = await newUser();
  await capture(await makeEndpoint(user, "ended"), "/gone");
  await visitOnce(page, user, "/gone");
  const { access_token } = await sessionOf(page);
  const { error } = await admin.auth.admin.signOut(access_token, "global");
  if (error) throw error;
  const check = await neverShows(page, "/gone");
  await page.goto("/dashboard");
  await expect(page).toHaveURL(/\/login\?redirect=%2Fdashboard/, { timeout: 15000 });
  await check();
});

test("a session that owes its second factor asks for the code before reading anything", async ({
  page,
}) => {
  const user = await newUser();
  await capture(await makeEndpoint(user, "factor"), "/secret");
  await visitOnce(page, user, "/secret");
  await enrollAuthenticator(user);
  await page.context().clearCookies();
  const reads = watchReads(page);
  const lists = watchLists(page);
  const check = await neverShows(page, "/secret");
  await signInTestUser(page, user, "/dashboard");
  await expect(page.getByRole("heading", { name: "Two-factor sign-in" })).toBeVisible({
    timeout: 15000,
  });
  expect(lists).toEqual([]);
  expect(reads).toEqual([]);
  await check();
});

test("a suspended account sees nothing of its captures", async ({ page }) => {
  const user = await newUser();
  await capture(await makeEndpoint(user, "suspended"), "/hidden");
  await visitOnce(page, user, "/hidden");
  const { error } = await admin
    .from("users")
    .update({ suspended_at: new Date().toISOString() })
    .eq("id", user.id);
  if (error) throw error;
  const check = await neverShows(page, "/hidden");
  const refused = page.waitForResponse(
    (response) => response.url().endsWith("/api/endpoints") && !response.ok()
  );
  await page.goto("/dashboard");
  await refused;
  await expect(page.getByText("Could not load your endpoints")).toBeVisible({
    timeout: 15000,
  });
  await check();
});

test("early reads that fail on the way leave no trace: the page reads for itself", async ({
  page,
}) => {
  const user = await newUser();
  const slug = await makeEndpoint(user, "failing");
  await capture(slug, "/shown");
  await visitOnce(page, user, "/shown");
  for (const pattern of [/\/api\/endpoints$/, new RegExp(`/api/endpoints/${slug}/requests`)]) {
    let failed = false;
    await page.route(pattern, (route) => {
      if (failed) return route.continue();
      failed = true;
      return route.abort("connectionreset");
    });
  }
  const check = await neverShows(page, "Could not load");
  await page.goto("/dashboard");
  await expect(row(page, "/shown")).toBeVisible({ timeout: 15000 });
  await check();
});

test("a server that answers nobody is not asked again until the person tries", async ({ page }) => {
  const user = await newUser();
  const slug = await makeEndpoint(user, "down");
  await capture(slug, "/down");
  await visitOnce(page, user, "/down");
  let down = true;
  await page.route(/\/api\/endpoints(\/[^/]+\/requests)?(\?|$)/, (route) =>
    down ? route.fulfill({ status: 503, json: { error: "unavailable" } }) : route.continue()
  );
  const reads = watchReads(page);
  const lists = watchLists(page);
  await page.goto("/dashboard");
  await expect(page.getByText("Could not load your endpoints")).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(3000);
  const perVisit = await listsPerVisit(page);
  expect(lists).toHaveLength(perVisit);
  // The early read, and one more when it had failed before the page looked for it.
  expect(reads.length).toBeLessThanOrEqual(2);
  down = false;
  await page.getByRole("button", { name: /try again/i }).click();
  await expect(row(page, "/down")).toBeVisible({ timeout: 15000 });
});

for (const [seconds, times] of [
  [2.5, 1],
  [7, 2],
] as const) {
  test(`a server that takes ${seconds} s over the requests is asked for them ${times} times at most`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const user = await newUser();
    const slug = await makeEndpoint(user, "slow");
    await capture(slug, "/slow");
    await visitOnce(page, user, "/slow");
    await page.route(new RegExp(`/api/endpoints/${slug}/requests\\?limit=\\d+$`), async (route) => {
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      await route.continue().catch(() => {});
    });
    const reads = watchReads(page);
    await page.goto("/dashboard");
    await expect(row(page, "/slow")).toBeVisible({ timeout: 30000 });
    await page.waitForTimeout(1500);
    // Fewer when the page itself took so long that the early read had answered.
    expect(reads.filter((read) => read.full).length).toBeLessThanOrEqual(times);
  });
}

test("early reads that never answer hold the page up for two seconds at most", async ({ page }) => {
  const user = await newUser();
  const slug = await makeEndpoint(user, "hung");
  await capture(slug, "/late");
  await visitOnce(page, user, "/late");
  const hung = new Set<string>();
  for (const pattern of [/\/api\/endpoints$/, new RegExp(`/api/endpoints/${slug}/requests`)]) {
    await page.route(pattern, (route) => {
      if (hung.has(pattern.source)) return route.continue();
      hung.add(pattern.source);
    });
  }
  const lists = watchLists(page);
  await page.goto("/dashboard");
  await expect(row(page, "/late")).toBeVisible({ timeout: 15000 });
  expect(hung.size).toBe(2);
  expect(lists).toHaveLength(1 + (await listsPerVisit(page)));
});

test("with site data blocked the page reads what it always did", async ({ page }) => {
  const user = await newUser();
  const slug = await makeEndpoint(user, "blocked");
  await capture(slug, "/blocked");
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("denied", "SecurityError");
      },
    });
  });
  const reads = watchReads(page);
  const lists = watchLists(page);
  await visitOnce(page, user, "/blocked");
  await page.waitForTimeout(2000);
  expect(reads).toEqual([{ slug, full: true }]);
  expect(lists).toHaveLength(await listsPerVisit(page));
});

test("no other page asks for anything of the dashboard's", async ({ page }) => {
  const user = await newUser();
  await capture(await makeEndpoint(user, "elsewhere"), "/elsewhere");
  await visitOnce(page, user, "/elsewhere");
  const reads = watchReads(page);
  const lists = watchLists(page);
  for (const path of ["/docs", "/account"]) {
    await page.goto(path);
    await page.waitForTimeout(1500);
  }
  expect(reads).toEqual([]);
  expect(lists).toEqual([]);
});

test("a capture during the early read shows where live signals are blocked too", async ({
  page,
}) => {
  const user = await newUser();
  const slug = await makeEndpoint(user, "unjoined");
  await capture(slug, "/before");
  await visitOnce(page, user, "/before");
  await page.routeWebSocket(/\/realtime\//, (socket) => void socket.close());
  const release = await holdEndpoints(page);
  const reads = watchReads(page);
  const answered = page.waitForResponse((response) => response.url().includes(`/${slug}/requests`));
  await page.goto("/dashboard");
  await (await answered).finished();
  await capture(slug, "/between");
  release();
  await expect(row(page, "/between")).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(3500);
  expect(reads.map((read) => read.full)).toEqual([true, false]);
});

const remembered = (page: Page) => page.evaluate(() => localStorage.getItem("dashboard_endpoint"));

test("signing out, here or in another tab, forgets the endpoint", async ({ page }) => {
  const user = await newUser();
  const slug = await makeEndpoint(user, "forgotten");
  await capture(slug, "/remembered");
  await visitOnce(page, user, "/remembered");
  expect(await remembered(page)).toBe(slug);
  const tab = await otherTab(page);
  await signOutIn(tab);
  await expect(page).toHaveURL(/\/login/, { timeout: 15000 });
  expect(await remembered(page)).toBeNull();
});

test("a session that ended while nobody looked is forgotten on the next page", async ({ page }) => {
  const user = await newUser();
  const slug = await makeEndpoint(user, "away");
  await capture(slug, "/away");
  await visitOnce(page, user, "/away");
  await page.context().clearCookies();
  await page.goto("/login");
  await expect.poll(() => remembered(page)).toBeNull();
});

test("an address that names no endpoint is never made into one of ours", async ({ page }) => {
  const user = await newUser();
  const slug = await makeEndpoint(user, "dots");
  await capture(slug, "/dots");
  const asked: string[] = [];
  page.on("request", (request) => asked.push(new URL(request.url()).pathname));
  await signInTestUser(page, user, "/dashboard?endpoint=..");
  await expect(row(page, "/dots")).toBeVisible({ timeout: 15000 });
  expect(asked).not.toContain("/api/requests");
});
