import { isAuthSessionMissingError } from "@supabase/supabase-js";
import { reportError } from "@/lib/observability";
import { withSupabaseDeadline } from "@/lib/supabase/call-timeout";

/*
 * A check of a bearer or a session that could not be made (the database, its
 * gateway or GoTrue did not answer) says nothing about the credential. It is
 * answered with a 503 clients try again on, never a 401: SDK waits, the CLI
 * and agents take a 401 as final, and agents throw their connection away.
 */

/** The credential could not be checked. Carries no detail; the cause was reported. */
export class AuthUnavailableError extends Error {
  constructor() {
    super("The credential could not be checked");
    this.name = "AuthUnavailableError";
  }
}

/**
 * How long checking a credential may take, all its lookups together. They
 * take milliseconds; a database that hangs is given up on well before the
 * clients' own 30 seconds, so they read the 503 rather than time out.
 */
export const CREDENTIAL_LOOKUP_MS = 10_000;

/** Runs a credential's lookups under that limit; rejects when it passes. */
export function withinLookupTime<T>(lookup: () => Promise<T>): Promise<T> {
  return withSupabaseDeadline(CREDENTIAL_LOOKUP_MS, lookup);
}

/**
 * The row a lookup found, or null when there is none. Ask with `.limit(1)`,
 * not `maybeSingle()`: PostgREST says "no row" with an empty list, while
 * maybeSingle() also reads an empty body (200 or 404, from something on the
 * way) as no row. That is no answer, and throws like any failed lookup.
 */
export function lookedUpRow<T>(result: { data: T[] | null; error: unknown }): T | null {
  if (result.error) throw result.error;
  if (!Array.isArray(result.data)) throw new Error("The lookup's answer was empty");
  return result.data[0] ?? null;
}

/** Reports why a credential could not be checked (its message and code only) and returns the error to throw. */
export function authLookupFailed(where: string, cause: unknown): AuthUnavailableError {
  const { message, code } = (cause ?? {}) as { message?: unknown; code?: unknown };
  reportError(where, {
    message: typeof message === "string" && message ? message : "no message",
    ...(typeof code === "string" && code ? { code } : {}),
  });
  return new AuthUnavailableError();
}

/** GoTrue's codes for a fault it has no name for. */
const UNNAMED = new Set(["unknown", "unexpected_failure"]);

/**
 * Whether an error of getUser means the question went unanswered. GoTrue
 * refuses a token (malformed, expired, its account gone or banned) with a 4xx
 * and an error code of its own; a signed-out session is auth-js's
 * AuthSessionMissingError. Any other error says nothing about the token: a
 * 5xx, no answer, or a 4xx without a code, which is the gateway's (it refuses
 * our own key that way). A 408 and a 429 are not about the token either. The
 * code decides rather than a list of refusals, because GoTrue adds to those
 * (`user_banned`). GoTrue before 2.145 (March 2024) sent no codes, so its
 * refusals would read as unanswered: refused all the same, with a 503.
 */
export function sessionLookupFailed(error: unknown): boolean {
  if (!error || isAuthSessionMissingError(error)) return false;
  const { status, code } = error as { status?: unknown; code?: unknown };
  const named = typeof code === "string" && code !== "" && !UNNAMED.has(code);
  const refusal =
    typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
  return !(named && refusal);
}

/** The answer when a credential could not be checked. */
export function authUnavailableResponse(): Response {
  return Response.json(
    {
      error:
        "Our server could not check your API key or sign-in just now. It was not refused; try again shortly.",
      code: "auth_unavailable",
    },
    { status: 503, headers: { "Retry-After": "5", "Cache-Control": "no-store" } }
  );
}
