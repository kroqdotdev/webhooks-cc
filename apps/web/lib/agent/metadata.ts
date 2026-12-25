import { publicEnv } from "@/lib/env";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  ASSERTION_REVOKED_EVENT,
  AUTHORIZATION_CODE_GRANT,
  REFRESH_TOKEN_GRANT,
  CLAIM_GRANT,
  CLAIMED_ASSERTION_TTL_SECONDS,
  CLAIM_POLL_INTERVAL_SECONDS,
  DEFAULT_IDJAG_MAX_AUTH_AGE_SECONDS,
  MAX_CLAIM_ATTEMPTS,
  MAX_CODE_FAILURES,
  MAX_CONNECTED_AGENTS,
  USER_CODE_TTL_SECONDS,
  VERIFIED_EMAIL_SUNSET_AT,
  ID_JAG_ASSERTION_TYPE,
  JWT_BEARER_GRANT,
  MAX_LIVE_TOKENS,
  POST_CLAIM_SCOPES,
  POW_ALGORITHM,
  POW_CHALLENGE_TTL_SECONDS,
  POW_MAX_WORK_BITS,
  PRE_CLAIM_SCOPES,
  SANDBOX_MAX_ENDPOINTS,
  SANDBOX_MAX_LIST,
  SANDBOX_REQUEST_BUDGET,
  SANDBOX_REQUESTS_PER_ENDPOINT,
  UNCLAIMED_LIFETIME_SECONDS,
} from "./constants";

/**
 * Discovery documents and /auth.md for agent registration (WorkOS auth.md
 * v0.6). Pure builders: URLs come from NEXT_PUBLIC_APP_URL and numbers from
 * ./constants, so the routes and the unit test share one source. Whether an
 * ID-JAG issuer is trusted is passed in by the route.
 */

export interface AgentMetadataOptions {
  /** True when AGENT_IDJAG_PROVIDERS trusts at least one issuer. */
  idJagEnabled: boolean;
  /** AGENT_IDJAG_MAX_AUTH_AGE_SECONDS, quoted in /auth.md. */
  idJagMaxAuthAgeSeconds?: number;
  /**
   * True when teams may trust organisation ID-JAG issuers
   * (AGENT_IDJAG_ORG_ISSUER_PREFIXES): the token endpoint then takes an
   * ID-JAG as a jwt-bearer assertion (lib/agent/org-id-jag.ts).
   */
  orgIdJagEnabled?: boolean;
}

/** draft-ietf-oauth-identity-assertion-authz-grant Section 7.2. */
export const ID_JAG_GRANT_PROFILE = "urn:ietf:params:oauth:grant-profile:id-jag";

/** Resource identifier of the protected API (the audience of an ID-JAG). */
function resourceUrl(appUrl: string): string {
  return `${appUrl}/api/`;
}

function urls(appUrl: string) {
  return {
    resource: resourceUrl(appUrl),
    authMd: `${appUrl}/auth.md`,
    prm: `${appUrl}/.well-known/oauth-protected-resource`,
    asMetadata: `${appUrl}/.well-known/oauth-authorization-server`,
    jwks: `${appUrl}/.well-known/jwks.json`,
    identity: `${appUrl}/api/agent/identity`,
    challenge: `${appUrl}/api/agent/identity/challenge`,
    claim: `${appUrl}/api/agent/identity/claim`,
    token: `${appUrl}/api/oauth2/token`,
    revoke: `${appUrl}/api/oauth2/revoke`,
    events: `${appUrl}/api/agent/event/notify`,
    sandbox: `${appUrl}/api/agent/sandbox/endpoints`,
    sandboxRequest: `${appUrl}/api/agent/sandbox/requests`,
    docs: `${appUrl}/docs/agents`,
    mcp: `${appUrl}/mcp`,
    mcpPrm: `${appUrl}/.well-known/oauth-protected-resource/mcp`,
    mcpDocs: `${appUrl}/docs/mcp`,
    authorize: `${appUrl}/oauth/authorize`,
    register: `${appUrl}/api/oauth2/register`,
    llms: `${appUrl}/llms.txt`,
  };
}

const SCOPES = [...PRE_CLAIM_SCOPES, ...POST_CLAIM_SCOPES];

/**
 * Absolute URL of the hosted `/auth.md`, for the root `<link rel="auth.md">`
 * so probing agents find it without first triggering a 401.
 */
export function buildAuthMdUrl(): string {
  return `${publicEnv().NEXT_PUBLIC_APP_URL}/auth.md`;
}

// ---------------------------------------------------------------------------
// RFC 9728 Protected Resource Metadata
// ---------------------------------------------------------------------------

export interface ProtectedResourceMetadata {
  resource: string;
  resource_name: string;
  resource_logo_uri: string;
  authorization_servers: string[];
  bearer_methods_supported: string[];
  resource_documentation: string;
  scopes_supported: string[];
}

