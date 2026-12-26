import { test, expect, type Page } from "@playwright/test";
import { admin, createTestUser, deleteTestUser, type TestUser } from "./helpers/auth";
import { createEndpoint, daysFromNow, updateUser } from "./helpers/seed";
import { openEndpoint, openSettings } from "./helpers/dashboard";
import { DROP_PASSWORD, reachable } from "../integration/helpers/drop-servers";

/**
 * File drop destinations in the dashboard (migration 00074): a Business
 * account adds one for its SFTP server, tests the connection (which pins
 * the host key and writes a test file), and the secret is never shown back;
 * changing the server asks for it again. Needs the SFTP test server (see
 * tests/integration/file-drop-servers.test.ts) and the dev server with
 * FORWARDING_ALLOW_PRIVATE_TARGETS=true; skipped without the server.
 */

let user: TestUser;
let endpointId: string;
let endpointSlug: string;

test.beforeAll(async () => {
  user = await createTestUser();
  await updateUser(user.id, {
    plan: "business",
    subscription_status: "active",
    period_end: daysFromNow(20),
  });
  ({ id: endpointId, slug: endpointSlug } = await createEndpoint(
    user.id,
    "e2e-drops",
    "Drops E2E"
  ));
});

test.afterAll(async () => {
  if (user) await deleteTestUser(user.id);
});

async function openForwarding(page: Page) {
  await openEndpoint(page, user, endpointSlug, "Drops E2E");
  return openSettings(page, "Forwarding");
}

test("a Business account adds an SFTP drop, tests it, and the password stays hidden", async ({
  page,
}) => {
  test.skip(!DROP_PASSWORD || !(await reachable(2222)), "the SFTP test server is not running");
  const section = await openForwarding(page);
  await section.getByRole("button", { name: /^File drop/ }).click();

  await section.getByLabel("Name", { exact: true }).fill("Orders to the ERP");
  await expect(section.getByRole("radio", { name: "SFTP" })).toHaveAttribute(
    "aria-checked",
    "true"
  );
  await section.getByLabel("Host", { exact: true }).fill("127.0.0.1");
  await section.getByLabel("Port", { exact: true }).fill("2222");
  await section.getByLabel("Username", { exact: true }).fill("acme");
  await section.getByLabel("Password", { exact: true }).fill(DROP_PASSWORD);
  await section.getByLabel("Folder", { exact: true }).fill("upload");
  await section.getByRole("radio", { name: "A file per batch" }).click();
  await section.getByLabel("Collect for").fill("5");
  await section.getByLabel("File name prefix").fill("orders-");
  await section.getByRole("button", { name: "Add destination" }).click();

  // Saved: the row opens again with its editor; the password is not sent back.
  await expect(section.getByLabel("Password", { exact: true })).toHaveValue("", { timeout: 10000 });
  await expect(section.getByLabel("Password", { exact: true })).toHaveAttribute(
    "placeholder",
    "Saved"
  );
  const { data: row } = await admin
    .from("endpoint_destinations")
    .select("format, delay_seconds, config, drop_secret_encrypted, url")
    .eq("endpoint_id", endpointId)
    .single();
  expect(row).toMatchObject({ format: "file_drop", delay_seconds: 300 });
  expect(row?.drop_secret_encrypted).toBeTruthy();
  expect(JSON.stringify(row?.config)).not.toContain(DROP_PASSWORD);
  expect(row?.url).toBe("sftp://127.0.0.1:2222/upload");

  await section.getByRole("button", { name: "Test the connection" }).click();
  await expect(section.getByText("Connected and wrote upload/webhooks-cc-test.txt.")).toBeVisible({
    timeout: 20000,
  });
  await expect(section.getByText(/^Host key:/)).toBeVisible();

  // Another server needs the password again.
  await section.getByLabel("Host", { exact: true }).fill("localhost");
  await section.getByRole("button", { name: "Save destination" }).click();
  await expect(
    section.getByText(/^Enter the password or key again: the drop now goes to another server/)
  ).toBeVisible();
});

test("a Pro account cannot save a drop", async ({ page }) => {
  await admin.from("users").update({ plan: "pro" }).eq("id", user.id);
  await admin.from("endpoint_destinations").delete().eq("endpoint_id", endpointId);
  try {
    const section = await openForwarding(page);
    await section.getByRole("button", { name: /^File drop/ }).click();
    await section.getByLabel("Host", { exact: true }).fill("files.acme.example");
    await section.getByLabel("Username", { exact: true }).fill("acme");
    await section.getByLabel("Password", { exact: true }).fill("secret-value");
    await section.getByRole("button", { name: "Add destination" }).click();
    await expect(section.getByText("File drops are part of Business.")).toBeVisible({
      timeout: 10000,
    });
  } finally {
    await admin.from("users").update({ plan: "business" }).eq("id", user.id);
  }
});
