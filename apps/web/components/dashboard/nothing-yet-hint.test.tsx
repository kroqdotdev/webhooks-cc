import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { NOTHING_YET_AFTER_MS, NothingYetHint, NothingYetList } from "./nothing-yet-hint";

describe("NothingYetHint", () => {
  it("waits before it shows anything", () => {
    expect(renderToStaticMarkup(<NothingYetHint slug="abc123" />)).toBe("");
    expect(NOTHING_YET_AFTER_MS).toBeGreaterThanOrEqual(60_000);
  });

  it("names the endpoint's path out of analytics' sight and links to the provider steps", () => {
    const html = renderToStaticMarkup(<NothingYetList slug="abc123" />);
    expect(html).toContain("Nothing yet?");
    expect(html).toMatch(/class="ph-no-capture[^"]*">\/w\/abc123</);
    expect(html).toContain('href="/webhooks"');
    expect(html).toContain("Send test request");
  });
});
