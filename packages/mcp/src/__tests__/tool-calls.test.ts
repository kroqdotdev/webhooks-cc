import { describe, expect, it, vi } from "vitest";
import { TOOL_HEADER, namingToolCalls, runAsTool } from "../tool-calls";

function recorder() {
  const seen: { url: string; tool: string | null; own?: string }[] = [];
  const base = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    const own = headers.get("x-a");
    seen.push({ url, tool: headers.get(TOOL_HEADER), ...(own ? { own } : {}) });
    return new Response("{}");
  }) as unknown as typeof fetch;
  return { seen, fetch: namingToolCalls(base, "https://webhooks.cc") };
}

describe("namingToolCalls", () => {
  it("names the tool on its first API call only", async () => {
    const { seen, fetch } = recorder();
    await runAsTool("wait_for_request", async () => {
      await fetch("https://webhooks.cc/api/endpoints/abc");
      await fetch("https://webhooks.cc/api/requests?slug=abc");
    });
    expect(seen.map((s) => s.tool)).toEqual(["wait_for_request", null]);
  });

  it("names each tool call apart, also when they run at once", async () => {
    const { seen, fetch } = recorder();
    await Promise.all([
      runAsTool("get_request", () => fetch("https://webhooks.cc/api/requests/1")),
      runAsTool("list_endpoints", () => fetch("https://webhooks.cc/api/endpoints")),
    ]);
    expect(seen.map((s) => s.tool).sort()).toEqual(["get_request", "list_endpoints"]);
  });

  it("leaves other hosts and calls outside a tool alone, and keeps the caller's headers", async () => {
    const { seen, fetch } = recorder();
    await fetch("https://webhooks.cc/api/endpoints");
    await runAsTool("send_to", async () => {
      await fetch("https://example.test/hook");
      await fetch(new Request("https://webhooks.cc/api/send", { headers: { "x-a": "1" } }));
    });
    expect(seen).toEqual([
      { url: "https://webhooks.cc/api/endpoints", tool: null },
      { url: "https://example.test/hook", tool: null },
      { url: "https://webhooks.cc/api/send", tool: "send_to", own: "1" },
    ]);
  });
});
