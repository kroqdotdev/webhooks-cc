import { expect, test, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { admin, createTestUser, deleteTestUser, type TestUser } from "./helpers/auth";
import {
  createStaffUser,
  deleteStaffUser,
  signInStaff,
  type StaffUser,
} from "./helpers/staff-session";

/**
 * The operations center's billing exceptions, system health and staff audit
 * log (migration 00118), and the overview's needs-attention strip, as a staff
 * member with a real two-factor session sees them.
 */

test.describe.configure({ mode: "serial" });

let staff: StaffUser;
let customer: TestUser;
let other: TestUser;
const subscriptionId = `sub_e2e_${Date.now()}`;
const otherSubscriptionId = `sub_e2e_other_${Date.now()}`;

/** An exception's card (it has a heading; an unsaved note naming the account has none). */
function exceptionCard(page: Page, email: string) {
  return page
    .getByRole("listitem")
    .filter({ hasText: email })
    .filter({ has: page.getByRole("heading") });
}

/** What the plan handler records for a second live plan it left for a person. */
async function reportDuplicate(userId: string, subscription: string) {
  const { error } = await admin.from("audit_events").insert({
    actor_type: "polar",
    action: "billing.duplicate_plan_reported",
    outcome: "error",
    target_user_id: userId,
    target_id: subscription,
    metadata: { reason: "started_apart" },
  });
  if (error) throw new Error(`Seeding the audit event failed: ${error.message}`);
}

test.beforeAll(async () => {
  staff = await createStaffUser();
  customer = await createTestUser();
  await reportDuplicate(customer.id, subscriptionId);
});

test.afterAll(async () => {
  for (const id of [subscriptionId, otherSubscriptionId]) {
    await admin.from("ops_exceptions_handled").delete().like("item_key", `%${id}%`);
    await admin.from("billing_exceptions").delete().eq("target_id", id);
    await admin.from("audit_events").delete().eq("target_id", id);
  }
  // Each fixture on its own: one that setup never made, or whose cleanup
  // fails, must not keep the other.
  await Promise.allSettled([
    customer ? deleteTestUser(customer.id) : Promise.resolve(),
    other ? deleteTestUser(other.id) : Promise.resolve(),
    staff
      ? (async () => {
          await admin.from("audit_events").delete().eq("actor_user_id", staff.id);
          await deleteStaffUser(staff);
        })()
      : Promise.resolve(),
  ]);
});

test("the overview shows what needs attention", async ({ page }) => {
  await signInStaff(page, staff, "/ops");
  const strip = page.getByRole("region", { name: "Needs attention" });
  await expect(strip).toBeVisible();
  await expect(strip.getByRole("link", { name: /Billing exceptions/ })).toHaveAttribute(
    "href",
    "/ops/billing"
  );
  await expect(strip.getByRole("link", { name: /System health/ })).toBeVisible();
  await expect(page.getByRole("navigation").getByRole("link", { name: /Billing/ })).toBeVisible();
});

test("a billing exception is marked handled with a note, then reopened", async ({ page }) => {
  await signInStaff(page, staff, "/ops/billing");
  await expect(page.getByRole("heading", { name: "Billing exceptions" })).toBeVisible();
  const card = exceptionCard(page, customer.email);
  await expect(
    card.getByRole("heading", { name: "A second live plan subscription" })
  ).toBeVisible();
  await expect(card.getByText("To do:")).toBeVisible();
  await expect(card.getByRole("link", { name: customer.email })).toHaveAttribute(
    "href",
    `/ops/accounts/${customer.id}`
  );

  await card.getByRole("button", { name: "Mark handled" }).click();
  await card.getByLabel("What you did").fill("Revoked the later one in Polar.");
  await card.getByRole("button", { name: "Mark handled" }).click();
  await expect(page.getByText(/Marked handled: A second live plan subscription/)).toBeVisible();
  await expect(exceptionCard(page, customer.email)).toHaveCount(0);

  await page.getByRole("radio", { name: "Handled" }).click();
  const handled = exceptionCard(page, customer.email);
  await expect(handled.getByText("Revoked the later one in Polar.")).toBeVisible();
  await handled.getByRole("button", { name: "Reopen" }).click();
  await expect(page.getByText(/Reopened: A second live plan subscription/)).toBeVisible();

  await page.getByRole("radio", { name: /Open/ }).click();
  await expect(exceptionCard(page, customer.email)).toBeVisible();
});

test("a note written while the item happened again asks for it to be read first", async ({
  page,
}) => {
  await signInStaff(page, staff, "/ops/billing");
  const card = exceptionCard(page, customer.email);
  await card.getByRole("button", { name: "Mark handled" }).click();
  await card.getByLabel("What you did").fill("Revoked the later one in Polar.");
  // The plan handler reports the same subscription again while the note is written.
  await reportDuplicate(customer.id, subscriptionId);

  await card.getByRole("button", { name: "Mark handled" }).click();
  await expect(card.getByText(/This happened again while you wrote/)).toBeVisible();
  await expect(card.getByLabel("What you did")).toHaveValue("Revoked the later one in Polar.");
  await expect(card.getByRole("button", { name: "Mark handled" })).toBeDisabled();
  // Saving is disabled, so focus goes to the button that reads the repeat.
  await expect(card.getByRole("button", { name: "I have read it" })).toBeFocused();

  // Read with the keyboard: focus moves on to the save it held back.
  await page.keyboard.press("Enter");
  await expect(card.getByRole("button", { name: "Mark handled" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText(/Marked handled: A second live plan subscription/)).toBeVisible();
  await expect(exceptionCard(page, customer.email)).toHaveCount(0);
});

test("a handled item that happens again while its note is edited keeps the unsaved note", async ({
  page,
}) => {
  // The test above left it handled.
  await signInStaff(page, staff, "/ops/billing");
  await page.getByRole("radio", { name: "Handled" }).click();
  const card = exceptionCard(page, customer.email);
  await card.getByRole("button", { name: "Edit note" }).click();
  await card.getByLabel("What you did").fill("Revoked both in Polar.");
  await reportDuplicate(customer.id, subscriptionId);

  await card.getByRole("button", { name: "Save note" }).click();
  // Open again, so it leaves the handled list; the note it was given is kept.
  await expect(
    page.getByText(
      `A second live plan subscription (${customer.email}) happened again while you wrote, so it is open again. Your note was not saved:`
    )
  ).toBeVisible();
  await expect(page.getByText("Revoked both in Polar.", { exact: true })).toBeVisible();
  await expect(exceptionCard(page, customer.email)).toHaveCount(0);
  await page.getByRole("radio", { name: /Open/ }).click();
  await expect(exceptionCard(page, customer.email)).toBeVisible();
  // Kept across views until it is dismissed.
  await expect(page.getByText("Revoked both in Polar.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /^Dismiss the unsaved note/ }).click();
  await expect(page.getByText("Revoked both in Polar.", { exact: true })).toHaveCount(0);
});

test("an empty note that was waiting on a repeat takes focus once the repeat is read", async ({
  page,
}) => {
  // The test above left the first item open; a second account's item joins it.
  other = await createTestUser();
  await reportDuplicate(other.id, otherSubscriptionId);
  await signInStaff(page, staff, "/ops/billing");
  const card = exceptionCard(page, customer.email);
  const otherCard = exceptionCard(page, other.email);
  await card.getByRole("button", { name: "Mark handled" }).click();
  await expect(card.getByLabel("What you did")).toHaveValue("");
  await reportDuplicate(customer.id, subscriptionId);

  // Saving the other card reloads the list, which brings the repeat into the
  // first card while its note is still empty.
  await otherCard.getByRole("button", { name: "Mark handled" }).click();
  await otherCard.getByLabel("What you did").fill("Revoked the later one in Polar.");
  await otherCard.getByRole("button", { name: "Mark handled" }).click();
  await expect(card.getByText(/This happened again while you wrote/)).toBeVisible();
  await expect(card.getByRole("button", { name: "I have read it" })).toBeFocused();

  // Saving stays disabled without a note, so focus goes to the note.
  await page.keyboard.press("Enter");
  await expect(card.getByRole("button", { name: "Mark handled" })).toBeDisabled();
  await expect(card.getByLabel("What you did")).toBeFocused();
  await page.keyboard.type("Revoked the later one in Polar.");
  await card.getByRole("button", { name: "Mark handled" }).click();
  await expect(exceptionCard(page, customer.email)).toHaveCount(0);
});

test("notes refused for two items are each kept until dismissed", async ({ page }) => {
  // Both items are handled now.
  await signInStaff(page, staff, "/ops/billing");
  await page.getByRole("radio", { name: "Handled" }).click();
  const refuse = async (account: TestUser, subscription: string, note: string) => {
    const card = exceptionCard(page, account.email);
    await card.getByRole("button", { name: "Edit note" }).click();
    await card.getByLabel("What you did").fill(note);
    await reportDuplicate(account.id, subscription);
    await card.getByRole("button", { name: "Save note" }).click();
    await expect(page.getByText(note, { exact: true })).toBeVisible();
  };
  await refuse(customer, subscriptionId, "Revoked the first one in Polar.");
  await refuse(other, otherSubscriptionId, "Revoked the other one in Polar.");
  // The second refusal kept the first note.
  await expect(page.getByText("Revoked the first one in Polar.", { exact: true })).toBeVisible();

  await page
    .getByRole("button", {
      name: `Dismiss the unsaved note: A second live plan subscription (${customer.email})`,
    })
    .click();
  await expect(page.getByText("Revoked the first one in Polar.", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Revoked the other one in Polar.", { exact: true })).toBeVisible();
});

test("the audit log lists the staff member's actions and filters by action", async ({ page }) => {
  // Its own actions, so this test stands alone: what marking an exception
  // handled and reopening it record (the test above makes the same pair).
  const key = `dup:${customer.id}:${subscriptionId}:started_apart`;
  const { error } = await admin.from("audit_events").insert(
    (["ops.exception_handled", "ops.exception_reopened"] as const).map((action, i) => ({
      actor_type: "user",
      actor_user_id: staff.id,
      action,
      outcome: "ok",
      target_id: key,
      metadata: { key },
      occurred_at: new Date(Date.now() - (2 - i) * 1000).toISOString(),
    }))
  );
  if (error) throw new Error(`Seeding the staff actions failed: ${error.message}`);

  // Only this staff member's actions: another's on a shared database never match.
  await signInStaff(page, staff, `/ops/audit?staff=${staff.id}`);
  await expect(page.getByRole("heading", { name: "Staff audit log" })).toBeVisible();
  const table = page.getByRole("table");
  const rows = table.getByRole("row").filter({ hasText: staff.email });
  await expect(
    rows.filter({ hasText: "Marked a billing exception handled" }).first()
  ).toBeVisible();
  await expect(rows.filter({ hasText: "Reopened a billing exception" }).first()).toBeVisible();
  await expect(table.getByRole("row").filter({ hasNotText: staff.email })).toHaveCount(1);

  await page.getByLabel("Account").fill(customer.email);
  await page.getByRole("button", { name: "Filter" }).click();
  await expect(page).toHaveURL(/account=/);
  await expect(page.getByText("No staff action matches these filters.")).toBeVisible();

  await page.getByRole("button", { name: "Clear" }).click();
  await page.goto(`/ops/audit?staff=${staff.id}`);
  await page.getByLabel("Action").click();
  await page.getByRole("option", { name: "Reopened a billing exception" }).click();
  await expect(page).toHaveURL(/action=ops\.exception_reopened/);
  await expect(page).toHaveURL(/staff=/);
  await expect(rows.filter({ hasText: "Marked a billing exception handled" })).toHaveCount(0);
  await expect(rows.filter({ hasText: "Reopened a billing exception" }).first()).toBeVisible();
});

test("system health shows the queues, failed deliveries, jobs and checks", async ({ page }) => {
  await signInStaff(page, staff, "/ops/health");
  await expect(page.getByRole("heading", { name: "System health" })).toBeVisible();
  const queues = page.getByRole("region", { name: "Queues" });
  await expect(queues.getByRole("rowheader", { name: /Forwarding/ })).toBeVisible();
  await expect(page.getByRole("region", { name: "Failed deliveries per hour" })).toBeVisible();
  await expect(page.getByRole("table", { name: /Failed deliveries per hour, UTC/ })).toBeAttached();
  const jobs = page.getByRole("region", { name: /Database jobs/ });
  await expect(jobs.getByText("prune-cron-run-details")).toBeVisible();
  await expect(page.getByRole("region", { name: "Status page checks" })).toContainText(
    "Webhook capture canary"
  );
  // Never an address.
  await expect(page.getByRole("region", { name: "Status page checks" })).not.toContainText("http");
});

test("a signed-in account that is not staff gets the missing page", async ({ page }) => {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL!;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.SUPABASE_ANON_KEY!;
  const client = createClient(supabaseUrl, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data, error } = await client.auth.signInWithPassword({
    email: customer.email,
    password: customer.password,
  });
  if (error || !data.session) throw new Error(`Signing the customer in failed: ${error?.message}`);
  const response = await page.request.get("/api/ops/health", {
    headers: { Authorization: `Bearer ${data.session.access_token}` },
  });
  expect(response.status()).toBe(404);
});

test("a token that is not a session gets the missing page", async ({ page }) => {
  const response = await page.request.get("/api/ops/health", {
    headers: { Authorization: `Bearer not-a-token` },
  });
  expect(response.status()).toBe(404);
});
