import { test, expect, type Page } from "@playwright/test";
import {
  admin,
  createTestUser,
  deleteTestUser,
  signInTestUser,
  type TestUser,
} from "./helpers/auth";

/**
 * /connect/chat: the step a Discord or Slack tester hands a person to, which
 * makes an endpoint that posts to the channel they tested. The hand-off is
 * written into localStorage here as the tester writes it
 * (lib/tools/chat-handoff.ts). No test sends the test message: that would
 * post from the server to a real provider.
 */

// Made up, in the real shape: no webhook has this id.
const DISCORD_URL = "https://discord.com/api/webhooks/123456789012345678/abcDEF123_-xyzTOKEN";
const HANDOFF_KEY = "webhooks_chat_handoff";

test.describe.configure({ mode: "serial" });

let user: TestUser;

test.beforeAll(async () => {
  user = await createTestUser();
});

test.afterAll(async () => {
  if (!user) return;
  await admin.from("endpoints").delete().eq("user_id", user.id);
  await deleteTestUser(user.id);
});

async function handOff(page: Page, url = DISCORD_URL) {
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
    HANDOFF_KEY,
    JSON.stringify({
      provider: "discord",
      url,
      tool: "discord-webhook-tester",
      expiresAt: Date.now() + 60 * 60 * 1000,
    }),
  ] as const);
}

test("signed out, it asks to sign in and comes back", async ({ page }) => {
  await page.goto("/connect/chat");
  await expect(page).toHaveURL(/\/login\?redirect=%2Fconnect%2Fchat$/);
});

test("with nothing handed over, it says so and points to the testers", async ({ page }) => {
  await signInTestUser(page, user, "/connect/chat");
  await expect(page.getByRole("heading", { name: "No channel to connect" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Discord webhook tester" })).toHaveAttribute(
    "href",
    "/tools/discord-webhook-tester"
  );
  await expect(page.getByRole("link", { name: "Slack webhook tester" })).toHaveAttribute(
    "href",
    "/tools/slack-webhook-tester"
  );
});

test("makes an endpoint that posts to the channel", async ({ page }) => {
  await signInTestUser(page, user, "/account");
  await handOff(page);
  await page.goto("/connect/chat");

  await expect(
    page.getByRole("heading", { name: "Forward webhooks to this Discord channel" })
  ).toBeVisible();
  // The webhook shown without its token.
  const shown = page.getByTestId("connect-webhook");
  await expect(shown).toHaveText("discord.com/api/webhooks/123456789012345678/••••••••");
  const name = page.getByRole("textbox", { name: "Endpoint name" });
  await expect(name).toHaveValue("Discord alerts");
  await name.fill("Deploy alerts");
  await page.getByRole("button", { name: "Create endpoint" }).click();

  await expect(page.getByRole("heading", { name: "Deploy alerts posts to Discord" })).toBeVisible();
  await expect(page.getByTestId("connect-url")).toContainText("/w/");
  await expect(page.getByRole("button", { name: "Send a test message" })).toBeEnabled();

  const { data: endpoints } = await admin
    .from("endpoints")
    .select("id, slug, name")
    .eq("user_id", user.id)
    .eq("name", "Deploy alerts");
  expect(endpoints).toHaveLength(1);
  const endpoint = endpoints![0];
  await expect(page.getByRole("link", { name: "Open in dashboard" })).toHaveAttribute(
    "href",
    `/dashboard?endpoint=${endpoint.slug}`
  );
  const { data: destinations } = await admin
    .from("endpoint_destinations")
    .select("url, format, http, email, enabled")
    .eq("endpoint_id", endpoint.id);
  expect(destinations).toEqual([
    // Format "auto" is stored as null: a chat message for a Discord or Slack URL.
    { url: DISCORD_URL, format: null, http: true, email: true, enabled: true },
  ]);

  // Used once: the hand-off is gone, and the page says so on a reload.
  expect(await page.evaluate((key) => localStorage.getItem(key), HANDOFF_KEY)).toBeNull();
  await page.reload();
  await expect(page.getByRole("heading", { name: "No channel to connect" })).toBeVisible();
});

test("Cancel makes nothing and forgets the URL", async ({ page }) => {
  await signInTestUser(page, user, "/account");
  await handOff(page);
  await page.goto("/connect/chat");
  const before = await admin.from("endpoints").select("id").eq("user_id", user.id);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page).toHaveURL(/\/dashboard/);
  expect(await page.evaluate((key) => localStorage.getItem(key), HANDOFF_KEY)).toBeNull();
  const after = await admin.from("endpoints").select("id").eq("user_id", user.id);
  expect(after.data).toHaveLength(before.data!.length);
});
