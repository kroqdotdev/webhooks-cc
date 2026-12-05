import { expect, test } from "@playwright/test";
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
const subscriptionId = `sub_e2e_${Date.now()}`;

test.beforeAll(async () => {
  staff = await createStaffUser();
  customer = await createTestUser();
  // What the plan handler records for a second live plan it left for a person.
  const { error } = await admin.from("audit_events").insert({
    actor_type: "polar",
    action: "billing.duplicate_plan_reported",
    outcome: "error",
    target_user_id: customer.id,
    target_id: subscriptionId,
    metadata: { reason: "started_apart" },
  });
  if (error) throw new Error(`Seeding the audit event failed: ${error.message}`);
});

test.afterAll(async () => {
  await admin.from("ops_exceptions_handled").delete().like("item_key", `%${subscriptionId}%`);
  await admin.from("billing_exceptions").delete().eq("target_id", subscriptionId);
  await admin.from("audit_events").delete().eq("target_id", subscriptionId);
  // Each fixture on its own: one that setup never made, or whose cleanup
  // fails, must not keep the other.
  await Promise.allSettled([
    customer ? deleteTestUser(customer.id) : Promise.resolve(),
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
  const card = page.getByRole("listitem").filter({ hasText: customer.email });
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
  await expect(page.getByRole("listitem").filter({ hasText: customer.email })).toHaveCount(0);

  await page.getByRole("radio", { name: "Handled" }).click();
  const handled = page.getByRole("listitem").filter({ hasText: customer.email });
  await expect(handled.getByText("Revoked the later one in Polar.")).toBeVisible();
  await handled.getByRole("button", { name: "Reopen" }).click();
  await expect(page.getByText(/Reopened: A second live plan subscription/)).toBeVisible();

  await page.getByRole("radio", { name: /Open/ }).click();
  await expect(page.getByRole("listitem").filter({ hasText: customer.email })).toBeVisible();
});

test("the audit log lists the staff member's actions and filters by action", async ({ page }) => {
  await signInStaff(page, staff, "/ops/audit");
  await expect(page.getByRole("heading", { name: "Staff audit log" })).toBeVisible();
  const table = page.getByRole("table");
  await expect(table.getByText("Marked a billing exception handled").first()).toBeVisible();
  await expect(table.getByText("Reopened a billing exception").first()).toBeVisible();

  await page.getByLabel("Account").fill(customer.email);
  await page.getByRole("button", { name: "Filter" }).click();
  await expect(page).toHaveURL(/account=/);
  await expect(page.getByText("No staff action matches these filters.")).toBeVisible();

  await page.getByRole("button", { name: "Clear" }).click();
  await page.getByLabel("Action").click();
  await page.getByRole("option", { name: "Reopened a billing exception" }).click();
  await expect(page).toHaveURL(/action=ops\.exception_reopened/);
  await expect(table.getByText("Marked a billing exception handled")).toHaveCount(0);
  await expect(table.getByText("Reopened a billing exception").first()).toBeVisible();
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
