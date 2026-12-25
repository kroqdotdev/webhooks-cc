import { test, expect, type Page } from "@playwright/test";
import {
  createTestUser,
  deleteTestUser,
  signInTestUser,
  admin,
  type TestUser,
} from "./helpers/auth";

/**
 * The first page of requests is read beside the list of endpoints
 * (lib/dashboard-early-requests.ts), for the endpoint the page will probably
 * open. Whatever it guesses, the page must show what it always showed.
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
  await visitOnce(page, user, "/first");
  // Long enough for the live connection to be joined.
  await page.waitForTimeout(3000);
  expect(reads).toEqual([{ slug, full: true }]);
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

test("another account in the same browser neither asks for nor sees the first one's list", async ({
  page,
}) => {
  const ada = await newUser();
  const bob = await newUser();
  const hers = await makeEndpoint(ada, "ada");
  const his = await makeEndpoint(bob, "bob");
  await capture(hers, "/ada-only");
  await capture(his, "/bob-only");
  await visitOnce(page, ada, "/ada-only");

  const reads = watchReads(page);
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
  expect(new Set(reads.map((read) => read.slug))).toEqual(new Set([his]));
  // A link to the first account's endpoint opens the second one's own.
  await page.goto(`/dashboard?endpoint=${hers}`);
  await expect(row(page, "/bob-only")).toBeVisible({ timeout: 15000 });
  await expect(row(page, "/ada-only")).toHaveCount(0);
});
