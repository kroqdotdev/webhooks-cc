import { TEMPLATE_METADATA, TEMPLATE_PROVIDERS } from "@webhooks-cc/sdk";
import { describe, expect, test } from "vitest";

import {
  buildTemplateRequest,
  getTemplatePresets,
  getDefaultTemplateId,
  type TemplateProvider,
} from "./template-send";

const TARGET_URL = "https://go.webhooks.cc/w/demo";
const SECRET = "mock_webhook_secret";
const ADYEN_HMAC_KEY = "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056";

function providerSecret(provider: TemplateProvider): string {
  return provider === "adyen" ? ADYEN_HMAC_KEY : "whsec_dGVzdF9zZWNyZXQ=";
}

// ---------------------------------------------------------------------------
// Helper: compute HMAC-SHA1 base64 for Twilio verification
// ---------------------------------------------------------------------------
async function hmacSha1Base64(secret: string, payload: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("crypto.subtle is required for this test");
  }
  const key = await subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const signature = await subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return Buffer.from(new Uint8Array(signature)).toString("base64");
}

describe("template-send error handling", () => {
  test("throws for unsupported template id", async () => {
    await expect(
      buildTemplateRequest({
        provider: "stripe",
        template: "not-a-template",
        secret: SECRET,
        targetUrl: TARGET_URL,
      })
    ).rejects.toThrow("Unsupported template");
  });
});

// ---------------------------------------------------------------------------
// Provider coverage — guards against TEMPLATE_PRESETS drifting behind the SDK
// provider list (the cause of "Unsupported template \"custom\"" send failures).
// ---------------------------------------------------------------------------
describe("template-send provider coverage", () => {
  test("hand-written presets list exactly the SDK's templates", () => {
    for (const provider of TEMPLATE_PROVIDERS) {
      const supported = TEMPLATE_METADATA[provider].templates;
      if (supported.length === 0) continue;
      const ids = getTemplatePresets(provider).map((preset) => preset.id);
      expect([...ids].sort(), `presets for "${provider}"`).toEqual([...supported].sort());
    }
  });

  test("every SDK provider has selectable presets with a valid default template", () => {
    for (const provider of TEMPLATE_PROVIDERS) {
      const presets = getTemplatePresets(provider);
      expect(presets.length, `expected presets for "${provider}"`).toBeGreaterThan(0);

      const defaultId = getDefaultTemplateId(provider);
      const metadata = TEMPLATE_METADATA[provider];
      if ("defaultTemplate" in metadata) {
        // "custom" is only valid for standard-webhooks (which has no named
        // templates); every other provider must default to the SDK's own default.
        expect(defaultId, `default "${provider}" template`).toBe(metadata.defaultTemplate);
      } else {
        expect(defaultId).toBe("custom");
      }
    }
  });

  test("the default template builds a request for every provider", async () => {
    for (const provider of TEMPLATE_PROVIDERS) {
      await expect(
        buildTemplateRequest({
          provider,
          template: getDefaultTemplateId(provider),
          secret: providerSecret(provider),
          targetUrl: TARGET_URL,
        }),
        `building default "${provider}" template`
      ).resolves.toMatchObject({ method: "POST" });
    }
  });

  // Defaults the SDK's own tests do not name.
  test.each([
    ["slack", '"type":"event_callback"'],
    ["twilio", "MessageSid="],
    ["typeform", '"event_type":"form_response"'],
  ] as const)("%s without a template sends its usual event", async (provider, part) => {
    const req = await buildTemplateRequest({ provider, secret: SECRET, targetUrl: TARGET_URL });
    expect(req.body).toContain(part);
  });
});

describe("template-send string body override", () => {
  test("twilio: signs string body override using URL + sorted params", async () => {
    const bodyOverride =
      "MessageStatus=delivered&To=%2B14155559876&From=%2B14155550123&MessageSid=SM123";
    const req = await buildTemplateRequest({
      provider: "twilio",
      secret: "whsec_twilio_auth_token",
      targetUrl: TARGET_URL,
      bodyOverride,
    });

    const sorted = Array.from(new URLSearchParams(bodyOverride).entries()).sort(([a], [b]) =>
      a.localeCompare(b)
    );
    const signaturePayload = `${TARGET_URL}${sorted.map(([k, v]) => `${k}${v}`).join("")}`;
    const expectedSignature = await hmacSha1Base64("whsec_twilio_auth_token", signaturePayload);

    expect(req.body).toBe(bodyOverride);
    expect(req.headers["x-twilio-signature"]).toBe(expectedSignature);
  });
});

describe("template-send template selection", () => {
  test("selects non-default template by id", async () => {
    const req = await buildTemplateRequest({
      provider: "stripe",
      template: "invoice.paid",
      secret: SECRET,
      targetUrl: TARGET_URL,
    });
    expect(req.body).toContain('"type":"invoice.paid"');
  });

  test("event override changes the event in body", async () => {
    const req = await buildTemplateRequest({
      provider: "github",
      secret: SECRET,
      targetUrl: TARGET_URL,
      event: "custom_event",
    });
    expect(req.headers["x-github-event"]).toBe("custom_event");
  });

  test("body override replaces generated payload", async () => {
    const customBody = { custom: "data", amount: 42 };
    const req = await buildTemplateRequest({
      provider: "stripe",
      secret: SECRET,
      targetUrl: TARGET_URL,
      bodyOverride: customBody,
    });
    expect(JSON.parse(req.body)).toEqual(customBody);
    expect(req.headers["content-type"]).toBe("application/json; charset=utf-8");
    // Still gets signed
    expect(req.headers["stripe-signature"]).toMatch(/^t=\d+,v1=[a-f0-9]+$/);
  });
});
