import { expect, type Page, type Request, type Route } from "@playwright/test";

/** Lets the page read a stubbed answer, as the providers themselves do. */
export const CORS = { "access-control-allow-origin": "*" };

/** Every request the page makes, so a test can say where what was typed went. */
export function watchRequests(page: Page): Request[] {
  const requests: Request[] = [];
  page.on("request", (request) => requests.push(request));
  return requests;
}

/**
 * Nothing typed into a tool may reach webhooks.cc: no request to the app's
 * own origin (or anywhere but the provider) carries a secret, in its URL or
 * its body.
 */
export function expectNothingLeaked(
  requests: Request[],
  secrets: string[],
  providerOrigin: string | null
) {
  for (const request of requests) {
    const url = request.url();
    if (new URL(url).origin === providerOrigin) continue;
    const sent = `${url}\n${request.postData() ?? ""}`;
    for (const secret of secrets) {
      expect(sent, `${request.method()} ${url}`).not.toContain(secret);
    }
  }
}

/**
 * Answers the requests to `pattern` and returns them. Preflights never get
 * here: Playwright answers those of a routed request itself, without an event,
 * so no test can prove that one works or that none was sent (`ownHeaders()`
 * tells whether a browser would have asked).
 */
export async function stub(
  page: Page,
  pattern: string | RegExp,
  answer: (route: Route, request: Request) => Promise<void>
): Promise<Request[]> {
  const seen: Request[] = [];
  await page.route(pattern, async (route) => {
    seen.push(route.request());
    await answer(route, route.request());
  });
  return seen;
}

/**
 * The names of the headers the page set itself. A cross-origin GET without any
 * needs no preflight, nor does a POST with only a form's content-type.
 */
export function ownHeaders(request: Request): string[] {
  return Object.keys(request.headers()).filter(
    (name) => !/^(accept|accept-language|origin|referer|user-agent|sec-.*)$/.test(name)
  );
}
