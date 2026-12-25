import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CONSENT_UNANSWERED_ATTRIBUTE } from "@/lib/analytics-consent-early";
import { CookieConsent } from "./cookie-consent";

describe("the cookie banner in a page's HTML", () => {
  const html = renderToStaticMarkup(<CookieConsent />);

  it("is there with both answers, for the script after it to show", () => {
    expect(html).toContain("Analytics, for us only");
    expect(html).toContain('data-consent-choice="denied"');
    expect(html).toContain('data-consent-choice="granted"');
  });

  it("is hidden until that script shows it, so not at all without JavaScript", () => {
    const [tag] = html.match(/<div [^>]*role="dialog"[^>]*>/) ?? [""];
    const banner = tag.match(/class="([^"]*)"/)?.[1].split(" ");
    expect(banner).toContain("hidden");
    expect(banner).toContain(`in-${CONSENT_UNANSWERED_ATTRIBUTE}:block`);
  });

  it("announces nothing yet", () => {
    expect(html).toMatch(/<p aria-live="polite" class="sr-only"><\/p>/);
  });
});
