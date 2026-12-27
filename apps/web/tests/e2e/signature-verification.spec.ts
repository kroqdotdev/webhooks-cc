import { test, expect, type Locator, type Page } from "@playwright/test";
import { createHmac } from "crypto";
import { buildTemplateSendOptions } from "@webhooks-cc/sdk";
import { encryptSigningSecret } from "@/lib/crypto";
import { createTestUser, deleteTestUser, admin, type TestUser } from "./helpers/auth";
import { createEndpoint, makePro } from "./helpers/seed";
import { openEndpoint, openSettings } from "./helpers/dashboard";

// Tests must run serially: they share an endpoint
test.describe.configure({ mode: "serial" });

let testUser: TestUser;
let endpointSlug: string;
let endpointId: string;

const WEBHOOK_URL = process.env.WHK_WEBHOOK_URL ?? "http://localhost:3001";
// The receiver reconstructs the URL it signs against from its own
// webhook_base_url (NEXT_PUBLIC_WEBHOOK_URL / WEBHOOK_BASE_URL), which may differ
// from the port we POST to (the Playwright-managed receiver listens on 3101 but
// loads base http://localhost:3001 from .env.local). URL-bound providers (Square,
// HubSpot) must be signed against the receiver's base, not the listen port.
const RECEIVER_BASE_URL = process.env.NEXT_PUBLIC_WEBHOOK_URL ?? WEBHOOK_URL;
const TEST_SECRET = "whsec_gK8z2xRvPqN7mT4jL9wYcE5bA1dF6hU3";

test.beforeAll(async () => {
  testUser = await createTestUser();
  await makePro(testUser.id);
  ({ id: endpointId, slug: endpointSlug } = await createEndpoint(
    testUser.id,
    "e2e-sig",
    "Sig Verify E2E"
  ));
});

test.afterAll(async () => {
  if (testUser) await deleteTestUser(testUser.id);
});

/** Picks an option from a dropdown (a base-ui Select): opens the trigger, then clicks the option. */
async function pickOption(page: Page, trigger: Locator, name: string) {
  await trigger.click();
  await page.getByRole("listbox").getByRole("option", { name, exact: true }).click();
}

const openDashboard = (page: Page) => openEndpoint(page, testUser, endpointSlug, "Sig Verify E2E");

async function insertServerVerifiedRequest({
  path,
  verified,
}: {
  path: string;
  verified: boolean;
}) {
  const body = JSON.stringify({ type: "test.e2e", path, verified });
  const signatureError = verified
    ? null
    : JSON.stringify({
        code: "mismatch",
        message: "Signature mismatch",
        expected: "expected-signature",
        received: "received-signature",
      });

  const { error } = await admin.from("requests").insert({
    endpoint_id: endpointId,
    user_id: testUser.id,
    method: "POST",
    path,
    headers: {
      "content-type": "application/json",
      "webhook-id": `msg_e2e_${Date.now()}`,
      "webhook-timestamp": Math.floor(Date.now() / 1000).toString(),
      "webhook-signature": "v1,e2e",
    },
    body,
    query_params: {},
    content_type: "application/json",
    ip: "127.0.0.1",
    size: Buffer.byteLength(body),
    signature_verified: verified,
    signature_error: signatureError,
    signing_provider: "standard-webhooks",
    received_at: new Date().toISOString(),
  });

  if (error) throw error;
}

function signatureTabButton(page: Page) {
  return page.getByRole("tab", { name: /^signature$/i }).first();
}

/**
 * Configure the endpoint's server-side signing provider + secret. The secret is
 * encrypted with the same SIGNING_SECRET_KEY the Playwright-managed receiver uses
 * (set in playwright.config.ts), so the receiver can decrypt and verify it.
 */
async function configureServerSigning(provider: string, secret: string) {
  const encrypted = encryptSigningSecret(secret);
  const { error } = await admin
    .from("endpoints")
    .update({
      signing_provider: provider,
      signing_secret_encrypted: `\\x${encrypted.toString("hex")}`,
      signing_header: null,
    })
    .eq("id", endpointId);
  if (error) throw error;
}

/**
 * Builds a signed tier-2 webhook with the SDK, posts it to the receiver, under
 * `marker` if one is given, and returns the URL it is signed for. That is the
 * URL the receiver and the manual-verify UI reconstruct (the receiver's base +
 * /w/{slug}/{marker}), which Square and HubSpot sign; the post goes to the port
 * the receiver actually listens on.
 */
