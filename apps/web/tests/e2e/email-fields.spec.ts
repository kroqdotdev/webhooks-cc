import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect, type Page } from "@playwright/test";
import {
  createTestUser,
  deleteTestUser,
  signInTestUser,
  admin,
  type TestUser,
} from "./helpers/auth";
import { captureEmail, createEndpoint, makePro } from "./helpers/seed";
import { openEndpoint, openSettings, shown } from "./helpers/dashboard";

/**
 * Named email fields and a mail provider's shape end to end: a field defined
 * in Settings (with what it finds shown as it is typed), the field and the
 * reply on the email, and a destination posting a captured email the way
 * Postmark does to a local server. Needs the dev server started with
 * FORWARDING_ALLOW_PRIVATE_TARGETS=true (as in .env.local).
 */

test.describe.configure({ mode: "serial" });

let testUser: TestUser;
let endpointSlug: string;
let endpointId: string;
let server: Server;
let hookUrl: string;
const received: { headers: IncomingHttpHeaders; body: string }[] = [];

test.beforeAll(async () => {
  testUser = await createTestUser();
  await makePro(testUser.id);
  ({ id: endpointId, slug: endpointSlug } = await createEndpoint(
    testUser.id,
    "e2e-fields",
    "Fields E2E"
  ));

  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  hookUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/inbound/postmark`;
});

test.afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  if (testUser) await deleteTestUser(testUser.id);
});

async function openSection(page: Page, section: string) {
  await openEndpoint(page, testUser, endpointSlug, "Fields E2E");
  const region = await openSettings(page, section);
  if (section === "Receiving") {
    // On webhooks.cc the email settings start folded under "Email options".
    const options = region.locator("details", { hasText: "Email options" });
    if ((await options.getAttribute("open")) === null) await options.locator("summary").click();
  }
  return region;
}

async function captureReply() {
  const text =
    "Paid this morning, thanks!\n\nOn Sat, 24 Oct 2026 at 18:02, Acme Billing <billing@acme.example> wrote:\n> Invoice INV-2041\n> Total: 42.00 EUR\n";
  return captureEmail(endpointSlug, "Re: Invoice INV-2041", text, {
    from: { name: "Acme Billing", address: "billing@acme.example" },
    tag: "inv",
  });
}

test("a field shows what it finds as it is typed, and saves", async ({ page }) => {
  await captureReply();
  const receiving = await openSection(page, "Receiving");

  await receiving.getByRole("button", { name: "Add field" }).click();
  await receiving.getByLabel("Field 1: name").fill("invoice");
  await receiving.getByLabel("Field 1: pattern").fill("(INV-\\d+)");
  await expect(receiving.getByText("INV-2041", { exact: true })).toBeVisible({ timeout: 10000 });

  // RE2 has no lookbehind: the row says so and what to do instead.
  await receiving.getByLabel("Field 1: pattern").fill("(?<=Invoice )INV-\\d+");
  await expect(receiving.getByText(/lookahead and lookbehind are not supported/)).toBeVisible({
    timeout: 10000,
  });
  await receiving.getByLabel("Field 1: pattern").fill("(INV-\\d+)");
  await expect(receiving.getByText("INV-2041", { exact: true })).toBeVisible({ timeout: 10000 });

  await receiving.getByRole("button", { name: "Save changes" }).click();
  await expect
    .poll(
      async () =>
        (await admin.from("endpoints").select("email_fields").eq("id", endpointId).single()).data
          ?.email_fields
    )
    .toEqual([{ name: "invoice", from: "subject", pattern: "(INV-\\d+)" }]);
});

test("the email shows the field and the reply on its own", async ({ page }) => {
  await signInTestUser(page, testUser, `/dashboard?endpoint=${endpointSlug}`);
  await shown(page.getByRole("option", { name: /Re: Invoice INV-2041/ }))
    .first()
    .click();
  const found = shown(page.getByText("Found in this email"));
  await expect(found).toBeVisible({ timeout: 15000 });
  await expect(shown(page.getByRole("button", { name: "Copy invoice" }))).toBeVisible();

  await shown(page.getByRole("tab", { name: "Text", exact: true })).click();
  await shown(page.getByRole("radio", { name: "Reply only" })).click();
  await expect(shown(page.getByText("Paid this morning, thanks!", { exact: true }))).toBeVisible();
  await expect(shown(page.getByText("> Total: 42.00 EUR"))).toHaveCount(0);
});

test("an inbound email handler destination posts emails as Postmark does", async ({ page }) => {
  const forwarding = await openSection(page, "Forwarding");
  await forwarding.getByRole("button", { name: /^Inbound email handler/ }).click();
  await forwarding.getByLabel("Send to").fill(hookUrl);
  await expect(forwarding.getByLabel("Shaped like")).toHaveText("Postmark inbound");
  await forwarding.getByRole("button", { name: "Add destination" }).click();
  await expect
    .poll(
      async () =>
        (
          await admin
            .from("endpoint_destinations")
            .select("format, http, email")
            .eq("endpoint_id", endpointId)
            .maybeSingle()
        ).data
    )
    .toEqual({ format: "postmark", http: false, email: true });

  const id = await captureReply();
  await expect
    .poll(() => received.some((r) => r.body.includes("StrippedTextReply")), { timeout: 30000 })
    .toBe(true);
  const delivery = received.find((r) => r.body.includes("StrippedTextReply"))!;
  expect(delivery.headers["content-type"]).toBe("application/json");
  expect(JSON.parse(delivery.body)).toMatchObject({
    MessageID: id,
    MailboxHash: "inv",
    StrippedTextReply: "Paid this morning, thanks!",
    Attachments: [],
  });
});
