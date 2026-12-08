import { describe, expect, it, vi } from "vitest";
import {
  connectChatChannel,
  defaultEndpointName,
  forwardingSettingsHref,
  maskChatWebhookUrl,
  type ConnectApi,
} from "./chat-connect";

// Made up: no webhook has these ids or secrets.
const DISCORD = "https://discord.com/api/webhooks/123456789012345678/abcDEF123_-xyz";
const SLACK = "https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX";

function api(overrides: Partial<ConnectApi> = {}) {
  return {
    createEndpoint: vi.fn(async () => ({ slug: "new-slug" })),
    createDestination: vi.fn(async () => ({ id: "dest-1" })),
    deleteEndpoint: vi.fn(async () => {}),
    ...overrides,
  } satisfies ConnectApi;
}

describe("maskChatWebhookUrl", () => {
  it("hides the secret and keeps what names the webhook", () => {
    expect(maskChatWebhookUrl(DISCORD)).toBe(
      "discord.com/api/webhooks/123456789012345678/••••••••"
    );
    expect(maskChatWebhookUrl(SLACK)).toBe("hooks.slack.com/services/T00000000/B00000000/••••••••");
    expect(maskChatWebhookUrl(`${DISCORD}?thread_id=223456789012345678`)).toBe(
      "discord.com/api/webhooks/123456789012345678/••••••••?thread_id=223456789012345678"
    );
    expect(maskChatWebhookUrl(SLACK)).not.toContain("XXXX");
    expect(maskChatWebhookUrl("not a url")).toBe("(hidden)");
  });
});

describe("connectChatChannel", () => {
  it("makes the endpoint, then a destination that posts to the channel", async () => {
    const calls = api();
    const outcome = await connectChatChannel(
      calls,
      { provider: "discord", url: DISCORD },
      " Deploys "
    );
    expect(outcome).toEqual({ ok: true, slug: "new-slug", destinationId: "dest-1" });
    expect(calls.createEndpoint).toHaveBeenCalledWith("Deploys");
    expect(calls.createDestination).toHaveBeenCalledWith("new-slug", {
      url: DISCORD,
      name: "Discord channel",
      http: true,
      email: true,
      format: "auto",
    });
    expect(calls.deleteEndpoint).not.toHaveBeenCalled();
  });

  it("names an unnamed endpoint after the provider", async () => {
    const calls = api();
    await connectChatChannel(calls, { provider: "slack", url: SLACK }, "  ");
    expect(calls.createEndpoint).toHaveBeenCalledWith(defaultEndpointName("slack"));
    expect(defaultEndpointName("slack")).toBe("Slack alerts");
  });

  it("stops before anything is made when the endpoint is refused", async () => {
    const calls = api({
      createEndpoint: vi.fn(async () => {
        throw new Error("Rate limit exceeded");
      }),
    });
    const outcome = await connectChatChannel(calls, { provider: "slack", url: SLACK }, "x");
    expect(outcome).toEqual({ ok: false, step: "endpoint", message: "Rate limit exceeded" });
    expect(calls.createDestination).not.toHaveBeenCalled();
  });

  it("removes the endpoint again when the channel cannot be added", async () => {
    const calls = api({
      createDestination: vi.fn(async () => {
        throw new Error("The URL must use https.");
      }),
    });
    const outcome = await connectChatChannel(calls, { provider: "discord", url: DISCORD }, "x");
    expect(outcome).toEqual({
      ok: false,
      step: "destination",
      message: "The URL must use https.",
      leftEndpoint: null,
    });
    expect(calls.deleteEndpoint).toHaveBeenCalledWith("new-slug");
  });

  it("says which endpoint is left when removing it fails too", async () => {
    const calls = api({
      createDestination: vi.fn(async () => {
        throw new Error("Internal server error");
      }),
      deleteEndpoint: vi.fn(async () => {
        throw new Error("offline");
      }),
    });
    const outcome = await connectChatChannel(calls, { provider: "discord", url: DISCORD }, "x");
    expect(outcome).toEqual({
      ok: false,
      step: "destination",
      message: "Internal server error",
      leftEndpoint: "new-slug",
    });
    expect(forwardingSettingsHref("new-slug")).toBe(
      "/dashboard?endpoint=new-slug&view=settings&section=forwarding"
    );
  });
});
