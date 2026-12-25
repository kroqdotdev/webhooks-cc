import { describe, expect, test } from "vitest";
import { HIGHLIGHT_MAX_CHARS, highlightBody, isTooLongToHighlight } from "./highlight";

describe("highlightBody", () => {
  test("colours a body up to the limit", () => {
    const xml = "<a>".padEnd(HIGHLIGHT_MAX_CHARS, "x");
    expect(highlightBody(xml, "xml")).toContain('class="token tag"');
    expect(isTooLongToHighlight(xml, "xml")).toBe(false);
  });

  test("past it, gives the whole text with no elements, still escaped", () => {
    const item = '<item id="1"><b>&amp;</b></item>\n';
    const xml = item.repeat(Math.ceil((HIGHLIGHT_MAX_CHARS + 1) / item.length));
    const html = highlightBody(xml, "xml");
    expect(isTooLongToHighlight(xml, "xml")).toBe(true);
    expect(html).not.toContain("<");
    const text = html
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");
    expect(text).toBe(xml);
  });

  test("a format without colours is never called too long for them", () => {
    expect(isTooLongToHighlight("x".repeat(HIGHLIGHT_MAX_CHARS + 1), "text")).toBe(false);
  });
});