/**
 * The query an RFC 3986 URI may carry: unreserved characters, percent
 * escapes, sub-delims, ":", "@", "/" and "?". None of them is a quote, a
 * backslash, a space or a line break, so it cannot leave the quoted-string
 * of a WWW-Authenticate parameter. `URL.search` already escapes the quote
 * and spaces, but keeps a backslash and characters such as "{" or "|", which
 * this refuses.
 */
const SETTINGS_QUERY = /^\?[A-Za-z0-9\-._~%!$&'()*+,;=:@/?]+$/;

/**
 * The MCP server's settings (`?tools=core,teams&readonly=1`) from an address,
 * to carry over into its metadata URL and resource exactly as the client
 * sent them; empty when there are none, when the query is long, or when it
 * holds anything an RFC 3986 query cannot (it ends up in a WWW-Authenticate
 * header). The path is not repeated: Next.js answers `/mcp/` with a redirect
 * to `/mcp` before any route runs, so the metadata names `/mcp`, and clients
 * compare resource paths with the trailing slash ignored (the MCP SDK's
 * `checkResourceAllowed`).
 */
export function mcpSettingsQuery(url: URL): string {
  const query = url.search;
  return query.length > 1 && query.length <= 256 && SETTINGS_QUERY.test(query) ? query : "";
}

/**
 * Served at `/.well-known/oauth-protected-resource/mcp` (RFC 9728 3.1: the
 * resource's path appended): the remote MCP server, which takes the same
 * tokens as the API. Its 401s point here. A client given the server's
 * address with settings (`/mcp?tools=all`) checks that the metadata names
 * that address (RFC 9728 3.3), so the settings come back in `resource`; the
 * authorization and token endpoints take them as the same resource.
 */
export function buildMcpProtectedResourceMetadata(settings = ""): ProtectedResourceMetadata {
  const appUrl = publicEnv().NEXT_PUBLIC_APP_URL;
  return {
    resource: `${appUrl}/mcp${settings}`,
    resource_name: "webhooks.cc MCP server",
    resource_logo_uri: `${appUrl}/icon-512.png`,
    authorization_servers: [appUrl],
    bearer_methods_supported: ["header"],
    resource_documentation: `${appUrl}/docs/mcp`,
    scopes_supported: POST_CLAIM_SCOPES,
  };
}

/** Served at `/.well-known/oauth-protected-resource`. */
export function buildProtectedResourceMetadata(): ProtectedResourceMetadata {
  const appUrl = publicEnv().NEXT_PUBLIC_APP_URL;
  return {
    resource: resourceUrl(appUrl),
    resource_name: "webhooks.cc",
    resource_logo_uri: `${appUrl}/icon-512.png`,
    // Must equal the AS metadata `issuer` (no trailing slash).
    authorization_servers: [appUrl],
    bearer_methods_supported: ["header"],
    resource_documentation: `${appUrl}/auth.md`,
    // Advisory: what an unclaimed token reaches is decided by the routes.
    scopes_supported: SCOPES,
  };
}

// ---------------------------------------------------------------------------
// RFC 8414 Authorization Server Metadata with the auth.md `agent_auth` block
// ---------------------------------------------------------------------------

export interface AgentAuthMetadata {
  skill: string;
  identity_endpoint: string;
  claim_endpoint: string;
  events_endpoint: string;
  identity_types_supported: string[];
  identity_assertion?: { assertion_types_supported: string[] };
  events_supported: string[];
  anonymous: {
    credential_types_supported: string[];
    proof_of_work: { challenge_endpoint: string; algorithms_supported: string[] };
    sandbox: {
      endpoints_url: string;
      lifetime_seconds: number;
      max_endpoints: number;
      max_requests_per_endpoint: number;
      max_requests: number;
    };
  };
  register_uri: string;
  claim_uri: string;
}

export interface AuthorizationServerMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported: string[];
  bearer_methods_supported: string[];
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  revocation_endpoint: string;
  jwks_uri: string;
  response_types_supported: string[];
  response_modes_supported: string[];
  grant_types_supported: string[];
  code_challenge_methods_supported: string[];
  token_endpoint_auth_methods_supported: string[];
  revocation_endpoint_auth_methods_supported: string[];
  client_id_metadata_document_supported: boolean;
  authorization_response_iss_parameter_supported: boolean;
  service_documentation: string;
  /** Only while teams may trust organisation issuers. */
  authorization_grant_profiles_supported?: string[];
  agent_auth: AgentAuthMetadata;
}

