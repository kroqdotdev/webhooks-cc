import { request as httpRequest, createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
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
  // Together the tests capture more than a Free account may.
  const { error } = await admin
    .from("users")
    .update({
      plan: "pro",
      request_limit: 10_000,
      period_end: new Date(Date.now() + 86_400_000).toISOString(),
    })
    .eq("id", testUser.id);
  if (error) throw error;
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
  // The whole page, read early for the endpoint in the address, and once
  // more for what came between that and the live connection.
  await expect.poll(() => reads.length).toBe(2);
  const before = reads.length;
  const whole = reads.filter((read) => !read.partial).length;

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
  expect(reads.filter((read) => !read.partial).length).toBe(whole);
});

test("arrivals leave no gap between the newest page and the older ones loaded", async ({
  page,
}) => {
  const slug = await makeEndpoint();
  for (let i = 1; i <= 55; i++) await capture(slug, `/n-${i}.`);
  const joined = whenJoined(page);
  await signInTestUser(page, testUser, `/dashboard?endpoint=${slug}`);
  await expect(row(page, "/n-55.")).toBeVisible({ timeout: 15000 });
  await joined;
  const rows = page.getByRole("option").filter({ visible: true });
  await expect(rows).toHaveCount(50);
  await page.getByRole("button", { name: "Load More" }).filter({ visible: true }).click();
  await expect(rows).toHaveCount(55);

  // Each one pushes a request off the newest page.
  for (let i = 56; i <= 58; i++) await capture(slug, `/n-${i}.`);
  await expect(row(page, "/n-58.")).toBeVisible({ timeout: 10000 });
  await expect(rows).toHaveCount(58);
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

/**
 * The site behind a server that can leave a read unanswered. Not page.route,
 * which turns the browser's cache off: with it on, Chrome holds back a second
 * GET of the same address for as long as the first hangs, up to 20 seconds.
 */
async function siteThatHangs(target: string, hangs: (path: string) => boolean) {
  const { hostname, port, host } = new URL(target);
  const server = createServer((req, res) => {
    if (hangs(req.url!)) return;
    const upstream = httpRequest(
      { hostname, port, path: req.url, method: req.method, headers: { ...req.headers, host } },
      (answer) => {
        res.writeHead(answer.statusCode!, answer.headers);
        answer.pipe(res);
      }
    );
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  // A dev server's own websocket.
  server.on("upgrade", (req, socket, head) => {
    const upstream = connect(Number(port), hostname, () => {
      const lines = Object.entries({ ...req.headers, host }).map(([k, v]) => `${k}: ${v}`);
      upstream.write(`GET ${req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://localhost:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

test("a hung read does not keep new requests off the list", async ({ page, baseURL }) => {
  const slug = await makeEndpoint();
  await capture(slug, "/held");
  let hung = 0;
  let hanging = false;
  const site = await siteThatHangs(baseURL!, (path) => {
    if (!hanging || !path.startsWith(`/api/endpoints/${slug}/requests?`)) return false;
    // Never answered, as on a connection that died without a word.
    hanging = false;
    hung++;
    return true;
  });
  try {
    const joined = whenJoined(page);
    await signInTestUser(page, testUser, `/dashboard?endpoint=${slug}`, site.origin);
    await expect(row(page, "/held")).toBeVisible({ timeout: 15000 });
    await joined;

    hanging = true;
    await capture(slug, "/hung");
    await expect.poll(() => hung, { timeout: 10000 }).toBe(1);
    await capture(slug, "/after-hang");
    // Up to four times the slowest of the reads before it, and never 15 seconds.
    await expect(row(page, "/after-hang")).toBeVisible({ timeout: 12000 });
    await expect(row(page, "/hung")).toBeVisible();
    expect(hung).toBe(1);
  } finally {
    site.close();
  }
});

test("an email read by its layouts long after it arrived shows what they found", async ({
  page,
}) => {
  const slug = await makeEndpoint();
  const subject = "Order 1001 confirmed";
  const { error } = await admin.rpc("capture_webhook", {
    p_slug: slug,
    p_method: "EMAIL",
    p_path: `${slug}@mailhooks.cc`,
    p_headers: { subject, from: "Acme <orders@acme.example>" },
    p_body: `Subject: ${subject}\r\n\r\nThanks.`,
    p_query_params: {},
    p_content_type: "message/rfc822",
    p_ip: "192.0.2.10",
    p_received_at: new Date().toISOString(),
    p_body_raw: null,
    p_kind: "email",
    p_email: { subject, from: [{ name: "Acme", address: "orders@acme.example" }], text: "Thanks." },
    p_dedupe_key: null,
    p_retry: false,
    p_size: null,
  });
  if (error) throw error;
  // The job is made here and already claimed, so that no parse worker takes it.
  const { data: endpoint } = await admin.from("endpoints").select("id").eq("slug", slug).single();
  const { data: email } = await admin
    .from("requests")
    .select("id")
    .eq("endpoint_id", endpoint!.id)
    .single();
  const claim = crypto.randomUUID();
  const { error: jobError } = await admin.from("request_parses").insert({
    request_id: email!.id,
    endpoint_id: endpoint!.id,
    attempts: 1,
    claim,
    locked_until: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  });
  if (jobError) throw jobError;
  const { error: layoutError } = await admin
    .from("endpoints")
    .update({ layouts: [{ id: "l1", name: "Acme orders", fields: [] }] })
    .eq("id", endpoint!.id);
  if (layoutError) throw layoutError;

  const reads = watchReads(page, slug);
  await signInTestUser(page, testUser, `/dashboard?endpoint=${slug}`);
  const shown = page
    .getByRole("option", { name: new RegExp(subject) })
    .filter({ visible: true })
    .first();
  await expect(shown).toBeVisible({ timeout: 15000 });
  // Reads that find it still pending leave it as it is.
  await expect.poll(() => reads.filter((read) => read.partial).length, { timeout: 20000 }).toBe(2);
  await expect(shown).not.toContainText("Acme orders");

  const { error: parseError } = await admin.rpc("complete_request_parse", {
    p_request_id: email!.id,
    p_claim: claim,
    p_status: "done",
    p_result: {
      status: "matched",
      layout: { id: "l1", name: "Acme orders" },
      fields: {},
      lineItems: [],
      lineItemColumns: [],
      attachments: [],
      pages: 0,
    },
    p_pages: 0,
  });
  if (parseError) throw parseError;
  await expect(shown).toContainText("Acme orders", { timeout: 15000 });
  expect(reads.filter((read) => read.partial).every((read) => read.full === 0)).toBe(true);
});
