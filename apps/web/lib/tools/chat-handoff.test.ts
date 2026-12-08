import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearChatHandoff,
  isChatWebhookUrl,
  parseChatHandoff,
  readChatHandoff,
  restoreChatHandoff,
  saveChatHandoff,
} from "./chat-handoff";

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
    expect(
      parseChatHandoff(JSON.stringify({ ...entry, id: "a-1", expiresAt: now + 1 }), now)
    ).toEqual({ ...entry, id: "a-1", expiresAt: now + 1 });
    // One saved before hand-offs had an id still reads, with none.
    expect(parseChatHandoff(JSON.stringify({ ...entry, expiresAt: now + 1 }), now)?.id).toBe("");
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

describe("hand-off storage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubStorage() {
    const items = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => void items.set(key, value),
        removeItem: (key: string) => void items.delete(key),
      },
    });
    return items;
  }

  it("removes an expired hand-off when it is read", () => {
    const items = stubStorage();
    expect(saveChatHandoff({ provider: "discord", url: DISCORD, tool: "t" }, 0)).toBe("saved");
    expect(readChatHandoff(60 * 60 * 1000 + 1)).toBeNull();
    expect(items.size).toBe(0);
  });

  it("puts a taken hand-off back with its own expiry", () => {
    stubStorage();
    saveChatHandoff({ provider: "slack", url: SLACK, tool: "t" }, 1_000);
    const taken = readChatHandoff(2_000);
    expect(taken).not.toBeNull();
    clearChatHandoff();
    expect(readChatHandoff(2_000)).toBeNull();
    expect(restoreChatHandoff(taken!)).toBe(true);
    expect(readChatHandoff(2_000)).toEqual(taken);
    expect(readChatHandoff(1_000 + 60 * 60 * 1000 + 1)).toBeNull();
  });

  it("never removes or overwrites a newer hand-off from another tester", () => {
    stubStorage();
    const now = Date.now();
    saveChatHandoff({ provider: "slack", url: SLACK, tool: "t" }, now);
    const taken = readChatHandoff(now)!;
    // Another tab saves a Discord hand-off meanwhile.
    clearChatHandoff();
    saveChatHandoff({ provider: "discord", url: DISCORD, tool: "t" }, now);
    clearChatHandoff(taken);
    expect(readChatHandoff(now)?.url).toBe(DISCORD);
    expect(restoreChatHandoff(taken)).toBe(false);
    expect(readChatHandoff(now)?.url).toBe(DISCORD);
    clearChatHandoff(readChatHandoff(now)!);
    expect(readChatHandoff(now)).toBeNull();
  });

  it("tells two hand-offs for the same URL apart", () => {
    stubStorage();
    const now = Date.now();
    saveChatHandoff({ provider: "slack", url: SLACK, tool: "t" }, now);
    const older = readChatHandoff(now)!;
    saveChatHandoff({ provider: "slack", url: SLACK, tool: "t" }, now);
    const newer = readChatHandoff(now)!;
    expect(newer.id).not.toBe(older.id);
    clearChatHandoff(older);
    expect(readChatHandoff(now)).toEqual(newer);
    clearChatHandoff(newer);
    expect(readChatHandoff(now)).toBeNull();
  });
});