/** Served at `/.well-known/oauth-authorization-server`. */
export function buildAuthorizationServerMetadata(
  options: AgentMetadataOptions
): AuthorizationServerMetadata {
  const appUrl = publicEnv().NEXT_PUBLIC_APP_URL;
  const u = urls(appUrl);

  return {
    // The PRM, restated (auth.md Step 1b).
    resource: u.resource,
    authorization_servers: [appUrl],
    scopes_supported: SCOPES,
    bearer_methods_supported: ["header"],

    issuer: appUrl,
    // OAuth 2.1 with PKCE for remote MCP clients (the MCP authorization
    // spec): Client ID Metadata Documents preferred, Dynamic Client
    // Registration for clients that have not moved yet, public clients only.
    authorization_endpoint: u.authorize,
    token_endpoint: u.token,
    registration_endpoint: u.register,
    revocation_endpoint: u.revoke,
    jwks_uri: u.jwks,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: [
      AUTHORIZATION_CODE_GRANT,
      REFRESH_TOKEN_GRANT,
      JWT_BEARER_GRANT,
      CLAIM_GRANT,
    ],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    client_id_metadata_document_supported: true,
    // RFC 9207: every authorization response carries `iss`.
    authorization_response_iss_parameter_supported: true,
    service_documentation: u.authMd,
    ...(options.orgIdJagEnabled
      ? { authorization_grant_profiles_supported: [ID_JAG_GRANT_PROFILE] }
      : {}),
    agent_auth: {
      skill: u.authMd,
      identity_endpoint: u.identity,
      claim_endpoint: u.claim,
      // Where trusted ID-JAG providers push Security Event Tokens (RFC 8935).
      events_endpoint: u.events,
      // An agent only tries identity_assertion when it is listed (AUTH.md Step 2).
      identity_types_supported: options.idJagEnabled
        ? ["anonymous", "service_auth", "identity_assertion"]
        : ["anonymous", "service_auth"],
      ...(options.idJagEnabled
        ? { identity_assertion: { assertion_types_supported: [ID_JAG_ASSERTION_TYPE] } }
        : {}),
      events_supported: [ASSERTION_REVOKED_EVENT],
      anonymous: {
        credential_types_supported: ["access_token"],
        // Our extensions; generic clients ignore unknown members.
        proof_of_work: {
          challenge_endpoint: u.challenge,
          algorithms_supported: [POW_ALGORITHM],
        },
        sandbox: {
          endpoints_url: u.sandbox,
          lifetime_seconds: UNCLAIMED_LIFETIME_SECONDS,
          max_endpoints: SANDBOX_MAX_ENDPOINTS,
          max_requests_per_endpoint: SANDBOX_REQUESTS_PER_ENDPOINT,
          max_requests: SANDBOX_REQUEST_BUDGET,
        },
      },
      // Pre-v0.2 names, kept because agent-readiness scanners still look
      // for them (auth.md issue #16). `anonymous.credential_types_supported`
      // above is there for the same reason.
      register_uri: u.identity,
      claim_uri: u.claim,
    },
  };
}

// ---------------------------------------------------------------------------
// Hosted /auth.md
// ---------------------------------------------------------------------------

function hours(seconds: number): string {
  return `${seconds / 3600} hours`;
}

/**
 * The hosted `/auth.md`: auth.md v0.6's Steps 1 to 6 with our values, plus
 * the proof of work and the sandbox, which are webhooks.cc extensions.
 */
