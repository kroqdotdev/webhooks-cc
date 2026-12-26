import { describe, expect, test } from "vitest";

import { deriveWebhookDetection } from "./webhook-detection";

describe("deriveWebhookDetection", () => {
  test("derives header-based provider and body-based event metadata", () => {
    expect(
      deriveWebhookDetection({
        headers: {
          "stripe-signature": "t=1700000000,v1=abc123",
          "content-type": "application/json",
        },
        body: '{"type":"checkout.session.completed"}',
      })
    ).toEqual({
      detectedProvider: "stripe",
      detectedEvent: "checkout.session.completed",
    });
  });

  test("returns null metadata when no provider matches", () => {
    expect(
      deriveWebhookDetection({
        headers: {
          "content-type": "application/json",
        },
        body: '{"ok":true}',
      })
    ).toEqual({
      detectedProvider: null,
      detectedEvent: null,
    });
  });
});
