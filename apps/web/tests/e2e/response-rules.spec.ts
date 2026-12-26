import { test, expect, type Locator, type Page } from "@playwright/test";
import { createTestUser, deleteTestUser, type TestUser } from "./helpers/auth";
import { createEndpoint, makePro } from "./helpers/seed";
import { openEndpoint, openSettings } from "./helpers/dashboard";

// Tests must run serially: they share an endpoint with rules
test.describe.configure({ mode: "serial" });

let testUser: TestUser;
let endpointSlug: string;
const WEBHOOK_URL = process.env.WHK_WEBHOOK_URL ?? "http://localhost:3001";

test.beforeAll(async () => {
  testUser = await createTestUser();
  await makePro(testUser.id);
  ({ slug: endpointSlug } = await createEndpoint(testUser.id, "e2e-rules", "Rules E2E Test"));
});

test.afterAll(async () => {
  if (testUser) await deleteTestUser(testUser.id);
});

/** Picks an option in one of the condition rows' pickers (a listbox, not a native select). */
async function pick(page: Page, picker: Locator, option: string) {
  await picker.click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

async function openResponses(page: Page) {
  await openEndpoint(page, testUser, endpointSlug, "Rules E2E Test");
  return openSettings(page, "Responses");
}

test("settings tab shows the responses in the order they are checked", async ({ page }) => {
  const section = await openResponses(page);
  const list = section.getByRole("list", { name: "Responses in the order they are checked" });
  await expect(list).toBeVisible();
  // Without rules, the default answers every request.
  await expect(list.getByRole("button", { name: /^Always/ })).toBeVisible();
  await expect(section.getByRole("button", { name: "Add rule" })).toBeVisible();
});

test("can add a rule with a condition", async ({ page }) => {
  const section = await openResponses(page);
  await section.getByRole("button", { name: "Add rule" }).click();

  await expect(section.getByRole("button", { name: /^Rule 1 When method is POST/ })).toBeVisible();
  await expect(section.getByRole("button", { name: /^Otherwise/ })).toBeVisible();
  await expect(section.getByLabel("Condition 1: what to check")).toHaveText("Method");
});

test("can change condition field and operator", async ({ page }) => {
  const section = await openResponses(page);
  await section.getByRole("button", { name: "Add rule" }).click();

  await pick(page, section.getByLabel("Condition 1: what to check"), "Header");
  const op = section.getByLabel("Condition 1: how to compare");
  await expect(op).toHaveText("is present");
  await expect(section.getByLabel("Condition 1: Header name")).toBeVisible();

  await pick(page, op, "matches regex");
  await expect(section.getByLabel("Condition 1: value")).toBeVisible();
  await expect(section.getByText(/RE2 syntax/)).toBeVisible();
});

test("can add, combine and remove conditions", async ({ page }) => {
  const section = await openResponses(page);
  await section.getByRole("button", { name: "Add rule" }).click();
  await section.getByRole("button", { name: "Add condition" }).click();

  await expect(section.getByLabel(/^Condition \d: what to check$/)).toHaveCount(2);
  const logic = section.getByLabel("How the conditions combine");
  await expect(logic).toHaveText("all");
  await pick(page, logic, "any");
  await expect(logic).toHaveText("any");

  await section.getByRole("button", { name: "Remove condition 1" }).click();
  await expect(section.getByLabel(/^Condition \d: what to check$/)).toHaveCount(1);
});

test("can switch off, reorder and delete rules", async ({ page }) => {
  const section = await openResponses(page);

  await section.getByRole("button", { name: "Add rule" }).click();
  await section.getByPlaceholder("Optional, for example Payment failed").first().fill("First");
  await section.getByRole("button", { name: "Add rule" }).click();
  await section.getByPlaceholder("Optional, for example Payment failed").last().fill("Second");

  await section.getByRole("switch", { name: "Rule 1 on" }).click();
  await expect(section.getByRole("button", { name: /^Rule 1 First \(off\)/ })).toBeVisible();

  await section.getByRole("button", { name: "Check later" }).first().click();
  await expect(section.getByRole("button", { name: /^Rule 1 Second/ })).toBeVisible();
  await expect(section.getByRole("button", { name: /^Rule 2 First/ })).toBeVisible();

  await section.getByRole("button", { name: "Delete rule" }).first().click();
  await expect(section.getByRole("button", { name: /^Rule 1 First/ })).toBeVisible();
  await expect(section.getByRole("button", { name: /^Rule 2/ })).toHaveCount(0);
});

test("save shows only once the responses change", async ({ page }) => {
  const section = await openResponses(page);
  const save = section.getByRole("button", { name: "Save changes" });
  await expect(save).toHaveCount(0);

  await section.getByRole("button", { name: "Add rule" }).click();
  await expect(save).toBeEnabled();
  await expect(section.getByText("Rules changed.")).toBeVisible();

  await section.getByRole("button", { name: "Cancel" }).click();
  await expect(save).toHaveCount(0);
  await expect(section.getByRole("button", { name: /^Rule 1/ })).toHaveCount(0);
});

test("can save a rule with placeholders, and the preview shows it answering", async ({ page }) => {
  const section = await openResponses(page);

  await section.getByRole("button", { name: "Add rule" }).click();
  await section.getByPlaceholder("Optional, for example Payment failed").fill("Persist Test");
  await pick(page, section.getByLabel("Condition 1: what to check"), "Body field");
  await section.getByLabel("Condition 1: Field path").fill("type");
  await section.getByLabel("Condition 1: value").fill("invoice.paid");
  await section
    .getByLabel("Body")
    .first()
    .fill('{"received": "{{ json.type }}", "path": "{{ path }}"}');

  await section.getByRole("button", { name: "Save changes" }).click();
  await expect(section.getByText("Saved.", { exact: true })).toBeVisible({ timeout: 10000 });

  await page.reload();
  const saved = await openSettings(page, "Responses");
  await expect(saved.getByRole("button", { name: /^Rule 1 Persist Test/ })).toBeVisible({
    timeout: 10000,
  });
});

test("saved rules and placeholders work in the receiver", async ({ request }) => {
  // The previous test saved: body field type is invoice.paid -> {"received": "{{ json.type }}", ...}
  const matchResponse = await request.post(`${WEBHOOK_URL}/w/${endpointSlug}/billing`, {
    headers: { "Content-Type": "application/json" },
    data: { type: "invoice.paid" },
  });
  expect(matchResponse.status()).toBe(200);
  expect(await matchResponse.json()).toEqual({ received: "invoice.paid", path: "/billing" });

  // Not matching: the default (200 OK, no mock set)
  const noMatchResponse = await request.post(`${WEBHOOK_URL}/w/${endpointSlug}`, {
    headers: { "Content-Type": "application/json" },
    data: { type: "other.event" },
  });
  expect(noMatchResponse.status()).toBe(200);
  expect(await noMatchResponse.text()).toBe("OK");
});

// Depends on the saved "Persist Test" rule and the captured requests above.
test("the preview marks the rule that answers a captured request", async ({ page }) => {
  const section = await openResponses(page);
  const preview = section.getByLabel("Preview with");
  await expect(preview).toBeVisible();

  // The newest request is the non-matching one, so Otherwise answers.
  await expect(section.getByText("No rule matches, so Otherwise answers")).toBeVisible({
    timeout: 10000,
  });

  // Pick the matching request: Rule 1 answers, with its placeholders filled in.
  await preview.click();
  await page
    .getByRole("listbox")
    .getByRole("option")
    .filter({ hasText: "/billing" })
    .first()
    .click();
  await expect(section.getByText("Rule 1, Persist Test, answers")).toBeVisible({ timeout: 10000 });
  await expect(section.getByText('{"received": "invoice.paid", "path": "/billing"}')).toBeVisible();
});