export function buildAuthMd(options: AgentMetadataOptions): string {
  const appUrl = publicEnv().NEXT_PUBLIC_APP_URL;
  const u = urls(appUrl);
  const maxAuthAge = options.idJagMaxAuthAgeSeconds ?? DEFAULT_IDJAG_MAX_AUTH_AGE_SECONDS;

  return `# webhooks.cc agent registration (auth.md)

You are an agent. If a human is with you and your client can add a remote
MCP server (Claude Code, Cursor, VS Code, Codex, claude.ai and ChatGPT all
can), start with option 1 below: the remote server at ${u.mcp} needs one
approval in their browser and no code.

Otherwise, register yourself: webhooks.cc implements
[auth.md v0.6](https://github.com/workos/auth.md) agent registration. Without an account you can register anonymously, solve a
short proof of work, and use a sandbox: capture webhooks on up to
${SANDBOX_MAX_ENDPOINTS} temporary endpoints and read them back. When your
human wants to keep them, or you need their account, run the claim ceremony:
they sign in and type a code you show them. Follow the steps in order.

Human-readable guide: ${u.docs}

## Start here: use the tools you have

Take the first option that fits.

1. **Your client can add a remote MCP server, and a human is around: use
   the remote server.** This is the default for coding agents (Claude Code,
   Cursor, VS Code, Codex) as much as for hosted ones (claude.ai, ChatGPT).
   The one exception is a task that sends to a handler on this machine
   (\`send_to\`, \`replay_request\`, \`targetUrl\`) or shares a local site
   (\`share_port\`), which the remote server cannot reach: take option 2 for
   that, or send to a capture URL and forward it with \`whk tunnel <port> --endpoint <slug>\`. The server is \`${u.mcp}\` (streamable HTTP, OAuth). Your human signs in,
   or signs up, and clicks Connect once in the browser: no code to type,
   nothing that expires after ${hours(UNCLAIMED_LIFETIME_SECONDS)}, and their account's tools (mock
   responses, forwarding, signature checks, email). Suggest it with the line
   for your client:
   - Claude Code: \`claude mcp add -s user --transport http webhooks-cc ${u.mcp}\`,
     then \`/mcp\` in Claude Code to sign in
   - Codex: \`codex mcp add webhooks-cc --url ${u.mcp}\` (it opens the
     browser to sign in; if it does not, \`codex mcp login webhooks-cc\`)
   - Cursor, in \`.cursor/mcp.json\`:
     \`{ "mcpServers": { "webhooks-cc": { "url": "${u.mcp}" } } }\`
   - VS Code, in \`.vscode/mcp.json\`:
     \`{ "servers": { "webhooks-cc": { "type": "http", "url": "${u.mcp}" } } }\`
   - claude.ai and Claude Desktop: in Settings, Connectors, add a custom
     connector with the URL \`${u.mcp}\`. ChatGPT: add it as a custom
     connector (in developer mode)
   - Any other client: add \`${u.mcp}\` as a remote (streamable HTTP) server

   Then stop and hand over. Tools from a newly added server appear only
   after your client reconnects or restarts, so wait for your human there;
   do not start a sandbox claim as well. Setup for each client is at
   ${u.mcpDocs}#remote-server. A client that can send headers may use an API
   key instead: \`Authorization: Bearer whcc_...\`.

Options 2 to 5 are the fallback, and they start in the sandbox. It needs
nothing from your human: it is free, anonymous, isolated from every account,
and deleted after ${hours(UNCLAIMED_LIFETIME_SECONDS)}. It lacks more than ${SANDBOX_MAX_ENDPOINTS} endpoints, mock responses,
forwarding, signature checks and email. Pick it when nobody wants an
account, for throwaway captures, or with no human present. If your task
needs email, connect an account before anything sends mail: a message to
a sandbox address is refused for good, and many senders then stop mailing
that address. For tests that run in CI, connect an account and ask for an
API key to keep in \`WHK_API_KEY\`, since a sandbox is gone after a day.
Your human can still keep what you made in the sandbox through the claim;
the remote server does not move sandbox endpoints into the account.

2. **The local MCP server**, for clients that run local (stdio) servers:
   \`claude mcp add webhooks-cc -- npx -y @webhooks-cc/mcp\`, or
   \`npx -y @webhooks-cc/mcp setup cursor\` (or \`vscode\`, \`codex\`,
   \`windsurf\`, \`claude-desktop\`). No key needed: your first
   \`create_endpoint\` registers you. Later, \`connect_account\` then
   \`wait_for_connection\` moves everything into your human's account.
   Connected to an account (an API key or a claim), the local server is
   also the one you need to send to localhost (\`send_to\`,
   \`replay_request\`, \`targetUrl\`) and for its prompts and resources, which
   the remote server lacks.
3. **You run Claude Code and can install plugins:**
   \`/plugin install webhooks-cc --marketplace kroqdotdev/webhooks-cc\` (the
   local MCP server plus the webhooks-cc skill).
4. **You can run code.** Each of these registers, solves the proof of work
   and reuses the sandbox on the next run:
   - Python: \`pip install webhooks-cc\`, then \`WebhooksCC.sandbox()\`
   - Node: \`npm i @webhooks-cc/sdk\`, then \`WebhooksCC.sandbox()\`
   - Go: \`go get webhooks.cc/go\`, then \`webhookscc.NewSandbox(ctx)\`
   - Shell: \`whk sandbox create --json\` (install with
     \`curl -fsSL ${appUrl}/install.sh | sh\` or
     \`brew install kroqdotdev/tap/whk\`; without root,
     \`curl -fsSL ${appUrl}/install.sh | WHK_INSTALL_DIR="$HOME/.local/bin" sh\`)
5. **You only have HTTP:** follow Steps 1 to 6 below. Any User-Agent works.

Connected before? Options 2 to 4 keep the sandbox and your human's
connection in one file and reuse it: \`~/.config/whk/agent.json\` (or
\`$XDG_CONFIG_HOME/whk/agent.json\`; macOS
\`~/Library/Application Support/whk/agent.json\`; Windows
\`%APPDATA%\\whk\\agent.json\`; \`WHK_AGENT_FILE\` overrides it). Read it before
registering again: \`WebhooksCC.connected()\` in the SDKs does. Its format is in
${u.docs}. Your human has an API key? Set \`WHK_API_KEY\` and skip all of
this.

For the claim email, use the address your human signs in to webhooks.cc
with (their GitHub or Google primary email if they sign in that way).

## At a glance

| Item | Value |
| --- | --- |
| Unclaimed registration, its identity assertion and its sandbox | ${hours(UNCLAIMED_LIFETIME_SECONDS)} |
| Access token | ${ACCESS_TOKEN_TTL_SECONDS / 60} minutes, never past the registration; at most ${MAX_LIVE_TOKENS} live per registration |
| Sandbox endpoints | ${SANDBOX_MAX_ENDPOINTS} at a time, each living until the registration expires |
| Sandbox captures | ${SANDBOX_REQUESTS_PER_ENDPOINT} per endpoint, ${SANDBOX_REQUEST_BUDGET} per registration |
| Proof-of-work challenge | valid ${POW_CHALLENGE_TTL_SECONDS / 60} minutes, single use |
| Claim code (\`user_code\`) | ${USER_CODE_TTL_SECONDS / 60} minutes, ${MAX_CODE_FAILURES} wrong tries; ${MAX_CLAIM_ATTEMPTS} attempts per registration |
| Claimed assertion | ${CLAIMED_ASSERTION_TTL_SECONDS / 86400} days |
| Connected agents per account | ${MAX_CONNECTED_AGENTS} |
| Anonymous registrations | 5 per hour per IP address |

## Step 1: Discover

- Protected Resource Metadata: ${u.prm}
- Authorization Server Metadata: ${u.asMetadata}
- Signing keys of our identity assertions: ${u.jwks}

A 401 from the API carries \`WWW-Authenticate: Bearer resource_metadata="..."\`
pointing at the first document. The \`agent_auth\` block in the second one
lists the endpoints below.

## Step 2: Pick a method

- **anonymous**: you have neither. Gives you the sandbox right away; a
  claim is optional.
- **service_auth**: you have only your user's email. Nothing works until
  they complete the claim ceremony; no proof of work and no sandbox:

  \`\`\`http
  POST ${u.identity}
  Content-Type: application/json

  { "type": "service_auth", "login_hint": "user@example.com", "client_name": "my-agent" }
  \`\`\`

  The response carries \`registration_id\`, \`claim_url\`, \`claim_token\`,
  \`claim_token_expires\`, \`post_claim_scopes\` and the first claim attempt as
  \`claim: { user_code, expires_in, verification_uri, interval }\`. Continue
  at Step 4b.
- **identity_assertion** (ID-JAG): ${
    options.idJagEnabled
      ? `accepted from the issuers this deployment trusts. The assertion needs an
  \`auth_time\` within the last ${maxAuthAge} seconds, else the answer is 401
  \`login_required\`: have your user sign in at your provider again and mint a
  fresh ID-JAG. When its verified email belongs to an existing account that
  has not linked your provider identity yet, the answer is 401
  \`interaction_required\` with the same fields as a service_auth
  registration: continue at Step 4b. Once the human confirms, the next ID-JAG
  for the same identity registers directly.`
      : "no identity provider is trusted yet; it answers `issuer_not_enabled`."
  }

