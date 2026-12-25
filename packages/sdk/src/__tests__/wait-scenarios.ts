/**
 * Whole waits against a small server of the request list, for
 * conformance/waits.json: what each SDK must return, in how many calls. The
 * server is described in the file's own description; every SDK's tests have
 * one like it, so a change here goes to all of them.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebhooksCC } from "../client";
import { WebhooksCCError } from "../errors";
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
  /** The API's error with this status reaches the caller. */
  status?: number;
  maxCalls?: number;
  /** Of those, the ones without a cursor, which list everything again. */
  maxLists?: number;
  /** Of those, the ones that ask to be held. */
  maxHeld?: number;
  maxMs?: number;
}

export interface Scenario {
  name: string;
  op: "wait";
  via: "waitForAll" | "emails" | "capture";
  server:
    | "holds"
    | "polls"
    | "strips"
    | "blank"
    | "repeats"
    | "refuses"
    | "denies"
    | "cuts"
    | "drops"
    | "stalls"
    | "trickles"
    | "limits";
  /** What refuses and denies answer with. */
  status?: number;
  /** How long cuts and drops let a call be held. */
  cutMs?: number;
  /** How many list calls limits refuses. */
  refusals?: number;
  /** The most requests an answer to a call with wait has room for. */
  fits?: number;
  /** How long every list call takes. */
  delayMs?: number;
  /** The client's timeout for one call, when not the default. */
  clientTimeoutMs?: number;
  /** The client's retry option, when set. */
  retry?: { maxAttempts: number; backoffMs: number };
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

/** One every 50 ms. */
const steady = (count: number): Capture[] =>
  Array.from({ length: count }, (_, i) => ({ id: `s${i + 1}`, atMs: i * 50, path: "/yes" }));

const ping: Capture = { id: "ping", atMs: 0, path: "/other", body: "not json" };
const paid: Capture = { id: "paid", atMs: 0, body: '{"type":"paid"}' };
const verdict = { atMs: 700, set: { signatureVerified: true, signingProvider: "stripe" } };

export const SCENARIOS: Scenario[] = (
  [
    {
      name: "a request that matches is returned as it arrives, whatever came before it",
      via: "waitForAll",
      server: "holds",
      pollMs: 3_000,
      match: { path: "/yes" },
      captures: [ping, { id: "yes", atMs: 300, path: "/yes" }],
      // By polling it would come after three seconds.
      expected: { ids: ["yes"], maxMs: 2_000, maxCalls: 6 },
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
      name: "a matcher that fails leaves the rest of its answer to be given again",
      via: "waitForAll",
      server: "holds",
      match: { jsonType: "paid" },
      // Too many for a plain list to reach back to the one that matches.
      captures: [ping, paid, ...burst(150)],
      expected: { ids: ["paid"] },
      expectedIn: { python: { matcherError: true }, go: { ids: ["paid"] } },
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
      name: "a capture helper returns the oldest when one answer has no room for all",
      via: "capture",
      server: "holds",
      fits: 5,
      count: 7,
      match: null,
      captures: burst(20),
      expected: { ids: burst(7).map((capture) => capture.id), maxCalls: 2 },
    },
    {
      name: "a capture helper finds one that matches where a held answer has no room for all",
      via: "capture",
      server: "holds",
      fits: 5,
      match: { path: "/yes" },
      captures: [...burst(10), { id: "yes", atMs: 0, path: "/yes" }, ...burst(20).slice(10)],
      expected: { ids: ["yes"], maxCalls: 2 },
    },
    {
      name: "a capture helper returns as soon as the first request arrives",
      via: "capture",
      server: "holds",
      pollMs: 3_000,
      match: null,
      captures: [{ id: "r1", atMs: 300 }],
      expected: { ids: ["r1"], maxMs: 2_000, maxCalls: 2 },
    },
    {
      name: "a capture helper returns as soon as the last request arrives",
      via: "capture",
      server: "holds",
      count: 2,
      pollMs: 3_000,
      match: null,
      captures: [
        { id: "r1", atMs: 0 },
        { id: "r2", atMs: 300 },
      ],
      expected: { ids: ["r1", "r2"], maxMs: 2_000, maxCalls: 4 },
    },
    {
      name: "a capture helper lists everything once while requests that match keep arriving",
      via: "capture",
      server: "holds",
      count: 20,
      pollMs: 200,
      match: { path: "/yes" },
      captures: steady(20),
      expected: { ids: steady(20).map((capture) => capture.id), maxLists: 1 },
    },
    {
      name: "a capture helper lists everything once a poll interval while one does not match",
      via: "capture",
      server: "holds",
      count: 20,
      pollMs: 200,
      match: { path: "/yes" },
      captures: [ping, ...steady(20)],
      expected: { ids: steady(20).map((capture) => capture.id), maxCalls: 8 },
    },
    {
      name: "requests that become visible out of order are returned oldest first",
      via: "waitForAll",
      server: "holds",
      count: 3,
      match: null,
      captures: [
        { id: "r1", atMs: 300 },
        { id: "r2", atMs: 0 },
        { id: "r3", atMs: 150 },
      ],
      expected: { ids: ["r1", "r2", "r3"] },
    },
    {
      name: "a capture helper returns requests that become visible out of order oldest first",
      via: "capture",
      server: "holds",
      count: 2,
      match: null,
      captures: [
        { id: "r1", atMs: 300 },
        { id: "r2", atMs: 0 },
      ],
      expected: { ids: ["r1", "r2"] },
    },
    {
      name: "the oldest of the requests that are there, from a server that lists the newest first",
      via: "waitForAll",
      server: "polls",
      count: 2,
      match: null,
      captures: burst(5),
      expected: { ids: ["b1", "b2"], maxCalls: 1 },
    },
    {
      name: "more requests than one answer holds",
      via: "waitForAll",
      server: "holds",
      count: 250,
      match: null,
      captures: burst(260),
      expected: { ids: burst(250).map((capture) => capture.id), maxCalls: 3 },
    },
    {
      name: "a second look does not pass over requests still to come",
      via: "waitForAll",
      server: "holds",
      fits: 20,
      delayMs: 30,
      count: 2,
      match: { path: "/yes" },
      captures: burst(200).map((capture, i) =>
        [9, 94, 194].includes(i) ? { ...capture, path: "/yes" } : capture
      ),
      expected: { ids: ["b10", "b95"] },
    },
    {
      name: "polling passes over none of more requests than one list has",
      via: "waitForAll",
      server: "polls",
      count: 2,
      match: { path: "/yes" },
      captures: [
        { id: "first", atMs: 0, path: "/yes" },
        ...burst(150).map((capture, i) => ({
          ...capture,
          atMs: 300,
          path: i === 19 || i === 139 ? "/yes" : "/",
        })),
      ],
      expected: { ids: ["first", "b20"], maxCalls: 14 },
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
    {
      name: "a proxy that refuses held calls costs no more than polling",
      via: "waitForAll",
      server: "refuses",
      pollMs: 100,
      match: null,
      captures: [],
      expected: { timesOut: true, maxCalls: 17 },
    },
    {
      name: "a proxy that answers held calls with 403",
      via: "waitForAll",
      server: "refuses",
      status: 403,
      match: null,
      captures: [{ id: "r1", atMs: 200 }],
      expected: { ids: ["r1"], maxCalls: 10 },
    },
    {
      name: "a capture helper behind a proxy that answers held calls with 408",
      via: "capture",
      server: "refuses",
      status: 408,
      match: null,
      captures: [{ id: "r1", atMs: 200 }],
      expected: { ids: ["r1"], maxCalls: 10 },
    },
    {
      name: "a 403 of the API's own ends the wait",
      via: "waitForAll",
      server: "denies",
      status: 403,
      match: null,
      captures: [],
      expected: { status: 403, maxCalls: 2 },
    },
    {
      name: "a 401 of the API's own ends the wait",
      via: "waitForAll",
      server: "denies",
      status: 401,
      match: null,
      captures: [],
      expected: { status: 401, maxCalls: 1 },
    },
    {
      name: "a capture helper's 403 of the API's own ends the wait",
      via: "capture",
      server: "denies",
      status: 403,
      match: null,
      captures: [],
      expected: { status: 403, maxCalls: 2 },
    },
    {
      name: "a client whose short timeout allows only short holds asks no more often than polling",
      via: "waitForAll",
      server: "holds",
      clientTimeoutMs: 200,
      pollMs: 500,
      match: null,
      captures: [],
      expected: { timesOut: true, maxCalls: 4 },
    },
    {
      name: "a capture helper with a short timeout asks no more often than polling",
      via: "capture",
      server: "holds",
      clientTimeoutMs: 200,
      pollMs: 500,
      match: null,
      captures: [],
      expected: { timesOut: true, maxCalls: 4 },
    },
    {
      name: "a held call that is cut is not retried",
      via: "waitForAll",
      server: "cuts",
      cutMs: 500,
      retry: { maxAttempts: 5, backoffMs: 10 },
      match: null,
      captures: [],
      expected: { timesOut: true, maxHeld: 1, maxMs: 3_000 },
    },
    {
      name: "a capture helper's held call that is cut is not retried",
      via: "capture",
      server: "cuts",
      cutMs: 500,
      retry: { maxAttempts: 5, backoffMs: 10 },
      match: null,
      captures: [],
      expected: { timesOut: true, maxHeld: 1, maxMs: 3_000 },
    },
    {
      // On a connection that was used before, which HTTP clients may repeat a call on.
      name: "a held call that loses its connection is not sent again",
      via: "waitForAll",
      server: "drops",
      cutMs: 1_300,
      timeoutMs: 2_000,
      // Long, so that the request that did not match asks for no look before the cut.
      pollMs: 5_000,
      match: { path: "/yes" },
      captures: [ping],
      // Not maxCalls: a timer that fires early leaves room for one more plain list.
      expected: { timesOut: true, maxHeld: 2, maxMs: 4_000 },
    },
    {
      name: "an answer that stalls ends with the held call's time",
      via: "waitForAll",
      server: "stalls",
      clientTimeoutMs: 600,
      timeoutMs: 3_000,
      match: null,
      captures: [{ id: "r1", atMs: 0 }],
      expected: { ids: ["r1"], maxHeld: 1, maxMs: 2_000 },
    },
    {
      name: "an answer on a slow line is read to its end",
      via: "waitForAll",
      server: "trickles",
      clientTimeoutMs: 1_600,
      timeoutMs: 3_000,
      match: null,
      captures: [{ id: "r1", atMs: 0 }],
      expected: { ids: ["r1"], maxCalls: 1 },
    },
    {
      name: "retries end with the wait",
      via: "waitForAll",
      server: "denies",
      status: 503,
      retry: { maxAttempts: 5, backoffMs: 400 },
      match: null,
      captures: [],
      expected: { timesOut: true, maxMs: 3_000 },
    },
    {
      name: "a capture helper's retries end with the wait",
      via: "capture",
      server: "denies",
      status: 503,
      retry: { maxAttempts: 5, backoffMs: 400 },
      match: null,
      captures: [],
      expected: { status: 503, maxMs: 3_000 },
    },
    {
      name: "a capture helper waits out a rate limit as the client's retry says",
      via: "capture",
      server: "limits",
      refusals: 2,
      retry: { maxAttempts: 2, backoffMs: 100 },
      match: null,
      captures: [{ id: "r1", atMs: 0 }],
      expected: { ids: ["r1"], maxCalls: 3 },
    },
    {
      name: "a capture helper's rate limit reaches the caller without retry",
      via: "capture",
      server: "limits",
      refusals: 2,
      match: null,
      captures: [{ id: "r1", atMs: 0 }],
      expected: { status: 429, maxCalls: 2 },
    },
    {
      name: "a wait holds its calls again after a rate limit",
      via: "waitForAll",
      server: "limits",
      refusals: 1,
      match: null,
      captures: [{ id: "r1", atMs: 600 }],
      expected: { ids: ["r1"], maxCalls: 5 },
    },
  ] satisfies (Omit<Scenario, "op" | "count" | "timeoutMs" | "pollMs"> & Partial<Scenario>)[]
).map((scenario) => ({
  op: "wait",
  count: 1,
  // A wait that finds something ends then: its time is only for a slow machine.
  timeoutMs: "ids" in scenario.expected ? 5_000 : 1_500,
  pollMs: 50,
  ...scenario,
}));

export const SERVER_DESCRIPTION =
  "op wait: a whole wait through the public API, against a server the test runs. via is waitForAll, emails (the email waitForAll) or capture (captureDuring, with an action that does nothing). A capture exists from atMs after the start on; its receivedAt is the start plus its place in the list in ms, and from late.atMs on it also has the fields in late.set. The server's list has what exists now with receivedAt from since on. Without wait and cursor it gives the newest limit of them, newest first. With a cursor, or with wait and since, it gives those the cursor does not cover, in the order they came to exist, at most limit and at most 100, and a cursor that covers them too; with wait and neither, the newest as without wait and a cursor that covers all that exists. The client's own timeout for one call is clientTimeoutMs, else its default. server holds: with wait (seconds), an answer without requests is held until there is one or the time is up; X-Wait-Cursor has the cursor. polls: knows neither wait nor cursor. strips: holds, but the header is missing. blank: polls, and the header is empty. repeats: polls, and the header is always c. refuses: holds, but a call with wait above 0 fails with status (504 when absent) at once. denies: every list call fails with status. cuts: holds, but a call held for cutMs fails with 504 then. drops: holds, but a call held for cutMs loses its connection then, without an answer. stalls: holds, but an answer to a call with wait that has requests stops after its headers and the first byte of its body, with the connection left open. trickles: holds, but an answer to a call with wait that has requests is sent in eight equal pieces, 250 ms before each. Those three need a real server on a socket. delayMs: how long every list call takes before it looks at what exists, when set. limits: holds, but the first refusals list calls fail with 429 (no Retry-After). fits: the most requests an answer to a call with wait gives, when set. retry is the client's retry option, else its default. match: path equals; jsonType is the type of the body parsed as JSON, which fails on a body that is not JSON; has names a field that is not null; null is no matcher. expected: the ids returned, or timesOut, or matcherError (the matcher's own error reaches the caller), or status (the API's error with that status does), within maxMs and at most maxCalls list calls, of which at most maxLists without a cursor and maxHeld with wait. expectedIn replaces it for a language.";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function serve(scenario: Scenario, startedAt: number) {
  const stats = { calls: 0, lists: 0, held: 0 };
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
    if (!query.has("cursor")) stats.lists++;
    if (query.has("wait")) stats.held++;
    const holds = [
      "holds",
      "strips",
      "refuses",
      "cuts",
      "drops",
      "stalls",
      "trickles",
      "limits",
    ].includes(scenario.server);
    const wait = holds ? Number(query.get("wait") ?? 0) * 1000 : 0;
    if (scenario.server === "denies" || (scenario.server === "refuses" && wait > 0)) {
      return json({ error: "refused" }, scenario.status ?? 504);
    }
    if (scenario.server === "limits" && stats.calls <= (scenario.refusals ?? 0)) {
      return json({ error: "slow down" }, 429);
    }
    if (scenario.delayMs) await pause(scenario.delayMs);
    const cutAt = Date.now() + (scenario.cutMs ?? Infinity);
    const cursor = holds ? query.get("cursor") : null;
    const until = Date.now() + wait;
    for (;;) {
      const all = existing();
      const limit = Math.min(
        Number(query.get("limit")),
        holds && query.has("wait") ? (scenario.fits ?? Infinity) : Infinity
      );
      const recent = all.filter((request) => request.receivedAt >= Number(query.get("since") ?? 0));
      const onward = cursor !== null || (holds && query.has("wait") && query.has("since"));
      const from = cursor ? Number(cursor.slice(1)) : all.length - recent.length;
      const listed = onward
        ? all.slice(from, from + Math.min(100, limit))
        : recent.slice(-limit).reverse();
      if (listed.length === 0 && Date.now() < until) {
        if (Date.now() >= cutAt) {
          if (scenario.server === "drops") throw new Error("dropped");
          return json({ error: "cut" }, 504);
        }
        await pause(5);
        continue;
      }
      const covered = onward ? from + listed.length : all.length;
      const given: Record<string, string | undefined> = {
        strips: undefined,
        polls: undefined,
        blank: "",
        repeats: "c",
      };
      const next = scenario.server in given ? given[scenario.server] : `n${covered}`;
      return json(listed, 200, next === undefined ? {} : { "X-Wait-Cursor": next });
    }
  };
  return { fetch: fetch as unknown as typeof globalThis.fetch, stats };
}

/** The same server on a socket, for what a response made in memory cannot do. */
async function listen(scenario: Scenario, answer: typeof globalThis.fetch) {
  const server = createServer((req, res) => {
    const held = (req.url ?? "").includes("wait=");
    answer(`http://localhost${req.url}`, { method: req.method })
      .then(async (response) => {
        const body = Buffer.from(await response.arrayBuffer());
        const headers = { ...Object.fromEntries(response.headers), "content-length": body.length };
        res.writeHead(response.status, headers);
        const plain = !held || body.length <= 2;
        if (scenario.server === "stalls" && !plain) {
          res.write(body.subarray(0, 1));
        } else if (scenario.server === "trickles" && !plain) {
          const piece = Math.ceil(body.length / 8);
          for (let at = 0; at < body.length; at += piece) {
            await pause(250);
            res.write(body.subarray(at, at + piece));
          }
          res.end();
        } else {
          res.end(body);
        }
      })
      .catch(() => req.socket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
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
): Promise<{ outcome: Outcome; calls: number; lists: number; held: number; tookMs: number }> {
  const startedAt = Date.now();
  const { fetch, stats } = serve(scenario, startedAt);
  const socket = ["drops", "stalls", "trickles"].includes(scenario.server)
    ? await listen(scenario, fetch)
    : undefined;
  const client = new WebhooksCC({
    apiKey: "whcc_test",
    ...(socket ? { baseUrl: socket.baseUrl } : { fetch }),
    ...(scenario.clientTimeoutMs ? { timeout: scenario.clientTimeoutMs } : {}),
    ...(scenario.retry ? { retry: scenario.retry } : {}),
  });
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
    else if (error instanceof WebhooksCCError) outcome = { status: error.statusCode };
    else throw error;
  } finally {
    socket?.close();
  }
  return { outcome, ...stats, tookMs: Date.now() - startedAt };
}
