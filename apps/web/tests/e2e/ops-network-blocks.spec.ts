import { expect, test } from "@playwright/test";
import { admin, createTestUser, deleteTestUser, type TestUser } from "./helpers/auth";
import { createStaffUser, removeStaffUser, signInStaff } from "./helpers/staff";

/**
 * Network blocks and rate-limit overrides in the operations center
 * (migrations 00119 and 00120): a staff member blocks a range, sign-ups
 * included, changes its end and lifts it, then raises one account's limits
 * and puts them back; and the landing page shows a visitor the receiver's
 * refusal instead of "Sent!".
 */

test.describe("operations center: network blocks and rate limits", () => {
  let staff: TestUser;
  let customer: TestUser;
  // A range of its own per run, inside the IPv6 documentation prefix.
  const range = `2001:db8:${Math.floor(0x1000 + Math.random() * 0xe000).toString(16)}::/48`;

  test.beforeAll(async () => {
    staff = await createStaffUser();
    customer = await createTestUser();
  });

  test.afterAll(async () => {
    await admin.from("network_blocks").delete().eq("network", range);
    await removeStaffUser(staff);
    await deleteTestUser(customer.id);
  });

  test("block a range, change its end and lift it", async ({ page }) => {
    await signInStaff(page, staff, "/ops/blocks");
    await expect(page.getByRole("heading", { name: "Network blocks" })).toBeVisible();

    const address = page.getByLabel("Address or range");
    await address.fill("10.0.0.0/4");
    await expect(page.getByText("Too wide.", { exact: false })).toBeVisible();
    await address.fill(range.replace("::/48", "::7/48"));
    await expect(page.getByText("65,536 /64 networks")).toBeVisible();

    await page.getByLabel("Report form").uncheck();
    // Sign-ups turn away new customers on the network too, so they are chosen on purpose.
    const signups = page.getByLabel("Sign-ups");
    await expect(signups).not.toBeChecked();
    await signups.check();
    await page.getByLabel("Why, in a few words").fill("Scripted guest endpoints in a test");
    await page.getByRole("button", { name: "Block network" }).click();

    const confirm = page.getByRole("alertdialog");
    await expect(confirm.getByRole("heading", { name: `Block ${range}?` })).toBeVisible();
    await expect(confirm.getByText("Guest endpoints, Guest captures")).toBeVisible();
    await expect(confirm.getByText("Sign-ups", { exact: false }).first()).toBeVisible();
    await expect(
      confirm.getByText("Nobody can make a new account from this network", { exact: false })
    ).toBeVisible();
    await confirm.getByRole("button", { name: "Block network" }).click();
    await expect(page.getByRole("status").filter({ hasText: `Blocked ${range}.` })).toBeVisible();

    const live = page.locator("section", { has: page.getByRole("heading", { name: /In force/ }) });
    const row = live.getByRole("listitem").filter({ hasText: range });
    await expect(row).toContainText("Scripted guest endpoints in a test");
    // Blocks end in 7 days unless staff choose otherwise.
    await expect(row).toContainText("Ends ");
    await expect(row).toContainText("0 today, 0 in 7 days");

    // Typing an address inside it says it is already covered.
    await address.fill(range.replace("::/48", "::99"));
    await expect(page.getByText(`Already refused by the block on ${range}`)).toBeVisible();

    await row.getByRole("button", { name: "Change end" }).click();
    const endDialog = page.getByRole("alertdialog");
    await endDialog.getByRole("combobox").click();
    await page.getByRole("option", { name: "No end" }).click();
    await endDialog.getByRole("button", { name: "Save end" }).click();
    await expect(endDialog).toBeHidden();
    await expect(row).toContainText("No end.");

    await row.getByRole("button", { name: "Lift" }).click();
    const liftDialog = page.getByRole("alertdialog");
    await expect(liftDialog.getByRole("button", { name: "Lift block" })).toBeDisabled();
    await liftDialog.getByLabel("Why, in a few words").fill("The test is over");
    await liftDialog.getByRole("button", { name: "Lift block" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: `Lifted the block on ${range}.` })
    ).toBeVisible();

    const ended = page.locator("section", {
      has: page.getByRole("heading", { name: "Ended lately" }),
    });
    await expect(ended.getByRole("listitem").filter({ hasText: range })).toContainText(
      "The test is over"
    );
    await expect(live.getByRole("listitem").filter({ hasText: range })).toHaveCount(0);
  });

  test("raise one account's limits and put them back", async ({ page }) => {
    await signInStaff(page, staff, `/ops/accounts/${customer.id}`);
    const panel = page.getByRole("region", { name: "Rate limits" });
    await expect(panel.getByText("Usual limits everywhere.")).toBeVisible();

    await panel.getByRole("button", { name: "Change a limit" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Limits").click();
    await page.getByRole("option", { name: "Search" }).click();
    await dialog.getByLabel("Multiply by").click();
    await page.getByRole("option", { name: "Five times (x5)" }).click();
    await dialog.getByLabel("Why, in a few words").fill("Load test agreed with the customer");
    await dialog.getByRole("button", { name: "Save limits" }).click();
    await expect(dialog).toBeHidden();

    const entry = panel.getByRole("listitem").filter({ hasText: "Search" });
    await expect(entry).toContainText("x5");
    await expect(entry).toContainText("Load test agreed with the customer");
    const { data } = await admin
      .from("rate_limit_overrides")
      .select("family, multiplier")
      .eq("user_id", customer.id);
    expect(data).toEqual([{ family: "search", multiplier: 5 }]);

    await entry.getByRole("button", { name: "Back to usual" }).click();
    const clear = page.getByRole("dialog");
    await clear.getByLabel("Why, in a few words").fill("Load test finished");
    await clear.getByRole("button", { name: "Back to usual" }).click();
    await expect(clear).toBeHidden();
    await expect(panel.getByText("Usual limits everywhere.")).toBeVisible();
  });

  test("a guest send the receiver refuses from a blocked network says so", async ({ page }) => {
    const message = "Requests from your network can't be captured by guest endpoints.";
    await page.goto("/");
    await page.getByRole("button", { name: "Get your webhook URL" }).click();
    const url = (await page.getByTestId("instant-url").textContent())?.trim() ?? "";
    const slug = url.split("/w/")[1]?.split("/")[0] ?? "";
    expect(slug).not.toBe("");
    try {
      // The receiver's refusal, as it answers a blocked sender (any origin).
      await page.route(`**/w/${slug}**`, (route) =>
        route.fulfill({
          status: 403,
          headers: { "access-control-allow-origin": "*" },
          contentType: "application/json",
          body: JSON.stringify({ error: "network_blocked", message }),
        })
      );
      const send = page.getByRole("button", { name: "Send your first webhook" });
      await send.click();
      await expect(page.getByRole("alert").filter({ hasText: message })).toBeVisible();
      await expect(send).toHaveText("Send your first webhook");
    } finally {
      await admin.from("endpoints").delete().eq("slug", slug);
    }
  });
});
