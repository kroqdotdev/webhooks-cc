/**
 * Whole waits against a small server of the request list, for
 * conformance/waits.json: what each SDK must return, in how many calls. The
 * server is described in the file's own description; every SDK's tests have
 * one like it, so a change here goes to all of them.
 */
import { WebhooksCC } from "../client";
import { captureDuring } from "../testing";
import type { Request } from "../types";

export interface Capture {
  id: string;
  atMs: number;
  path?: string;
  body?: string;
  kind?: "email";
  /** Fields the capture gets later. */
  late?: { atMs: number; set: Record<string, unknown> };
}

export interface Outcome {
  /** What the wait returns, in order. */
  ids?: string[];
  timesOut?: true;
  /** The matcher's own error reaches the caller. */
  matcherError?: true;
  maxCalls?: number;
  maxMs?: number;
}

export interface Scenario {
  name: string;
  op: "wait";
  via: "waitForAll" | "emails" | "capture";
  server: "holds" | "polls" | "strips" | "blank" | "repeats" | "refuses";
  count: number;
  timeoutMs: number;
  pollMs: number;
  match: { path: string } | { jsonType: string } | { has: string } | null;
  captures: Capture[];
  expected: Outcome;
  /** Where a language's matcher cannot fail, or its error has always reached the caller. */
  expectedIn?: { python?: Outcome; go?: Outcome };
}

const burst = (count: number): Capture[] =>
  Array.from({ length: count }, (_, i) => ({ id: `b${i + 1}`, atMs: 0 }));

const ping: Capture = { id: "ping", atMs: 0, path: "/other", body: "not json" };
const paid: Capture = { id: "paid", atMs: 0, body: '{"type":"paid"}' };
const verdict = { atMs: 700, set: { signatureVerified: true, signingProvider: "stripe" } };