async function sendTier2Webhook(provider: string, secret: string, marker?: string) {
  // A repeated parameter and a %20: the sender signs the query exactly as sent.
  const path = `/w/${endpointSlug}${marker ? `/${marker}?n=1&n=2&name=a%20b` : ""}`;
  const signingUrl = `${RECEIVER_BASE_URL}${path}`;
  const signed = await buildTemplateSendOptions(signingUrl, {
    provider: provider as Parameters<typeof buildTemplateSendOptions>[1]["provider"],
    secret,
    method: "POST",
  });
  const resp = await fetch(`${WEBHOOK_URL}${path}`, {
    method: signed.method ?? "POST",
    headers: signed.headers as Record<string, string>,
    body: signed.body as string,
  });
  if (resp.status !== 200) {
    throw new Error(`receiver returned ${resp.status} for ${provider}`);
  }
  return signingUrl;
}

async function clearServerSigning() {
  await admin
    .from("endpoints")
    .update({ signing_provider: null, signing_secret_encrypted: null, signing_header: null })
    .eq("slug", endpointSlug);
}

// ── Endpoint Settings ──

test("selecting Discord changes label to Public Key", async ({ page }) => {
  await openDashboard(page);
  await openSettings(page, "Signature verification");
  await pickOption(page, page.locator("#settings-signing-provider"), "Discord");
  await expect(page.locator("text=Public Key")).toBeVisible();
});

test("configure signing secret and save", async ({ page }) => {
  await openDashboard(page);
  const section = await openSettings(page, "Signature verification");

  await pickOption(page, page.locator("#settings-signing-provider"), "Standard Webhooks");
  await page.fill("#settings-signing-secret", TEST_SECRET);
  await section.getByRole("button", { name: "Save changes" }).click();
  // "Saved." shows once the endpoint list has been read again, which is slow under load.
  await expect(section.getByText("Saved.", { exact: true })).toBeVisible({
    timeout: 15000,
  });

  await expect
    .poll(async () => {
      const { data } = await admin
        .from("endpoints")
        .select("signing_provider, signing_secret_encrypted")
        .eq("id", endpointId)
        .single();

      return data?.signing_provider === "standard-webhooks" && data.signing_secret_encrypted
        ? "configured"
        : "pending";
    })
    .toBe("configured");

  // Navigate again so endpoint settings are read back from persisted state.
  await page.goto(`/dashboard?endpoint=${endpointSlug}`);
  await expect(page.getByRole("heading", { level: 1, name: "Sig Verify E2E" })).toBeVisible({
    timeout: 10000,
  });

  // Reopen and verify status shows configured
  await openSettings(page, "Signature verification");
  await expect(page.locator("#settings-signing-provider")).toHaveText("Standard Webhooks");
  await expect(section.getByText("Verifying Standard Webhooks signatures")).toBeVisible({
    timeout: 5000,
  });
});

// ── Signature Tab ──

test("Signature tab shows server-side valid result", async ({ page }) => {
  const path = `/signature-valid-${Date.now()}`;
  await insertServerVerifiedRequest({ path, verified: true });

  await openDashboard(page);

  await page.getByRole("option").filter({ hasText: path }).first().click();

  await signatureTabButton(page).click();

  await expect(page.locator("text=Signature Valid").first()).toBeVisible({ timeout: 5000 });
  await expect(page.locator("text=Standard Webhooks").first()).toBeVisible();
});

test("invalid signature shows mismatch details", async ({ page }) => {
  const path = `/signature-invalid-${Date.now()}`;
  await insertServerVerifiedRequest({ path, verified: false });

  await openDashboard(page);

  await page.getByRole("option").filter({ hasText: path }).first().click();
  await signatureTabButton(page).click();

  await expect(
    page.locator("text=Signature Mismatch").or(page.locator("text=Signature Invalid")).first()
  ).toBeVisible({ timeout: 5000 });
  await expect(page.locator("text=received-signature").first()).toBeVisible();
  // Rows stored before the receiver stopped writing it still carry the
  // computed signature; the dashboard never shows it.
  await expect(page.locator("text=expected-signature")).toHaveCount(0);
});

// ── Verification Badges ──

test("verification badges appear in request list", async ({ page }) => {
  await openDashboard(page);

  // Look for shield icons in the request list
  // ShieldCheck (valid) or ShieldAlert (invalid) should be present
  const shields = page.locator(
    'svg[class*="text-primary"][class*="h-3"], svg[class*="text-destructive"][class*="h-3"]'
  );
  await expect(shields.first()).toBeVisible({ timeout: 5000 });
});

// ── Client-side Verification ──

