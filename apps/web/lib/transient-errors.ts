/**
 * Telling a passing failure (the database or its gateway gone for a moment)
 * from one that will happen again. Kept apart from `observability.ts` so
 * modules whose tests mock that one can still use it.
 */

/** HTTP statuses a gateway answers while what is behind it is briefly away. */
const PASSING_STATUSES = new Set([408, 502, 503, 504]);

/**
 * Keeps the HTTP status of a Supabase answer on its error, so a gateway's
 * own answer can be told apart: when Postgres or PostgREST is away the
 * gateway answers 502, 503 or 504 with a body of its own ("upstream connect
 * error or disconnect/reset before headers"), which carries no code.
 * postgrest-js reports any fetch that rejected as status 0, a bad header of
 * ours included, so 0 alone says nothing; the message tells them apart.
 */
export function withStatus<E extends object>(error: E, status: number): E & { status: number } {
  return Object.assign(error, { status });
}

/**
 * Whether a database error is a passing one (the connection, a deadlock, a
 * serialization failure, too little room, a statement or lock timeout, the
 * server going down, PostgREST or its gateway unable to reach what is behind
 * them): the same call is likely to go through when tried again. An error's
 * `cause` is looked at too, so a wrapped query error keeps its class.
 */
export function isTransientDbError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== "object") return true; // no answer at all
  // A fetch that failed never reached the database. Any other TypeError is
  // a bug of ours, which no retry clears.
  if (err instanceof TypeError) return isFailedFetch(err);
  const { code, status, message, cause } = err as {
    code?: unknown;
    status?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  // A code decides when there is one; a status only for an answer without
  // one (a gateway's own), so a lasting code is never taken as passing.
  if (typeof code === "string" && code !== "") {
    if (/^(08|40|53|57)/.test(code)) return true; // connection, rollback, resources, operator
    if (code === "55P03") return true; // lock_not_available (lock_timeout)
    if (/^PGRST00\d$/.test(code)) return true; // PostgREST could not reach Postgres
    return false;
  }
  if (typeof status === "number" && PASSING_STATUSES.has(status)) return true;
  // postgrest-js reports a fetch that failed or was cut off as a plain
  // object named after the fetch's error ("TypeError: fetch failed"); any
  // other TypeError there is a request of ours fetch refused.
  if (
    typeof message === "string" &&
    /^(TypeError: (fetch failed|terminated)|(FetchError|AbortError|TimeoutError):)/.test(message)
  ) {
    return true;
  }
  if (cause !== undefined && depth < 3) return isTransientDbError(cause, depth + 1);
  return false;
}

/** Codes of a connection that failed or was cut, on a failed fetch's `cause`. */
const NETWORK_CODES =
  /^(UND_ERR_|ECONNRESET$|ECONNREFUSED$|ECONNABORTED$|ETIMEDOUT$|EAI_AGAIN$|ENOTFOUND$|EPIPE$|ENETUNREACH$|EHOSTUNREACH$)/;

/** Whether a TypeError is the one `fetch` throws when the request did not go through. */
function isFailedFetch(err: TypeError): boolean {
  if (err.message === "fetch failed") return true;
  const code = (err.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && NETWORK_CODES.test(code);
}
