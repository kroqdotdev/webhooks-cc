import { vi } from "vitest";
import { WebhooksCC } from "../client";
import type { ClientOptions, Request } from "../types";

export const BASE_URL = "https://test.webhooks.cc";

export function testClient(options: Partial<ClientOptions> = {}) {
  return new WebhooksCC({ apiKey: "whcc_testkey123", baseUrl: BASE_URL, ...options });
}

/** A fake API answer: a plain object, since a real Response can be read only once. */
export function answer(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json", ...headers }),
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}

/** A fetch, or the reading of a body, that never ends until it is aborted. */
export function hang({ signal }: { signal: AbortSignal }): Promise<never> {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort);
  });
}

/** What `pending` came to within `ms` of fake time, or "pending". */
export async function settledAfter(pending: Promise<unknown>, ms: number): Promise<unknown> {
  let outcome: unknown = "pending";
  void pending.then(
    (value) => (outcome = value),
    (error: unknown) => (outcome = error)
  );
  await vi.advanceTimersByTimeAsync(ms);
  return outcome;
}

export function makeRequest(overrides: Partial<Request> = {}): Request {
  return {
    id: "r1",
    endpointId: "ep1",
    method: "POST",
    path: "/",
    headers: {},
    queryParams: {},
    ip: "127.0.0.1",
    size: 0,
    receivedAt: Date.now(),
    ...overrides,
  };
}
