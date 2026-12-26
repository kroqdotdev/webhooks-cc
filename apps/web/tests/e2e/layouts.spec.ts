import { test, expect, type Page } from "@playwright/test";
import {
  createTestUser,
  deleteTestUser,
  signInTestUser,
  admin,
  type TestUser,
} from "./helpers/auth";
import { captureEmail, createEndpoint, daysFromNow, makePro } from "./helpers/seed";
import { openEndpoint, openSettings, shown } from "./helpers/dashboard";

/**
 * Layouts end to end: one built in Settings and tried on a captured email
 * as it is typed (its match, a field and line items from the text), saved,
 * and a new email parsed by the dev server's parse worker and shown on the
 * Parsed tab.
 */

test.describe.configure({ mode: "serial" });

let testUser: TestUser;
let endpointSlug: string;
let endpointId: string;

test.beforeAll(async () => {
  testUser = await createTestUser();
  await makePro(testUser.id, { period_start: daysFromNow(-1) });
  ({ id: endpointId, slug: endpointSlug } = await createEndpoint(
    testUser.id,
    "e2e-layouts",
    "Layouts E2E"
  ));
});

test.afterAll(async () => {
  if (testUser) await deleteTestUser(testUser.id);
});

function captureOrder(order: number) {
  const text = `Thanks for your order.\nItems:\nA-1 x2\nB-22 x10\nThanks, Acme\n`;
  return captureEmail(endpointSlug, `Order ${order} confirmed`, text);
}

async function openLayouts(page: Page) {
  await openEndpoint(page, testUser, endpointSlug, "Layouts E2E");
  return openSettings(page, "Layouts");
}

test("a layout is tried on a captured email as it is built, then saved", async ({ page }) => {
  await captureOrder(1001);
  const layouts = await openLayouts(page);

  await layouts.getByRole("button", { name: "Add layout" }).click();
  await page.getByRole("menuitem", { name: "Blank layout" }).click();
  await layouts.getByLabel("Layout 1: name").fill("Acme orders");
  await layouts.getByRole("button", { name: "Add field" }).click();
  await layouts.getByLabel("Field 1: name").fill("order");
  await layouts.getByLabel("Field 1: pattern").fill("Order (\\d+)");
  await layouts
    .getByRole("radiogroup", { name: "Layout 1: line items" })
    .getByRole("radio", { name: "From the text" })
    .click();
  await layouts
    .getByLabel("Layout 1: line item pattern")
    .fill("(?P<sku>[A-Z]-\\d+) x(?P<qty>\\d+)");
  await layouts.getByLabel("Start after (optional)").fill("Items:");

  // The preview runs the draft on the newest email.
  await expect(layouts.getByText("matches the email below")).toBeVisible({ timeout: 10000 });
  // The rows show beside the pattern that found them.
  const rows = layouts.getByRole("table", { name: "Layout 1: rows found" });
  await expect(rows.getByRole("cell", { name: "B-22" })).toBeVisible();
  await expect(rows.getByRole("cell", { name: "10" })).toBeVisible();
  const header = rows.getByRole("columnheader");
  await expect(header).toHaveText(["sku", "qty"]);

  await layouts.getByRole("button", { name: "Save changes" }).click();
  await expect
    .poll(async () => {
      const { data } = await admin
        .from("endpoints")
        .select("layouts")
        .eq("id", endpointId)
        .single();
      const saved = (data?.layouts ?? []) as { name: string; lineItems?: { from: string } }[];
      return saved.map((layout) => [layout.name, layout.lineItems?.from]);
    })
    .toEqual([["Acme orders", "text"]]);
});

test("a new email is parsed and opens on the Parsed tab", async ({ page }) => {
  await captureOrder(1002);
  // The dev server's parse worker picks the job up within a second or two.
  await expect
    .poll(
      async () => {
        const { data } = await admin
          .from("request_parses")
          .select("status")
          .eq("endpoint_id", endpointId)
          .eq("status", "done");
        return data?.length ?? 0;
      },
      { timeout: 30000 }
    )
    .toBeGreaterThan(0);

  await signInTestUser(page, testUser, `/dashboard?endpoint=${endpointSlug}`);
  await shown(page.getByRole("option", { name: /Order 1002 confirmed/ }))
    .first()
    .click();
  await expect(shown(page.getByRole("tab", { name: "Parsed", exact: true }))).toBeVisible({
    timeout: 15000,
  });
  await expect(shown(page.getByText("Acme orders", { exact: true }))).toBeVisible();
  await expect(shown(page.getByRole("cell", { name: "A-1" }))).toBeVisible();
});

test("typing in the Add layout menu filters the senders", async ({ page }) => {
  const layouts = await openLayouts(page);
  await layouts.getByRole("button", { name: /Add layout/ }).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  const filter = menu.getByLabel("Filter senders");

  // From an item, a letter goes to the filter, not to the menu's jump-to-item.
  await menu.getByRole("menuitem", { name: /Blank layout/ }).focus();
  await page.keyboard.type("sho");
  await expect(filter).toBeFocused();
  await expect(filter).toHaveValue("sho");
  await expect(menu.getByRole("menuitem", { name: /Shopify/ }).first()).toBeVisible();

  // Typing on in the filter keeps going there.
  await page.keyboard.type("pify");
  await expect(filter).toHaveValue("shopify");
  await expect(filter).toBeFocused();
});
