import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const posthog = vi.hoisted(() => ({
  startPostHogErrors: vi.fn(() => true),
  capturePostHogLog: vi.fn(),
}));
vi.mock("./observability-posthog", () => posthog);

import { APP_VERSION } from "./changelog";
import { redactEmails, redactEvent, redactText } from "./observability-redact";
import { startObservability } from "./observability-start";

const originals = {
  error: console.error,
  warn: console.warn,
  info: console.info,
  log: console.log,
};

beforeEach(() => {
  vi.clearAllMocks();
  for (const level of ["error", "warn", "info", "log"] as const) console[level] = vi.fn();
});

afterEach(() => {
  Object.assign(console, originals);
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("startObservability", () => {
  it("starts the client with the release and sends it redacted lines", () => {
    vi.stubEnv("GIT_SHA", "0123456789abcdef0123");
    expect(startObservability()).toBe(true);
    expect(posthog.startPostHogErrors).toHaveBeenCalledWith({
      environment: "test",
      release: `webhooks-web@${APP_VERSION}+0123456789ab`,
    });
    console.warn("no answer for a@b.example");
    console.info('[audit] {"action":"team.invite"}');
    expect(posthog.capturePostHogLog.mock.calls).toEqual([["warn", "no answer for [email]"]]);
  });

  it("leaves the console alone without a PostHog key", () => {
    posthog.startPostHogErrors.mockReturnValueOnce(false);
    const shown = console.error;
    expect(startObservability()).toBe(false);
    expect(console.error).toBe(shown);
  });

  it("takes the environment from POSTHOG_ENVIRONMENT", () => {
    vi.stubEnv("POSTHOG_ENVIRONMENT", "staging");
    startObservability();
    expect(posthog.startPostHogErrors).toHaveBeenCalledWith(
      expect.objectContaining({ environment: "staging" })
    );
  });

  it("sends console error, warn and info lines as log lines, and not console.log", () => {
    const shown = { error: console.error, info: console.info, log: console.log };
    startObservability();
    console.error("Failed to list endpoints:", { code: "57014" });
    console.info("[forwarding] alive claimed=%d", 3);
    console.log("[dev-email] to=someone");
    expect(shown.error).toHaveBeenCalledWith("Failed to list endpoints:", { code: "57014" });
    expect(posthog.capturePostHogLog).toHaveBeenCalledWith(
      "error",
      "Failed to list endpoints: { code: '57014' }"
    );
    expect(posthog.capturePostHogLog).toHaveBeenCalledWith("info", "[forwarding] alive claimed=3");
    expect(shown.log).toHaveBeenCalledWith("[dev-email] to=someone");
    expect(posthog.capturePostHogLog).toHaveBeenCalledTimes(2);
  });

  it("caps the lines a minute and says how many it kept back", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    startObservability();
    for (let i = 0; i < 605; i++) console.warn("slow");
    expect(posthog.capturePostHogLog).toHaveBeenCalledTimes(600);
    vi.setSystemTime(60_000);
    console.warn("slow");
    expect(posthog.capturePostHogLog).toHaveBeenCalledWith(
      "warn",
      "5 log lines were not sent last minute"
    );
    expect(posthog.capturePostHogLog).toHaveBeenLastCalledWith("warn", "slow");
  });

  it("keeps audit rows out and replaces email addresses", () => {
    startObservability();
    console.info('[audit] {"action":"team.invite","metadata":{"invited_email":"a@b.example"}}');
    console.error("[audit] insert failed:", "timeout");
    console.error("duplicate key: Key (email)=(Someone.Else+x@mail.example.co.uk) exists");
    expect(posthog.capturePostHogLog).not.toHaveBeenCalledWith("info", expect.anything());
    expect(posthog.capturePostHogLog).toHaveBeenCalledWith(
      "error",
      "[audit] insert failed: timeout"
    );
    expect(posthog.capturePostHogLog).toHaveBeenCalledWith(
      "error",
      "duplicate key: Key (email)=([email]) exists"
    );
  });
});

describe("redaction", () => {
  it("replaces addresses in text and anywhere in an event", () => {
    expect(redactEmails("to a.b@c.example and x@y.io")).toBe("to [email] and [email]");
    expect(redactEmails("no address @ here, user@localhost")).toBe(
      "no address @ here, user@localhost"
    );
    const event = {
      message: "Failed: user@example.com",
      extra: { detail: { details: "Key (email)=(user@example.com)" } },
      breadcrumbs: [{ message: "sent to team@example.org" }],
    };
    expect(redactEvent(event)).toEqual({
      message: "Failed: [email]",
      extra: { detail: { details: "Key (email)=([email])" } },
      breadcrumbs: [{ message: "sent to [email]" }],
    });
  });

  it("drops URL queries and fragments from any text, and keeps the rest", () => {
    expect(redactText("Request to /go?token=secret failed")).toBe("Request to /go failed");
    expect(redactText("GET https://api.example.com/rest/v1/x?slug=eq.abc&select=* 500")).toBe(
      "GET https://api.example.com/rest/v1/x 500"
    );
    expect(redactText("at f (https://webhooks.cc/_next/a.js?dpl=1:3:4)")).toBe(
      "at f (https://webhooks.cc/_next/a.js)"
    );
    expect(redactText("plain text, no URL, 3 > 2")).toBe("plain text, no URL, 3 > 2");
    expect(redactText("GET https://webhooks.cc/s/AbCdEfGhIjKlMnOpQrStUv 500")).toBe(
      "GET https://webhooks.cc/s/[token] 500"
    );
    expect(
      redactEvent({ request: { headers: { Referer: "https://webhooks.cc/go?slug=abc" } } })
    ).toEqual({ request: { headers: { Referer: "https://webhooks.cc/go" } } });
    expect(redactEvent({ value: 'line one\nfrom /a?x=1 "quoted"' })).toEqual({
      value: 'line one\nfrom /a "quoted"',
    });
  });
});
