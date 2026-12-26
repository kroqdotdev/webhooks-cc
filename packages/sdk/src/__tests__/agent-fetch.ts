import { vi } from "vitest";

type Answer = { status: number; body?: unknown; headers?: Record<string, string> };
export type Route = (url: URL, init: RequestInit) => Answer | undefined;

/** Answers fetch calls from a list of handlers; unmatched calls fail the test. */
export function mockFetch(...routes: Route[]) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fetchMock = vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    for (const route of routes) {
      const answer = route(url, init);
      if (answer) {
        return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
          status: answer.status,
          headers: { "content-type": "application/json", ...answer.headers },
        });
      }
    }
    throw new Error(`Unexpected fetch ${init.method ?? "GET"} ${url.pathname}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

export function form(init: RequestInit): URLSearchParams {
  return new URLSearchParams(String(init.body));
}
