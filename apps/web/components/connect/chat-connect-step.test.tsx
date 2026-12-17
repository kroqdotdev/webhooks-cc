import { describe, expect, it } from "vitest";
import { CHAT_CONNECT_LABEL } from "./chat-connect";
import { chatConnectFootnote, chatConnectTitle } from "./chat-connect-step";

describe("chat connect step copy", () => {
  it("names the outcome in the person's own channel", () => {
    expect(chatConnectTitle("discord")).toBe(
      "Forward webhooks from your apps to this Discord channel"
    );
    expect(chatConnectTitle("slack")).toBe("Forward webhooks from your apps to this Slack channel");
    expect(CHAT_CONNECT_LABEL).toBe("Forward to this channel");
  });

  it("says an account is needed only to someone signed out, and always that the URL waits for a confirmation", () => {
    expect(chatConnectFootnote(false)).toBe(
      "Needs a free account. After you sign up or sign in, this webhook URL is saved only once you confirm."
    );
    expect(chatConnectFootnote(true)).toBe(
      "This webhook URL is saved only after you confirm on the next page."
    );
  });
});