## Step 3: Register (anonymous)

Anonymous registration needs a solved proof-of-work challenge. Get one:

\`\`\`http
POST ${u.challenge}
\`\`\`

\`\`\`json
{
  "challenge": "pow1.eyJ2Ijox...",
  "algorithm": "${POW_ALGORITHM}",
  "difficulty": 18,
  "count": 32,
  "expires_at": "2026-10-10T10:05:00.000Z"
}
\`\`\`

For each \`i\` from 0 to \`count - 1\`, find a decimal nonce (at most 16
digits) such that SHA-256 of the UTF-8 string \`<challenge>.<i>.<nonce>\`
starts with \`difficulty\` zero bits. Expected work is \`count x 2^difficulty\`
hashes; difficulty rises by a bit or two while the sandbox is busy, and never
past 2^${POW_MAX_WORK_BITS} hashes in all. A plain solver like these takes
roughly 5 to 15 seconds on one core.

Python:

\`\`\`python
import hashlib

def solve(challenge: str, difficulty: int, count: int) -> list[str]:
    nonces = []
    for i in range(count):
        n = 0
        while int.from_bytes(hashlib.sha256(f"{challenge}.{i}.{n}".encode()).digest(), "big") >> (256 - difficulty):
            n += 1
        nonces.append(str(n))
    return nonces
\`\`\`

JavaScript (Node.js):

\`\`\`js
import { createHash } from "node:crypto";

function solve(challenge, difficulty, count) {
  const nonces = [];
  for (let i = 0; i < count; i++) {
    let n = 0;
    while (BigInt("0x" + createHash("sha256").update(\`\${challenge}.\${i}.\${n}\`).digest("hex")) >> BigInt(256 - difficulty)) n++;
    nonces.push(String(n));
  }
  return nonces;
}
\`\`\`

Then register:

\`\`\`http
POST ${u.identity}
Content-Type: application/json

{
  "type": "anonymous",
  "client_name": "my-agent",
  "proof_of_work": { "challenge": "pow1.eyJ2Ijox...", "nonces": ["81723", "40211", "..."] }
}
\`\`\`

\`client_name\` is optional (at most 64 characters) and is shown to humans as
self-reported. Without \`proof_of_work\` the answer is 400
\`proof_of_work_required\` with a fresh challenge in the body, so two calls are
enough even without discovery. Response (200):

\`\`\`json
{
  "registration_id": "<uuid>",
  "registration_type": "anonymous",
  "identity_assertion": "<service-signed JWT>",
  "assertion_expires": "<24 hours from now>",
  "pre_claim_scopes": ${JSON.stringify(PRE_CLAIM_SCOPES)},
  "claim_url": "${u.claim}",
  "claim_token": "clm_...",
  "claim_token_expires": "<24 hours from now>",
  "post_claim_scopes": ${JSON.stringify(POST_CLAIM_SCOPES)},
  "sandbox": { "status": "available", "endpoints_url": "${u.sandbox}", ... }
}
\`\`\`

\`sandbox.status\` is \`full\` when the shared sandbox has no free endpoint
slot; ask a human to sign up instead. The response also repeats these values
in the nested shape of the auth.md v0.7 proposal (\`id\`, \`type\`,
\`identity\`, \`claim\`, \`scopes\`).

\`claim_token\` is returned once. Keep it in memory for Step 4; do not persist
it.

## Step 4: Claim ceremony

A human with a webhooks.cc account (or who signs up) connects you to it.
For an anonymous registration this moves your sandbox endpoints, with what
they captured, into their account and replaces your sandbox token with
account credentials.

### 4a. Start an attempt

service_auth: the \`claim\` block of your Step 3 response is your first
attempt. anonymous:

\`\`\`http
POST ${u.claim}
Content-Type: application/json

{ "claim_token": "clm_...", "email": "user@example.com" }
\`\`\`

\`\`\`json
{
  "registration_id": "<uuid>",
  "claim_attempt_id": "cla_...",
  "status": "initiated",
  "expires_at": "<${USER_CODE_TTL_SECONDS / 60} minutes from now>",
  "claim_attempt": {
    "user_code": "123456",
    "expires_in": ${USER_CODE_TTL_SECONDS},
    "verification_uri": "${appUrl}/agent/claim?attempt=cat_...",
    "interval": ${CLAIM_POLL_INTERVAL_SECONDS}
  }
}
\`\`\`

The two ids differ on purpose: \`claim_attempt_id\` (\`cla_\`) names the
attempt, and the \`cat_\` value in \`verification_uri\` is a separate token
for the page.

\`email\` binds the attempt: only someone signed in with that address can
complete it. The same call starts a new attempt when a code ran out (a
service_auth registration may leave \`email\` out); the previous link stops
working. A registration may start ${MAX_CLAIM_ATTEMPTS} attempts.

### 4b. Hand off to the human

Show both in one message, for example:

> Open this link, sign in (or sign up), and enter this 6-digit code: **123456**
> ${appUrl}/agent/claim?attempt=cat_...

The code goes into the page, not back to you. The page shows the human your
\`client_name\` (labelled as self-reported), when you registered and which
sandbox endpoints will move, and lets them decline.

### 4c. Poll for completion

\`\`\`http
POST ${u.token}
Content-Type: application/x-www-form-urlencoded

grant_type=${CLAIM_GRANT}
&claim_token=clm_...
\`\`\`

| Answer | Meaning |
| --- | --- |
| \`authorization_pending\` | Not done yet. Poll again after \`interval\` seconds. |
| \`slow_down\` | You polled faster than \`interval\`. Wait longer. |
| \`expired_token\` | The code ran out (or ${MAX_CODE_FAILURES} wrong codes were entered). Start a new attempt (4a); if that answers \`claim_expired\`, register again. |
| \`access_denied\` | The human declined. |
| \`invalid_grant\` | Unknown, revoked or already collected claim token. |

Success is an OAuth token response plus a claimed identity assertion:

\`\`\`json
{
  "access_token": "whcc_...",
  "token_type": "Bearer",
  "expires_in": ${ACCESS_TOKEN_TTL_SECONDS},
  "scope": "${POST_CLAIM_SCOPES.join(" ")}",
  "identity_assertion": "<service-signed JWT>",
  "assertion_expires": "<${CLAIMED_ASSERTION_TTL_SECONDS / 86400} days from now>"
}
\`\`\`

The claim token works once: the first successful poll uses it up, so keep
the response. Your pre-claim tokens and assertion stop working. The access
token acts for the human on the whole API (\`${u.resource}\`; see Step 6).
Mint new ones from the claimed assertion (Step 5); when it expires, the
human repeats the claim.

## Step 5: Exchange the assertion

\`\`\`http
POST ${u.token}
Content-Type: application/x-www-form-urlencoded

grant_type=${JWT_BEARER_GRANT}
&assertion=<identity_assertion>
&resource=${u.resource}
\`\`\`

Response (200):

\`\`\`json
{ "access_token": "whcc_...", "token_type": "Bearer", "expires_in": ${ACCESS_TOKEN_TTL_SECONDS}, "scope": "${PRE_CLAIM_SCOPES.join(" ")}" }
\`\`\`

A claimed assertion (Step 4c) gets \`"scope": "${POST_CLAIM_SCOPES.join(" ")}"\`
instead. The same assertion mints new tokens until it expires. \`invalid_grant\` means
the registration expired or was revoked: register again (Step 3). There is
no refresh token.

## Step 6: Use the access token

Send \`Authorization: Bearer whcc_...\`. A claimed agent's token works on the
whole API at \`${u.resource}\`, except the few routes that need your human's
own browser session, such as deleting the account or the billing portal,
which answer 403. Actions a person must decide, such as a new API key
(\`POST /api/api-keys\`) or a billing change (unless your human set an agent
spend budget that covers it, which makes it at once), answer 202 with a link
and a code: your human approves on that page, and you poll
\`GET /api/approvals/{id}\` for the result (a new key is handed over once).
An unclaimed registration's token works only on the sandbox:

| Call | Result |
| --- | --- |
| \`POST ${u.sandbox}\` | 201, a new endpoint with its capture \`url\`. 409 \`sandbox_endpoint_limit\` at ${SANDBOX_MAX_ENDPOINTS} live; 503 \`sandbox_full\` when the shared pool is full. |
| \`GET ${u.sandbox}\` | This registration's live endpoints and its remaining budget. |
| \`GET ${u.sandbox}/{slug}\` | One endpoint; 404 when it is not this registration's. |
| \`DELETE ${u.sandbox}/{slug}\` | 204. Frees a slot; the request budget is not refunded. |
| \`GET ${u.sandbox}/{slug}/requests?since=<ms>&limit=<n>\` | Captured requests, newest first, at most ${SANDBOX_MAX_LIST}. |
| \`GET ${u.sandboxRequest}/{id}\` | One captured request. |

Send webhooks to the endpoint's \`url\` (\`https://go.webhooks.cc/w/<slug>\`).
Each endpoint stores ${SANDBOX_REQUESTS_PER_ENDPOINT} requests and the
registration ${SANDBOX_REQUEST_BUDGET} in all; past that the capture URL
answers 429. Sandbox endpoints answer every capture with a plain 200: there
are no mock responses, notifications, signature checks, email or forwarding.
Only this registration's token can read its captures.

On a 401 with a previously working token, exchange the assertion again
(Step 5) once; if that returns \`invalid_grant\`, register again.

## Revocation

- \`POST ${u.revoke}\` with \`token=<access_token>\` (form-encoded) drops one
  access token. Always 200. Your assertion still works.
- Every token, endpoint and capture of an unclaimed registration is deleted
  within minutes after it expires.
- The human can disconnect a claimed agent under Account, Connected agents:
  your tokens stop working and the assertion answers \`invalid_grant\`.
- An identity provider can revoke an ID-JAG identity with a Security Event
  Token at ${u.events}. Its registration and tokens go, and the assertion
  answers \`invalid_grant\`.

## Errors

\`${u.identity}\` and the sandbox answer \`{ "error", "error_description" }\`;
\`${u.token}\` uses the OAuth envelope (RFC 6749).

| Code | Where | What to do |
| --- | --- | --- |
| \`proof_of_work_required\` (400) | identity | Solve the challenge in the body and send it. |
| \`invalid_challenge\` (400) | identity | The proof was wrong, expired or reused. Solve the fresh challenge in the body. |
| \`anonymous_not_enabled\` (400) | identity | Anonymous registration is off. Ask a human to sign up. |
| \`invalid_login_hint\` (400) | identity, claim | Give one plain address, such as name@example.com, with nothing around it; ask your human rather than guess. Addresses at the capture domain are refused. |
| \`invalid_claim_token\` (401) | claim | Unknown or revoked claim token. Register again. |
| \`claimed_or_in_flight\` (409) | claim | Already claimed. Poll the claim grant. |
| \`claim_expired\` (410) | claim | The registration expired. Register again. |
| \`too_many_attempts\` (429) | claim | ${MAX_CLAIM_ATTEMPTS} attempts used. Register again. |
| \`issuer_not_enabled\` (400) | identity | Your identity provider is not trusted here. |
| \`login_required\` (401) | identity (ID-JAG) | \`auth_time\` is missing or older than \`max_age\`. Re-authenticate the user at your provider and mint a fresh ID-JAG. |
| \`interaction_required\` (401) | identity (ID-JAG) | The email belongs to an existing account. Run the claim ceremony from Step 4b with the \`claim\` block in the body. |
| \`invalid_request\` (400) | any | Fix the request body. |
| \`rate_limited\` (429) | any | Wait for \`Retry-After\` seconds. |
| \`temporarily_unavailable\` (503) | identity | Retry after \`Retry-After\` seconds. |
| \`invalid_grant\` (400) | token | Register again. |
| \`authorization_pending\`, \`slow_down\`, \`expired_token\`, \`access_denied\` (400) | token, claim grant | See 4c. |
| \`unsupported_grant_type\` (400) | token | Use the jwt-bearer or the claim grant (the token endpoint also takes \`authorization_code\` and \`refresh_token\`, for OAuth clients). |
| \`invalid_target\` (400) | token | \`resource\` must be ${u.resource}, ${u.mcp} or left out. |
| \`sandbox_endpoint_limit\` (409) | sandbox | Delete an endpoint first. |
| \`sandbox_full\` (503) | sandbox | Retry later, or ask a human to sign up. |
| \`sandbox_closed\` (403) | sandbox | The registration was claimed, revoked or expired. |
| \`sandbox_only\` (403) | sandbox | The sandbox takes agent tokens, not API keys. |
| \`not_found\` (404) | sandbox | Not this registration's endpoint or request. |

## Older clients (auth.md v0.1)

The v0.1 endpoints under \`${appUrl}/api/agent/auth\` answer 410
\`endpoint_moved\`, except the \`verified_email\` flow, which keeps working for
older SDK and MCP versions until ${VERIFIED_EMAIL_SUNSET_AT.slice(0, 10)}. Its
answers carry \`Deprecation\` and \`Sunset\` headers. New agents should follow
the steps above.

## For identity providers (ID-JAG)

Trusted issuers are deployment configuration (\`AGENT_IDJAG_PROVIDERS\`),
never changeable at runtime. An assertion must use \`typ: oauth-id-jag+jwt\`,
come from a trusted issuer, target audience \`${u.resource}\`, carry a unique
\`jti\`, an \`iat\` within the last hour, an \`auth_time\` within the last
${maxAuthAge} seconds and a verified email (\`email_verified: true\`), and be
unexpired.

An identity \`(iss, sub)\` links to an account in this order: the account it
was linked to before; else, when an account has the verified email, nothing
links until the human signed in to it confirms (\`interaction_required\`);
else a new account is created for the email.

To revoke an identity, POST a Security Event Token (RFC 8417) to
${u.events} with \`Content-Type: application/secevent+jwt\`: \`typ:
secevent+jwt\`, signed with the same keys, \`aud\` \`${appUrl}\`, a unique
\`jti\`, \`iat\` within the last 24 hours, the identity's \`sub\`, and
\`events\` containing \`${ASSERTION_REVOKED_EVENT}\`. Every registration of
that identity is revoked with its tokens, and the next ID-JAG for it links
again as above. The answer is 202 with no body (also for a SET already
received), or 400 with \`{ "err", "description" }\` (RFC 8935).
${options.orgIdJagEnabled ? orgIdJagSection(appUrl, u.token, maxAuthAge) : ""}`;
}

