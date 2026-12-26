import { describe, expect, test } from "vitest";

process.env.NEXT_PUBLIC_APP_URL = "https://webhooks.cc";
process.env.NEXT_PUBLIC_WEBHOOK_URL = "https://go.webhooks.cc";
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://supabase.example.test";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";

const routes = {
  "/api/agent/auth": await import("./route"),
  "/api/agent/auth/claim": await import("./claim/route"),
  "/api/agent/auth/claim/confirm": await import("./claim/confirm/route"),
  "/api/agent/auth/claim/verify-otp": await import("./claim/verify-otp/route"),
  "/api/agent/auth/revoke": await import("./revoke/route"),
};

// SDKs and MCP servers of 2026 still call these.
describe("the auth.md v0.1 routes", () => {
  test.each(Object.entries(routes))("%s answers 410 with the way on", async (_path, { POST }) => {
    const response = await POST();
    expect(response.status).toBe(410);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "endpoint_moved",
      error_description: expect.stringContaining("/auth.md"),
      auth_md: "https://webhooks.cc/auth.md",
      upgrade: expect.stringContaining("@webhooks-cc/mcp@latest"),
    });
  });
});
