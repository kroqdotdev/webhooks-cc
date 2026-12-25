/**
 * @fileoverview API authentication helpers for bearer-authenticated API routes.
 *
 * Validates API keys and Supabase session tokens against Supabase.
 */
import { publicEnv } from "./env";
import { createAdminClient } from "./supabase/admin";
import { apiKeyOwner, validateApiKeyWithMetadata } from "./supabase/api-keys";
import {
  authLookupFailed,
  authUnavailableResponse,
  lookedUpRow,
  sessionLookupFailed,
  withinLookupTime,
} from "@/lib/auth-unavailable";
import { markAgentTokenRequest } from "./agent/token-requests";
import { owesSecondFactor } from "@/lib/mfa-session";
import { countApiRead } from "@/lib/analytics-reads";
import { countDaily } from "@/lib/analytics-counts";
import { requestClient } from "@/lib/analytics-server";
import { TOOL_CATALOG } from "@webhooks-cc/mcp/catalog";

export type { UserPlan } from "./entitlements";
import type { UserPlan } from "./entitlements";

export interface ApiKeyValidation {
  /**
   * Owning user, or `null` for unowned agent-issued keys (auth.md anonymous
   * flow) that have not yet been claimed. Session-token validation always
   * yields a real (non-null) userId.
   */
  userId: string | null;
  plan?: UserPlan;
  /** True when the bearer is an agent-issued key (auth.md flows). */
  isAgentIssued?: boolean;
  /** The api_keys row, for API-key bearers. */
  keyId?: string;
  /** The agent registration, when the bearer is an agent access token. */
  agentRegistrationId?: string | null;
}

/**
 * Validation result for a Supabase session token. Unlike {@link ApiKeyValidation},
 * `userId` is always a real (non-null) user — session tokens never represent an
 * unowned agent-issued key.
 */
export interface SessionValidation {
  userId: string;
  plan?: UserPlan;
}

/** Null for a session that is refused; throws when it could not be checked. */
function validateSupabaseSessionWithPlan(accessToken: string): Promise<SessionValidation | null> {
  return withinLookupTime(() => lookUpSession(accessToken));
}

async function lookUpSession(accessToken: string): Promise<SessionValidation | null> {
  const admin = createAdminClient();
  const {
    data: { user },
    error: authError,
  } = await admin.auth.getUser(accessToken);

  if (sessionLookupFailed(authError)) {
    throw authError;
  }

  if (authError || !user) {
    return null;
  }

  // An account with two-factor sign-in on needs a session that passed it:
  // a password alone (aal1) is not enough for any route.
  if (await owesSecondFactor(user, accessToken)) {
    return null;
  }

  const userRow = lookedUpRow(
    await admin
      .from("users")
      .select("plan, suspended_at")
      .eq("id", user.id)
      .limit(1)
      .overrideTypes<{ plan: UserPlan; suspended_at: string | null }[], { merge: false }>()
  );

  // GoTrue's ban stops new sign-ins and refreshes; a token issued before the
  // suspension is refused here (migration 00114). So is one without a row,
  // which cannot be told from a suspended one: sign-up makes the row in the
  // auth user's own transaction and deleting the user removes it, so an
  // account that exists always has one.
  if (!userRow || userRow.suspended_at) {
    return null;
  }

  return {
    userId: user.id,
    plan: userRow.plan,
  };
}

/**
 * Build the RFC 9728 `WWW-Authenticate` challenge value pointing agents at the
 * OAuth protected-resource metadata document. This is the ONLY place this header
 * is constructed — surface routes must not duplicate it; they rely on
 * `authenticateRequest` / `authenticateSessionRequest` to emit it on 401s.
 */
export function wwwAuthenticateHeader(): string {
  return `Bearer resource_metadata="${publicEnv().NEXT_PUBLIC_APP_URL}/.well-known/oauth-protected-resource"`;
}

/** Extract Bearer token from Authorization header */
export function extractBearerToken(request: Request): string | null {
  const authHeader = request.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) return null;
  return authHeader.slice(7);
}

