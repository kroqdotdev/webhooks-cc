import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const posthog = vi.hoisted(() => ({ init: vi.fn() }));
vi.mock("posthog-js", () => ({ default: posthog }));

import { initPostHog } from "./posthog-init";

type Options = {
  capture_exceptions: unknown;
  before_send: (event: unknown) => { properties: Record<string, unknown> } | null;
};

const event = {
  uuid: "u1",
  event: "$exception",
  properties: { $exception_list: [{ type: "TypeError", value: "boom for a@b.example" }] },
};

function visit(pathname: string) {
  vi.stubGlobal("window", { location: { pathname, host: "webhooks.cc" } });
  vi.stubGlobal("document", { querySelector: () => null, title: "" });
}

beforeEach(() => vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "phc_test"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("initPostHog", () => {
  it("starts once, sends no error from /ops and leaves capturing errors to us", () => {
    visit("/pricing");
    initPostHog();
    initPostHog();
    expect(posthog.init).toHaveBeenCalledTimes(1);
    const options = posthog.init.mock.calls[0][1] as Options;
    expect(options.capture_exceptions).toBe(false);

    const sent = options.before_send(event);
    expect(JSON.stringify(sent)).toContain("boom for [email]");
    visit("/ops/reports");
    expect(options.before_send(event)).toBeNull();
  });
});