export const SCENARIOS: Scenario[] = (
  [
    {
      name: "a request that matches is returned as it arrives, whatever came before it",
      via: "waitForAll",
      server: "holds",
      pollMs: 1_000,
      match: { path: "/yes" },
      captures: [ping, { id: "yes", atMs: 300, path: "/yes" }],
      // By polling it would come after a second.
      expected: { ids: ["yes"], maxMs: 900, maxCalls: 6 },
    },
    {
      name: "a matcher that fails skips that request only",
      via: "waitForAll",
      server: "holds",
      match: { jsonType: "paid" },
      captures: [ping, paid],
      expected: { ids: ["paid"] },
      expectedIn: { python: { matcherError: true }, go: { ids: ["paid"] } },
    },
    {
      name: "a capture helper's matcher that fails is the caller's to see",
      via: "capture",
      server: "holds",
      match: { jsonType: "paid" },
      captures: [ping, paid],
      expected: { matcherError: true },
      expectedIn: { go: { ids: ["paid"] } },
    },
    {
      name: "a signature verdict that comes late",
      via: "waitForAll",
      server: "holds",
      match: { has: "signingProvider" },
      captures: [{ id: "r1", atMs: 0, late: verdict }],
      expected: { ids: ["r1"], maxCalls: 14 },
    },
    {
      name: "a local app's answer that comes late",
      via: "waitForAll",
      server: "holds",
      match: { has: "liveResponse" },
      captures: [
        { id: "r1", atMs: 0, late: { atMs: 700, set: { liveResponse: { status: 200 } } } },
      ],
      expected: { ids: ["r1"], maxCalls: 14 },
    },
    {
      name: "an email's parse that comes late",
      via: "emails",
      server: "holds",
      match: { has: "parsed" },
      captures: [
        {
          id: "e1",
          atMs: 0,
          kind: "email",
          late: { atMs: 700, set: { parsed: { status: "matched", fields: {} } } },
        },
      ],
      expected: { ids: ["e1"], maxCalls: 14 },
    },
    {
      name: "a capture helper sees a verdict that comes late",
      via: "capture",
      server: "holds",
      match: { has: "signingProvider" },
      captures: [{ id: "r1", atMs: 0, late: verdict }],
      expected: { ids: ["r1"] },
    },
    {
      name: "a capture helper returns the first of many",
      via: "capture",
      server: "holds",
      count: 30,
      match: null,
      captures: burst(150),
      expected: { ids: burst(30).map((capture) => capture.id), maxCalls: 1 },
    },
    {
      name: "a capture helper returns as soon as the first request arrives",
      via: "capture",
      server: "holds",
      pollMs: 1_000,
      match: null,
      captures: [{ id: "r1", atMs: 300 }],
      expected: { ids: ["r1"], maxMs: 900, maxCalls: 2 },
    },
    {
      name: "a capture helper returns as soon as the last request arrives",
      via: "capture",
      server: "holds",
      count: 2,
      pollMs: 1_000,
      match: null,
      captures: [
        { id: "r1", atMs: 0 },
        { id: "r2", atMs: 300 },
      ],
      expected: { ids: ["r1", "r2"], maxMs: 900, maxCalls: 4 },
    },
    {
      name: "a server that repeats itself is polled",
      via: "waitForAll",
      server: "repeats",
      match: { path: "/yes" },
      captures: [ping],
      expected: { timesOut: true, maxCalls: 45 },
    },
    {
      name: "a capture helper polls a server that repeats itself",
      via: "capture",
      server: "repeats",
      count: 2,
      match: null,
      captures: [ping],
      expected: { timesOut: true, maxCalls: 60 },
    },
    {
      name: "a blank cursor is no cursor",
      via: "waitForAll",
      server: "blank",
      match: { path: "/yes" },
      captures: [ping],
      expected: { timesOut: true, maxCalls: 35 },
    },
    {
      name: "an older server is polled",
      via: "waitForAll",
      server: "polls",
      match: { path: "/yes" },
      captures: [ping, { id: "yes", atMs: 300, path: "/yes" }],
      expected: { ids: ["yes"], maxCalls: 12 },
    },
    {
      name: "a proxy that strips the cursor",
      via: "waitForAll",
      server: "strips",
      match: { path: "/yes" },
      captures: [
        { ...ping, atMs: 200 },
        { id: "yes", atMs: 400, path: "/yes" },
      ],
      expected: { ids: ["yes"], maxCalls: 12 },
    },
    {
      name: "a proxy that refuses held calls",
      via: "waitForAll",
      server: "refuses",
      match: null,
      captures: [{ id: "r1", atMs: 200 }],
      expected: { ids: ["r1"], maxCalls: 20 },
    },
    {
      name: "a capture helper behind a proxy that refuses held calls",
      via: "capture",
      server: "refuses",
      match: null,
      captures: [{ id: "r1", atMs: 200 }],
      expected: { ids: ["r1"], maxCalls: 20 },
    },
  ] satisfies (Omit<Scenario, "op" | "count" | "timeoutMs" | "pollMs"> & Partial<Scenario>)[]
).map((scenario) => ({ op: "wait", count: 1, timeoutMs: 1_500, pollMs: 50, ...scenario }));

