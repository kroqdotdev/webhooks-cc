import { countBearerRead, extractBearerToken, validateBearerTokenWithPlan } from "@/lib/api-auth";
import { AuthUnavailableError, authUnavailableResponse } from "@/lib/auth-unavailable";
import {
  applyRateLimitHeaders,
  checkRateLimitWithInfo,
  type RateLimitInfo,
} from "@/lib/rate-limit";
import { checkAccountRateLimit } from "@/lib/rate-limit-overrides";
import {
  InvalidSearchCursorError,
  isRequestKind,
  type CountSearchRequestsInput,
} from "@/lib/supabase/search";
import { SearchBusyError } from "@/lib/search-gate";
import {
  applySearchProgressHeaders,
  isPagedSearch,
  MAX_SEARCH_TERM_LENGTH,
  parseSearchTime,
  reportSearch,
  runBoundedSearch,
  type SearchProgress,
} from "@/lib/search-request-params";
import { reportError } from "@/lib/observability";

const WINDOW_MS = 10 * 60_000;

/** First pages per window, and what the two routes' limits and error reports are named. */
const ROUTES = {
  list: { key: "search", limit: 60, errorText: "Search API route error" },
  count: { key: "search-count", limit: 120, errorText: "Search count API route error" },
};

interface SearchScope extends CountSearchRequestsInput {
  cursor?: string;
  budgetMs: number;
  cancelToken: string;
}

interface SearchAnswer {
  body: unknown;
  progress: SearchProgress;
  slices: number;
  results: number;
}

function refused(error: string): Response {
  return Response.json({ error }, { status: 400 });
}

/**
 * What the search list and count routes share: who asks, how often, the
 * filters, and how a search ends. `prepare` reads the route's own parameters
 * and gives the search to run, or a refusal.
 */
export async function searchRoute(
  request: Request,
  kind: keyof typeof ROUTES,
  prepare: (params: URLSearchParams) => Response | ((scope: SearchScope) => Promise<SearchAnswer>)
): Promise<Response> {
  const { key, limit, errorText } = ROUTES[kind];
  let rateLimit: RateLimitInfo | undefined;
  try {
    const token = extractBearerToken(request);
    if (!token) {
      return Response.json({ error: "Missing authorization header" }, { status: 401 });
    }

    const validated = await validateBearerTokenWithPlan(token);
    if (!validated) {
      return Response.json({ error: "Invalid token" }, { status: 401 });
    }
    countBearerRead(request, token, validated);
    // Unowned, agent-issued keys (auth.md anonymous flow) have no user to scope
    // the search to. Rate-limit by IP BEFORE rejecting — the per-user limiter
    // below never runs for them, so without this an unclaimed key could hammer
    // this endpoint (and its bearer validation) unthrottled.
    if (validated.userId === null) {
      const agentLimit = await checkRateLimitWithInfo(request, `${key}-unclaimed`, 60, WINDOW_MS);
      if (agentLimit.response) return agentLimit.response;
      return Response.json(
        { error: "This operation requires a claimed account." },
        { status: 403 }
      );
    }

    const { userId, plan } = validated;
    const params = new URL(request.url).searchParams;
    const cursor = params.get("cursor")?.trim() || undefined;
    // Reading on from a cursor has its own, larger allowance: one search
    // read to the end takes several pages, and the gate already bounds how
    // many run at once.
    const taken = cursor
      ? await checkAccountRateLimit("search", userId, `${key}-more:${userId}`, 300, WINDOW_MS)
      : await checkAccountRateLimit("search", userId, `${key}:${userId}`, limit, WINDOW_MS);
    if (taken.response) return taken.response;
    rateLimit = taken;

    // Epoch ms, or a duration back from now ("1h").
    const from = parseSearchTime(params.get("from"));
    if (from === null) return applyRateLimitHeaders(refused("invalid_from"), taken);
    const to = parseSearchTime(params.get("to"));
    if (to === null) return applyRateLimitHeaders(refused("invalid_to"), taken);
    const requestKind = params.get("kind") ?? undefined;
    if (requestKind !== undefined && !isRequestKind(requestKind)) {
      return applyRateLimitHeaders(refused("invalid_kind"), taken);
    }
    const q = params.get("q") ?? undefined;
    if (q && q.length > MAX_SEARCH_TERM_LENGTH) {
      return applyRateLimitHeaders(refused("invalid_q"), taken);
    }
    const search = prepare(params);
    if (search instanceof Response) return applyRateLimitHeaders(search, taken);

    const slug = params.get("slug") ?? undefined;
    const method = params.get("method") ?? undefined;
    const paged = isPagedSearch(params);
    // A search answers within its time budget with what it found and where it
    // stopped, which also travels in X-Search-* headers.
    const { result, waitedMs, ranMs } = await runBoundedSearch({
      userId,
      signal: request.signal,
      paged,
      run: (budget) =>
        search({ userId, plan, slug, method, kind: requestKind, q, from, to, cursor, ...budget }),
    });
    reportSearch({
      userId,
      kind,
      scoped: Boolean(slug?.trim()),
      hasTerm: Boolean(q?.trim()),
      continued: Boolean(cursor),
      paged,
      complete: result.progress.complete,
      slices: result.slices,
      results: result.results,
      durationMs: ranMs,
      waitedMs,
    });
    return applyRateLimitHeaders(
      applySearchProgressHeaders(Response.json(result.body), result.progress),
      taken
    );
  } catch (err) {
    if (err instanceof AuthUnavailableError) return authUnavailableResponse();
    let response: Response;
    if (err instanceof InvalidSearchCursorError) {
      response = refused("invalid_cursor");
    } else if (err instanceof SearchBusyError) {
      response = Response.json(
        { error: "search_busy", message: err.message },
        { status: 429, headers: { "Retry-After": String(err.retryAfterSeconds) } }
      );
    } else if (request.signal.aborted) {
      // The client went away; nobody reads this answer.
      return new Response(null, { status: 499 });
    } else {
      reportError(errorText, err);
      response = Response.json({ error: "Internal server error" }, { status: 500 });
    }
    return rateLimit ? applyRateLimitHeaders(response, rateLimit) : response;
  }
}
