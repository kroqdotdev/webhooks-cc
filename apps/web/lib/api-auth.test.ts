import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({ reportError: vi.fn() }));
vi.mock("@/lib/observability", () => ({ reportError: mocks.reportError }));

import {
  authenticateRequest,
  authenticateRequestRequireUser,
  authenticateSessionRequest,
  validateBearerTokenWithPlan,
} from "./api-auth";
import { AuthUnavailableError, CREDENTIAL_LOOKUP_MS } from "./auth-unavailable";

/*
 * The real Supabase client over a stubbed fetch, so the errors have the
 * shapes PostgREST, GoTrue and the network give them.
 */

type Answer = () => Response | Promise<Response>;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Answer => {
  return () => Response.json(body, { status, headers });
};

const USER_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const KEY = `whcc_${"k".repeat(32)}`;

function sessionToken(aal: "aal1" | "aal2"): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "HS256" })}.${part({ sub: USER_ID, aal, session_id: SESSION_ID })}.sig`;
}

const keyRow = {
  id: "key_1",
  user_id: USER_ID,
  expires_at: null as string | null,
  is_agent_issued: false,
  scopes: null,
  agent_registration_id: null,
};
const account = { plan: "pro", suspended_at: null as string | null };
const gotrueUser = { id: USER_ID, factors: [] as { id: string; status: string }[] };
const withFactor = { ...gotrueUser, factors: [{ id: "f", status: "verified" }] };

/** What each service answers; a missing one fails the test. */
let answers: { key?: Answer; account?: Answer; session?: Answer; trusted?: Answer };

// Retry-After: 0 keeps supabase-js from waiting between its own retries.
const NOW = { "Retry-After": "0" };
const FAULTS: [string, Answer][] = [
  ["no database connection", json({ code: "PGRST001", message: "no connection" }, 503, NOW)],
  ["an exhausted pool", json({ code: "PGRST003", message: "Timed out" }, 504)],
  ["a dropped query", json({ code: "57P01", message: "terminating connection" }, 500)],
  ["a gateway's page", () => new Response("upstream connect error", { status: 502 })],
];

const request = (token: string) =>
  new Request("https://webhooks.cc/api/endpoints", {
    headers: { Authorization: `Bearer ${token}` },
  });

async function expectUnavailable(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("5");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  // The challenge would send an agent to connect again.
  expect(response.headers.get("WWW-Authenticate")).toBeNull();
  const body = (await response.json()) as { error: string; code: string };
  expect(body.code).toBe("auth_unavailable");
  expect(Object.keys(body).sort()).toEqual(["code", "error"]);
  expect(body.error).not.toMatch(/connection|Timed out|terminating|upstream|PGRST/);
}

async function expectRefused(response: Response) {
  expect(response.status).toBe(401);
  expect(response.headers.get("WWW-Authenticate")).toContain("Bearer resource_metadata=");
}

async function answerOf(promise: ReturnType<typeof authenticateRequest>): Promise<Response> {
  const result = await promise;
  if (result.success) throw new Error("the request was let through");
  return result.response;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SUPABASE_URL", "http://supabase.test");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://webhooks.cc");
  vi.stubEnv("NEXT_PUBLIC_WEBHOOK_URL", "https://go.webhooks.cc");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://supabase.test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon");
  answers = { key: json([keyRow]), account: json([account]), session: json(gotrueUser) };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    // The key's last_used_at.
    if (init?.method === "PATCH") return new Response(null, { status: 204 });
    const answer =
      pathname === "/rest/v1/api_keys"
        ? answers.key
        : pathname === "/rest/v1/users"
          ? answers.account
          : pathname === "/rest/v1/mfa_trusted_sessions"
            ? answers.trusted
            : pathname === "/auth/v1/user"
              ? answers.session
              : undefined;
    if (!answer) throw new Error(`unexpected call to ${pathname}`);
    return answer();
  });
});

describe("a credential that could be checked", () => {
  test("a valid key and a valid session pass", async () => {
    await expect(authenticateRequest(request(KEY))).resolves.toMatchObject({
      success: true,
      userId: USER_ID,
      keyId: "key_1",
    });
    await expect(authenticateSessionRequest(request(sessionToken("aal1")))).resolves.toEqual({
      success: true,
      userId: USER_ID,
    });
    expect(mocks.reportError).not.toHaveBeenCalled();
  });

  test.each<[string, () => void]>([
    ["an unknown key", () => (answers.key = json([]))],
    [
      "an expired key",
      () => (answers.key = json([{ ...keyRow, expires_at: "2020-01-01T00:00:00Z" }])),
    ],
    [
      "a suspended account's key",
      () => (answers.account = json([{ ...account, suspended_at: "2026-12-01T00:00:00Z" }])),
    ],
    ["a key whose account is gone", () => (answers.account = json([]))],
  ])("%s gets 401", async (_name, arrange) => {
    arrange();
    await expectRefused(await answerOf(authenticateRequest(request(KEY))));
    expect(mocks.reportError).not.toHaveBeenCalled();
  });

  test.each<[string, () => void]>([
    [
      "a malformed or expired token",
      () => (answers.session = json({ error_code: "bad_jwt", msg: "invalid JWT" }, 403)),
    ],
    [
      "a signed-out session",
      () => (answers.session = json({ error_code: "session_not_found", msg: "gone" }, 403)),
    ],
    [
      "a deleted account's session",
      () => (answers.session = json({ error_code: "user_not_found", msg: "gone" }, 403)),
    ],
    [
      "a suspended account's session",
      () => (answers.account = json([{ ...account, suspended_at: "2026-12-01T00:00:00Z" }])),
    ],
    [
      "a session that owes its second factor",
      () => {
        answers.session = json(withFactor);
        answers.trusted = json([]);
      },
    ],
  ])("%s gets 401", async (_name, arrange) => {
    arrange();
    const token = sessionToken("aal1");
    await expectRefused(await answerOf(authenticateRequest(request(token))));
    await expectRefused(await answerOf(authenticateSessionRequest(request(token))));
    expect(mocks.reportError).not.toHaveBeenCalled();
  });

  // Sign-up makes the row with the auth user, so only a fault or a deletion under way leaves none.
  test("a session whose account has no row gets 401, not a pass", async () => {
    answers.account = json([]);
    const token = sessionToken("aal1");
    await expectRefused(await answerOf(authenticateRequest(request(token))));
    await expectRefused(await answerOf(authenticateSessionRequest(request(token))));
  });

  // The shapes GoTrue gives a refusal: before and after its 2024-01-01 API version.
  test.each([
    [403, "bad_jwt"],
    [400, "bad_jwt"],
    [401, "no_authorization"],
    [403, "user_not_found"],
    [403, "user_banned"],
    [403, "session_not_found"],
    [400, "validation_failed"],
  ])("GoTrue's %i %s is a 401", async (status, code) => {
    const token = sessionToken("aal1");
    answers.session = json({ code: status, error_code: code, msg: "no" }, status);
    await expectRefused(await answerOf(authenticateRequest(request(token))));
    answers.session = json({ code, message: "no" }, status, {
      "X-Supabase-Api-Version": "2024-01-01",
    });
    await expectRefused(await answerOf(authenticateRequest(request(token))));
  });

  test("a session that passed its second factor needs no lookup of it", async () => {
    answers.session = json(withFactor);
    await expect(authenticateRequest(request(sessionToken("aal2")))).resolves.toMatchObject({
      success: true,
    });
  });
});

describe("a credential that could not be checked", () => {
  test.each(FAULTS)("a key gets 503 on %s", async (_name, fault) => {
    answers.key = fault;
    await expectUnavailable(await answerOf(authenticateRequest(request(KEY))));
    await expectUnavailable(await answerOf(authenticateRequestRequireUser(request(KEY))));
    expect(mocks.reportError).toHaveBeenCalledTimes(2);
  });

  test("so does a key whose account could not be read, suspended or not", async () => {
    answers.account = FAULTS[1][1];
    await expectUnavailable(await answerOf(authenticateRequest(request(KEY))));
  });

  test.each(FAULTS)("a session gets 503 when GoTrue answers with %s", async (_name, fault) => {
    answers.session = fault;
    const token = sessionToken("aal1");
    await expectUnavailable(await answerOf(authenticateRequest(request(token))));
    await expectUnavailable(await answerOf(authenticateSessionRequest(request(token))));
  });

  // A 4xx that is not GoTrue's word on the token.
  test.each<[string, Answer]>([
    ["the gateway's 401 page", () => new Response("Unauthorized", { status: 401 })],
    ["the gateway's 401", json({ message: "Invalid authentication credentials" }, 401)],
    ["the gateway's 403", json({ message: "You cannot consume this service" }, 403)],
    ["a 404 from the wrong place", json({ error: "not found" }, 404)],
    ["a CDN's numeric code", json({ error_code: 1015, message: "limited" }, 403)],
    ["GoTrue's request timeout", json({ error_code: "request_timeout", msg: "slow" }, 408)],
    ["GoTrue's rate limit", json({ error_code: "over_request_rate_limit", msg: "slow" }, 429)],
    ["a fault GoTrue has no code for", json({ error_code: "unknown", msg: "?" }, 400)],
    ["a GoTrue from before error codes", json({ code: 401, msg: "invalid JWT" }, 401)],
  ])("a session gets 503 on %s", async (_name, fault) => {
    answers.session = fault;
    const token = sessionToken("aal1");
    await expectUnavailable(await answerOf(authenticateRequest(request(token))));
    await expectUnavailable(await answerOf(authenticateSessionRequest(request(token))));
  });

  // supabase-js reads both as "no row", which must neither pass a suspended
  // account's session nor call a good key unknown.
  test.each<[string, Answer]>([
    ["200", () => new Response("", { status: 200 })],
    ["404", () => new Response("", { status: 404 })],
  ])("an empty %s from the database is no answer", async (_name, empty) => {
    const token = sessionToken("aal1");
    answers.account = empty;
    await expectUnavailable(await answerOf(authenticateRequest(request(token))));
    await expectUnavailable(await answerOf(authenticateSessionRequest(request(token))));
    await expectUnavailable(await answerOf(authenticateRequest(request(KEY))));

    answers.account = json([account]);
    answers.key = empty;
    await expectUnavailable(await answerOf(authenticateRequest(request(KEY))));

    answers.session = json(withFactor);
    answers.trusted = empty;
    await expectUnavailable(await answerOf(authenticateRequest(request(token))));
  });

  test("an error that names the second factor's table is still no answer", async () => {
    answers.session = json(withFactor);
    answers.trusted = json(
      { code: "57014", message: "canceling statement on mfa_trusted_sessions" },
      500
    );
    await expectUnavailable(await answerOf(authenticateRequest(request(sessionToken("aal1")))));
  });

  test("a session gets 503 when GoTrue cannot be reached", async () => {
    answers.session = () => Promise.reject(new TypeError("fetch failed"));
    await expectUnavailable(await answerOf(authenticateRequest(request(sessionToken("aal1")))));
  });

  test("a session gets 503 when its account or its second factor could not be read", async () => {
    answers.account = FAULTS[1][1];
    await expectUnavailable(
      await answerOf(authenticateSessionRequest(request(sessionToken("aal1"))))
    );

    answers.account = json([account]);
    answers.session = json(withFactor);
    answers.trusted = FAULTS[1][1];
    await expectUnavailable(
      await answerOf(authenticateSessionRequest(request(sessionToken("aal1"))))
    );
  });

  test("nothing is remembered: the next request is checked again", async () => {
    answers.key = FAULTS[1][1];
    await expectUnavailable(await answerOf(authenticateRequest(request(KEY))));
    answers.key = json([keyRow]);
    await expect(authenticateRequest(request(KEY))).resolves.toMatchObject({ success: true });
    answers.key = json([]);
    await expectRefused(await answerOf(authenticateRequest(request(KEY))));
  });

  test("a direct caller gets an error, and the report names no key", async () => {
    answers.key = FAULTS[1][1];
    await expect(validateBearerTokenWithPlan(KEY)).rejects.toBeInstanceOf(AuthUnavailableError);
    expect(mocks.reportError).toHaveBeenCalledWith(
      "Failed to validate bearer token against Supabase",
      { message: "Timed out", code: "PGRST003" }
    );
  });
});

describe("a database that is slow or hangs", () => {
  type Call = { path: string; method: string; signal?: AbortSignal | null };
  let calls: Call[];

  /** Answers as `answers` says after `ms`; never when `ms` is null, until the call is cut off. */
  function answerAfter(ms: (call: Call) => number | null) {
    const answered = fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const call: Call = {
        path: new URL(String(input)).pathname,
        method: init?.method ?? "GET",
        signal: init?.signal,
      };
      calls.push(call);
      return new Promise<Response>((resolve, reject) => {
        call.signal?.addEventListener("abort", () => reject(call.signal!.reason));
        const wait = ms(call);
        if (wait !== null) setTimeout(() => resolve(answered(input, init)), wait);
      });
    });
  }

  beforeEach(() => {
    calls = [];
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  test.each<[string, string, typeof authenticateRequest]>([
    ["a key", KEY, authenticateRequest],
    ["a session", sessionToken("aal1"), authenticateRequest],
    ["a session on a session-only route", sessionToken("aal1"), authenticateSessionRequest],
  ])("%s gets 503 in time, and nothing is left running", async (_name, token, authenticate) => {
    answerAfter(() => null);
    let result: Awaited<ReturnType<typeof authenticate>> | undefined;
    void authenticate(request(token)).then((answer) => (result = answer));
    await vi.advanceTimersByTimeAsync(CREDENTIAL_LOOKUP_MS - 1);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    if (!result || result.success) throw new Error("no 503 in time");
    await expectUnavailable(result.response);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
    expect(calls[0].signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("the limit covers all lookups together, retries included", async () => {
    // Each attempt fails quickly, and asks to be tried again much later.
    answers.key = json({ code: "PGRST001", message: "no" }, 503, { "Retry-After": "30" });
    answerAfter(() => 1);
    const answer = answerOf(authenticateRequest(request(KEY)));
    await vi.advanceTimersByTimeAsync(CREDENTIAL_LOOKUP_MS);
    await expectUnavailable(await answer);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls.filter((call) => !call.signal?.aborted)).toEqual([]);
  });

  test("three seconds a lookup is slow, not down", async () => {
    answers.session = json(withFactor);
    answers.trusted = json([{ session_id: SESSION_ID }]);
    answerAfter(() => 3_000);
    const session = authenticateRequest(request(sessionToken("aal1")));
    const key = authenticateRequest(request(KEY));
    await vi.advanceTimersByTimeAsync(9_100);
    await expect(session).resolves.toMatchObject({ success: true });
    await expect(key).resolves.toMatchObject({ success: true });
  });

  test("a good key passes though its last use cannot be written", async () => {
    // AbortSignal.timeout() is not under the fake clock.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("slow", "TimeoutError")), ms);
      return controller.signal;
    });
    answerAfter((call) => (call.method === "PATCH" ? null : 1));
    const key = authenticateRequest(request(KEY));
    await vi.advanceTimersByTimeAsync(2_100);
    await expect(key).resolves.toMatchObject({ success: true });
    vi.restoreAllMocks();
  });
});
