import { chromium, test, expect, type Page } from "@playwright/test";
import {
  createTestUser,
  deleteTestUser,
  signInTestUser,
  admin,
  type TestUser,
} from "./helpers/auth";

/**
 * A large body opens without freezing the page: only the pane on screen is
 * mounted, and a text too long to colour is shown in full without colours.
 */

let testUser: TestUser;

test.beforeAll(async () => {
  testUser = await createTestUser();
});

test.afterAll(async () => {
  if (testUser) await deleteTestUser(testUser.id);
});

const NOTE = "Full body shown without syntax color to keep the page fast.";

const xml = (items: number) =>
  `<order>${Array.from({ length: items }, (_, i) => `<item id="${i}"><sku>SKU-${i}</sku></item>`).join("")}<end>last-line</end></order>`;

/** An endpoint of the test user's with one capture; returns its slug. */
async function capture(path: string, contentType: string, body: string) {
  const slug = `e2e-body-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const { error } = await admin
    .from("endpoints")
    .insert({ slug, name: "Bodies E2E", user_id: testUser.id });
  if (error) throw error;
  const captured = await admin.rpc("capture_webhook", {
    p_slug: slug,
    p_method: "POST",
    p_path: path,
    p_headers: { "content-type": contentType },
    p_body: body,
    p_query_params: {},
    p_content_type: contentType,
    p_ip: "192.0.2.10",
    p_received_at: new Date().toISOString(),
  });
  if (captured.error) throw captured.error;
  return slug;
}

async function openWith(page: Page, path: string, contentType: string, body: string) {
  const slug = await capture(path, contentType, body);
  await signInTestUser(page, testUser, `/dashboard?endpoint=${slug}`);
  await expect(page.getByRole("tab", { name: "Body" }).filter({ visible: true })).toBeVisible({
    timeout: 15000,
  });
}

test("a short XML body has colours, a long one is shown whole without them", async ({ page }) => {
  await openWith(page, "/short", "application/xml", xml(20));
  const code = page.locator("code.language-markup");
  await expect(code).toContainText("last-line");
  await expect(code.locator(".token").first()).toBeVisible();
  await expect(page.getByText(NOTE)).toHaveCount(0);

  await openWith(page, "/long", "application/xml", xml(4000));
  await expect(page.getByText(NOTE)).toBeVisible();
  await expect(code).toContainText("SKU-3999");
  await expect(code).toContainText("last-line");
  await expect(code.locator(".token")).toHaveCount(0);
});

test("the formatted copy of a long JSON body is the whole body", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const items = Array.from({ length: 4000 }, (_, i) => ({ sku: `SKU-${i}`, qty: i }));
  await openWith(page, "/json", "application/json", JSON.stringify({ items }));
  // The tree has no colours to leave out, so it says nothing.
  await expect(page.getByText(NOTE)).toHaveCount(0);
  await page.getByRole("radio", { name: "Formatted" }).click();
  await expect(page.getByText(NOTE)).toBeVisible();

  await page.getByRole("button", { name: "Copy" }).last().click();
  await page.getByRole("menuitem", { name: "Formatted" }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(JSON.stringify({ items }, null, 2));
});

test("only the layout on screen is mounted, and one that was open stays", async ({ page }) => {
  await openWith(page, "/pane", "application/json", '{"ok":true}');
  const tabs = page.getByRole("tab", { name: "Body", includeHidden: true });
  const row = page.getByRole("option").filter({ hasText: "/pane" }).filter({ visible: true });
  // Opening a request used to render it in the hidden phone layout as well.
  await row.click();
  await expect(tabs).toHaveCount(1);

  // A narrow window mounts the phone's layout beside the one that was open.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(tabs).toHaveCount(2);
  await expect(tabs.filter({ visible: true })).toHaveCount(1);
});

test("the layout mounted is the one CSS shows, whatever the default font size", async ({
  baseURL,
}) => {
  // Between 768px and 48rem, where a query in px and Tailwind's `md` part.
  for (const { font, width } of [
    { font: 20, width: 900 },
    { font: 12, width: 700 },
  ]) {
    const browser = await chromium.launch({ args: [`--blink-settings=defaultFontSize=${font}`] });
    try {
      const page = await browser.newPage({ baseURL, viewport: { width, height: 900 } });
      const slug = await capture("/font", "application/json", '{"ok":true}');
      await signInTestUser(page, testUser, `/dashboard?endpoint=${slug}`);
      const row = page.getByRole("option").filter({ hasText: "/font" });
      await expect(row.filter({ visible: true })).toBeVisible({ timeout: 15000 });
    } finally {
      await browser.close();
    }
  }
});

test("the shortcuts reach the open request in a window that was narrow from the start", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 600, height: 844 });
  const slug = await capture("/keys", "application/json", '{"ok":true}');
  await signInTestUser(page, testUser, `/dashboard?endpoint=${slug}`);
  const row = page.getByRole("option").filter({ hasText: "/keys" }).filter({ visible: true });
  await row.click({ timeout: 15000 });
  await expect(page.getByRole("button", { name: "Back to list" })).toBeVisible();

  await page.keyboard.press("c");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("/keys");
  await page.keyboard.press("r");
  await expect(page.getByRole("dialog")).toBeVisible();
});