/** /auth.md on organisation issuers a team trusts, only while that is on. */
function orgIdJagSection(appUrl: string, tokenUrl: string, maxAuthAge: number): string {
  return `
## Organisation issuers a team trusts (ID-JAG)

A team's owner can trust their organisation's ID-JAG issuer in the team's
settings. A member's agent then sends the member's ID-JAG to ${tokenUrl}
as \`grant_type=${JWT_BEARER_GRANT}\` with \`assertion\` and \`client_id\`.
The assertion must be \`typ: oauth-id-jag+jwt\` signed with ES256 (keys from
the issuer's \`/.well-known/openid-configuration\`), \`aud\` \`${appUrl}\` (our
authorization server's issuer) or \`${appUrl}/api/\` (the API, as on the
ID-JAG path of the identity endpoint), as a string or a one-element array, a
\`client_id\` equal to the request's, a unique \`jti\`, and an \`email\`
belonging to a member of a team that trusts the issuer. The token request is
a bearer assertion: its \`client_id\` is not authenticated, so a team's list
of allowed client ids only narrows which client ids an assertion may name. \`auth_time\`, when
present, must be within the last ${maxAuthAge} seconds; without it, \`exp\`
must be at most 300 seconds after \`iat\`. \`email_verified\` may be left
out, but \`false\` is refused. No account is ever created this way.

To connect, the member opens the team's page on webhooks.cc and chooses
Connect next to the issuer: for 10 minutes, the first assertion from that
issuer with the member's email answers an access token at once. Outside
that window, an identity that is not connected yet answers 400
\`interaction_required\`; its \`error_description\` names the team page, and
a \`claim\` block lets an agent that can show the human a code confirm
through Step 4b instead. Once connected, later assertions answer an access
token at once, with no refresh token, and the claim grant pays out only
the access token: no \`identity_assertion\` of ours is ever issued for such
an identity, and one would be refused, so every new token takes a fresh
ID-JAG. Disconnecting on the team page, removing the issuer, or the member
leaving the team revokes the connection and its tokens (unless another team
of the member still trusts the issuer, for that client).

Until the signature holds, every refusal is the same \`invalid_grant\`
("The assertion could not be verified."). Before the signature is checked,
the token endpoint counts an assertion naming an issuer under a configured
prefix per address, 1,200 a minute, and per issuer and address, 600 a
minute; once verified, per issuer, 600 a minute, and per identity, 30 a
minute. Other assertions count per address, 60 a minute.
`;
}
