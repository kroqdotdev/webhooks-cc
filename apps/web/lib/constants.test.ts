import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("WEBHOOK_BASE_URL", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllEnvs());

  it("is the receiver's address, as given", async () => {
    vi.stubEnv("NEXT_PUBLIC_WEBHOOK_URL", "https://go.example.com");
    const { WEBHOOK_BASE_URL, getWebhookUrl } = await import("./constants");
    expect(WEBHOOK_BASE_URL).toBe("https://go.example.com");
    expect(getWebhookUrl("demo-1")).toBe("https://go.example.com/w/demo-1");
  });

  it.each(["", "go.example.com"])("refuses to load with %j, no URL", async (value) => {
    vi.stubEnv("NEXT_PUBLIC_WEBHOOK_URL", value);
    await expect(import("./constants")).rejects.toThrow("NEXT_PUBLIC_WEBHOOK_URL");
  });
});
