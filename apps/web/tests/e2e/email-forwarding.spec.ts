import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect, type Page } from "@playwright/test";
import { verifyStandardWebhookSignature } from "@webhooks-cc/sdk";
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
 * Email forwarding end to end against a local server standing in for the
 * user's: settings, the secret, a test delivery, a captured email forwarded
 * by the dev server's worker, and a redelivery. Needs the dev server started
 * with FORWARDING_ALLOW_PRIVATE_TARGETS=true (as in .env.local) so it may
 * post to 127.0.0.1.
 */

test.describe.configure({ mode: "serial" });

let testUser: TestUser;
let endpointSlug: string;
let endpointId: string;
let server: Server;
let hookUrl: string;
let secret: string;
const received: { headers: IncomingHttpHeaders; body: string }[] = [];

test.beforeAll(async () => {
  testUser = await createTestUser();
  await makePro(testUser.id);
  ({ id: endpointId, slug: endpointSlug } = await createEndpoint(
    testUser.id,
    "e2e-fwd",
    "Forwarding E2E"
  ));

  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.writeHead(200, { "content-type": "application/json" }).end('{"received":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  hookUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/email`;
});

test.afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  if (testUser) await deleteTestUser(testUser.id);
});

async function openForwarding(page: Page) {
  await openEndpoint(page, testUser, endpointSlug, "Forwarding E2E");
  return openSettings(page, "Forwarding");
}

function captureCode(subject: string) {
  return captureEmail(endpointSlug, subject, "Your code is 482913.", {
    from: { name: "Tidewater", address: "no-reply@tidewater.app" },
  });
}

test("add a destination for emails: URL, secret, a test delivery", async ({ page }) => {
  const section = await openForwarding(page);

  await section.getByRole("button", { name: /^Your server/ }).click();
  await section.getByLabel("Send to").fill(hookUrl);
  // A new destination takes both kinds; this one forwards emails only.
  await expect(section.getByLabel("HTTP requests")).toBeChecked();
  await section.getByLabel("HTTP requests").uncheck();
  // A server URL with only emails picks signed JSON.
  await expect(section.getByText(/^From the URL: signed json\./)).toBeVisible();
  await section.getByRole("button", { name: "Add destination" }).click();
  await expect(section.getByText("Emails.", { exact: true })).toBeVisible({ timeout: 10000 });

  // Its own secret, made with it.
  await section.getByRole("button", { name: "Reveal" }).click();
  const shownSecret = section.locator("code", { hasText: /^whsec_/ });
  await expect(shownSecret).toHaveText(/^whsec_[A-Za-z0-9+/]{32}$/);
  secret = (await shownSecret.textContent())!;

  // A test delivery: no email yet, so a signed sample.
  await section.getByRole("button", { name: "Send test delivery" }).click();
  await expect(
    section.getByText(/^Delivered\. Your server answered 200 in \d+ ms\. A sample email/)
  ).toBeVisible({ timeout: 20000 });
  await expect(section.getByText('{"received":true}')).toBeVisible();
  const sample = received.at(-1)!;
  expect(JSON.parse(sample.body)).toMatchObject({ type: "email.received", data: { test: true } });
  expect(
    await verifyStandardWebhookSignature(
      sample.body,
      sample.headers as Record<string, string>,
      secret
    )
  ).toBe(true);

  const { data } = await admin
    .from("endpoint_destinations")
    .select("enabled, url, http, email")
    .eq("endpoint_id", endpointId)
    .single();
  expect(data).toEqual({ enabled: true, url: hookUrl, http: false, email: true });
});

test("a captured email is forwarded, shown as delivered, and can be sent again", async ({
  page,
}) => {
  const before = received.length;
  const requestId = await captureCode("Forward me");

  // The dev server's worker picks it up within a few seconds.
  await expect.poll(() => received.length, { timeout: 20000 }).toBeGreaterThan(before);
  const delivery = received.at(-1)!;
  const body = JSON.parse(delivery.body);
  expect(body).toMatchObject({
    type: "email.received",
    data: { id: requestId, subject: "Forward me", codes: ["482913"], test: false },
  });
  expect(delivery.headers["webhook-id"]).toBe(`msg_${requestId.replace(/-/g, "")}`);
  expect(
    await verifyStandardWebhookSignature(
      delivery.body,
      delivery.headers as Record<string, string>,
      secret
    )
  ).toBe(true);

  await signInTestUser(page, testUser, `/dashboard?endpoint=${endpointSlug}`);
  await page.getByRole("option", { name: /^EMAIL Forward me/ }).click();
  await expect(shown(page.getByText(/^Destinations set to signed JSON get this JSON/))).toBeVisible(
    {
      timeout: 15000,
    }
  );
  await shown(page.getByRole("tab", { name: /^Deliveries$/i })).click();
  await expect(shown(page.getByText(/^Forwarded as signed JSON to /))).toBeVisible();
  const cards = shown(page.getByRole("region", { name: /^(Delivery|Redelivery)$/ }));
  await expect(cards.first()).toContainText("Delivered");
  await expect(shown(page.getByText("1 try"))).toBeVisible();
  // The journey: received, then delivered; no Sent stop without a Date header.
  await expect(
    shown(page.getByRole("img", { name: /^Received at .*, delivered .* later at/ }))
  ).toBeVisible();

  // Redeliver: the same email, the same webhook-id, a second delivery.
  const beforeRedelivery = received.length;
  await shown(page.getByRole("button", { name: "Redeliver" })).click();
  await expect(
    shown(page.getByText("Queued. The result shows here within a few seconds."))
  ).toBeVisible();
  await expect.poll(() => received.length, { timeout: 20000 }).toBeGreaterThan(beforeRedelivery);
  expect(received.at(-1)!.headers["webhook-id"]).toBe(delivery.headers["webhook-id"]);
  await expect(cards).toHaveCount(2, { timeout: 15000 });
  await expect(cards.first()).toContainText("Redelivery");
  await expect(cards.first()).toContainText("Delivered", { timeout: 15000 });
});

test("switching the destination off stops it", async ({ page }) => {
  const section = await openForwarding(page);
  const toggle = section.getByRole("switch", { name: /^127\.0\.0\.1:\d+ on$/ });
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await toggle.click();
  await expect(section.getByText("Off. Nothing is sent.")).toBeVisible({ timeout: 10000 });
  // The row turns off at once; the change is saved a moment later.
  await expect
    .poll(
      async () =>
        (
          await admin
            .from("endpoint_destinations")
            .select("enabled")
            .eq("endpoint_id", endpointId)
            .single()
        ).data?.enabled,
      { timeout: 10000 }
    )
    .toBe(false);

  const before = received.length;
  await captureCode("Not forwarded");
  const { count } = await admin
    .from("email_deliveries")
    .select("id", { count: "exact", head: true })
    .eq("endpoint_id", endpointId)
    .eq("status", "pending");
  expect(count).toBe(0);
  await page.waitForTimeout(3000);
  expect(received.length).toBe(before);
});
