import { generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "vitest";
import { detectWebhookInfo } from "../helpers";
import { buildTemplateSendOptions, TEMPLATE_METADATA, TEMPLATE_PROVIDERS } from "../templates";

describe("detectWebhookInfo without the body", () => {
  const ed25519 = generateKeyPairSync("ed25519").privateKey;
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const secretFor = (provider: string) =>
    provider === "discord"
      ? ed25519.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("hex")
      : provider === "adyen"
        ? "ab".repeat(32)
        : provider === "paypal"
          ? String(rsa.export({ format: "pem", type: "pkcs8" }))
          : "whsec_cm91bmR0cmlwLXNlY3JldA==";

  test("never names a provider that some body would deny", async () => {
    const samples: { provider: string; headers: Record<string, string>; body: string }[] = [];
    for (const provider of TEMPLATE_PROVIDERS) {
      const { templates } = TEMPLATE_METADATA[provider];
      for (const template of templates.length > 0 ? templates : [undefined]) {
        const built = await buildTemplateSendOptions("https://example.com/hook", {
          provider,
          ...(template ? { template } : {}),
          secret: secretFor(provider),
        } as Parameters<typeof buildTemplateSendOptions>[1]);
        samples.push({ provider, headers: built.headers ?? {}, body: String(built.body ?? "") });
      }
    }
    expect(new Set(samples.map((s) => s.provider))).toEqual(new Set(TEMPLATE_PROVIDERS));

    // Bodies no template has: Mailgun's other form, Meta's and Resend's own.
    const bodies = [
      ...new Set(samples.map((sample) => sample.body)),
      "",
      "not json",
      "signature=a&token=b&timestamp=1",
      '{"object":"page","entry":[]}',
      '{"type":"email.sent","created_at":"2026-01-01T00:00:00Z","data":{}}',
      '[{"sg_event_id":"1","event":"open"}]',
      '{"meta":{"event_name":"order_created"}}',
      '{"type":"notification_event"}',
    ];
    const named = new Set<string>();
    for (const { headers } of samples) {
      const found = detectWebhookInfo({ headers, bodyOmitted: true });
      if (found === null) continue;
      expect(found.event).toBeNull();
      const { provider } = found;
      named.add(provider);
      for (const contentType of ["application/json", "application/x-www-form-urlencoded"]) {
        for (const body of bodies) {
          expect(detectWebhookInfo({ headers, body, contentType })?.provider).toBe(provider);
        }
      }
    }
    // GitHub, Clerk and the rest share their headers with, or give way to, a
    // provider only the body tells.
    expect([...named].sort()).toEqual([
      "docusign",
      "hubspot",
      "paypal",
      "plaid",
      "square",
      "stripe",
    ]);
  });
});
