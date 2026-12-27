import { test, expect } from "@playwright/test";
import {
  admin,
  createTestUser,
  deleteTestUser,
  deleteTestUsers,
  type TestUser,
} from "./helpers/auth";
import { createStaffUser, signInStaff, type StaffUser } from "./helpers/staff-session";

/**
 * Moderation in the operations center (migration 00116): a staff member,
 * signed in past two-factor, suspends an account from its page and lifts
 * it, turns a guest endpoint off from its endpoint page, and finds both on
 * the Moderation page.
 */

const REASON = "Its endpoints received logins copied from a bank's sign-in page.";

test.describe("moderation", () => {
  let staff: StaffUser;
  let owner: TestUser;
  let guestSlug: string;
  let guestId: string;

  test.beforeAll(async () => {
    staff = await createStaffUser();
    owner = await createTestUser();
    // Runs once in every worker, which can start in the same millisecond.
    guestSlug = `e2e-guest-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const { data, error: endpointError } = await admin
      .from("endpoints")
      .insert({
        slug: guestSlug,
        user_id: null,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      })
      .select("id")
      .single();
    if (endpointError) throw endpointError;
    guestId = data.id;
  });

  test.afterAll(async () => {
    if (guestId) await admin.from("endpoints").delete().eq("id", guestId);
    await deleteTestUsers(owner, staff);
  });

  test("suspend an account from its page, see it on Moderation, and lift it", async ({ page }) => {
    await signInStaff(page, staff, `/ops/accounts/${owner.id}`);
    const panel = page.getByTestId("account-moderation");
    await expect(panel.getByTestId("moderation-actions")).toBeVisible();

    await panel.getByRole("button", { name: "Time out" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog.getByText("What happens")).toBeVisible();
    const confirm = dialog.getByRole("button", { name: "Time out" });
    await expect(confirm).toBeDisabled();
    await dialog.getByRole("combobox").click();
    await page.getByRole("option", { name: "Phishing" }).click();
    await dialog.getByRole("radio", { name: "24 hours" }).click();
    await dialog.getByLabel("Why").fill(REASON);
    await dialog.getByRole("checkbox", { name: /statement of reasons/ }).uncheck();
    await expect(dialog.getByText("The owner is not emailed.")).toBeVisible();
    await confirm.click();
    await expect(dialog).toBeHidden();

    const state = panel.getByTestId("moderation-state");
    await expect(state).toContainText("Timed out until");
    await expect(state).toContainText(REASON);
    await expect(panel.getByTestId("moderation-notice")).toContainText("Account timed out");

    await page.getByRole("link", { name: "Moderation", exact: true }).click();
    const accounts = page.getByTestId("moderation-accounts");
    await expect(accounts).toContainText(owner.email);
    await expect(accounts).toContainText("hours left");

    await page.goto(`/ops/accounts/${owner.id}`);
    await page
      .getByTestId("account-moderation")
      .getByRole("button", { name: "Lift suspension" })
      .click();
    const lift = page.getByRole("alertdialog");
    await lift.getByLabel("Why").fill("The owner showed it was their own test page.");
    await lift.getByRole("checkbox").uncheck();
    await lift.getByRole("button", { name: "Lift suspension" }).click();
    await expect(page.getByTestId("moderation-state")).toBeHidden();
    await expect(page.getByTestId("moderation-notice")).toContainText("Suspension lifted");
  });

  test("turn a guest endpoint off from its page, and back on from Moderation", async ({ page }) => {
    await signInStaff(page, staff, `/ops/endpoints/${guestSlug}`);
    const inspector = page.getByTestId("endpoint-inspector");
    await expect(inspector).toContainText("A guest endpoint, no account");
    await inspector.getByRole("button", { name: "Turn off" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("No account is behind this endpoint");
    await dialog.getByRole("combobox").click();
    await page.getByRole("option", { name: "Malware" }).click();
    await dialog.getByLabel("Why").fill(REASON);
    await dialog.getByRole("button", { name: "Turn off" }).click();
    await expect(inspector.getByTestId("moderation-state")).toContainText("Turned off by staff");

    await page.goto("/ops/moderation");
    const endpoints = page.getByTestId("moderation-endpoints");
    const row = endpoints.getByRole("listitem").filter({ hasText: guestSlug });
    await row.getByRole("button", { name: "Turn on" }).click();
    const on = page.getByRole("alertdialog");
    await on.getByLabel("Why").fill("Checked again: a test page of the reporter's own.");
    await on.getByRole("button", { name: "Turn on" }).click();
    await expect(endpoints).not.toContainText(guestSlug);
  });

  test("ban and delete an account, then find its ban from an appeal and lift it", async ({
    page,
  }) => {
    const banned = await createTestUser();
    try {
      await signInStaff(page, staff, `/ops/accounts/${banned.id}`);
      await page.getByTestId("account-moderation").getByRole("button", { name: "Ban" }).click();
      const dialog = page.getByRole("alertdialog");
      await dialog.getByRole("combobox").click();
      await page.getByRole("option", { name: "Spam" }).click();
      await dialog.getByLabel("Why").fill(REASON);
      await dialog.getByRole("checkbox", { name: /statement of reasons/ }).uncheck();
      await dialog.getByRole("checkbox", { name: /Also delete the account/ }).check();
      const confirm = dialog.getByRole("button", { name: "Ban" });
      await expect(confirm).toBeDisabled();
      await dialog.getByLabel(/to confirm/).fill(banned.email);
      await confirm.click();

      // The page lets go of the account it showed.
      const gone = page.getByTestId("account-deleted");
      await expect(gone).toContainText("deleted");
      await expect(page.getByTestId("account-moderation")).toBeHidden();
      await gone.getByRole("link", { name: "Back to accounts" }).click();
      await expect(page).toHaveURL(/\/ops\/accounts$/);

      await page.goto("/ops/moderation");
      const bans = page.getByTestId("moderation-bans");
      await bans.getByLabel("Address from an appeal").fill(banned.email.toUpperCase());
      await bans.getByRole("button", { name: "Find its ban" }).click();
      await expect(bans.getByRole("status")).toHaveText("This ban matches.");
      await expect(bans.getByRole("listitem")).toHaveCount(1);
      await bans.getByRole("button", { name: "Lift ban" }).click();
      const lift = page.getByRole("alertdialog");
      await lift.getByLabel("Why").fill("The person wrote from the address and explained.");
      await lift.getByRole("button", { name: "Lift ban" }).click();
      await expect(lift).toBeHidden();
      await expect(page.getByTestId("moderation-notice")).toBeVisible();
    } finally {
      await admin.from("banned_emails").delete().eq("reason", REASON).is("user_id", null);
      await deleteTestUser(banned.id);
    }
  });

  test("the owner's email is not offered while a child sexual abuse report stands", async ({
    page,
  }) => {
    // Its own account, so the hold never reaches the other tests' dialogs.
    const held = await createTestUser();
    const slug = `e2e-held-${Date.now()}`;
    let reportId: string | null = null;
    try {
      const { data: endpoint, error } = await admin
        .from("endpoints")
        .insert({ slug, user_id: held.id, name: "held" })
        .select("id")
        .single();
      if (error) throw error;
      const { data: report, error: reportError } = await admin
        .from("abuse_reports")
        .insert({
          source: "staff",
          kind: "csam",
          target: "endpoint",
          url: `http://localhost:3001/w/${slug}`,
          slug,
          endpoint_id: endpoint.id,
          user_id: held.id,
          details: "Recorded for a test.",
          good_faith: true,
        })
        .select("id")
        .single();
      if (reportError) throw reportError;
      reportId = report.id;

      await signInStaff(page, staff, `/ops/accounts/${held.id}`);
      // The endpoint's menu on the account page.
      await page.getByRole("button", { name: `Moderate ${slug}` }).click();
      await page.getByRole("menuitem", { name: "Turn off" }).click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toContainText(
        "The owner is not emailed: the account or this endpoint is restricted or reported for child sexual abuse"
      );
      await expect(dialog.getByRole("checkbox", { name: /statement of reasons/ })).toHaveCount(0);
      await dialog.getByRole("button", { name: "Cancel" }).click();

      // The account's own suspension dialog.
      await page
        .getByTestId("account-moderation")
        .getByRole("button", { name: "Suspend", exact: true })
        .click();
      const suspend = page.getByRole("alertdialog");
      await expect(suspend).toContainText("restricted or reported for child sexual abuse");
      await expect(suspend.getByRole("checkbox", { name: /statement of reasons/ })).toHaveCount(0);
      await suspend.getByRole("button", { name: "Cancel" }).click();
    } finally {
      if (reportId) await admin.from("abuse_reports").delete().eq("id", reportId);
      await admin.from("endpoints").delete().eq("slug", slug);
      await deleteTestUser(held.id);
    }
  });

  test("staff notes", async ({ page }) => {
    await signInStaff(page, staff, `/ops/accounts/${owner.id}`);
    const notes = page.getByTestId("account-notes");
    await notes.getByLabel("New note").fill("Asked by email for an invoice copy.");
    await notes.getByRole("button", { name: "Add note" }).click();
    await expect(notes).toContainText("Asked by email for an invoice copy.");
    page.once("dialog", (prompt) => void prompt.accept());
    await notes.getByRole("button", { name: "Delete" }).click();
    await expect(notes).toContainText("No notes yet.");
  });
});
