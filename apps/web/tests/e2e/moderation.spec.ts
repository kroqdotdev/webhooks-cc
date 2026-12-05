import { test, expect, type Page } from "@playwright/test";
import { createClient, type Session } from "@supabase/supabase-js";
import { createHmac } from "node:crypto";
import { sessionCookieName } from "@/lib/supabase/session-cookie";
import { admin, createTestUser, deleteTestUser, type TestUser } from "./helpers/auth";

/**
 * Moderation in the operations center (migration 00116): a staff member,
 * signed in past two-factor, suspends an account from its page and lifts
 * it, turns a guest endpoint off from its endpoint page, and finds both on
 * the Moderation page.
 */

function totp(secret: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of secret.replace(/=+$/, "").toUpperCase()) {
    bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  }
  const key: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) key.push(parseInt(bits.slice(i, i + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const hmac = createHmac("sha1", Buffer.from(key)).update(counter).digest();
  const offset = hmac[19] & 15;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** A staff member's session past two-factor sign-in; made once, since a factor is enrolled once. */
async function staffSession(user: TestUser) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL!;
  const client = createClient(supabaseUrl, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  await client.auth.signInWithPassword({ email: user.email, password: user.password });
  const { data: factor, error } = await client.auth.mfa.enroll({ factorType: "totp" });
  if (error) throw error;
  const verified = await client.auth.mfa.challengeAndVerify({
    factorId: factor!.id,
    code: totp(factor!.totp.secret),
  });
  if (verified.error) throw verified.error;
  const { data } = await client.auth.getSession();
  return data.session!;
}

async function signInStaff(page: Page, session: Session, path: string) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL!;
  await page.goto("/login");
  await page.context().addCookies([
    {
      name: `${sessionCookieName(supabaseUrl)}.0`,
      value: `base64-${Buffer.from(
        JSON.stringify({
          access_token: session.access_token,
          refresh_token: session.refresh_token,
          expires_in: session.expires_in,
          expires_at: session.expires_at,
          token_type: session.token_type,
          user: session.user,
        })
      ).toString("base64")}`,
      domain: new URL(page.url()).hostname,
      path: "/",
      httpOnly: false,
      secure: false,
      sameSite: "Lax",
    },
  ]);
  await page.goto(path);
}

const REASON = "Its endpoints received logins copied from a bank's sign-in page.";

test.describe("moderation", () => {
  let staff: TestUser;
  let session: Session;
  let owner: TestUser;
  let guestSlug: string;
  let guestId: string;

  test.beforeAll(async () => {
    staff = await createTestUser();
    owner = await createTestUser();
    const { error } = await admin.from("staff").insert({ user_id: staff.id });
    if (error) throw error;
    session = await staffSession(staff);
    guestSlug = `e2e-guest-${Date.now()}`;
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
    // Each fixture on its own, only when it was made, so a setup that failed
    // half way still removes what it made and one failure does not stop the rest.
    const staffId = staff?.id;
    const ownerId = owner?.id;
    const steps: (() => Promise<unknown>)[] = [];
    if (staffId) steps.push(async () => admin.from("staff").delete().eq("user_id", staffId));
    if (guestId) steps.push(async () => admin.from("endpoints").delete().eq("id", guestId));
    if (ownerId) steps.push(() => deleteTestUser(ownerId));
    if (staffId) steps.push(() => deleteTestUser(staffId));
    let failure: unknown = null;
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  });

  test("suspend an account from its page, see it on Moderation, and lift it", async ({ page }) => {
    await signInStaff(page, session, `/ops/accounts/${owner.id}`);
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
    await signInStaff(page, session, `/ops/endpoints/${guestSlug}`);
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
      await signInStaff(page, session, `/ops/accounts/${banned.id}`);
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
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.evaluate((mode) => {
          document.documentElement.classList.toggle("dark", mode === "dark");
        }, scheme);
        await bans.screenshot({
          path: `screenshots/moderation-find-ban-${scheme}.png`,
          animations: "disabled",
        });
      }
      await bans.getByRole("button", { name: "Lift ban" }).click();
      const lift = page.getByRole("alertdialog");
      await lift.getByLabel("Why").fill("The person wrote from the address and explained.");
      await lift.getByRole("button", { name: "Lift ban" }).click();
      await expect(lift).toBeHidden();
      await expect(page.getByTestId("moderation-notice")).toBeVisible();
    } finally {
      await admin.from("banned_emails").delete().eq("reason", REASON).is("user_id", null);
      await deleteTestUser(banned.id).catch(() => undefined);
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

      await signInStaff(page, session, `/ops/accounts/${held.id}`);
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
    await signInStaff(page, session, `/ops/accounts/${owner.id}`);
    const notes = page.getByTestId("account-notes");
    await notes.getByLabel("New note").fill("Asked by email for an invoice copy.");
    await notes.getByRole("button", { name: "Add note" }).click();
    await expect(notes).toContainText("Asked by email for an invoice copy.");
    page.once("dialog", (prompt) => void prompt.accept());
    await notes.getByRole("button", { name: "Delete" }).click();
    await expect(notes).toContainText("No notes yet.");
  });
});
