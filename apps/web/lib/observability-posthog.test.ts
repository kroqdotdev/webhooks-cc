import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  admitException,
  capturePostHogError,
  capturePostHogLog,
  resetPostHogErrors,
  startPostHogErrors,
} from "./observability-posthog";

// The real posthog-node client against a stubbed network: what matters is
// what leaves the process.
type Sent = { url: string; body: string };
let sent: Sent[] = [];

async function bodyText(body: unknown): Promise<string> {
  if (typeof body === "string") return body;
  const bytes = new Uint8Array(await new Response(body as BodyInit).arrayBuffer());
  if (bytes[0] !== 0x1f) return new TextDecoder().decode(bytes);
  const { gunzipSync } = await import("node:zlib");
  return gunzipSync(bytes).toString("utf8");
}

beforeEach(() => {
  sent = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      sent.push({ url: String(url), body: await bodyText(init.body) });
      return Response.json({});
    })
  );
});

afterEach(() => {
  resetPostHogErrors();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function start(): boolean {
  vi.stubEnv("POSTHOG_KEY", "phc_test");
  return startPostHogErrors({ environment: "staging", release: "webhooks-web@1.2.3+abc" });
}

async function flush() {
  const client = (globalThis as unknown as { __posthogErrors: { shutdown(): Promise<void> } })
    .__posthogErrors;
  await client.shutdown();
}

describe("startPostHogErrors", () => {
  it("does nothing without a key", () => {
    vi.stubEnv("POSTHOG_KEY", " ");
    expect(startPostHogErrors({ release: "x" })).toBe(false);
    capturePostHogError(new Error("nobody hears"));
    capturePostHogLog("error", "nobody hears");
    expect(sent).toEqual([]);
  });

  it("sends an error with its group, release and extras, redacted and without a person", async () => {
    expect(start()).toBe(true);
    capturePostHogError(new Error("no user\nsomeone@example.com at /go?slug=abc"), {
      fingerprint: "Failed to list endpoints",
      properties: { teamId: "t1", detail: { hint: "mail a@b.example" } },
    });
    await flush();
    const events = sent
      .filter((request) => !request.url.includes("/logs"))
      .flatMap((request) => JSON.parse(request.body).batch ?? []);
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event.event).toBe("$exception");
    expect(event.distinct_id).toBe("webhooks-web");
    expect(event.options.process_person_profile).toBe(false);
    expect(event.properties).toMatchObject({
      $exception_fingerprint: "Failed to list endpoints",
      $exception_level: "error",
      service: "webhooks-web",
      environment: "staging",
      release: "webhooks-web@1.2.3+abc",
      teamId: "t1",
      detail: { hint: "mail [email]" },
    });
    expect(event.properties.$exception_list[0]).toMatchObject({
      type: "Error",
      value: "no user\n[email] at /go",
    });
    expect(JSON.stringify(sent)).not.toContain("example.com");
  });

  it("sends a log line to PostHog's logs with the service", async () => {
    start();
    capturePostHogLog("warn", "slow answer for a@b.example");
    await flush();
    const logs = sent.filter((request) => request.url.includes("/logs"));
    expect(logs).toHaveLength(1);
    expect(logs[0].url).toMatch(/^https:\/\/eu\.i\.posthog\.com\//);
    expect(logs[0].body).toContain("slow answer for [email]");
    expect(logs[0].body).toContain("webhooks-web");
  });
});

describe("admitException", () => {
  const event = (handled: boolean, type = "TypeError", lineno = 7) => ({
    $exception_list: [
      {
        type,
        mechanism: { handled },
        stacktrace: { frames: [{ filename: "outer.js" }, { filename: "a.js", lineno, colno: 1 }] },
      },
    ],
  });

  it("lets an uncaught error out once a minute per type and place", () => {
    expect(admitException(event(false), 0)).toBe(true);
    expect(admitException(event(false), 59_999)).toBe(false);
    expect(admitException(event(false, "RangeError"), 59_999)).toBe(true);
    expect(admitException(event(false, "TypeError", 8), 59_999)).toBe(true);
    expect(admitException(event(false), 60_000)).toBe(true);
  });

  it("bounds how many different ones go out", () => {
    const sent = Array.from({ length: 50 }, (_, i) => admitException(event(false, `E${i}`), 0));
    expect(sent.filter(Boolean)).toHaveLength(20);
  });

  it("leaves reported errors and other events alone", () => {
    for (let i = 0; i < 3; i++) expect(admitException(event(true), 0)).toBe(true);
    expect(admitException({}, 0)).toBe(true);
  });
});