test("client-side verification form shown when no config", async ({ page }) => {
  await clearServerSigning();

  // Send a plain webhook (no signing)
  const response = await fetch(`${WEBHOOK_URL}/w/${endpointSlug}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: '{"type":"test.nosig"}',
  });
  expect(response.status).toBe(200);

  await openDashboard(page);
  await page.getByRole("option", { name: /^POST/ }).first().click();
  await signatureTabButton(page).click();

  // The detail renders for desktop and mobile; one panel is shown.
  await expect(page.getByText("Verify signature").filter({ visible: true })).toBeVisible({
    timeout: 5000,
  });
  await expect(page.locator("#sig-provider").first()).toBeVisible();
  await expect(page.getByText("never sent to our servers").filter({ visible: true })).toBeVisible();
});

// ── Tier-1 providers: client-side detection + manual-verify preselect ──

test("Meta webhook is detected and preselects manual verification to meta", async ({ page }) => {
  await clearServerSigning();

  const marker = `meta-${Date.now()}`;
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: "1", changes: [{ field: "messages" }] }],
  });
  const sig = createHmac("sha256", "meta_app_secret").update(body).digest("hex");
  const response = await fetch(`${WEBHOOK_URL}/w/${endpointSlug}/${marker}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-hub-signature-256": `sha256=${sig}` },
    body,
  });
  expect(response.status).toBe(200);

  await openDashboard(page);
  await page.getByRole("option").filter({ hasText: marker }).first().click();
  await signatureTabButton(page).click();

  await expect(page.locator("text=Detected:").first()).toBeVisible({ timeout: 5000 });
  await expect(page.locator("#sig-provider").first()).toHaveText("Meta");
});

// ── Tier-2 providers: end-to-end server-side verification through the receiver ──

test("Square webhook verifies server-side end-to-end (URL-aware scheme)", async ({ page }) => {
  // Square signs notificationURL + body, so the receiver must supply the capture
  // URL for verification. Configure server-side signing, then POST a signed
  // template and confirm the dashboard shows a valid result + the Square badge.
  await configureServerSigning("square", "sq_signature_key");
  await sendTier2Webhook("square", "sq_signature_key");

  // The receiver verifies asynchronously; the request row gets the result shortly.
  await expect
    .poll(
      async () => {
        const { data } = await admin
          .from("requests")
          .select("signature_verified, signing_provider")
          .eq("endpoint_id", endpointId)
          .eq("signing_provider", "square")
          .order("received_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        return data?.signature_verified === true ? "valid" : "pending";
      },
      { timeout: 10000 }
    )
    .toBe("valid");

  await openDashboard(page);
  await page.getByRole("option", { name: /^POST/ }).first().click();
  await signatureTabButton(page).click();

  await expect(page.locator("text=Signature Valid").first()).toBeVisible({ timeout: 5000 });
  await expect(page.locator("text=Square").first()).toBeVisible();
});

// ── Tier-2 request-context providers: in-browser manual verification ──
// Square/HubSpot sign the request URL (HubSpot also the method), so the
// manual-verify UI must expose a URL (and method) field and thread them into
// verifySignature(). Without it, selecting these providers throws
// "...requires options.url" instead of producing a real result.

test("Square manual verification (client-side) verifies with the prefilled URL", async ({
  page,
}) => {
  await clearServerSigning();
  const marker = `sq-manual-${Date.now()}`;
  const signingUrl = await sendTier2Webhook("square", "sq_signature_key", marker);

  await openDashboard(page);
  await page.getByRole("option").filter({ hasText: marker }).first().click();
  await signatureTabButton(page).click();

  // Manual-verify form is shown (no server-side config).
  await expect(page.locator("text=Verify Signature").first()).toBeVisible({ timeout: 5000 });
  await pickOption(page, page.locator("#sig-provider").first(), "Square");

  // The URL field should be present and prefilled to the receiver's capture URL.
  await expect(page.locator("#sig-url").first()).toBeVisible();
  await expect(page.locator("#sig-url").first()).toHaveValue(signingUrl);

  await page.locator("#sig-secret").first().fill("sq_signature_key");
  await page
    .getByRole("button", { name: /^verify$/i })
    .first()
    .click();

  await expect(page.locator("text=Signature Valid").first()).toBeVisible({ timeout: 5000 });
});

test("HubSpot manual verification (client-side) verifies with the URL + method", async ({
  page,
}) => {
  await clearServerSigning();
  const marker = `hs-manual-${Date.now()}`;
  const signingUrl = await sendTier2Webhook("hubspot", "hs_client_secret", marker);

  await openDashboard(page);
  await page.getByRole("option").filter({ hasText: marker }).first().click();
  await signatureTabButton(page).click();

  await expect(page.locator("text=Verify Signature").first()).toBeVisible({ timeout: 5000 });
  await pickOption(page, page.locator("#sig-provider").first(), "HubSpot");

  // HubSpot exposes both a URL field (prefilled) and a method field (default POST).
  await expect(page.locator("#sig-url").first()).toHaveValue(signingUrl);
  await expect(page.locator("#sig-method").first()).toHaveValue("POST");

  await page.locator("#sig-secret").first().fill("hs_client_secret");
  await page
    .getByRole("button", { name: /^verify$/i })
    .first()
    .click();

  await expect(page.locator("text=Signature Valid").first()).toBeVisible({ timeout: 5000 });
});
