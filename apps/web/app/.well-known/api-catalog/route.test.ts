// publicEnv() validates the whole public schema on first use and is
// memoized, so pin the app URL and give the other required values dummies.
process.env.NEXT_PUBLIC_APP_URL = "https://webhooks.cc";
process.env.NEXT_PUBLIC_WEBHOOK_URL ??= "https://go.webhooks.cc";
process.env.NEXT_PUBLIC_SUPABASE_URL ??= "https://example.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= "test-anon-key";

import { describe, expect, it } from "vitest";
import { GET, HEAD } from "./route";

const APP = "https://webhooks.cc";
const PROFILE = 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"';

type Target = { href: string; type?: string };
type Context = { anchor: string } & Record<string, Target[] | string>;

async function linkset(): Promise<Context[]> {
  const body = await (await GET()).json();
  return body.linkset;
}

describe("/.well-known/api-catalog (RFC 9727)", () => {
  it("answers GET with a linkset carrying the RFC 9727 profile", async () => {
    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(PROFILE);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("link")).toBe(
      `<${APP}/.well-known/api-catalog>; rel="api-catalog"`
    );
  });

  it("answers HEAD with the api-catalog relation and no body", async () => {
    const response = await HEAD();

    expect(response.status).toBe(200);
    expect(response.headers.get("link")).toContain('rel="api-catalog"');
    expect(response.headers.get("content-type")).toBe(PROFILE);
    expect(response.body).toBeNull();
  });

  it("writes every relation as an array of target objects (RFC 9264 section 4.2)", async () => {
    for (const ctx of await linkset()) {
      for (const [relation, value] of Object.entries(ctx)) {
        if (relation === "anchor") continue;
        expect(Array.isArray(value), relation).toBe(true);
        for (const target of value as Target[]) expect(target.href).toMatch(/^https:\/\//);
      }
    }
  });
});
