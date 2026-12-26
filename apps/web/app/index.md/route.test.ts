import "@/tests/env/public";
import { describe, expect, it } from "vitest";
import { GET } from "./route";

describe("GET /index.md (the home page as markdown)", () => {
  it("serves a markdown overview", async () => {
    const response = GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const body = await response.text();
    expect(body).toMatch(/^---\ntitle: /);
    expect(body).toContain("\n# webhooks.cc\n");
  });
});
