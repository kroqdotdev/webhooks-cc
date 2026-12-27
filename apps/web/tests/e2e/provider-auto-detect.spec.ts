import { expect, test } from "@playwright/test";
import { buildTemplateSendOptions } from "@webhooks-cc/sdk";
import { admin, createTestUser, deleteTestUser, type TestUser } from "./helpers/auth";
import { createEndpoint, makePro } from "./helpers/seed";
import { openEndpoint } from "./helpers/dashboard";

test.describe.configure({ mode: "serial" });

const TYPEFORM_SECRET = "typeform_e2e_secret";
const ENDPOINT_NAME = "Provider Detect E2E";
const REQUEST_PATH = "/typeform";

let testUser: TestUser;
let endpointId = "";
let endpointSlug = "";

test.beforeAll(async () => {
  testUser = await createTestUser();
  await makePro(testUser.id);
  ({ id: endpointId, slug: endpointSlug } = await createEndpoint(
    testUser.id,
    "e2e-detect",
    ENDPOINT_NAME
  ));

  const template = await buildTemplateSendOptions(`https://go.webhooks.cc/w/${endpointSlug}`, {
    provider: "typeform",
    template: "form_response",
    secret: TYPEFORM_SECRET,
  });
  const templateHeaders = template.headers ?? {};
  const templateBody = typeof template.body === "string" ? template.body : "";

  const { error: requestError } = await admin.from("requests").insert({
    endpoint_id: endpointId,
    user_id: testUser.id,
    method: template.method,
    path: REQUEST_PATH,
    headers: templateHeaders,
    body: templateBody,
    query_params: {},
    content_type: templateHeaders["content-type"] ?? "application/json",
    ip: "127.0.0.1",
    size: Buffer.byteLength(templateBody),
    received_at: new Date().toISOString(),
  });

  if (requestError) throw requestError;
});

test.afterAll(async () => {
  if (testUser) await deleteTestUser(testUser.id);
});

test("dashboard shows detected provider, event, and preselects manual verification", async ({
  page,
}) => {
  await openEndpoint(page, testUser, endpointSlug, ENDPOINT_NAME);

  const requestRow = page.getByRole("option").filter({ hasText: REQUEST_PATH }).first();
  await expect(requestRow).toBeVisible({ timeout: 15_000 });
  await expect(requestRow.getByLabel("Detected provider: Typeform")).toBeVisible();
  await expect(requestRow).toContainText("form_response");

  await requestRow.click();

  await expect(page.getByLabel("Detected provider: Typeform").first()).toBeVisible({
    timeout: 5_000,
  });
  await expect(page.getByText("form_response").first()).toBeVisible();

  await page.getByRole("tab", { name: /^signature$/i }).click();

  await expect(page.locator("div").filter({ hasText: "Detected: Typeform" }).first()).toBeVisible();
  await expect(page.locator("#sig-provider").first()).toHaveText("Typeform");
  await expect(page.locator("#sig-secret").first()).toHaveAttribute(
    "placeholder",
    "your webhook secret"
  );
});
