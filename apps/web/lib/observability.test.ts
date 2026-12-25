import { afterEach, beforeEach, describe as group, expect, it, vi } from "vitest";

const posthog = vi.hoisted(() => ({ capturePostHogError: vi.fn() }));
vi.mock("@/lib/observability-posthog", () => posthog);

import { admit, describe, reportError, reportRequestError, resetThrottle } from "./observability";

const sent = () => posthog.capturePostHogError.mock.calls;

beforeEach(() => {
  resetThrottle();
  posthog.capturePostHogError.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

group("admit", () => {
  it("lets one event a minute through per site and counts the rest", () => {
    expect(admit("a", 0)).toEqual({ send: true, suppressed: 0 });
    expect(admit("a", 1_000)).toEqual({ send: false, suppressed: 0 });
    expect(admit("a", 59_999)).toEqual({ send: false, suppressed: 0 });
    expect(admit("b", 1_000)).toEqual({ send: true, suppressed: 0 });
    expect(admit("a", 60_000)).toEqual({ send: true, suppressed: 2 });
    expect(admit("a", 120_000)).toEqual({ send: true, suppressed: 0 });
  });
});

group("describe", () => {
  it("reads a query error's message and code", () => {
    expect(describe({ message: "relation does not exist", code: "42P01" })).toBe(
      "relation does not exist (42P01)"
    );
  });

  it("falls back to JSON, then to String", () => {
    expect(describe({ statusCode: 502 })).toBe('{"statusCode":502}');
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(describe(cycle)).toBe("[object Object]");
    expect(describe("plain")).toBe("plain");
  });
});

group("reportError", () => {
  it("logs the line as before and reports an Error grouped by its site", () => {
    const error = new Error("connection reset");
    reportError("Failed to list endpoints", error, { teamId: "t1" });
    expect(console.error).toHaveBeenCalledWith("Failed to list endpoints:", error, {
      teamId: "t1",
    });
    expect(sent()).toEqual([
      [
        error,
        {
          fingerprint: "Failed to list endpoints",
          properties: { teamId: "t1", where: "Failed to list endpoints" },
        },
      ],
    ]);
  });

  it("reports a value that is not an Error as one, with the value as detail", () => {
    const detail = { message: "timeout", code: "57014" };
    reportError("Failed to count deliveries", detail);
    const [error, context] = sent()[0];
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("Failed to count deliveries: timeout (57014)");
    expect(context).toEqual({
      fingerprint: "Failed to count deliveries",
      properties: { where: "Failed to count deliveries", detail },
    });
  });

  it("reports a bare message", () => {
    reportError("[blog-api] BLOG_API_SECRET is not configured");
    expect(console.error).toHaveBeenCalledWith("[blog-api] BLOG_API_SECRET is not configured");
    const [error, context] = sent()[0];
    expect(error.message).toBe("[blog-api] BLOG_API_SECRET is not configured");
    expect(context.properties).toEqual({ where: "[blog-api] BLOG_API_SECRET is not configured" });
  });

  it("logs every time but sends once a minute, with the count held back", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    for (let i = 0; i < 5; i++) reportError("[redis] connection error", new Error("ECONNREFUSED"));
    expect(console.error).toHaveBeenCalledTimes(5);
    expect(posthog.capturePostHogError).toHaveBeenCalledTimes(1);

    vi.setSystemTime(60_000);
    reportError("[redis] connection error", new Error("ECONNREFUSED"));
    expect(posthog.capturePostHogError).toHaveBeenCalledTimes(2);
    expect(sent()[1][1].properties).toEqual({ where: "[redis] connection error", suppressed: 4 });
  });
});

group("reportRequestError", () => {
  it("tags the route pattern and method, never the path", () => {
    const error = Object.assign(new Error("boom"), { digest: "123" });
    reportRequestError(
      error,
      { method: "GET" },
      { routePath: "/api/stream/[slug]", routeType: "route" }
    );
    expect(sent()).toEqual([
      [
        error,
        {
          properties: {
            route: "/api/stream/[slug]",
            routeType: "route",
            method: "GET",
            digest: "123",
          },
        },
      ],
    ]);
  });

  it("throttles by route and error type, whatever the message says", () => {
    const context = { routePath: "/api/endpoints/[slug]", routeType: "route" };
    reportRequestError(new Error("no row for abc"), { method: "GET" }, context);
    reportRequestError(new Error("no row for xyz"), { method: "GET" }, context);
    reportRequestError(new RangeError("too big"), { method: "GET" }, context);
    expect(posthog.capturePostHogError).toHaveBeenCalledTimes(2);
  });

  it("leaves out Next refusing a router state header, which is the sender's fault", () => {
    reportRequestError(
      new Error("The router state header was sent but could not be parsed."),
      { method: "GET" },
      { routePath: "/dashboard/page", routeType: "render" }
    );
    expect(posthog.capturePostHogError).not.toHaveBeenCalled();
  });
});