export const SERVER_DESCRIPTION =
  "op wait: a whole wait through the public API, against a server the test runs. via is waitForAll, emails (the email waitForAll) or capture (captureDuring, with an action that does nothing). A capture exists from atMs after the start on; its receivedAt is the start plus its place in the list in ms, and from late.atMs on it also has the fields in late.set. The server's list has what exists now with receivedAt from since on. Without a cursor it gives the newest limit of them, newest first, and a cursor that covers all that exists; with one, those after it, oldest first, at most limit, and a cursor that covers them too. server holds: with wait (seconds), an answer without requests is held until there is one or the time is up; X-Wait-Cursor has the cursor. polls: knows neither wait nor cursor. strips: holds, but the header is missing. blank: polls, and the header is empty. repeats: polls, and the header is always c. refuses: holds, but a call with wait above 0 fails with 504 at once. match: path equals; jsonType is the type of the body parsed as JSON, which fails on a body that is not JSON; has names a field that is not null; null is no matcher. expected: the ids returned, or timesOut, or matcherError (the matcher's own error reaches the caller), within maxMs and at most maxCalls list calls. expectedIn replaces it for a language.";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function serve(scenario: Scenario, startedAt: number) {
  const stats = { calls: 0 };
  const now = () => Date.now() - startedAt;
  const existing = () =>
    scenario.captures
      .map((capture, place) => ({ capture, place }))
      .filter(({ capture }) => capture.atMs <= now())
      .sort((a, b) => a.capture.atMs - b.capture.atMs || a.place - b.place)
      .map(({ capture, place }) => ({
        id: capture.id,
        endpointId: "e1",
        method: capture.kind ? "EMAIL" : "POST",
        path: capture.path ?? "/",
        headers: {},
        body: capture.body ?? "{}",
        queryParams: {},
        ip: "203.0.113.7",
        size: 2,
        receivedAt: startedAt + place,
        kind: capture.kind ?? "http",
        ...(capture.kind ? { email: { to: ["a@example.com"], subject: "Hi" } } : {}),
        ...(capture.late && capture.late.atMs <= now() ? capture.late.set : {}),
      }));
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });

  const fetch = async (input: unknown, init?: { method?: string }): Promise<Response> => {
    if (init?.method === "POST") {
      return json({
        id: "e1",
        slug: "acme",
        url: "https://example.com/w/acme",
        createdAt: startedAt,
      });
    }
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    stats.calls++;
    const query = new URL(String(input)).searchParams;
    const holds = ["holds", "strips", "refuses"].includes(scenario.server);
    const wait = holds ? Number(query.get("wait") ?? 0) * 1000 : 0;
    if (scenario.server === "refuses" && wait > 0) return json({ error: "timeout" }, 504);
    const cursor = holds ? query.get("cursor") : null;
    const until = Date.now() + wait;
    for (;;) {
      const all = existing();
      const limit = Number(query.get("limit"));
      const from = Number(query.get("since") ?? 0);
      const listed = cursor
        ? all.slice(Number(cursor.slice(1)), Number(cursor.slice(1)) + limit)
        : all
            .filter((request) => request.receivedAt >= from)
            .slice(-limit)
            .reverse();
      if (listed.length === 0 && Date.now() < until) {
        await pause(5);
        continue;
      }
      const covered = cursor ? Number(cursor.slice(1)) + listed.length : all.length;
      const next = { holds: `n${covered}`, refuses: `n${covered}`, blank: "", repeats: "c" }[
        scenario.server as string
      ];
      return json(listed, 200, next === undefined ? {} : { "X-Wait-Cursor": next });
    }
  };
  return { fetch: fetch as unknown as typeof globalThis.fetch, stats };
}

function matcher(match: Scenario["match"]): ((request: Request) => boolean) | undefined {
  if (!match) return undefined;
  if ("path" in match) return (request) => request.path === match.path;
  if ("jsonType" in match) {
    return (request) =>
      (JSON.parse(request.body ?? "") as { type?: string }).type === match.jsonType;
  }
  return (request) => (request as unknown as Record<string, unknown>)[match.has] != null;
}

/** Runs a scenario; the outcome with the calls and the time it took. */
export async function runScenario(
  scenario: Scenario
): Promise<{ outcome: Outcome; calls: number; tookMs: number }> {
  const startedAt = Date.now();
  const { fetch, stats } = serve(scenario, startedAt);
  const client = new WebhooksCC({ apiKey: "whcc_test", fetch });
  const options = {
    count: scenario.count,
    timeout: scenario.timeoutMs,
    pollInterval: scenario.pollMs,
    match: matcher(scenario.match),
  };
  let outcome: Outcome;
  try {
    const requests: Request[] =
      scenario.via === "capture"
        ? await captureDuring(client, async () => undefined, options)
        : scenario.via === "emails"
          ? await client.emails.waitForAll("acme", options)
          : await client.requests.waitForAll("acme", options);
    outcome = { ids: requests.map((request) => request.id) };
  } catch (error) {
    if ((error as Error).name === "TimeoutError") outcome = { timesOut: true };
    else if (error instanceof SyntaxError) outcome = { matcherError: true };
    else throw error;
  }
  return { outcome, calls: stats.calls, tookMs: Date.now() - startedAt };
}
