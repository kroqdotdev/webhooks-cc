import { test, expect } from "@playwright/test";
import { createTestUser, deleteTestUser, admin, type TestUser } from "./helpers/auth";
import { captureEmail, captureRequest, createEndpoint, makePro } from "./helpers/seed";
import { openEndpoint, shown } from "./helpers/dashboard";

/**
 * An endpoint whose only destination is a Google Sheets one (a common
 * mailhooks.cc setup) keeps its Deliveries tabs, on an HTTP request and on
 * an email, although its old forward* fields read as not forwarding: they
 * stand for a destination that sends to a URL, which a Sheets destination
 * never is. The destination is switched off, so nothing tries Google.
 */

test.describe.configure({ mode: "serial" });

let owner: TestUser;
let endpointSlug: string;
let endpointId: string;

test.beforeAll(async () => {
  owner = await createTestUser();
  await makePro(owner.id);
  ({ id: endpointId, slug: endpointSlug } = await createEndpoint(
    owner.id,
    "e2e-sheets",
    "Sheets only E2E"
  ));
  const spreadsheetId = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
  const { error: destinationError } = await admin.from("endpoint_destinations").insert({
    endpoint_id: endpointId,
    position: 0,
    name: "Orders sheet",
    enabled: false,
    url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
    http: true,
    email: true,
    format: "sheets",
    config: {
      connectionId: "4b3a2f1e-0d9c-4b8a-9f7e-6d5c4b3a2f1e",
      spreadsheetId,
      sheet: "Sheet1",
      rows: "email",
      columns: [{ header: "Subject", value: "{{ subject }}" }],
    },
  });
  if (destinationError) throw destinationError;
});

test.afterAll(async () => {
  if (owner) await deleteTestUser(owner.id);
});

test("a Sheets-only endpoint keeps the Deliveries tab on requests and emails", async ({ page }) => {
  await captureRequest(endpointSlug, "/orders");
  await captureEmail(endpointSlug, "Order 1042", "Order 1042.");

  await openEndpoint(page, owner, endpointSlug, "Sheets only E2E");

  await page.getByRole("option", { name: /^POST \/orders/ }).click();
  await expect(shown(page.getByRole("tab", { name: /^deliveries$/i }))).toBeVisible({
    timeout: 15000,
  });

  await page.getByRole("option", { name: /^EMAIL Order 1042/ }).click();
  // The JSON pane speaks of the destinations, not of setting up forwarding.
  await expect(shown(page.getByText(/^Destinations set to signed JSON get this JSON/))).toBeVisible(
    { timeout: 15000 }
  );
  await expect(shown(page.getByText("Forwarding can POST this JSON"))).toHaveCount(0);
  const tab = shown(page.getByRole("tab", { name: /^Deliveries$/i }));
  await expect(tab).toBeVisible();
  await tab.click();
  await expect(shown(page.getByText(/^Loading/))).toHaveCount(0, { timeout: 15000 });
});