/**
 * Counts a read made with an API key or agent token for the daily analytics
 * report (lib/analytics-reads.ts); browser sessions are not counted. A call
 * the stdio MCP server makes for a tool names the tool (its first call per
 * tool call, packages/mcp/src/tool-calls.ts), which counts as one use of it.
 */
export function countBearerRead(request: Request, token: string, result: ApiKeyValidation): void {
  if (!token.startsWith("whcc_")) return;
  const userAgent = request.headers.get("user-agent");
  const via = result.isAgentIssued ? "agent_token" : "api_key";
  countApiRead({ method: request.method, userAgent, userId: result.userId, via });
  const tool = request.headers.get("x-webhooks-cc-tool");
  // Only the stdio server's own calls, and only tools it has: anyone can send
  // the header, and each value would otherwise be a row and an event.
  if (tool && Object.hasOwn(TOOL_CATALOG, tool)) {
    const client = requestClient(via, userAgent);
    if (client === "mcp") {
      countDaily({ userId: result.userId, metric: "mcp_tool", client, key: tool });
    }
  }
}

/** Validate an API key. Returns userId or null; throws as validateBearerTokenWithPlan() does. */
export async function validateApiKey(apiKey: string): Promise<string | null> {
  const result = await validateBearerTokenWithPlan(apiKey);
  return result?.userId ?? null;
}

/**
 * Validate a bearer token (API key or Supabase session) and return userId plus
 * plan. Null means it was refused: unknown, expired, revoked, or of a
 * suspended account. A check that could not be made is reported and throws
 * AuthUnavailableError, which callers answer with authUnavailableResponse();
 * a caller that does not catch it fails, and never lets the request through.
 */
export async function validateBearerTokenWithPlan(token: string): Promise<ApiKeyValidation | null> {
  try {
    if (token.startsWith("whcc_")) {
      return await validateApiKeyWithMetadata(token);
    }

    return await validateSupabaseSessionWithPlan(token);
  } catch (error) {
    throw authLookupFailed("Failed to validate bearer token against Supabase", error);
  }
}

/** Backwards-compatible alias for API-key consumers. */
export async function validateApiKeyWithPlan(apiKey: string): Promise<ApiKeyValidation | null> {
  return validateBearerTokenWithPlan(apiKey);
}

/**
 * Authenticate a request using a Bearer API key or Supabase session token.
 * Returns { success: true, userId } on success, or { success: false, response } on failure.
 *
 * NOTE: `userId` may be `null` when the bearer is an unowned, agent-issued key
 * (auth.md anonymous flow) that has not yet been claimed. The key is a VALID
 * bearer, but it is not bound to a user. Handlers that require a real user
 * (e.g. anything writing rows keyed on `user_id`, per-user rate limiting, or
 * account-scoped reads) MUST treat a null `userId` as forbidden and reject the
 * request themselves. Those routes are intentionally NOT modified here.
 */
export type AuthResult =
  | {
      success: true;
      userId: string | null;
      isAgentIssued?: boolean;
      keyId?: string;
      agentRegistrationId?: string | null;
    }
  | { success: false; response: Response };

/**
 * Result of session-only authentication. `userId` is always a real (non-null)
 * user because session-token validation never yields an unowned key.
 */
export type SessionAuthResult =
  { success: true; userId: string } | { success: false; response: Response };

export async function authenticateRequest(request: Request): Promise<AuthResult> {
  const token = extractBearerToken(request);
  if (!token) {
    return {
      success: false,
      response: new Response(JSON.stringify({ error: "Missing authorization header" }), {
        status: 401,
        headers: {
          "Content-Type": "application/json",
          "WWW-Authenticate": wwwAuthenticateHeader(),
        },
      }),
    };
  }

  let result: ApiKeyValidation | null;
  try {
    result = await validateBearerTokenWithPlan(token);
  } catch {
    return { success: false, response: authUnavailableResponse() };
  }
  if (!result) {
    return {
      success: false,
      response: new Response(JSON.stringify({ error: "Invalid token" }), {
        status: 401,
        headers: {
          "Content-Type": "application/json",
          "WWW-Authenticate": wwwAuthenticateHeader(),
        },
      }),
    };
  }

  if (result.agentRegistrationId) markAgentTokenRequest(request);
  countBearerRead(request, token, result);
  return {
    success: true,
    userId: result.userId,
    isAgentIssued: result.isAgentIssued,
    keyId: result.keyId,
    agentRegistrationId: result.agentRegistrationId ?? null,
  };
}

