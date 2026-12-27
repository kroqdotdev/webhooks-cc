import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { hashApiKey } from "@/lib/supabase/api-keys";
import { createTeam } from "@/lib/supabase/teams-crud";
import { admin, createTestUser, deleteTestUsers, type TestUser } from "./helpers/auth";
import { createStaffUser, signInStaff, type StaffUser } from "./helpers/staff-session";

/*
 * Account administration in the operations center: a staff member past
 * two-factor sign-in revokes a key, gives request blocks and a plan, and
 * gives a team a plan from its page. Every action is confirmed in a dialog
 * that names what changes.
 */

let staff: StaffUser;
let owner: TestUser;
let teamId: string;

test.beforeAll(async () => {
  staff = await createStaffUser();
  owner = await createTestUser();
  for (const name of ["Deploy script", "Laptop CLI"]) {
    const key = `whcc_${randomBytes(24).toString("hex")}`;
    await admin
      .from("api_keys")
      .insert({ user_id: owner.id, name, key_hash: hashApiKey(key), key_prefix: key.slice(0, 12) });
  }
  const { error: endpointError } = await admin
    .from("endpoints")
    .insert({ slug: `e2e-ops-${Date.now()}`, user_id: owner.id });
  if (endpointError) throw endpointError;
  const created = await createTeam(owner.id, `Acme e2e ${Date.now()}`);
  if ("error" in created) throw new Error(created.error);
  teamId = created.id;
});

test.afterAll(async () => {
  await deleteTestUsers(owner, staff);
});

test.describe.configure({ mode: "serial" });

test("scrolls the endpoints table on a phone, not the page", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInStaff(page, staff, `/ops/accounts/${owner.id}`);
  await expect(page.getByRole("columnheader", { name: "Failed deliveries" })).toBeAttached();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("revokes one API key after a confirmation that names it", async ({ page }) => {
  await signInStaff(page, staff, `/ops/accounts/${owner.id}`);
  await page.getByRole("tab", { name: "Access" }).click();
  await expect(page.getByText("Deploy script")).toBeVisible();

  const row = page.getByRole("listitem").filter({ hasText: "Deploy script" });
  await row.getByRole("button", { name: "Revoke" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByText("Revoke the key Deploy script?")).toBeVisible();
  await expect(dialog.getByText("The account is not suspended")).toBeVisible();
  // The notice is offered and on by default; turn it off here.
  const notify = dialog.getByRole("switch", { name: "Email the owner a short notice" });
  await expect(notify).toBeChecked();
  await notify.click();
  await dialog.getByRole("button", { name: "Revoke the key" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Revoked 1 API key.")).toBeVisible();
  await expect(page.getByText("Deploy script")).toBeHidden();
  await expect(page.getByText("Laptop CLI")).toBeVisible();
});

test("gives request blocks and a complimentary plan from the billing tab", async ({ page }) => {
  await signInStaff(page, staff, `/ops/accounts/${owner.id}`);
  await page.getByRole("tab", { name: "Billing" }).click();
  const panel = page.getByRole("region", { name: "Comp grants" });
  await expect(panel.getByText("No complimentary plan.")).toBeVisible();

  await panel.getByRole("button", { name: "Give something" }).click();
  await panel.getByLabel("Blocks").fill("2");
  await expect(panel.getByText("50,000 requests, 25,000 a block")).toBeVisible();
  const review = panel.getByRole("button", { name: "Review the grant" });
  await expect(review).toBeDisabled();
  await panel.getByLabel("Why").fill("Captures were refused during the outage.");
  await review.click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByText(`Give ${owner.email} 50,000 requests?`)).toBeVisible();
  await dialog.getByRole("button", { name: "Give it" }).click();
  await expect(dialog).toBeHidden();
  await expect(panel.getByText("Gave 50,000 requests.")).toBeVisible();
  await expect(panel.getByText("50,000 requests (2 blocks)")).toBeVisible();

  await panel.getByRole("button", { name: "Give something" }).click();
  await panel.getByRole("radio", { name: "A plan" }).click();
  await panel.getByRole("radio", { name: "Business" }).click();
  await panel.getByRole("button", { name: "3 months" }).click();
  await panel.getByLabel("Why").fill("Design partner for layouts.");
  await panel.getByRole("button", { name: "Review the grant" }).click();
  await expect(dialog.getByText(/fresh 30-day request period/)).toBeVisible();
  await expect(dialog.getByText(/the account goes back to Free/)).toBeVisible();
  await dialog.getByRole("button", { name: "Give it" }).click();
  await expect(dialog).toBeHidden();
  await expect(panel.getByText(/Complimentary Business until/)).toBeVisible();

  const { data } = await admin.from("users").select("plan, comp_plan").eq("id", owner.id).single();
  expect(data).toMatchObject({ plan: "business", comp_plan: "business" });

  // Ended early, with a confirmation.
  await panel.getByRole("button", { name: "End now" }).click();
  await expect(dialog.getByText("End the complimentary Business now?")).toBeVisible();
  await dialog.getByRole("button", { name: "End it now" }).click();
  await expect(panel.getByText("The complimentary Business ended.")).toBeVisible();
  await expect(panel.getByText(/Revoked .* by /)).toBeVisible();
});

test("finds a team, opens it and gives it a plan with seats", async ({ page }) => {
  await signInStaff(page, staff, "/ops");
  await page.getByRole("link", { name: "Teams" }).click();
  await page.getByLabel("Search teams").fill("Acme e2e");
  await page
    .getByRole("link", { name: /Acme e2e/ })
    .first()
    .click();
  await expect(page).toHaveURL(new RegExp(`/ops/teams/${teamId}`));
  await expect(page.getByRole("heading", { name: /Acme e2e/ })).toBeVisible();
  await expect(page.getByRole("link", { name: owner.email }).first()).toBeVisible();

  await page.getByRole("button", { name: "Give something" }).click();
  await page.getByRole("radio", { name: "A plan" }).click();
  await page.getByRole("radio", { name: "Team Business" }).click();
  await page.getByLabel("Seats").fill("4");
  await page.getByLabel("Why").fill("Pilot for the platform team.");
  await page.getByRole("button", { name: "Review the grant" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByText(/Team Business with 4 seats/)).toBeVisible();
  await dialog.getByRole("button", { name: "Give it" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(/Complimentary Team Business with 4 seats until/)).toBeVisible();
  const { data } = await admin
    .from("teams")
    .select("subscription_status, business, seats")
    .eq("id", teamId)
    .single();
  expect(data).toMatchObject({ subscription_status: "active", business: true, seats: 4 });
});
