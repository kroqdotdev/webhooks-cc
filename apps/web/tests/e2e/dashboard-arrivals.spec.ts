import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";
import {
  createTestUser,
  deleteTestUser,
  signInTestUser,
  admin,
  type TestUser,
} from "./helpers/auth";

/**
 * The live list reads only what it does not hold (lib/recent-requests.ts),
 * and still shows everything a full read would: what was deleted, what was
 * written after the insert, and what arrived while the connection was down.
 */

let testUser: TestUser;

test.beforeAll(async () => {
  testUser = await createTestUser();
});

test.afterAll(async () => {
  if (testUser) await deleteTestUser(testUser.id);
});

async function makeEndpoint(): Promise<string> {
  const { data, error } = await admin
    .from("endpoints")
    .insert({
      slug: `e2e-live-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: "Live E2E",
      user_id: testUser.id,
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
    p_body: JSON.stringify({ path }),
    p_query_params: {},
    p_content_type: "application/json",
    p_ip: "192.0.2.10",
    p_received_at: new Date().toISOString(),
  });
  if (error) throw error;
}

const row = (page: Page, path: string) =>
  page.getByRole("option").filter({ hasText: path }).filter({ visible: true });

/** Every answer of the list route: how many requests it named and carried in full. */
function watchReads(page: Page, slug: string) {
  const reads: { partial: boolean; named: number; full: number }[] = [];
  page.on("response", async (response) => {
    const url = new URL(response.url());
    if (url.pathname !== `/api/endpoints/${slug}/requests` || !response.ok()) return;
    const body = await response.json().catch(() => null);
    if (body === null) return;
    reads.push(
      Array.isArray(body)
        ? { partial: false, named: body.length, full: body.length }
        : { partial: true, named: body.recent.length, full: body.requests.length }
    );
  });
  return reads;
}

/** Waits until the live topic is joined, so a capture's signal is not sent too early. */
function whenJoined(page: Page): Promise<void> {
  return new Promise((resolve) => {
    page.on("websocket", (socket) => {
      socket.on("framereceived", ({ payload }) => {
        const text = String(payload);
        if (text.includes("endpoint:") && text.includes("phx_reply") && text.includes('"ok"')) {
          resolve();
        }
      });
    });
  });
}

test("an arrival is read alone, and brings along what was deleted or verified", async ({
  page,
}) => {
  const slug = await makeEndpoint();
  await capture(slug, "/first");
  await capture(slug, "/second");
  const reads = watchReads(page, slug);
  const joined = whenJoined(page);
  await signInTestUser(page, testUser, `/dashboard?endpoint=${slug}`);
  await expect(row(page, "/first")).toBeVisible({ timeout: 15000 });
  await joined;
  await expect.poll(() => reads.filter((read) => !read.partial).length).toBeGreaterThan(0);
  const before = reads.length;

  await capture(slug, "/third");
  await expect(row(page, "/third")).toBeVisible({ timeout: 10000 });
  await expect.poll(() => reads.length).toBeGreaterThan(before);
  expect(reads[before]).toEqual({ partial: true, named: 3, full: 1 });

  // No signal says a request was deleted: the next arrival's read does.
  const { data: rows } = await admin.from("requests").select("id, path").eq("user_id", testUser.id);
  const idOf = (path: string) => rows!.find((entry) => entry.path === path)!.id;
  await admin.from("requests").delete().eq("id", idOf("/second"));
  await capture(slug, "/fourth");
  await expect(row(page, "/fourth")).toBeVisible({ timeout: 10000 });
  await expect(row(page, "/second")).toHaveCount(0);
  await expect(row(page, "/first")).toBeVisible();

  // A signature result written after the insert reaches a request already held.
  await row(page, "/first").click();
  await admin
    .from("requests")
    .update({ signature_verified: true, signing_provider: "stripe" })
    .eq("id", idOf("/first"));
  await expect(
    page
      .getByRole("button", { name: /^Signature v/i })
      .filter({ visible: true })
      .first()
  ).toBeVisible({ timeout: 10000 });
  expect(reads.filter((read) => !read.partial).length).toBe(before);
});

test("requests that arrived while the connection was down show once it is back", async ({
  page,
}) => {
  const slug = await makeEndpoint();
  await capture(slug, "/before");
  const joined = whenJoined(page);

  // The live connection goes through here, so it can be cut and held down.
  let current: WebSocketRoute | null = null;
  let down = false;
  await page.routeWebSocket(/\/realtime\/v1\/websocket/, (socket) => {
    if (down) {
      void socket.close();
      return;
    }
    current = socket;
    socket.connectToServer();
  });
  await signInTestUser(page, testUser, `/dashboard?endpoint=${slug}`);
  await expect(row(page, "/before")).toBeVisible({ timeout: 15000 });
  await capture(slug, "/live");
  await expect(row(page, "/live")).toBeVisible({ timeout: 15000 });
  await Promise.race([joined, page.waitForTimeout(100)]);

  down = true;
  await current!.close();
  await capture(slug, "/missed");
  await page.waitForTimeout(1500);
  await expect(row(page, "/missed")).toHaveCount(0);

  // Nothing else arrives and the page is not focused again: the join is enough.
  down = false;
  await expect(row(page, "/missed")).toBeVisible({ timeout: 30000 });
});

test("a slow read is not overtaken by the arrivals after it", async ({ page }) => {
  const slug = await makeEndpoint();
  await capture(slug, "/slow-0");
  await signInTestUser(page, testUser, `/dashboard?endpoint=${slug}`);
  await expect(row(page, "/slow-0")).toBeVisible({ timeout: 15000 });

  // Slower than the second between two refreshes, as on a poor connection.
  await page.route(`**/api/endpoints/${slug}/requests?*`, async (route) => {
    const response = await route.fetch();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await route.fulfill({ response }).catch(() => {});
  });
  let arriving = true;
  const arrivals = (async () => {
    for (let i = 1; arriving && i < 40; i++) {
      await capture(slug, `/slow-${i}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  })();
  try {
    // While they still arrive, the list moves on.
    await expect(row(page, "/slow-1").first()).toBeVisible({ timeout: 9000 });
  } finally {
    arriving = false;
    await arrivals;
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

for (const [what, loadedFirst] of [
  ["a refresh that fails keeps the list", true],
  ["a first read that fails does not claim nothing arrived", false],
] as const) {
  test(`${what}, and the page tries again by itself`, async ({ page }) => {
    const slug = await makeEndpoint();
    await capture(slug, "/before-outage");
    let down = !loadedFirst;
    let refused = 0;
    await page.route(`**/api/endpoints/${slug}/requests?*`, async (route) => {
      if (!down) return route.continue();
      refused++;
      await route.fulfill({ status: 503, json: { error: "unavailable" } });
    });
    const joined = whenJoined(page);
    await signInTestUser(page, testUser, `/dashboard?endpoint=${slug}`);
    if (loadedFirst) {
      await expect(row(page, "/before-outage")).toBeVisible({ timeout: 15000 });
      await joined;
      down = true;
      await capture(slug, "/during-outage");
    }
    await expect.poll(() => refused, { timeout: 15000 }).toBeGreaterThan(0);
    // Long enough for the page to have drawn what it makes of the failure.
    await page.waitForTimeout(1000);
    await expect(page.getByText("Waiting for the first request")).toHaveCount(0);
    if (loadedFirst) await expect(row(page, "/before-outage")).toBeVisible();

    // Nothing else arrives and the page is not focused again.
    down = false;
    const newest = loadedFirst ? "/during-outage" : "/before-outage";
    await expect(row(page, newest)).toBeVisible({ timeout: 25000 });
  });
}