/**
 * Like {@link authenticateRequest}, but rejects unowned, agent-issued keys
 * (auth.md anonymous flow) that have not been claimed: a valid bearer with a
 * `null` userId yields a 403. On success `userId` is guaranteed non-null.
 *
 * Use this for routes that write rows keyed on `user_id`, perform per-user rate
 * limiting, or do account-scoped reads — anything that needs a real user. This
 * is where the api-auth boundary enforces the "claim before you write" rule
 * documented on {@link AuthResult}.
 */
export async function authenticateRequestRequireUser(
  request: Request
): Promise<
  | { success: true; userId: string; keyId?: string; agentRegistrationId?: string | null }
  | { success: false; response: Response }
> {
  const auth = await authenticateRequest(request);
  if (!auth.success) return auth;

  if (auth.userId === null) {
    return {
      success: false,
      response: new Response(
        JSON.stringify({
          error:
            "This operation requires a claimed account. Complete the claim ceremony to bind your agent key to a user.",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      ),
    };
  }

  // keyId: set for an API key (an agent token too), absent for a browser
  // session; agentRegistrationId: set for an agent token.
  return {
    success: true,
    userId: auth.userId,
    keyId: auth.keyId,
    agentRegistrationId: auth.agentRegistrationId ?? null,
  };
}

/**
 * Authenticate a request using only a Supabase session token.
 * Rejects API keys — use this for sensitive routes (account deletion, billing mutations)
 * where long-lived API keys should not have access.
 */
export async function authenticateSessionRequest(request: Request): Promise<SessionAuthResult> {
  const token = extractBearerToken(request);
  if (!token) {
    return {
      success: false,
      response: new Response(JSON.stringify({ error: "Missing authorization header" }), {
        status: 401,
        headers: {
          "Content-Type": "application/json",
          "WWW-Authenticate": wwwAuthenticateHeader(),
        },
      }),
    };
  }

  if (token.startsWith("whcc_")) {
    void countSessionOnlyRefusal(request, token);
    return {
      success: false,
      response: new Response(
        JSON.stringify({
          error: "API keys are not allowed for this operation. Use a session token.",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      ),
    };
  }

  let result: SessionValidation | null;
  try {
    result = await validateSupabaseSessionWithPlan(token);
  } catch (error) {
    authLookupFailed("Failed to validate session token against Supabase", error);
    return { success: false, response: authUnavailableResponse() };
  }
  if (!result) {
    return {
      success: false,
      response: new Response(JSON.stringify({ error: "Invalid session token" }), {
        status: 401,
        headers: {
          "Content-Type": "application/json",
          "WWW-Authenticate": wwwAuthenticateHeader(),
        },
      }),
    };
  }

  return { success: true, userId: result.userId };
}

/**
 * Counts an API key or agent token turned away by a route that needs a
 * browser session, per account and client: where an agent gets stuck. Only a
 * live key is counted. The lookup only reads (a refused key is not a use of
 * it), runs on the refusal alone, and is not awaited, so the answer never
 * waits on it.
 */
async function countSessionOnlyRefusal(request: Request, token: string): Promise<void> {
  try {
    const result = await apiKeyOwner(token);
    if (!result) return;
    countDaily({
      userId: result.userId,
      metric: "refused",
      client: requestClient(
        result.isAgentIssued ? "agent_token" : "api_key",
        request.headers.get("user-agent")
      ),
      key: "session_only",
    });
  } catch {
    // A count is never worth failing the request over.
  }
}
