import { describe, expect, it } from "vitest";
import { isChatWebhookUrl, parseChatHandoff } from "./chat-handoff";

const DISCORD = "https://discord.com/api/webhooks/123456789012345678/abcDEF_-123";
const SLACK = "https://hooks.slack.com/services/T000/B000/XXXX";

describe("isChatWebhookUrl", () => {
  it("accepts the providers' webhook URLs", () => {
    expect(isChatWebhookUrl("discord", DISCORD)).toBe(true);
    expect(isChatWebhookUrl("discord", "https://discordapp.com/api/v10/webhooks/1/x")).toBe(true);
    expect(isChatWebhookUrl("discord", "https://canary.discord.com/api/webhooks/1/x")).toBe(true);
    expect(isChatWebhookUrl("slack", SLACK)).toBe(true);
    expect(isChatWebhookUrl("discord", `${DISCORD}?thread_id=123456789012345678`)).toBe(true);
  });

  it("refuses anything else", () => {
    expect(isChatWebhookUrl("discord", SLACK)).toBe(false);
    expect(isChatWebhookUrl("slack", DISCORD)).toBe(false);
    expect(isChatWebhookUrl("discord", "http://discord.com/api/webhooks/1/x")).toBe(false);
    expect(isChatWebhookUrl("discord", "https://discord.com.evil.example/api/webhooks/1/x")).toBe(
      false
    );
    expect(isChatWebhookUrl("discord", `${DISCORD}?wait=true`)).toBe(false);
    expect(isChatWebhookUrl("discord", `${DISCORD}?thread_id=1&wait=true`)).toBe(false);
  });
});

describe("parseChatHandoff", () => {
  const now = 1_000_000;
  const entry = { provider: "discord", url: DISCORD, tool: "discord-webhook-tester" };

  it("reads a live hand-off", () => {
    expect(parseChatHandoff(JSON.stringify({ ...entry, expiresAt: now + 1 }), now)).toEqual({
      ...entry,
      expiresAt: now + 1,
    });
  });

  it("drops an expired, broken or mismatched one", () => {
    expect(parseChatHandoff(JSON.stringify({ ...entry, expiresAt: now }), now)).toBeNull();
    expect(parseChatHandoff("{", now)).toBeNull();
    expect(parseChatHandoff(null, now)).toBeNull();
    expect(
      parseChatHandoff(JSON.stringify({ ...entry, provider: "slack", expiresAt: now + 1 }), now)
    ).toBeNull();
    expect(
      parseChatHandoff(JSON.stringify({ ...entry, tool: "<x>", expiresAt: now + 1 }), now)
    ).toBeNull();
  });
});
