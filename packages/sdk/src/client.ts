/**
 * @fileoverview webhooks.cc SDK client for programmatic webhook management.
 *
 * @example
 * ```typescript
 * import { WebhooksCC, matchMethod } from '@webhooks-cc/sdk';
 *
 * const client = new WebhooksCC({ apiKey: 'whcc_...' });
 * const endpoint = await client.endpoints.create({ name: 'My Webhook' });
 * const request = await client.requests.waitFor(endpoint.slug, {
 *   timeout: '30s',
 *   match: matchMethod('POST'),
 * });
 * ```
 */
import { apiUserAgent } from "./user-agent";
import type {
  BillingChangeResult,
  BillingTarget,
  BillingSummary,
  CheckoutItem,
  CheckoutLink,
  WaitForCheckoutOptions,
  CapacityResource,
  CapacityState,
  TeamPlanQuote,
  TeamSeatQuote,
  AccountShareLink,
  ApiKey,
  ConnectedAgent,
  CreatedShareLink,
  DomainVerification,
  InboundDomain,
  InboundDomainRoute,
  RemovedDomain,
  DeletedTeam,
  EmailFieldsPreview,
  LayoutTemplateInfo,
  PreviewEmailFieldsOptions,
  ShareLink,
  GoogleConnections,
  ConnectedGoogleAccount,
  PickedSpreadsheet,
  SpreadsheetWrite,
  AiSetupAsk,
  AiSetupStatus,
  AiSetupResult,
  Approval,
  CreatedApiKey,
  PendingApproval,
  AgentBudget,
  AgentBudgetFallback,
  WaitForApprovalOptions,
  AlertEvent,
  AlertSettings,
  AttachmentDownload,
  ClientOptions,
  ClientHooks,
  Endpoint,
  Request,
  RequestWithoutBody,
  UsageInfo,
  ListEndpointsOptions,
  Team,
  TeamInvite,
  TeamMembers,
  CreateEndpointOptions,
  UpdateEndpointOptions,
  PreviewResponseOptions,
  ResponsePreview,
  PreviewLayoutsOptions,
  LayoutsPreview,
  Destination,
  DestinationInput,
  DestinationCreateInput,
  DestinationPreview,
  DestinationTestResult,
  PreviewDestinationOptions,
  SendOptions,
  SendTemplateOptions,
  SendToOptions,
  TemplateProvider,
  TemplateProviderInfo,
  ListRequestsOptions,
  ListPaginatedRequestsOptions,
  PaginatedResult,
  ClearRequestsOptions,
  ExportRequestsOptions,
  RequestsExport,
  SearchCountPage,
  SearchFilters,
  SearchPage,
  SearchPageOptions,
  SearchResult,
  WaitForOptions,
  WaitForAllOptions,
  SubscribeOptions,
  RetryOptions,
  SDKDescription,
  EmailRequest,
  EmailCriteria,
  ListEmailsOptions,
  WaitForEmailOptions,
  WaitForEmailsOptions,
  SendTestEmailOptions,
  SendTestEmailResult,
  ConfigureForwardingOptions,
  ForwardingTestResult,
  ForwardingDelivery,
  DeliveryLogEntry,
  DeliverySummary,
  ListDeliveriesOptions,
  RenderEmailOptions,
  RenderedEmail,
  TunnelName,
  TunnelNameList,
  TunnelShareList,
  TunnelStopResult,
  TunnelVisits,
} from "./types";
import { share as runShare, type LiveShare, type ShareOptions } from "./share";
import type { EmailReceivedEvent, RequestKind } from "./email/types";
import type { ParsedEmail } from "./email/layouts";
import { DEFAULT_EMAIL_DOMAIN, emailAddress, isValidEmailTag } from "./email/address";
import { buildEmailJson } from "./email/json";
import { isEmailRequest, matchEmail } from "./matchers";
import {
  ApprovalDeniedError,
  ApprovalExpiredError,
  CheckoutExpiredError,
  CheckoutSupersededError,
  WebhooksCCError,
  UnauthorizedError,
  NotFoundError,
  RateLimitError,
  TimeoutError,
} from "./errors";
import type { RateLimitMeta } from "./errors";
import { parseDuration, sendable } from "./utils";
import { parseSSE, type SSEFrame } from "./sse";
import {
  assertTemplateProvider,
  buildTemplateSendOptions,
  TEMPLATE_METADATA,
  TEMPLATE_PROVIDERS,
} from "./templates";
import { buildCurlExport, buildHarExport } from "./request-export";
import { WebhookFlowBuilder } from "./flow";
import {
  validateAgentRepo,
  validateDestinationInput,
  validateEmailFields,
  validateLayouts,
  validateMockResponse,
  validateResponseRules,
} from "./validation";
import {
  isInboundEmailFormat,
  renderInboundEmail,
  type InboundEmailFormat,
  type InboundEmailPayload,
} from "./email/inbound";
import {
  registerAnonymous,
  registerWithEmail,
  confirmEmailOtp,
  registerWithIdJag,
  pollClaim as pollAgentClaim,
  waitForClaim as waitForAgentClaim,
  describeRegistration,
  type RegistrationDescription,
} from "./register";
import * as agentSteps from "./agent";
import { solveChallenge } from "./pow";
import {
  connectAccount,
  connectedClient,
  createSandbox,
  savedConnection,
  type ConnectedOptions,
  type ConnectOptions,
  type PendingConnection,
  type SandboxClient,
  type SandboxOptions,
} from "./sandbox";

const DEFAULT_BASE_URL = "https://webhooks.cc";
const DEFAULT_WEBHOOK_URL = "https://go.webhooks.cc";
const DEFAULT_TIMEOUT = 30000;

/**
 * How long a destination's test may take. The server gives a file drop's
 * test a minute to connect, log in and write its file, longer than the
 * default timeout, which would otherwise give up while the test still runs.
 */
const DESTINATION_TEST_TIMEOUT = 90_000;
const DEFAULT_RETRY_ATTEMPTS = 1;
const DEFAULT_RETRY_BACKOFF_MS = 1000;
const DEFAULT_RETRY_STATUSES = [429, 500, 502, 503, 504];
// Methods whose repeat is harmless (RFC 9110), so a network error, a timeout
// or a 5xx is retried for them. Any other method is retried only after a 429,
// which the API sends before doing anything: a POST that timed out may have
// gone through, and repeating POST /endpoints would leave an extra endpoint.
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);
declare const PKG_VERSION: string | undefined;
const SDK_VERSION = typeof PKG_VERSION !== "undefined" ? PKG_VERSION : "0.0.0-dev";
const WAIT_FOR_LOOKBACK_MS = 5 * 60 * 1000;
/**
 * How long waitForCheckout() keeps polling a link that reads expired: a
 * payment Polar confirms late still marks it paid.
 */
const CHECKOUT_EXPIRED_GRACE_MS = 60_000;
/**
 * A late payment is only possible for a link the person opened, and only
 * shortly after it expired (a read holds a link whose Polar checkout is
 * still open for 15 minutes past its expiry): past this, or for a link
 * never opened, expired is final at once.
 */
const CHECKOUT_LATE_PAYMENT_MS = 20 * 60_000;
// How far before the newest request a wait's next poll starts. The receiver
// stamps receivedAt before the capture commits, and a capture can wait its
// turn behind others for the same account.
const WAIT_POLL_OVERLAP_MS = 30 * 1000;
// How long a wait asks the server to hold one call open. Under the 30 s many
// proxies give a silent connection; the server caps it too.
const MAX_HOLD_MS = 20 * 1000;
// How long a wait looks again at requests that did not match.
const RELOOK_MS = 30 * 1000;
// requests.subscribe(): bound the connect phase, then watch for silence. The server
// sends a keepalive comment every 30 s, so 90 s of silence means the socket is dead.
const STREAM_CONNECT_TIMEOUT_MS = 30000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90000;
const DEFAULT_EXPORT_PAGE_SIZE = 100;
const PROVIDER_PARAM_DESCRIPTION = TEMPLATE_PROVIDERS.map((provider) => `"${provider}"`).join("|");

// Poll interval bounds: 10ms minimum prevents busy loops, 60s maximum prevents stale connections
const MIN_POLL_INTERVAL = 10;
const MAX_POLL_INTERVAL = 60000;
/** A wait ends after this many checks, whatever is left of its time. */
const MAX_WAIT_CHECKS = 10_000;

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"]);

// Headers stripped when replaying requests (hop-by-hop + sensitive)
const HOP_BY_HOP_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
]);

const SENSITIVE_HEADERS = new Set(["authorization", "cookie", "proxy-authorization", "set-cookie"]);

// Proxy/CDN headers added by infrastructure — not part of the original request
const PROXY_HEADERS = new Set([
  "cdn-loop",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "true-client-ip",
]);

/**
 * @deprecated Use {@link WebhooksCCError} instead. Kept for backward compatibility.
 */
export const ApiError = WebhooksCCError;

/**
 * What to try after a short 404, by the route that answered: each resource
 * points at its own list, and endpoints are the default.
 */
export function notFoundHint(path: string | undefined): string {
  const route = path ?? "";
  if (/^\/endpoints\/[^/]+\/destinations/.test(route))
    return "Use client.destinations.list(slug) to see the endpoint's destinations.";
  if (route.startsWith("/requests"))
    return "Use client.requests.list(slug) to see an endpoint's requests; requests past retention are gone.";
  if (route.startsWith("/shares")) return "Use client.shares.list() to see your shares.";
  if (route.startsWith("/tunnel-names"))
    return "Use client.names.list() to see the names you can use.";
  if (route.startsWith("/approvals"))
    return "Only the key or agent that asked can read an approval, and its result is collected once; ask again for a new one.";
  if (route.startsWith("/billing/checkouts"))
    return "Use client.billing.createCheckout() to make a new checkout link.";
  if (route.startsWith("/api-keys")) return "Use client.apiKeys.list() to see your API keys.";
  if (route.startsWith("/invites")) return "Use client.teams.invites.list() to see your invites.";
  if (route.startsWith("/teams")) return "Use client.teams.list() to see your teams.";
  if (route.startsWith("/request-shares"))
    return "Use client.shareLinks.list() to see your share links.";
  if (route.startsWith("/domains")) return "Use client.domains.list() to see your domains.";
  if (route.startsWith("/integrations/google"))
    return "Use client.google.connections() to see your Google connections.";
  if (route.startsWith("/agent/registrations"))
    return "Use client.agents.list() to see your connected agents.";
  return "Use client.endpoints.list() to see available endpoints.";
}

/** Map HTTP status codes to typed errors with actionable recovery hints. */
function mapStatusToError(
  status: number,
  message: string,
  response: Response,
  path?: string,
  /** The whole body, when `message` was cut short, to find its code in. */
  body?: string
): WebhooksCCError {
  // The route alone: a wait's cursor in the query can be 4 KB.
  path = path?.split("?")[0];
  const text = errorTextOf(body ?? message);
  // A bare code (`{ "error": "not_found" }`) is no sentence: say the status (see codeText).
  const plain = text === undefined ? message : BARE_CODE.test(text) ? codeText(status, text) : text;
  const error = statusError(status, plain, response, path);
  error.apiMessage = plain;
  if (path !== undefined) error.path = path;
  const code = errorCodeOf(body ?? message);
  if (code !== undefined) error.code = code;
  return error;
}

/** An error code rather than text: lower case, digits and underscores. */
const BARE_CODE = /^[a-z][a-z0-9_]*$/;

/** A short plain sentence for an error status, for a body that names only a code. */
function statusText(status: number): string {
  switch (status) {
    case 400:
      return "Bad request";
    case 401:
      return "Unauthorized";
    case 403:
      return "Forbidden";
    case 404:
      return "Not found";
    case 409:
      return "Conflict";
    case 429:
      return "Too many requests";
    default:
      return status >= 500 ? "Server error" : `Request failed with HTTP ${status}`;
  }
}

/**
 * Sentences for the codes the request, search and email routes answer with
 * alone, so a message says what to change rather than naming a code. The
 * Python and Go SDKs keep the same table; conformance/errors.json checks it.
 */
export const ERROR_CODE_SENTENCES: Readonly<Record<string, string>> = Object.freeze({
  invalid_cursor: "Invalid search cursor: start the search again without a cursor",
  invalid_since: "Invalid since: give a time in milliseconds since 1970, at least 0",
  invalid_limit: "Invalid limit: give a whole number of at least 1",
  invalid_kind: 'Invalid kind: give "http" or "email"',
  invalid_extracts: "Invalid extracts: give true or false",
  invalid_from:
    'Invalid from: give a time in milliseconds or a duration back from now, such as "1h"',
  invalid_to: 'Invalid to: give a time in milliseconds or a duration back from now, such as "1h"',
  invalid_q: "Invalid search term: at most 1000 characters",
  invalid_index: "Invalid attachment index: give a whole number from 0",
  not_an_email: "The request is not an email",
});

/**
 * The text for a body that names only `code`: the code's sentence when it
 * has one (see ERROR_CODE_SENTENCES), else the status in words, alone when
 * the code just names the status (`not_found` on a 404), else with the code
 * in brackets, since it says what went wrong (`Conflict (slug_exists)`).
 */
function codeText(status: number, code: string): string {
  if (Object.prototype.hasOwnProperty.call(ERROR_CODE_SENTENCES, code)) {
    return ERROR_CODE_SENTENCES[code];
  }
  const words = statusText(status);
  return code.replace(/_/g, " ") === words.toLowerCase() ? words : `${words} (${code})`;
}

/** Longest text taken from a JSON error body, so one answer cannot make a huge message. */
const MAX_ERROR_TEXT = 1_000;

/**
 * The plain text of a JSON error body: its string `message`, else its
 * string `error`; undefined when the body is not a JSON object naming
 * either, so the caller keeps the (cut-short) body itself.
 */
function errorTextOf(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const { message, error } = parsed as { message?: unknown; error?: unknown };
  const text =
    typeof message === "string" && message.trim() !== ""
      ? message
      : typeof error === "string" && error.trim() !== ""
        ? error
        : undefined;
  return text === undefined ? undefined : cutText(text, MAX_ERROR_TEXT);
}

/** How much of an error body that is not JSON goes into the error's message. */
const ERROR_BODY_CUT = 200;

/**
 * `text` cut to `max` code points with "..." after it, or whole when it
 * fits: by code point, so a surrogate pair (an emoji) is never split.
 */
function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const points = Array.from(text);
  return points.length > max ? points.slice(0, max).join("") + "..." : text;
}

/**
 * The API's error code in a JSON error body, when it names one: the error
 * itself as a code (`{ "error": "invalid_cursor" }`, wherever it sits in the
 * object), or a `code` beside the message (`{ "error": "...", "code":
 * "outcome_unknown" }`).
 */
function errorCodeOf(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // A body that is not valid JSON (a proxy cut it short): a leading bare code is still read.
    return /^\{\s*"error"\s*:\s*"([a-z][a-z0-9_]*)"/.exec(body)?.[1];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const { error, code } = parsed as { error?: unknown; code?: unknown };
  if (typeof error === "string" && BARE_CODE.test(error)) return error;
  return typeof code === "string" && BARE_CODE.test(code) ? code : undefined;
}

function statusError(
  status: number,
  message: string,
  response: Response,
  path?: string
): WebhooksCCError {
  // Append recovery hints when server message is generic (< 30 chars)
  const isGeneric = message.length < 30;

  switch (status) {
    case 401: {
      const hint = isGeneric
        ? `${message}. Get an API key at https://webhooks.cc/account/api-keys`
        : message;
      return new UnauthorizedError(hint);
    }
    case 404: {
      const hint = isGeneric ? `${message}: ${notFoundHint(path)}` : message;
      return new NotFoundError(hint);
    }
    case 429: {
      const retryAfterHeader = response.headers.get("retry-after");
      let retryAfter: number | undefined;
      if (retryAfterHeader) {
        const parsed = parseInt(retryAfterHeader, 10);
        retryAfter = Number.isNaN(parsed) ? undefined : parsed;
      }
      // Parse X-RateLimit-* headers for structured metadata
      const limitHeader = response.headers.get("x-ratelimit-limit");
      const remainingHeader = response.headers.get("x-ratelimit-remaining");
      const resetHeader = response.headers.get("x-ratelimit-reset");
      let meta: RateLimitMeta | undefined;
      if (limitHeader !== null && remainingHeader !== null && resetHeader !== null) {
        const limit = parseInt(limitHeader, 10);
        const remaining = parseInt(remainingHeader, 10);
        const reset = parseInt(resetHeader, 10);
        if (
          !Number.isNaN(limit) &&
          !Number.isNaN(remaining) &&
          !Number.isNaN(reset) &&
          limit >= 0 &&
          remaining >= 0 &&
          reset >= 0
        ) {
          meta = { limit, remaining, reset };
        }
      }
      return new RateLimitError(retryAfter, meta);
    }
    default:
      return new WebhooksCCError(status, message);
  }
}

// Validates path segments to prevent traversal attacks (e.g., "../admin")
const SAFE_PATH_SEGMENT_REGEX = /^[a-zA-Z0-9_-]+$/;

/**
 * Validates that a URL path segment contains only safe characters.
 * Prevents path traversal attacks by rejecting "..", "/", and special characters.
 */
export function validatePathSegment(segment: string, name: string): void {
  if (!SAFE_PATH_SEGMENT_REGEX.test(segment)) {
    throw new Error(
      `Invalid ${name}: must contain only alphanumeric characters, hyphens, and underscores`
    );
  }
}

/**
 * The team a billing call names: undefined only when `teamId` was left out
 * (the account's own billing). Any value given, an empty string included,
 * must be a valid id, so a bad one never falls back to the account.
 */
function billingTeamId(options: { teamId?: string } | undefined): string | undefined {
  if (!options || options.teamId === undefined) return undefined;
  if (typeof options.teamId !== "string") throw new Error("Invalid teamId: must be a string");
  validatePathSegment(options.teamId, "teamId");
  return options.teamId;
}

/**
 * Picks one of the caller's teams by id (exact) or name (case-insensitive).
 * Team names are not unique, so a name that matches several teams is an
 * error rather than a guess; the CLI resolves `--team` the same way.
 */
function resolveTeam(teams: Team[], team: string): Team {
  const needle = team.trim();
  if (needle.length === 0) {
    throw new Error("team must be a team id or name");
  }
  const byId = teams.find((t) => t.id === needle);
  if (byId) return byId;

  const lowered = needle.toLowerCase();
  const byName = teams.filter((t) => t.name.toLowerCase() === lowered);
  if (byName.length === 1) return byName[0]!;
  if (byName.length === 0) {
    const plain = `No team named or with id "${needle}"`;
    const error = new NotFoundError(`${plain}: see client.teams.list()`);
    error.apiMessage = plain;
    error.path = "/teams";
    throw error;
  }
  throw new Error(
    `${byName.length} teams are named "${needle}"; pass the team id instead (${byName
      .map((t) => t.id)
      .join(", ")})`
  );
}

/**
 * Keeps the endpoints tied to one team: shared with the caller from it, or
 * owned by the caller and shared with it.
 */
function filterEndpointsByTeamId(endpoints: Endpoint[], teamId: string): Endpoint[] {
  const matches = (share: { teamId: string }) => share.teamId === teamId;
  return endpoints.filter((endpoint) => {
    // fromTeams carries every share; fromTeam alone is the oldest one and
    // would miss an endpoint shared with two of the caller's teams.
    const from = endpoint.fromTeams ?? (endpoint.fromTeam ? [endpoint.fromTeam] : []);
    return from.some(matches) || (endpoint.sharedWith ?? []).some(matches);
  });
}

function resolveTimestampFilter(value: number | string, now: number): number {
  if (typeof value === "number") {
    return value;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error("Invalid timestamp filter: value cannot be empty");
  }

  const asNumber = Number(trimmed);
  if (!Number.isNaN(asNumber)) {
    return asNumber;
  }

  return now - parseDuration(trimmed);
}

// How long requests.search() and requests.count() keep following the cursor.
const SEARCH_DEADLINE_MS = 25_000;
const SEARCH_PAGE_GRACE_MS = 5_000;
const DEFAULT_SEARCH_LIMIT = 50;

/**
 * The query of a search or a count, with `from` and `to` resolved to
 * timestamps once, so every page of one search covers the same range.
 */
function buildSearchParams(filters: SearchFilters, includePagination: boolean): URLSearchParams {
  const params = new URLSearchParams();
  const now = Date.now();

  if (filters.slug !== undefined) {
    validatePathSegment(filters.slug, "slug");
    params.set("slug", filters.slug);
  }
  if (filters.method !== undefined) {
    params.set("method", filters.method);
  }
  if (filters.kind !== undefined) {
    params.set("kind", filters.kind);
  }
  if (filters.q !== undefined) {
    params.set("q", filters.q);
  }
  if (filters.from !== undefined) {
    params.set("from", String(resolveTimestampFilter(filters.from, now)));
  }
  if (filters.to !== undefined) {
    params.set("to", String(resolveTimestampFilter(filters.to, now)));
  }
  if (includePagination && filters.limit !== undefined) {
    params.set("limit", String(filters.limit));
  }
  if (includePagination && filters.offset !== undefined) {
    params.set("offset", String(filters.offset));
  }
  if (includePagination && filters.order !== undefined) {
    params.set("order", filters.order);
  }
  // Pages of about 2 seconds that say where they stopped; without it the
  // server answers as it did for clients that knew no cursor.
  params.set("paged", "true");
  return params;
}

/** One page's query: the search's own, plus the cursor to read on from. */
function searchPageQuery(base: URLSearchParams, cursor: string | undefined): string {
  const params = new URLSearchParams(base);
  if (cursor) {
    params.set("cursor", cursor);
    // The cursor carries what is left of the offset.
    params.delete("offset");
  }
  return `?${params.toString()}`;
}

function parseSearchedUntil(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  const ms = Number(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * When every page of a search following its cursor must have ended: the
 * search's deadline plus a grace period, so a page begun just before the
 * deadline cannot run, or wait for a retry, for the client's whole timeout.
 */
function searchStopAt(deadline: number): number {
  return deadline + SEARCH_PAGE_GRACE_MS;
}

// Timeouts that happened only because a search's or a wait's time ran out
// (shorter than the client's own timeout), which search() and count() answer
// with what they have and a wait does not count as a failed check; a timeout
// of the client's own is a failure like any other.
const deadlineTimeouts = new WeakSet<TimeoutError>();

function deadlineTimeout(error: TimeoutError): TimeoutError {
  deadlineTimeouts.add(error);
  return error;
}

/**
 * Whether a page of a search following its cursor failed only because the
 * search ran out of time: the server was still busy, or the page timed out
 * at the search's own limit.
 */
function endedByDeadline(error: unknown): boolean {
  return isSearchBusy(error) || (error instanceof TimeoutError && deadlineTimeouts.has(error));
}

function isSearchBusy(error: unknown): error is RateLimitError {
  return error instanceof RateLimitError && error.code === "search_busy";
}

function buildClearQuery(options: ClearRequestsOptions = {}): string {
  const params = new URLSearchParams();
  if (options.before !== undefined) {
    params.set("before", String(resolveTimestampFilter(options.before, Date.now())));
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}

function buildPaginatedListQuery(options: ListPaginatedRequestsOptions = {}): string {
  const params = new URLSearchParams();
  if (options.limit !== undefined) {
    params.set("limit", String(options.limit));
  }
  if (options.cursor !== undefined) {
    params.set("cursor", options.cursor);
  }
  if (options.kind !== undefined) {
    params.set("kind", options.kind);
  }
  if (options.bodies === false) {
    params.set("bodies", "false");
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** What a list holds: `bodies: false` gives requests without their bodies. */
type Listed<Options> = Options extends { bodies: false }
  ? RequestWithoutBody
  : Options extends { bodies: true }
    ? Request
    : Options extends { bodies: boolean }
      ? Request | RequestWithoutBody
      : Request;

function parseRetryAfterHeader(response: Response): number | undefined {
  const retryAfterHeader = response.headers.get("retry-after");
  if (!retryAfterHeader) {
    return undefined;
  }

  const parsedSeconds = parseInt(retryAfterHeader, 10);
  if (!Number.isNaN(parsedSeconds) && parsedSeconds >= 0) {
    return parsedSeconds;
  }

  return undefined;
}

function normalizeRetryOptions(retry?: RetryOptions): {
  maxAttempts: number;
  backoffMs: number;
  retryOn: Set<number>;
} {
  const maxAttempts = Math.max(1, Math.floor(retry?.maxAttempts ?? DEFAULT_RETRY_ATTEMPTS));
  const backoffMs = Math.max(0, Math.floor(retry?.backoffMs ?? DEFAULT_RETRY_BACKOFF_MS));
  return {
    maxAttempts,
    backoffMs,
    retryOn: new Set(retry?.retryOn ?? DEFAULT_RETRY_STATUSES),
  };
}

function normalizeExportPageSize(limit: number | undefined): number {
  if (limit === undefined) {
    return DEFAULT_EXPORT_PAGE_SIZE;
  }
  return Math.max(1, Math.min(DEFAULT_EXPORT_PAGE_SIZE, Math.floor(limit)));
}

function buildStreamPath(slug: string, since?: number): string {
  const params = new URLSearchParams();
  if (since !== undefined) {
    params.set("since", String(Math.max(0, Math.floor(since))));
  }
  const query = params.toString();
  return `/api/stream/${slug}${query ? `?${query}` : ""}`;
}

function normalizeReconnectBackoff(value: number | string | undefined): number {
  if (value === undefined) {
    return DEFAULT_RETRY_BACKOFF_MS;
  }
  return Math.max(0, parseDuration(value));
}

function normalizeStreamIdleTimeout(value: number | string | undefined): number {
  if (value === undefined) {
    return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  }
  return Math.max(0, parseDuration(value));
}

// Reconnect replay only needs the ids near the resume cursor, so a bounded
// window keeps a days-long subscription from growing with total webhook count.
const STREAM_DEDUP_WINDOW = 1000;
// A rotation (`event: timeout`) sooner than this after connecting is "rapid";
// RAPID_ROTATION_LIMIT rapid rotations in a row are routed through backoff.
const STREAM_RAPID_ROTATION_MS = 5000;
const STREAM_RAPID_ROTATION_LIMIT = 2;

/**
 * Fixed-capacity set of recently seen ids (FIFO eviction). Exported for tests;
 * not part of the public API.
 * @internal
 */
export class RecentIdSet {
  private readonly ids = new Set<string>();
  private readonly ring: (string | undefined)[];
  private head = 0;

  constructor(capacity: number) {
    this.ring = new Array<string | undefined>(Math.max(1, Math.floor(capacity)));
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  add(id: string): void {
    if (this.ids.has(id)) return;
    const evicted = this.ring[this.head];
    if (evicted !== undefined) {
      this.ids.delete(evicted);
    }
    this.ring[this.head] = id;
    this.head = (this.head + 1) % this.ring.length;
    this.ids.add(id);
  }

  get size(): number {
    return this.ids.size;
  }
}

/**
 * Server clock from a `Date` response header (one-second precision, so at or
 * before the moment the server accepted the connection), or undefined.
 */
function serverDateMs(headers: Headers | undefined): number | undefined {
  const raw = headers?.get("date");
  if (!raw) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Per-connection state for requests.subscribe(); replaced on every (re)connect. */
interface StreamConnection {
  /** Aborting this tears down the fetch and body stream of this connection only. */
  controller: AbortController;
  /** Set by the idle watchdog right before it aborts the connection. */
  idle: boolean;
  /** Unlinks this connection from the subscription-wide abort signal. */
  detach: () => void;
}

/**
 * Translate an AbortError raised by our own per-connection controller (connect
 * timeout or idle watchdog) into a TimeoutError. Other errors pass through.
 */
function normalizeStreamError(
  error: unknown,
  context: { connectionAborted: boolean; idle: boolean; idleTimeoutMs: number }
): unknown {
  if (!(error instanceof Error) || error.name !== "AbortError" || !context.connectionAborted) {
    return error;
  }
  return context.idle
    ? streamIdleTimeoutError(context.idleTimeoutMs)
    : new TimeoutError(
        STREAM_CONNECT_TIMEOUT_MS,
        `Stream connection timed out after ${STREAM_CONNECT_TIMEOUT_MS}ms`
      );
}

function streamIdleTimeoutError(idleTimeoutMs: number): TimeoutError {
  return new TimeoutError(
    idleTimeoutMs,
    `Stream idle for ${idleTimeoutMs}ms: no data or keepalive received`
  );
}

function shouldReconnectStreamError(error: unknown): boolean {
  if (error instanceof UnauthorizedError || error instanceof NotFoundError) {
    return false;
  }

  // Connect and idle timeouts are transient by nature
  if (error instanceof TimeoutError) {
    return true;
  }

  if (error instanceof WebhooksCCError) {
    return error.statusCode === 429 || error.statusCode >= 500;
  }

  return error instanceof Error;
}

function parseStreamRequest(data: string): Request | null {
  try {
    const parsed = JSON.parse(data) as Record<string, unknown>;
    if (
      typeof parsed.endpointId !== "string" ||
      typeof parsed.method !== "string" ||
      typeof parsed.receivedAt !== "number" ||
      typeof parsed.headers !== "object" ||
      parsed.headers === null
    ) {
      return null;
    }

    return {
      id:
        typeof parsed._id === "string"
          ? parsed._id
          : typeof parsed.id === "string"
            ? parsed.id
            : "",
      endpointId: parsed.endpointId,
      method: parsed.method,
      path: typeof parsed.path === "string" ? parsed.path : "/",
      headers: parsed.headers as Record<string, string>,
      body: typeof parsed.body === "string" ? parsed.body : undefined,
      queryParams:
        typeof parsed.queryParams === "object" && parsed.queryParams !== null
          ? (parsed.queryParams as Record<string, string>)
          : {},
      ...(typeof parsed.queryRaw === "string" ? { queryRaw: parsed.queryRaw } : {}),
      contentType: typeof parsed.contentType === "string" ? parsed.contentType : undefined,
      ip: typeof parsed.ip === "string" ? parsed.ip : "unknown",
      size: typeof parsed.size === "number" ? parsed.size : 0,
      receivedAt: parsed.receivedAt,
      kind: streamKind(parsed),
    };
  } catch {
    return null;
  }
}

/**
 * The stream sends `kind` since web 0.35.0. Older servers leave it out; an
 * email is then the EMAIL method with an address, not a URL path.
 */
function streamKind(parsed: Record<string, unknown>): RequestKind | undefined {
  if (parsed.kind === "email" || parsed.kind === "http") return parsed.kind;
  if (
    parsed.method === "EMAIL" &&
    typeof parsed.path === "string" &&
    !parsed.path.startsWith("/")
  ) {
    return "email";
  }
  return undefined;
}

/** A captured email, whether or not it carries its parsed message. */
function isEmailKind(request: Pick<Request, "kind" | "method" | "path">): boolean {
  return (
    request.kind === "email" ||
    (request.kind === undefined && request.method === "EMAIL" && !request.path.startsWith("/"))
  );
}

/** How many matches a waitForAll call collects: a whole number, at least 1 (NaN counts as 1). */
function normalizeWaitCount(count: number): number {
  return Number.isFinite(count) ? Math.max(1, Math.floor(count)) : 1;
}

/** The most requests the API lists at once. */
const MAX_LIST_LIMIT = 1000;

/** The page size waitForAll polls with: twice the count, between 100 and 1000. */
function waitListLimit(count: number): number {
  return Math.min(MAX_LIST_LIMIT, Math.max(100, normalizeWaitCount(count) * 2));
}

/** What a wait was for, so its timeout can say so. */
export interface WaitDescription {
  /** "request" or "email". */
  noun: "request" | "email";
  slug: string;
  /** The criteria in words, such as `subject "Confirm", tag "run1"`. */
  criteria?: string;
  /** Whether a match function chose among arrivals (default: whether the wait has one). */
  filtered?: boolean;
}

function quoted(value: string | RegExp): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

/** An email wait's criteria in words: `tag "run1", subject "Confirm"`. */
export function describeEmailCriteria(criteria: EmailCriteria): string | undefined {
  const parts: string[] = [];
  if (criteria.tag !== undefined)
    parts.push(criteria.tag === null ? "no tag" : `tag ${quoted(criteria.tag)}`);
  if (criteria.subject !== undefined) parts.push(`subject ${quoted(criteria.subject)}`);
  if (criteria.from !== undefined) parts.push(`from ${quoted(criteria.from)}`);
  if (criteria.to !== undefined) parts.push(`to ${quoted(criteria.to)}`);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

/**
 * The timeout of a wait, in words: `Timed out after 30000ms waiting for 2
 * emails with subject "Confirm" on endpoint "acme" (1 arrived, 3 did not match)`.
 */
export function waitTimeoutMessage(
  timeoutMs: number,
  waiting: WaitDescription,
  progress: { wanted: number; matched: number; seen: number; filtered: boolean }
): string {
  const { noun } = waiting;
  const what =
    progress.wanted === 1
      ? `${noun === "email" ? "an" : "a"} ${noun}`
      : `${progress.wanted} ${noun}s`;
  const criteria =
    (waiting.criteria ? ` with ${waiting.criteria}` : "") +
    (progress.filtered ? " accepted by match" : "");
  const notes: string[] = [];
  if (progress.matched > 0) notes.push(`${progress.matched} arrived`);
  const unmatched = progress.seen - progress.matched;
  if (unmatched > 0) notes.push(`${unmatched} did not match`);
  if (progress.seen === 0) notes.push(`none arrived`);
  return `Timed out after ${timeoutMs}ms waiting for ${what}${criteria} on endpoint "${waiting.slug}" (${notes.join(", ")})`;
}

/**
 * How long a client with this request timeout lets the server hold a call:
 * short enough to leave the answer room, so a held call never outlasts it.
 */
export function holdWithin(timeoutMs: number): number {
  return Math.min(MAX_HOLD_MS, timeoutMs - answerRoom(timeoutMs));
}

/** What a held call's answer gets of the client's timeout, once the hold is over. */
function answerRoom(timeoutMs: number): number {
  return Math.min(10_000, timeoutMs / 2);
}

/**
 * WHK_LONG_POLL=0 makes every wait poll, for a network that breaks held calls.
 * The variable may be out of reach: Deno throws without --allow-env, and
 * browsers and some Workers have no process.
 */
function longPollsByDefault(): boolean {
  try {
    const setting = process.env.WHK_LONG_POLL;
    return setting !== "0" && setting !== "false";
  } catch {
    return true;
  }
}

/** What a wait asks of `requests.list()`. */
export interface Hold {
  /** When the wait is over (ms since the epoch): the client's retries of the call end by then. */
  until: number;
  /**
   * How long at most the server may hold the call until something new arrives;
   * list() shortens it to what the client's timeout allows. A held call is
   * never retried: the time it was held for is gone. Undefined: a plain list.
   */
  ms?: number;
  /** From an answer before: what this wait was given. */
  cursor?: string;
  /** Set by list(): it asked the server to hold the call. */
  sent?: boolean;
  /** Set by list(): the answer's cursor, which only a server that holds calls gives. */
  next?: string;
  /** Set by list(): the end of the wait cut the call short, which is no failed check. */
  cut?: boolean;
}

// Registered, because the CommonJS build has this module once per entry point.
const HOLD: unique symbol = Symbol.for("webhooks.cc/hold") as never;

/**
 * The options with a hold for `requests.list()` to find. Waits go through the
 * public list(), so a test that replaces it still decides what they see; not
 * enumerable, so such a test sees the options alone, and a list() that knows
 * nothing of holds is polled.
 */
export function holding<T extends object>(options: T, hold: Hold): T {
  return Object.defineProperty(options, HOLD, { value: hold });
}

/**
 * What a wait does after a held call failed. Something between here and the
 * server may cut, time out or refuse a call for being held, and still answer a
 * plain list: from then on the wait polls, `now` after a refusal, which a plain
 * list tells from one of the API's own, else after a `rest`. After a rate limit
 * only the next call is a plain one, which the client's `retry` can wait out.
 * Undefined when holding had no part in it. Judged by status, since the CommonJS
 * build has the error classes once per entry point.
 */
export function afterHeldFailure(error: unknown): "now" | "rest" | "once" | undefined {
  const status = (error as { statusCode?: number } | null)?.statusCode ?? 0;
  if (status === 401 || status === 404) return undefined;
  if (status === 429) return "once";
  return status >= 400 && status < 500 ? "now" : "rest";
}

/**
 * How long a wait sleeps before it asks again. Not at all after an answer
 * with a request it had not seen (`fresh`). After an empty one that was held
 * for all of its time, what is left of the poll interval, so a client whose
 * short timeout allows only short holds asks no more often than it would
 * polling. Otherwise the poll interval: the server does not hold calls, holds
 * as many as it may, or repeats itself.
 */
export function restBeforeNext(
  call: {
    cursor: string | undefined;
    given: number;
    fresh: number;
    tookMs: number;
    holdMs: number;
  },
  pollMs: number
): number {
  if (!call.cursor) return pollMs;
  if (call.fresh > 0) return 0;
  if (call.given > 0 || call.tookMs < call.holdMs) return pollMs;
  return Math.max(0, pollMs - call.tookMs);
}

/**
 * When to look again at requests that did not match: a signature verdict, a
 * layout's result or the local app's answer can still come, and a server that
 * holds calls gives each request once. Each gap is as long as the newest of
 * them has been known, at least a poll interval; undefined once that is 30 s.
 */
export function relookIn(knownMs: number, pollMs: number): number | undefined {
  return knownMs < RELOOK_MS ? Math.max(pollMs, knownMs) : undefined;
}

/**
 * Why a wait's last check failed, now that this one did after `before`. One
 * that only the end of the wait cut short says nothing: the failure of its
 * attempt before (its cause), or else of the check before, still counts.
 */
export function whyChecksFail(hold: Hold, error: unknown, before: unknown): unknown {
  return hold.cut ? ((error as TimeoutError).cause ?? before) : error;
}

/**
 * What a wait's timeout adds when its last check failed. Without the query of
 * an address in it (Deno's fetch names the address), which has the cursor.
 */
export function failedCheckNote(error: unknown): string {
  if (error === undefined) return "";
  const reason = error instanceof Error ? error.message : String(error);
  return `. The last check failed, so a match may have arrived without being seen: ${reason.replace(/(https?:\/\/[^\s"'()?]*)\?[^\s"'()]*/g, "$1")}`;
}

/** Oldest first. */
export function byReceived(left: Request, right: Request): number {
  return left.receivedAt - right.receivedAt;
}

/** What can still change after a request was captured. */
function lateFields(request: Request): string {
  const late = request as Request & { responseStatus?: unknown; responseRule?: unknown };
  return JSON.stringify([
    late.signatureVerified,
    late.signatureError,
    late.signingProvider,
    late.responseStatus,
    late.responseRule,
    late.liveResponse,
    late.parsed,
  ]);
}

/**
 * Asks for new requests until enough of them match. A server that holds
 * calls answers the moment something arrives, so the next call follows at
 * once. One that does not (older, or holding as many as it may) answers right
 * away, and the poll interval sets the pace.
 */
export async function collectMatchingRequests(
  fetchRequests: (since: number, limit: number, hold: Hold) => Promise<Request[]>,
  options: WaitForAllOptions,
  waiting?: WaitDescription
): Promise<Request[]> {
  const timeout = parseDuration(options.timeout ?? 30000);
  const rawPollInterval = parseDuration(options.pollInterval ?? 500);
  const safePollInterval = Math.max(
    MIN_POLL_INTERVAL,
    Math.min(MAX_POLL_INTERVAL, rawPollInterval)
  );
  const desiredCount = normalizeWaitCount(options.count);
  let limit = waitListLimit(options.count);
  const start = Date.now();
  let lastChecked = options.since ?? start - WAIT_FOR_LOOKBACK_MS;
  let iterations = 0;
  const collected: Request[] = [];
  // Each request by id, with its late fields as match last saw them, or
  // MATCHED once it was collected.
  const seen = new Map<string, string>();
  const MATCHED = "";
  let cursor: string | undefined;
  // Once a held call failed, the rest of the wait polls.
  let holds = true;
  let plainOnce = false;
  let newestSeenAt = start;
  let relookAt: number | undefined;
  let lastError: unknown;

  while (Date.now() - start < timeout && iterations < MAX_WAIT_CHECKS) {
    iterations++;
    const askedAt = Date.now();
    let restMs = safePollInterval;
    let answered = false;
    // Polling lists the last requests every time; only a cursor leaves them out.
    let relooks = false;
    let holdMs = timeout - (askedAt - start);
    if (cursor !== undefined && relookAt !== undefined && seen.size > collected.length) {
      relooks = askedAt >= relookAt;
      if (relooks) {
        const next = relookIn(askedAt - newestSeenAt, safePollInterval);
        relookAt = next === undefined ? undefined : askedAt + next;
      } else {
        holdMs = Math.min(holdMs, relookAt - askedAt);
      }
    }
    const plain = relooks || plainOnce || !holds;
    const hold: Hold = { until: start + timeout, ms: plain ? undefined : holdMs, cursor };
    plainOnce = false;

    try {
      const listed = (await fetchRequests(lastChecked, limit, hold)).slice().sort(byReceived);
      lastError = undefined;
      answered = true;
      const tookMs = Date.now() - askedAt;
      const full = listed.length >= limit;
      const widest = limit === MAX_LIST_LIMIT;
      limit = waitListLimit(options.count);

      let requests = listed;
      if (cursor !== undefined && !hold.sent) {
        // A plain list has the newest requests. While a cursor leads through a
        // backlog, those the wait was not given yet come later, in their turn.
        requests = listed.filter((request) => seen.has(request.id));
      } else if (full && !widest && !hold.next && seen.size > 0 && !seen.has(listed[0].id)) {
        // Without one, a full list may leave out some between the last look
        // and its oldest: ask for as many as there can be.
        limit = MAX_LIST_LIMIT;
        cursor = undefined;
        continue;
      }

      // The next poll starts a little before the newest request seen, on the
      // server's clock. A boundary taken from the local clock would skip
      // whatever arrives in the gap when this machine's clock runs ahead of
      // the server's; the overlap also catches a capture that committed after
      // a newer one. Repeats are skipped by id.
      for (const request of requests) {
        if (Number.isFinite(request.receivedAt)) {
          lastChecked = Math.max(lastChecked, request.receivedAt - WAIT_POLL_OVERLAP_MS);
        }
      }

      let fresh = 0;
      for (const request of requests) {
        const before = seen.get(request.id);
        const late = lateFields(request);
        if (before === MATCHED || before === late) {
          continue;
        }
        seen.set(request.id, late);
        if (before === undefined) {
          fresh++;
          newestSeenAt = Date.now();
          relookAt = Math.min(relookAt ?? Infinity, newestSeenAt + safePollInterval);
        }

        if (options.match && !options.match(request)) {
          continue;
        }

        seen.set(request.id, MATCHED);
        collected.push(request);
        if (collected.length >= desiredCount) {
          // A capture can become visible after one received later.
          return collected.sort(byReceived);
        }
      }

      if (hold.sent) {
        cursor = hold.next;
        restMs = restBeforeNext(
          { cursor, given: requests.length, fresh, tookMs, holdMs: hold.ms ?? 0 },
          safePollInterval
        );
        if (cursor !== undefined && relookAt !== undefined && seen.size > collected.length) {
          restMs = Math.min(restMs, relookAt - Date.now());
        }
      } else if (relooks || requests.length < listed.length) {
        restMs = 0;
      }
    } catch (error) {
      // The caller's match threw: theirs to see, not a check that failed.
      if (answered) throw error;
      lastError = whyChecksFail(hold, error, lastError);
      const next = hold.sent ? afterHeldFailure(error) : undefined;
      if (next === "once") {
        plainOnce = true;
      } else if (next) {
        holds = false;
        cursor = undefined;
        if (next === "now") continue;
      }
      if (error instanceof WebhooksCCError) {
        if (error instanceof UnauthorizedError || error instanceof NotFoundError) {
          throw error;
        }
        // A poll that timed out is retried like a network failure.
        if (
          error.statusCode < 500 &&
          !(error instanceof RateLimitError) &&
          !(error instanceof TimeoutError)
        ) {
          throw error;
        }
      }
    }

    // Never sleep past the deadline: a last poll would not come anyway.
    restMs = Math.min(restMs, timeout - (Date.now() - start));
    if (restMs > 0) await sleep(restMs);
  }

  // Less than was asked for when the checks ran out first.
  const waited = Math.min(timeout, Date.now() - start);
  throw waiting
    ? new TimeoutError(
        waited,
        waitTimeoutMessage(waited, waiting, {
          wanted: desiredCount,
          matched: collected.length,
          seen: seen.size,
          filtered: waiting.filtered ?? options.match !== undefined,
        }) + failedCheckNote(lastError),
        { cause: lastError }
      )
    : new TimeoutError(waited, undefined, { cause: lastError });
}

/**
 * Marks a client as reading its tokens from the agent credential file at
 * `file`, so `shares.start()` runs whk on that same connection. Internal:
 * set by `WebhooksCC.connected()`.
 */
export function markAgentClient(client: WebhooksCC, file: string): void {
  (client as unknown as { agentShare: { file: string } | null }).agentShare = { file };
}

/**
 * Client for the webhooks.cc API.
 *
 * Provides methods to create endpoints, list captured requests, and wait
 * for incoming webhooks. Handles authentication, request signing, and
 * response validation.
 */
export class WebhooksCC {
  private readonly apiKey: string | undefined;
  private readonly getAccessToken: ClientOptions["getAccessToken"];
  private readonly baseUrl: string;
  private readonly webhookUrl: string;
  private readonly timeout: number;
  private readonly retry: ReturnType<typeof normalizeRetryOptions>;
  private readonly hooks: ClientHooks;
  private readonly emailDomain: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly userAgent: string | undefined;
  private readonly longPoll: boolean;
  /** For a client from the agent credential file: that file, so whk shares as the same account. */
  private agentShare: { file: string } | null = null;

  constructor(options: ClientOptions) {
    if (typeof options?.getAccessToken !== "function") {
      if (typeof options?.apiKey !== "string" || !options.apiKey.trim()) {
        throw new Error(
          "Missing API key: pass apiKey (usually process.env.WHK_API_KEY; create one at " +
            "https://webhooks.cc/account/api-keys). Without an account, WebhooksCC.sandbox() captures for 24 " +
            "hours, and WebhooksCC.connect() asks a person to connect this agent to their account."
        );
      }
    }
    this.apiKey =
      typeof options.apiKey === "string"
        ? sendable(
            options.apiKey,
            "The API key has a character in it that cannot be sent, such as a line break. " +
              "This usually happens when copying and pasting. Copy the key again from https://webhooks.cc/account/api-keys."
          )
        : undefined;
    this.getAccessToken = options.getAccessToken;
    this.baseUrl = stripTrailingSlashes(options.baseUrl ?? DEFAULT_BASE_URL);
    this.webhookUrl = stripTrailingSlashes(options.webhookUrl ?? DEFAULT_WEBHOOK_URL);
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT;
    this.retry = normalizeRetryOptions(options.retry);
    this.hooks = options.hooks ?? {};
    this.emailDomain = options.emailDomain ?? DEFAULT_EMAIL_DOMAIN;
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.userAgent = apiUserAgent(options.userAgent);
    this.longPoll = options.longPoll ?? longPollsByDefault();
  }

  /** Headers every call to the API carries: the bearer, and the User-Agent outside browsers. */
  private apiHeaders(bearer: string): Record<string, string> {
    const headers: Record<string, string> = { Authorization: `Bearer ${bearer}` };
    if (this.userAgent) headers["User-Agent"] = this.userAgent;
    return headers;
  }

  /**
   * Webhook capture without an account, for AI agents (auth.md v0.6).
   * Reuses the live sandbox saved in the agent credential file, or registers
   * anonymously (a few seconds of proof of work) and saves it, and returns a
   * sandbox client: 3 endpoints, 25 captures each and 100 in all, for 24
   * hours. `claim()` and `waitForClaim()` connect it to a human's account.
   *
   * @example
   * ```ts
   * const sandbox = await WebhooksCC.sandbox({ clientName: "my-agent" });
   * const endpoint = await sandbox.endpoints.create();
   * const request = await sandbox.requests.waitFor(endpoint.slug, { timeout: "60s" });
   *
   * const { verificationUri, userCode } = await sandbox.claim({ email: "dev@example.com" });
   * console.log(`Open ${verificationUri}, sign in, and enter ${userCode}`);
   * const client = await sandbox.waitForClaim(); // a WebhooksCC for that account
   * ```
   */
  static sandbox(options: SandboxOptions = {}): Promise<SandboxClient> {
    return createSandbox(options);
  }

  /**
   * A client for the account a human connected this agent to before (with
   * `waitForClaim()` or `connect()`, here, in the MCP server, the CLI or
   * another SDK), read from the agent credential file. Null when there is
   * none, or when the human has disconnected the agent since.
   *
   * @example
   * ```ts
   * const client = (await WebhooksCC.connected()) ?? (await WebhooksCC.sandbox());
   * ```
   */
  static connected(options: ConnectedOptions = {}): Promise<WebhooksCC | null> {
    return connectedClient(options);
  }

  /**
   * Like `connected()`, but synchronous and unchecked: reads the agent
   * credential file now, and the first request finds out whether the human
   * still has the agent connected (`options.onRevoked` says when not).
   */
  static fromSavedConnection(options: ConnectedOptions = {}): WebhooksCC | null {
    return savedConnection(options);
  }

  /**
   * Connects this agent to a human's account without a sandbox: returns a
   * link and a 6-digit code to show them, and `wait()` resolves with a
   * client for their account once they enter it (saved to the agent
   * credential file, so `WebhooksCC.connected()` finds it next time).
   *
   * @example
   * ```ts
   * const pending = await WebhooksCC.connect({ email: "dev@example.com" });
   * console.log(`Open ${pending.verificationUri}, sign in, and enter ${pending.userCode}`);
   * const client = await pending.wait();
   * ```
   */
  static connect(options: ConnectOptions): Promise<PendingConnection> {
    return connectAccount(options);
  }

  /**
   * The auth.md v0.6 steps one by one, for callers who drive the protocol
   * themselves. `WebhooksCC.sandbox()` runs them in order.
   */
  static agent = {
    discover: agentSteps.discover,
    challenge: agentSteps.challenge,
    solveChallenge,
    registerAnonymous: agentSteps.registerAnonymous,
    registerServiceAuth: agentSteps.registerServiceAuth,
    exchange: agentSteps.exchange,
    startClaim: agentSteps.startClaim,
    pollClaim: agentSteps.pollClaim,
    waitForClaim: agentSteps.waitForClaim,
    revoke: agentSteps.revoke,
  };

  /**
   * The auth.md v0.1 registration helpers.
   *
   * @deprecated The server moved to auth.md v0.6: anonymous and ID-JAG
   * registration answer 410 (`AgentRegisterError` with code
   * `endpoint_moved`), and the email flow stops on 2026-11-30. Use
   * `WebhooksCC.sandbox()` or `WebhooksCC.agent.*`.
   */
  static register = {
    anonymous: registerAnonymous,
    withEmail: registerWithEmail,
    confirmEmailOtp,
    withIdJag: registerWithIdJag,
    pollClaim: pollAgentClaim,
    waitForClaim: waitForAgentClaim,
  };

  /**
   * Static discovery of the registration on-ramp — how an UNAUTHENTICATED agent
   * obtains a credential. No network call. Mirrors the per-instance
   * `describe().registration` block.
   */
  static describeRegistration(baseUrl?: string): RegistrationDescription {
    return describeRegistration(baseUrl ?? DEFAULT_BASE_URL);
  }

  /**
   * The bearer for the next request: the API key, or a token from
   * getAccessToken. A token that cannot be had is a 401, never retried as a
   * network error, unless the token endpoint is failing or limits the caller:
   * then a wait or a stream has to go on.
   */
  private async bearer(forceRefresh = false): Promise<string> {
    if (!this.getAccessToken) return this.apiKey as string;
    try {
      return sendable(
        await this.getAccessToken({ forceRefresh }),
        "the token has a character in it that cannot be sent, such as a line break."
      );
    } catch (error) {
      if (error instanceof WebhooksCCError) throw error;
      const message = `Could not get an access token: ${error instanceof Error ? error.message : String(error)}`;
      if (error instanceof agentSteps.AgentAuthError) {
        if (error.status === 429) {
          const limited = new RateLimitError(error.details.retry_after as number | undefined);
          limited.apiMessage = message;
          throw limited;
        }
        if (error.status >= 500) throw new WebhooksCCError(error.status, message);
      }
      throw new UnauthorizedError(message);
    }
  }

  /**
   * `repeatable` overrides whether a network error, a timeout or a 5xx is
   * retried, for a call whose method says otherwise.
   */
  /** A GET with the client's auth, sent once more with a renewed token after a 401. */
  private async fetchWithAuth(url: string, signal: AbortSignal): Promise<Response> {
    const send = async (forceRefresh: boolean) =>
      this.fetchImpl(url, { headers: this.apiHeaders(await this.bearer(forceRefresh)), signal });
    const response = await send(false);
    return response.status === 401 && this.getAccessToken ? send(true) : response;
  }

  /** A binary download with the client's auth, for raw messages and attachments. */
  private async download(path: string): Promise<AttachmentDownload> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);
    try {
      const response = await this.fetchWithAuth(`${this.baseUrl}/api${path}`, controller.signal);
      if (!response.ok) {
        const text = await response.text();
        throw mapStatusToError(
          response.status,
          cutText(text, ERROR_BODY_CUT),
          response,
          path,
          text
        );
      }
      const disposition = response.headers.get("content-disposition") ?? "";
      const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
      let filename = /filename="([^"]*)"/i.exec(disposition)?.[1] ?? null;
      if (encoded) {
        try {
          filename = decodeURIComponent(encoded);
        } catch {
          // keep the plain name
        }
      }
      return {
        bytes: new Uint8Array(await response.arrayBuffer()),
        filename,
        contentType: response.headers.get("content-type") ?? "application/octet-stream",
      };
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new TimeoutError(this.timeout);
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    {
      repeatable = IDEMPOTENT_METHODS.has(method),
      timeoutMs,
      attemptTimeoutMs,
      onHeaders,
      stopAt,
      retriesUntil,
      onceWithinMs,
      signal,
    }: {
      repeatable?: boolean;
      timeoutMs?: number;
      /**
       * A longer timeout for each attempt, for a route that does slow work
       * while the caller waits. It only lengthens: a client timeout set
       * longer than it wins.
       */
      attemptTimeoutMs?: number;
      /**
       * An absolute time (ms) the whole call must end by, for a search that
       * follows its cursor: no attempt starts after it, an attempt (reading
       * the body included) runs no longer than the time left, and a retry
       * whose wait would end after it is not taken, so the error goes up.
       */
      stopAt?: number;
      /**
       * An absolute time (ms) by which whatever follows the first attempt must
       * end, a retry or the repeat after a renewed token: the end of the wait
       * the call is for. Without `stopAt` only.
       */
      retriesUntil?: number;
      /**
       * A single attempt, whatever `retry` says, whose answer must begin within
       * this many ms: a held call. Reading it may take any time, but not stop.
       */
      onceWithinMs?: number;
      /** Given the headers of the successful response, before its body is read. */
      onHeaders?: (headers: Headers) => void;
      /** The caller's cancellation: aborts the attempt in flight, never retried. */
      signal?: AbortSignal;
    } = {}
  ): Promise<T> {
    const url = `${this.baseUrl}/api${path}`;
    let attempt = 0;
    let refreshed = false;
    // A call with a budget of its own has one deadline for all of it: the
    // token, a renewal after a 401, every attempt and reading the body.
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;

    const maxAttempts = onceWithinMs === undefined ? this.retry.maxAttempts : 1;
    // The first attempt must end by `stopAt`, what follows it by this.
    const repeatsStopAt = stopAt ?? retriesUntil;
    let stopsAt = stopAt;
    // Why the attempt before failed, for the timeout of a repeat that the
    // deadline cuts short.
    let failure: unknown;

    // The token and its renewal are outside the attempt's timer, so the
    // call's own budget bounds them, or else the time a search must end by.
    const tokenInTime = (token: Promise<string>): Promise<string> =>
      deadline !== undefined || stopsAt === undefined
        ? withinDeadline(token, deadline, timeoutMs)
        : beforeStop(token, stopsAt, () => failure);

    while (true) {
      attempt++;
      signal?.throwIfAborted();
      const controller = new AbortController();
      const cancel = () => controller.abort();
      signal?.addEventListener("abort", cancel, { once: true });
      if (stopsAt !== undefined && Date.now() >= stopsAt) {
        throw outOfTime(failure);
      }
      const clientTimeout =
        onceWithinMs ??
        (attemptTimeoutMs === undefined ? this.timeout : Math.max(this.timeout, attemptTimeoutMs));
      const attemptTimeout =
        stopsAt === undefined
          ? clientTimeout
          : Math.min(clientTimeout, Math.max(0, stopsAt - Date.now()));
      // Whether a wait before another attempt still fits.
      const fits = (waitMs: number) =>
        repeatsStopAt === undefined || Date.now() + waitMs <= repeatsStopAt;
      let timeoutId = setTimeout(
        () => controller.abort(),
        deadline === undefined
          ? attemptTimeout
          : Math.min(attemptTimeout, Math.max(0, deadline - Date.now()))
      );
      const start = Date.now();

      try {
        this.hooks.onRequest?.({ method, url });
      } catch {
        // Hooks must not break the request flow
      }

      try {
        const headers = {
          ...this.apiHeaders(await tokenInTime(this.bearer())),
          "Content-Type": "application/json",
        };
        // Never start a request past the deadline (a slow token or renewal
        // may have used it up).
        if (deadline !== undefined && Date.now() >= deadline) {
          throw new TimeoutError(timeoutMs ?? 0);
        }
        let response: Response;
        try {
          response = await this.fetchImpl(url, {
            method,
            headers,
            body: body ? JSON.stringify(body) : undefined,
            signal: controller.signal,
          });
        } catch (error) {
          // The request never got an answer: the network, not the API. A
          // wait polls again after it (failsForNow()).
          if (error instanceof Error && error.name !== "AbortError") networkFailures.add(error);
          throw error;
        }

        const durationMs = Date.now() - start;

        // An expiring token: renew it once and retry right away.
        if (response.status === 401 && this.getAccessToken && !refreshed) {
          refreshed = true;
          stopsAt = repeatsStopAt;
          await tokenInTime(this.bearer(true));
          attempt--;
          continue;
        }

        if (!response.ok) {
          const errorText = await readBody(response.text());
          const sanitizedError = cutText(errorText, ERROR_BODY_CUT);
          const error = mapStatusToError(
            response.status,
            sanitizedError,
            response,
            path,
            errorText
          );
          try {
            this.hooks.onError?.({ method, url, error, durationMs });
          } catch {
            // Hooks must not break the request flow
          }

          if (
            attempt < maxAttempts &&
            this.retry.retryOn.has(response.status) &&
            (repeatable || response.status === 429) &&
            // A call with its own time budget is not retried: a backoff would
            // run past it.
            timeoutMs === undefined
          ) {
            const retryDelayMs =
              response.status === 429 && parseRetryAfterHeader(response) !== undefined
                ? (parseRetryAfterHeader(response) ?? 0) * 1000
                : this.retry.backoffMs * 2 ** (attempt - 1);
            if (!fits(retryDelayMs)) throw error;
            stopsAt = repeatsStopAt;
            failure = error;
            await sleepUnlessAborted(retryDelayMs, signal);
            continue;
          }

          throw error;
        }

        try {
          this.hooks.onResponse?.({ method, url, status: response.status, durationMs });
        } catch {
          // Hooks must not break the request flow
        }

        onHeaders?.(response.headers);

        // Handle empty responses (204 No Content)
        if (response.status === 204 || response.headers.get("content-length") === "0") {
          return undefined as T;
        }

        // Validate Content-Type before parsing JSON
        const contentType = response.headers.get("content-type");
        if (contentType && !contentType.includes("application/json")) {
          throw new Error(`Unexpected content type: ${contentType}`);
        }
        // With a budget of its own, reading the body counts against it too.
        // So does a search's page: its timer must cover a body that stalls.
        // A held call's answer can be large and the line slow, so only a
        // silence ends it.
        if (onceWithinMs !== undefined && typeof response.body?.getReader === "function") {
          const text = readText(response.body, () => {
            clearTimeout(timeoutId);
            timeoutId = setTimeout(() => controller.abort(), answerRoom(this.timeout));
          });
          return JSON.parse(await readBody(text)) as T;
        }
        if (timeoutMs !== undefined || stopsAt !== undefined || onceWithinMs !== undefined) {
          return (await readBody(response.json())) as T;
        }
        return readBody(response.json()) as Promise<T>;
      } catch (error) {
        if (error instanceof WebhooksCCError) {
          throw error;
        }

        if (error instanceof Error && error.name === "AbortError") {
          // The caller cancelled: their reason, at once.
          signal?.throwIfAborted();
          const timeoutError =
            stopsAt !== undefined && attemptTimeout < clientTimeout
              ? deadlineTimeout(new TimeoutError(attemptTimeout, undefined, { cause: failure }))
              : new TimeoutError(attemptTimeout);
          try {
            this.hooks.onError?.({
              method,
              url,
              error: timeoutError,
              durationMs: Date.now() - start,
            });
          } catch {
            // Hooks must not break the request flow
          }

          if (
            attempt < maxAttempts &&
            repeatable &&
            // A call with its own time budget is not retried: a backoff would
            // run past it.
            timeoutMs === undefined &&
            fits(this.retry.backoffMs * 2 ** (attempt - 1))
          ) {
            stopsAt = repeatsStopAt;
            failure = timeoutError;
            await sleepUnlessAborted(this.retry.backoffMs * 2 ** (attempt - 1), signal);
            continue;
          }

          throw timeoutError;
        }

        const isNetworkError = error instanceof Error;
        if (isNetworkError) {
          try {
            this.hooks.onError?.({
              method,
              url,
              error,
              durationMs: Date.now() - start,
            });
          } catch {
            // Hooks must not break the request flow
          }
        }

        if (
          attempt < maxAttempts &&
          isNetworkError &&
          repeatable &&
          timeoutMs === undefined &&
          fits(this.retry.backoffMs * 2 ** (attempt - 1))
        ) {
          stopsAt = repeatsStopAt;
          failure = error;
          await sleepUnlessAborted(this.retry.backoffMs * 2 ** (attempt - 1), signal);
          continue;
        }

        throw error;
      } finally {
        clearTimeout(timeoutId);
        signal?.removeEventListener("abort", cancel);
      }
    }
  }

  /**
   * One page of a search: the matches, and how far the server read. A search
   * following its cursor passes `stopAt`, the time the page must end by
   * (see searchStopAt).
   */
  private async fetchSearchPage(
    base: URLSearchParams,
    cursor?: string,
    stopAt?: number
  ): Promise<SearchPage> {
    let headers: Headers | undefined;
    const requests = await this.request<SearchResult[]>(
      "GET",
      `/search/requests${searchPageQuery(base, cursor)}`,
      undefined,
      {
        onHeaders: (received) => {
          headers = received;
        },
        stopAt,
      }
    );
    const complete = headers?.get("x-search-complete") ?? null;
    const next = headers?.get("x-search-cursor")?.trim();
    return {
      requests,
      // A server that says nothing read everything it was going to.
      complete: complete === null ? !next : complete.trim().toLowerCase() === "true",
      searchedUntil: parseSearchedUntil(headers?.get("x-search-searched-until") ?? null),
      cursor: next || null,
    };
  }

  /** One page of a count: the matches counted, and how far the server read. */
  private async fetchCountPage(
    base: URLSearchParams,
    cursor?: string,
    stopAt?: number
  ): Promise<SearchCountPage> {
    const body = await this.request<Partial<SearchCountPage> & { count: number }>(
      "GET",
      `/search/requests/count${searchPageQuery(base, cursor)}`,
      undefined,
      { stopAt }
    );
    return {
      count: body.count,
      exact: body.exact ?? true,
      searchedUntil: typeof body.searchedUntil === "number" ? body.searchedUntil : null,
      cursor: body.cursor || null,
    };
  }

  /**
   * A page of a search that is following its cursor: when the server is busy
   * with the account's other searches (429 `search_busy`), waits as long as
   * it asks and tries again, while that fits before the deadline.
   */
  private async searchStep<T>(fetchPage: () => Promise<T>, deadline: number): Promise<T> {
    while (true) {
      try {
        return await fetchPage();
      } catch (error) {
        if (!isSearchBusy(error)) throw error;
        const waitMs = Math.max(1, error.retryAfter ?? 1) * 1000;
        if (Date.now() + waitMs >= deadline) throw error;
        await sleep(waitMs);
      }
    }
  }

  /** Returns a static description of all SDK operations (no API call). */
  describe(): SDKDescription {
    return {
      version: SDK_VERSION,
      registration: {
        description:
          "Webhook capture without an API key, for AI agents (auth.md v0.6). Use the STATIC WebhooksCC.sandbox() and WebhooksCC.agent.* methods (no client instance needed). See WebhooksCC.describeRegistration().",
        params: {
          sandbox:
            "WebhooksCC.sandbox(opts?) -> SandboxClient: endpoints.create/list/get/delete, requests.list/get/waitFor/waitForAll (3 endpoints, 25 requests each, 100 in all, 24 hours)",
          claim:
            "sandbox.claim({ email }) -> { verificationUri, userCode } to show a human; sandbox.waitForClaim() -> WebhooksCC for their account",
          service_auth:
            "WebhooksCC.agent.registerServiceAuth({ email }) -> a claim for that human; no sandbox",
          steps:
            "WebhooksCC.agent.discover/challenge/solveChallenge/registerAnonymous/exchange/startClaim/pollClaim/waitForClaim/revoke",
        },
      },
      endpoints: {
        create: {
          description: "Create a webhook endpoint",
          params: {
            name: "string?",
            ephemeral: "boolean?",
            expiresIn: "number|string?",
            mockResponse: "object?",
            responseRules:
              "ResponseRule[]?: ordered conditional rules (first match wins, max 50). Each rule has conditions (field/op/value: method, path, header, query, body, body_path, content_type, size with eq, neq, contains, not_contains, starts_with, ends_with, matches, regex, exists, not_exists, gt, gte, lt, lte) and a response whose body and header values may use {{ placeholders }} such as {{ json.id }}.",
            notificationUrl: "string?",
            site: "webhooks|mailhooks|both?: which site's dashboard lists it (default both)",
          },
        },
        list: {
          description:
            "List all endpoints you own plus those shared with you through teams (each carries fromTeam or sharedWith)",
          params: {
            team: "string?: keep only endpoints tied to this team id or unique name (resolved via teams.list(); ambiguous names throw)",
          },
        },
        get: {
          description: "Get endpoint by slug",
          params: { slug: "string" },
        },
        update: {
          description: "Update endpoint settings",
          params: {
            slug: "string",
            name: "string?",
            mockResponse: "object? — default response when no rule matches",
            responseRules:
              "ResponseRule[]|null? — conditional rules (first match wins), or null to clear",
            notificationUrl: "string?",
            showEmailExtracts: "boolean? (owner only)",
            site: "webhooks|mailhooks|both?: which site's dashboard lists it (owner only)",
            emailFields:
              "{ name, from: subject|text|html|from|to|header, header?, pattern (RE2) }[]|null? (owner only, at most 20)",
            forwardEnabled: "boolean? (owner only; needs forwardUrl)",
            forwardUrl: "string|null? (owner only)",
            retentionDays: "number|null?: keep requests fewer days than the plan (owner only)",
            deleteAfterDelivery: "boolean?: delete once every delivery is settled (owner only)",
            agentRepo:
              "string|null?: GitHub owner/name a coding agent fixes failed deliveries in; null clears (owner only)",
            layouts:
              "Layout[]|null?: how emails are read: match conditions, fields, lineItems, parseAttachments; the first match applies (owner only)",
          },
        },
        previewLayouts: {
          description:
            "Dry run: which layout a captured email matches, with its fields and line items. Nothing is saved; no pages are used.",
          params: {
            slug: "string",
            layouts: "Layout[]?: try unsaved layouts",
            requestId: "string?: a captured email (default: the newest)",
          },
        },
        previewEmailFields: {
          description:
            "Dry run: what named email fields find in a captured email. Nothing is saved.",
          params: {
            slug: "string",
            emailFields: "EmailField[]?: try unsaved fields",
            requestId: "string?: a captured email (default: the newest)",
          },
        },
        layoutTemplates: {
          description:
            "The ready-made email layouts (Shopify, WooCommerce, Etsy orders and more), with the fields each reads",
          params: { slug: "string" },
        },
        addLayoutTemplate: {
          description: "Add a ready-made layout to the end of an endpoint's layouts (owner only)",
          params: { slug: "string", template: "string: an id from layoutTemplates" },
        },
        delete: {
          description: "Delete endpoint and its requests",
          params: { slug: "string" },
        },
        favorite: {
          description:
            "Mark an endpoint as one of your favourites (your own, team-shared ones too; idempotent)",
          params: { slug: "string" },
        },
        unfavorite: {
          description: "Unmark a favourite endpoint (idempotent)",
          params: { slug: "string" },
        },
        redeliver: {
          description: "Send requests received in a time range through the destinations again",
          params: { slug: "string", since: "number?", until: "number?", kind: '"http"|"email"?' },
        },
        previewResponse: {
          description:
            "Dry run: which response rule matches a captured request and the response with {{ placeholders }} filled in. Nothing is sent.",
          params: {
            slug: "string",
            requestId:
              "string?: a captured request (default: the newest HTTP request, or a sample)",
            mockResponse: "object|null?: try an unsaved default response",
            responseRules: "ResponseRule[]|null?: try unsaved rules",
          },
        },
        send: {
          description: "Send a test webhook to endpoint",
          params: { slug: "string", method: "string?", headers: "object?", body: "unknown?" },
        },
        sendTemplate: {
          description: "Send a provider template webhook with signed headers",
          params: {
            slug: "string",
            provider: PROVIDER_PARAM_DESCRIPTION,
            template: "string?",
            secret: "string",
            event: "string?",
          },
        },
      },
      templates: {
        listProviders: {
          description: "List supported template providers",
          params: {},
        },
        get: {
          description: "Get static metadata for a template provider",
          params: {
            provider: PROVIDER_PARAM_DESCRIPTION,
          },
        },
      },
      usage: {
        description: "Get current request usage and remaining quota",
        params: {},
      },
      flow: {
        description: "Create a fluent webhook flow builder for common capture/verify/replay flows",
        params: {},
      },
      sendTo: {
        description: "Send a webhook directly to any URL with optional provider signing",
        params: {
          url: "string",
          provider: `${PROVIDER_PARAM_DESCRIPTION}?`,
          secret: "string?",
          body: "unknown?",
          headers: "Record<string, string>?",
        },
      },
      buildRequest: {
        description:
          "Build a request without sending it — returns computed method, URL, headers, and body including provider signatures",
        params: {
          url: "string",
          provider: `${PROVIDER_PARAM_DESCRIPTION}?`,
          secret: "string?",
          body: "unknown?",
          headers: "Record<string, string>?",
        },
      },
      requests: {
        list: {
          description: "List captured requests",
          params: {
            endpointSlug: "string",
            limit: "number?",
            since: "number?",
            kind: '"http"|"email"?',
            bodies: "boolean?",
          },
        },
        listPaginated: {
          description: "List captured requests with cursor-based pagination",
          params: {
            endpointSlug: "string",
            limit: "number?",
            cursor: "string?",
            kind: '"http"|"email"?',
            bodies: "boolean?",
          },
        },
        get: {
          description: "Get request by ID",
          params: { requestId: "string" },
        },
        waitForAll: {
          description: "Wait until multiple matching requests arrive",
          params: {
            endpointSlug: "string",
            count: "number",
            timeout: "number|string?",
            pollInterval: "number|string?",
            match: "function?",
            since: "number? (default: five minutes ago)",
          },
        },
        waitFor: {
          description: "Wait until a matching request arrives",
          params: {
            endpointSlug: "string",
            timeout: "number|string?",
            match: "function?",
            since: "number? (default: five minutes ago)",
          },
        },
        subscribe: {
          description: "Stream requests via SSE",
          params: {
            slug: "string",
            signal: "AbortSignal?",
            timeout: "number|string?",
            reconnect: "boolean?",
            maxReconnectAttempts: "number?",
            reconnectBackoffMs: "number|string?",
            idleTimeout: "number|string?",
            onReconnect: "function?",
          },
        },
        replay: {
          description: "Replay a captured request to a URL",
          params: { requestId: "string", targetUrl: "string" },
        },
        redeliver: {
          description: "Send a captured request through its endpoint's destinations again",
          params: { requestId: "string" },
        },
        raw: {
          description: "A captured email's exact message, as bytes",
          params: { requestId: "string" },
        },
        attachment: {
          description: "Download one attachment of a stored email",
          params: { requestId: "string", index: "number" },
        },
        export: {
          description: "Export captured requests as HAR or cURL commands",
          params: {
            endpointSlug: "string",
            format: '"har"|"curl"',
            limit: "number?",
            since: "number?",
          },
        },
        search: {
          description:
            "Search retained requests (substring match on path, headers, body and decoded email fields), following the cursor until limit matches, the end, or 25 s",
          params: {
            slug: "string?",
            method: "string?",
            kind: '"http"|"email"?',
            q: "string?",
            from: "number|string?",
            to: "number|string?",
            limit: "number?",
            offset: "number?",
            order: '"asc"|"desc"?',
          },
        },
        searchPage: {
          description:
            "One page of a search (about 2 s of reading): { requests, complete, searchedUntil, cursor }; pass cursor to read on",
          params: {
            slug: "string?",
            method: "string?",
            kind: '"http"|"email"?',
            q: "string?",
            from: "number|string?",
            to: "number|string?",
            limit: "number?",
            offset: "number?",
            order: '"asc"|"desc"?',
            cursor: "string?",
          },
        },
        count: {
          description:
            "Count retained requests matching search filters, following the cursor until exact or 25 s",
          params: {
            slug: "string?",
            method: "string?",
            kind: '"http"|"email"?',
            q: "string?",
            from: "number|string?",
            to: "number|string?",
          },
        },
        countPage: {
          description:
            "One page of a count: { count, exact, searchedUntil, cursor }; pass cursor to count on (the counts add up)",
          params: {
            slug: "string?",
            method: "string?",
            kind: '"http"|"email"?',
            q: "string?",
            from: "number|string?",
            to: "number|string?",
            cursor: "string?",
          },
        },
        clear: {
          description: "Delete captured requests for an endpoint",
          params: {
            endpointSlug: "string",
            before: "number|string?",
          },
        },
      },
      emails: {
        address: {
          description: "The address an endpoint receives email at: {slug}[+{tag}]@mailhooks.cc",
          params: { endpoint: "string|Endpoint", tag: "string?" },
        },
        list: {
          description: "List captured emails, newest first, filtered by tag/subject/from/to",
          params: {
            endpointSlug: "string",
            tag: "string|null?",
            subject: "string|RegExp?",
            from: "string|RegExp?",
            to: "string|RegExp?",
            limit: "number?",
            since: "number?",
          },
        },
        get: {
          description: "Get a captured email by request ID",
          params: { requestId: "string" },
        },
        latest: {
          description: "The newest email matching the criteria, or null",
          params: {
            endpointSlug: "string",
            tag: "string|null?",
            subject: "string|RegExp?",
            from: "string|RegExp?",
            to: "string|RegExp?",
          },
        },
        waitFor: {
          description: "Wait until a matching email arrives (default timeout 60s)",
          params: {
            endpointSlug: "string",
            tag: "string|null?",
            subject: "string|RegExp?",
            from: "string|RegExp?",
            to: "string|RegExp?",
            timeout: "number|string? (default: 60s)",
            pollInterval: "number|string? (default: 1s)",
            since: "number? (default: five minutes ago)",
            match: "function?",
          },
        },
        waitForAll: {
          description: "Wait until count matching emails arrive, oldest first",
          params: {
            endpointSlug: "string",
            count: "number",
            tag: "string|null?",
            subject: "string|RegExp?",
            from: "string|RegExp?",
            to: "string|RegExp?",
            timeout: "number|string? (default: 60s)",
            pollInterval: "number|string? (default: 1s)",
            since: "number? (default: five minutes ago)",
            match: "function?",
          },
        },
        sendTest: {
          description: "Deliver a sample email with a code and a link (counts as one request)",
          params: {
            endpointSlug: "string",
            tag: "string?",
            template: "string? (a ready-made layout's id: send its sample email)",
          },
        },
        toJson: {
          description: "The email.received JSON forwarding would post for an email",
          params: {
            email: "EmailRequest",
            endpoint: "{ slug, name? }?",
            includeExtracts: "boolean? (default: true)",
          },
        },
        toInbound: {
          description:
            "The email in an inbound provider's shape (postmark, sendgrid, mailgun, cloudmailin), built locally",
          params: {
            email: "EmailRequest",
            format: '"postmark"|"sendgrid"|"mailgun"|"cloudmailin"',
            mailgunSigningKey: "string? (signs a Mailgun form)",
          },
        },
        render: {
          description:
            "The email in an inbound provider's shape (or the email.received JSON), rendered by webhooks.cc: { method, headers, body }",
          params: {
            requestId: "string",
            format: '"json"|"postmark"|"sendgrid"|"mailgun"|"cloudmailin"',
            mailgunSigningKey: "string?",
          },
        },
      },
      forwarding: {
        configure: {
          description:
            "Change forwarding settings: URL, on/off, kinds, format, your headers, path, retries, order, sent time field (owner only)",
          params: {
            endpointSlug: "string",
            url: "string|null?",
            enabled: "boolean?",
            http: "boolean?",
            email: "boolean?",
            format: '"auto"|"as_received"|"json"|"chat"?',
            headers: "{ name, value: string|null }[]?",
            appendPath: "boolean?",
            retrySeconds: "0|3600|86400?",
            keepOrder: "boolean?",
            sentField: "string|null?",
          },
        },
        secret: {
          description: "Read the endpoint's whsec_ signing secret",
          params: { endpointSlug: "string" },
        },
        rotateSecret: {
          description: "Replace the signing secret",
          params: { endpointSlug: "string" },
        },
        test: {
          description:
            "Send the newest request of a kind (or a sample) to the URL once and report the answer",
          params: { endpointSlug: "string", kind: '"http"|"email"?' },
        },
        deliveries: {
          description: "The endpoint's delivery log, newest first",
          params: {
            endpointSlug: "string",
            limit: "number? (1-100)",
            status: '"all"|"pending"|"failed"?',
            before: "string? (a row's cursor)",
          },
        },
        summary: {
          description: "Delivered and failed in the last 24 h, waiting now, and totals",
          params: { endpointSlug: "string" },
        },
        requestDeliveries: {
          description: "Every delivery of one request or email, with each try",
          params: { requestId: "string" },
        },
        redeliver: {
          description: "Send a request or email again with the current settings",
          params: {
            requestId: "string",
            destinationId: "string? (only this destination, whatever its filter says)",
          },
        },
        redeliverFailed: {
          description: "Send every request whose latest delivery failed again, oldest first",
          params: { endpointSlug: "string", destinationId: "string? (only this destination)" },
        },
      },
      alerts: {
        get: {
          description: "An endpoint's alert settings and its recent alerts",
          params: { slug: "string" },
        },
        update: {
          description:
            "Change alert settings: field misses in a row or by share, hours of silence, failed deliveries, who is told",
          params: {
            slug: "string",
            enabled: "boolean?",
            fieldFailures: "number|null?",
            fieldFailureShare: "number|null?",
            requiredFields: "string[]|null?",
            silenceHours: "number|null?",
            destinationFailures: "boolean?",
            notifyEmail: "boolean?",
            notifyDestinationIds: "string[]?",
          },
        },
      },
      destinations: {
        list: {
          description:
            "List where an endpoint's captures go (up to 10 destinations), in order; summary adds the last 24 hours",
          params: { endpointSlug: "string", summary: "boolean?" },
        },
        get: {
          description: "Get one destination",
          params: { endpointSlug: "string", destinationId: "string" },
        },
        create: {
          description:
            "Add a destination: url, name, http/email (kinds), filter ({ logic, conditions } like response rules plus kind, email, spam_score, email_auth, signature), format (auto, as_received, json, template, chat, postmark, sendgrid, mailgun, cloudmailin, sheets, file_drop), bodyTemplate (JSON with {{ placeholders }}), messageTemplate (chat text), headers, retrySeconds, keepOrder, throttleSeconds, delaySeconds, config (sheets, file_drop), dropSecret (file_drop)",
          params: {
            endpointSlug: "string",
            input: "DestinationInput (url required, except for sheets' and file drops' config)",
          },
        },
        update: {
          description: "Change a destination; only the fields you pass change",
          params: { endpointSlug: "string", destinationId: "string", input: "DestinationInput" },
        },
        delete: {
          description: "Remove a destination; what is still waiting for it is marked failed",
          params: { endpointSlug: "string", destinationId: "string" },
        },
        reorder: {
          description: "Put the destinations in this order",
          params: { endpointSlug: "string", destinationIds: "string[]" },
        },
        secret: {
          description: "The destination's signing secret (whsec_...)",
          params: { endpointSlug: "string", destinationId: "string" },
        },
        rotateSecret: {
          description: "Replace the destination's signing secret",
          params: { endpointSlug: "string", destinationId: "string" },
        },
        test: {
          description:
            "Send one delivery to the destination now (the newest request it would get, or a sample); the filter is reported, not applied",
          params: {
            endpointSlug: "string",
            destinationId: "string",
            kind: '"http"|"email"?',
            requestId: "string?",
          },
        },
        preview: {
          description:
            "Dry run: whether the filter lets a captured request through and the exact request a destination would send. Nothing is sent.",
          params: {
            endpointSlug: "string",
            destinationId: "string? (a saved destination)",
            destination: "DestinationInput? (unsaved fields)",
            requestId: "string?",
          },
        },
      },
      teams: {
        list: {
          description:
            "List teams you own or belong to, with seats, pooled requestsUsed/requestLimit, and periodEnd",
          params: {},
        },
        members: {
          description: "List a team's members and pending invites",
          params: { teamId: "string" },
        },
        create: {
          description:
            "Create a team you own (it needs a subscription before endpoints can be shared)",
          params: { name: "string" },
        },
        rename: {
          description: "Rename a team you own",
          params: { teamId: "string", name: "string" },
        },
        delete: {
          description:
            "Delete a team you own: ends its subscription. With an API key the owner approves first (PendingApproval)",
          params: { teamId: "string" },
        },
        removeMember: {
          description: "Remove a member from a team you own (their endpoints stop being shared)",
          params: { teamId: "string", userId: "string" },
        },
        leave: {
          description: "Leave a team you belong to (owners delete the team instead)",
          params: { teamId: "string" },
        },
        withdrawInvite: {
          description: "Withdraw an invite to a team you own before it is answered",
          params: { teamId: "string", inviteId: "string" },
        },
        share: {
          description:
            "Share an endpoint you own with a subscribed team (its requests then bill the team pool)",
          params: { teamId: "string", slug: "string" },
        },
        unshare: {
          description: "Stop sharing an endpoint you own with a team",
          params: { teamId: "string", slug: "string" },
        },
        invite: {
          description:
            "Invite an email address to a team you own (sends an email; acceptance claims a paid seat). With an API key the owner approves first (PendingApproval)",
          params: { teamId: "string", email: "string" },
        },
        "invites.list": {
          description: "List invites waiting for you",
          params: {},
        },
        "invites.accept": {
          description: "Accept a team invite",
          params: { inviteId: "string" },
        },
        "invites.decline": {
          description: "Decline a team invite",
          params: { inviteId: "string" },
        },
      },
      billing: {
        get: {
          description:
            "What the account pays for: plan, subscription (status, interval, renewsAt, pendingChange), add-ons, and every team's",
          params: {},
        },
        capacity: {
          description: "The add-ons of the account or a team for one resource",
          params: { resource: '"requests" | "pages" | "domains"?', teamId: "string?" },
        },
        quoteTeamPlan: {
          description: "What changing a team's plan would cost (owner only)",
          params: {
            teamId: "string",
            plan: '"team" | "team_business"',
            interval: '"month" | "year"?',
          },
        },
        quoteTeamSeats: {
          description: "What changing a team's seat count would cost (owner only)",
          params: { teamId: "string", seats: "number" },
        },
        changePlan: {
          description:
            "Change the plan or interval (pro/business, or team/team_business with teamId). With an API key the owner approves the quote first (PendingApproval; the result's executed is false when the quote changed)",
          params: {
            plan: '"pro" | "business" | "team" | "team_business"',
            interval: '"month" | "year"?',
            teamId: "string?",
          },
        },
        keepPlan: {
          description:
            "Drop a plan change waiting for the renewal (PendingApproval with an API key)",
          params: { teamId: "string?" },
        },
        setSeats: {
          description:
            "Change a team's seat count: more now (charged pro rata), fewer at the renewal (PendingApproval with an API key, unless the agent budget pays for it)",
          params: { teamId: "string", seats: "number" },
        },
        setMonthlyBlocks: {
          description:
            "Set the add-on blocks renewed every period; 0 ends them; more are paid at a checkout (PendingApproval with an API key)",
          params: {
            blocks: "number",
            resource: '"requests" | "pages" | "domains"?',
            teamId: "string?",
          },
        },
        buyBlocks: {
          description: "Buy one-time blocks, paid at a checkout (PendingApproval with an API key)",
          params: { blocks: "number", resource: '"requests" | "pages"?', teamId: "string?" },
        },
        setOverage: {
          description:
            "Turn overage on (maxBlocks a period) or off (PendingApproval with an API key)",
          params: {
            enabled: "boolean",
            maxBlocks: "number?",
            resource: '"requests" | "pages"?',
            teamId: "string?",
          },
        },
        cancel: {
          description:
            "Cancel the subscription at the period end (PendingApproval with an API key)",
          params: { teamId: "string?" },
        },
        resubscribe: {
          description: "Undo a cancellation (PendingApproval with an API key)",
          params: { teamId: "string?" },
        },
        createCheckout: {
          description:
            "A checkout link for a plan, a team subscription (owner only) or extra capacity; hand its url to the person, who opens it signed in as the account's owner and pays with their own card. No approval: nothing is charged until they pay",
          params: {
            kind: '"plan" | "team_plan" | "blocks" | "monthly_blocks" | "overage"',
            plan: '"pro" | "business" | "team" | "team_business"?',
            interval: '"month" | "year"?',
            seats: "number? (team_plan)",
            blocks: "number? (blocks, monthly_blocks: in all)",
            resource: '"requests" | "pages" | "domains"?',
            teamId: "string?",
          },
        },
        getCheckout: {
          description:
            "Where a checkout link stands: open, paid, expired or superseded, what it buys and, once paid, what was bought",
          params: { id: "string" },
        },
        waitForCheckout: {
          description:
            "Wait until the person pays; resolves with the paid link, throws CheckoutExpiredError when it expires first and CheckoutSupersededError when its purchase was undone as a duplicate (polls at least a second apart)",
          params: { id: "string", timeout: "number?", pollInterval: "number?" },
        },
        cancelCheckout: {
          description:
            "Cancel a checkout link the person has not opened yet, so it can no longer be paid (it then reads expired); one already opened expires on its own",
          params: { id: "string" },
        },
        getBudget: {
          description:
            "Read the agent spend budget (cents before tax per 30 days that keys may charge at once without an approval), what is left and the spends",
          params: { teamId: "string?" },
        },
        setBudget: {
          description:
            "Set the agent budget (0 to 50000 cents; 0 is off). A key lowers it at once; raising it is a PendingApproval. Each change counts at the charge now plus the rise of the next renewal (on an annual plan whose renewal is more than 31 days away, the larger of the two)",
          params: { teamId: "string?", budgetCents: "number" },
        },
      },
      apiKeys: {
        list: { description: "List the account's API keys", params: {} },
        create: {
          description:
            "Ask for a new API key; returns a pending approval (show the person its url, the page shows its code), and approval.wait() resolves with the key, shown once",
          params: { name: "string", expiresInDays: "number? (1 to 365, default 90)" },
        },
        revoke: { description: "Revoke an API key by id", params: { id: "string" } },
      },
      approvals: {
        get: {
          description:
            "An approval's status; once approved, the first call carries its result, once",
          params: { id: "string" },
        },
        wait: {
          description:
            "Wait until the person answers and collect the result; throws ApprovalDeniedError or ApprovalExpiredError (polls at least a second apart)",
          params: { id: "string", timeout: "number?", pollInterval: "number?" },
        },
      },
      shares: {
        list: {
          description:
            "List your public previews (whk share) and live tunnels, this month's shared data and your plan's sharing limits",
          params: { state: '"live" | "ended"?' },
        },
        stop: {
          description:
            "Stop a preview or live tunnel by id (yours, or a teammate's under a team name)",
          params: { id: "string" },
        },
        requests: {
          description: "The last visitor requests to a preview, from the tunnel edge's memory",
          params: { id: "string" },
        },
        start: {
          description:
            "Share a local port at a public link by running the whk CLI (Node.js only, whk installed); resolves with the link",
          params: {
            port: "number",
            name: "string? (a reserved name, Pro and Business)",
            password: "string? (8 to 200 characters, Pro and Business)",
            whkPath: "string?",
          },
        },
      },
      names: {
        list: { description: "List your reserved preview names and your team's", params: {} },
        reserve: {
          description: "Reserve a preview name (Pro and Business): <name>.sharehooks.cc",
          params: { name: "string", team: "string? (team id or unique name)" },
        },
        release: { description: "Release a reserved name", params: { name: "string" } },
        setPassword: {
          description: "Put a password on every preview under a name",
          params: { name: "string", password: "string" },
        },
        clearPassword: {
          description: "Remove a name's password",
          params: { name: "string" },
        },
      },
    };
  }

  endpoints = {
    create: async (options: CreateEndpointOptions = {}): Promise<Endpoint> => {
      if (options.mockResponse) {
        validateMockResponse(options.mockResponse, "mock response");
      }
      if (options.responseRules) {
        validateResponseRules(options.responseRules);
      }

      const body: Record<string, unknown> = {};
      if (options.name !== undefined) {
        body.name = options.name;
      }
      if (options.mockResponse !== undefined) {
        body.mockResponse = options.mockResponse;
      }
      if (options.notificationUrl !== undefined) {
        body.notificationUrl = options.notificationUrl;
      }
      if (options.responseRules !== undefined) {
        body.responseRules = options.responseRules;
      }

      if (options.site !== undefined) {
        body.site = options.site;
      }
      const isEphemeral = options.ephemeral === true || options.expiresIn !== undefined;
      if (isEphemeral) {
        body.isEphemeral = true;
      }
      if (options.expiresIn !== undefined) {
        const durationMs = parseDuration(options.expiresIn);
        if (durationMs <= 0) {
          throw new Error("expiresIn must be greater than 0");
        }
        body.expiresAt = Date.now() + durationMs;
      }

      return this.request<Endpoint>("POST", "/endpoints", body);
    },

    list: async (options: ListEndpointsOptions = {}): Promise<Endpoint[]> => {
      // The team filter resolves the selector against the caller's teams so an
      // unknown or ambiguous name is an error, not an empty or merged list.
      const [response, team] = await Promise.all([
        this.request<{ owned: Endpoint[]; shared: Endpoint[] }>("GET", "/endpoints"),
        options.team === undefined
          ? Promise.resolve(undefined)
          : this.teams.list().then((teams) => resolveTeam(teams, options.team!)),
      ]);
      const all = [...(response.owned ?? []), ...(response.shared ?? [])];
      return team === undefined ? all : filterEndpointsByTeamId(all, team.id);
    },

    get: async (slug: string): Promise<Endpoint> => {
      validatePathSegment(slug, "slug");
      return this.request<Endpoint>("GET", `/endpoints/${slug}`);
    },

    update: async (slug: string, options: UpdateEndpointOptions): Promise<Endpoint> => {
      validatePathSegment(slug, "slug");
      if (options.mockResponse != null) {
        validateMockResponse(options.mockResponse, "mock response");
      }
      if (options.responseRules != null) {
        validateResponseRules(options.responseRules);
      }
      validateEmailFields(options.emailFields);
      validateLayouts(options.layouts);
      validateAgentRepo(options.agentRepo);
      return this.request<Endpoint>("PATCH", `/endpoints/${slug}`, options);
    },

    delete: async (slug: string): Promise<void> => {
      validatePathSegment(slug, "slug");
      await this.request("DELETE", `/endpoints/${slug}`);
    },

    /**
     * Marks the endpoint as one of your favourites. A favourite is your own,
     * never the endpoint's, so team members can mark shared endpoints too.
     * Idempotent. Needs an account: sandbox tokens are refused.
     */
    favorite: async (slug: string): Promise<{ favorite: boolean }> => {
      validatePathSegment(slug, "slug");
      return this.request<{ favorite: boolean }>("PUT", `/endpoints/${slug}/favorite`);
    },

    /** Unmarks a favourite endpoint. Idempotent. */
    unfavorite: async (slug: string): Promise<{ favorite: boolean }> => {
      validatePathSegment(slug, "slug");
      return this.request<{ favorite: boolean }>("DELETE", `/endpoints/${slug}/favorite`);
    },

    /**
     * Sends the endpoint's requests received in a time range through its
     * destinations again (at most 500, oldest first), after a pattern was
     * fixed or a destination came back. Owner only. `appliedUntil` is the
     * end the range had (ms): `until`, or without one the server's time.
     * `nextSince` is there only when requests in the range are left: pass
     * it as the next call's `since`, with `appliedUntil` as `until`, to go
     * on with them. When more than 500 share one millisecond, the extra ones
     * in it are skipped by that continuation.
     */
    redeliver: async (
      slug: string,
      range: { since?: number; until?: number; kind?: "http" | "email" } = {}
    ): Promise<{
      requests: number;
      queued: number;
      limit: number;
      appliedUntil: number;
      nextSince?: number;
    }> => {
      validatePathSegment(slug, "slug");
      return this.request("POST", `/endpoints/${slug}/replay`, range);
    },

    /**
     * What layouts find in a captured email (the endpoint's newest unless
     * `requestId` is given), with the saved layouts unless `layouts` are
     * given. Nothing is saved, nothing is sent and no pages are used. Owner only.
     */
    previewLayouts: async (
      slug: string,
      options: PreviewLayoutsOptions = {}
    ): Promise<LayoutsPreview> => {
      validatePathSegment(slug, "slug");
      validateLayouts(options.layouts);
      return this.request<LayoutsPreview>("POST", `/endpoints/${slug}/layouts/preview`, options);
    },

    /**
     * What named email fields find in a captured email (the endpoint's newest
     * unless `requestId` is given), with the saved fields unless `emailFields`
     * are given. Nothing is saved. Owner only.
     */
    previewEmailFields: async (
      slug: string,
      options: PreviewEmailFieldsOptions = {}
    ): Promise<EmailFieldsPreview> => {
      validatePathSegment(slug, "slug");
      return this.request<EmailFieldsPreview>(
        "POST",
        `/endpoints/${slug}/email-fields/preview`,
        options
      );
    },

    /** The ready-made email layouts there are to add, with the fields each reads. */
    layoutTemplates: async (slug: string): Promise<LayoutTemplateInfo[]> => {
      validatePathSegment(slug, "slug");
      const answer = await this.request<{ templates: LayoutTemplateInfo[] }>(
        "GET",
        `/endpoints/${slug}/layouts/template`
      );
      return answer.templates;
    },

    /**
     * Add a ready-made layout (an id from `layoutTemplates()`) to the end of
     * the endpoint's layouts. Owner only.
     */
    addLayoutTemplate: async (slug: string, template: string): Promise<{ layoutId: string }> => {
      validatePathSegment(slug, "slug");
      if (!template || typeof template !== "string") {
        throw new Error("addLayoutTemplate requires a template id");
      }
      return this.request<{ layoutId: string }>("POST", `/endpoints/${slug}/layouts/template`, {
        template,
      });
    },

    /**
     * What a sender would get back for a captured request, without sending
     * anything: which rule matches and the response with its placeholders
     * filled in. Uses the newest HTTP request unless `requestId` is given,
     * and the saved rules unless `mockResponse` or `responseRules` are.
     */
    previewResponse: async (
      slug: string,
      options: PreviewResponseOptions = {}
    ): Promise<ResponsePreview> => {
      validatePathSegment(slug, "slug");
      if (options.mockResponse != null) {
        validateMockResponse(options.mockResponse, "mock response");
      }
      if (options.responseRules != null) {
        validateResponseRules(options.responseRules);
      }
      return this.request<ResponsePreview>("POST", `/endpoints/${slug}/responses/preview`, options);
    },

    send: async (slug: string, options: SendOptions = {}): Promise<Response> => {
      validatePathSegment(slug, "slug");
      const rawMethod = (options.method ?? "POST").toUpperCase();
      if (!ALLOWED_METHODS.has(rawMethod)) {
        throw new Error(
          `Invalid HTTP method: "${options.method}". Must be one of: ${[...ALLOWED_METHODS].join(", ")}`
        );
      }
      const { headers = {}, body } = options;
      const method = rawMethod;
      const url = `${this.webhookUrl}/w/${slug}`;

      const fetchHeaders: Record<string, string> = { ...headers };
      const hasContentType = Object.keys(fetchHeaders).some(
        (k) => k.toLowerCase() === "content-type"
      );
      if (body !== undefined && !hasContentType) {
        fetchHeaders["Content-Type"] = "application/json";
      }

      return this.fetchImpl(url, {
        method,
        headers: fetchHeaders,
        body:
          body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
        signal: AbortSignal.timeout(this.timeout),
      });
    },

    sendTemplate: async (slug: string, options: SendTemplateOptions): Promise<Response> => {
      validatePathSegment(slug, "slug");
      assertTemplateProvider(options.provider);
      if (
        TEMPLATE_METADATA[options.provider]?.secretRequired !== false &&
        (!options.secret || typeof options.secret !== "string")
      ) {
        throw new Error(
          `sendTemplate requires a non-empty secret for provider "${options.provider}"`
        );
      }

      const endpointUrl = `${this.webhookUrl}/w/${slug}`;
      const sendOptions = await buildTemplateSendOptions(endpointUrl, options);
      return this.endpoints.send(slug, sendOptions);
    },
  };

  templates = {
    listProviders: (): TemplateProvider[] => {
      return [...TEMPLATE_PROVIDERS];
    },

    get: (provider: TemplateProvider): TemplateProviderInfo => {
      assertTemplateProvider(provider);
      return TEMPLATE_METADATA[provider];
    },
  };

  usage = async (): Promise<UsageInfo> => {
    return this.request<UsageInfo>("GET", "/usage");
  };

  /**
   * Teams: pooled seats and quota, membership, and endpoint sharing. A key
   * has exactly the team access of the user it belongs to; an unclaimed
   * agent key has none until a human claims it.
   */
  teams = {
    /** List the teams you own or belong to, with seats and pooled usage. */
    list: async (): Promise<Team[]> => {
      return this.request<Team[]>("GET", "/teams");
    },

    /** List a team's members and its unanswered invites. Any member may call this. */
    members: async (teamId: string): Promise<TeamMembers> => {
      validatePathSegment(teamId, "teamId");
      return this.request<TeamMembers>("GET", `/teams/${teamId}/members`);
    },

    /** Create a team you own. It needs a subscription before endpoints can be shared with it. */
    create: async (name: string): Promise<Team> => {
      if (!name || typeof name !== "string" || !name.trim()) {
        throw new Error("create requires a team name");
      }
      return this.request<Team>("POST", "/teams", { name });
    },

    /** Rename a team you own. */
    rename: async (teamId: string, name: string): Promise<void> => {
      validatePathSegment(teamId, "teamId");
      if (!name || typeof name !== "string" || !name.trim()) {
        throw new Error("rename requires a team name");
      }
      await this.request("PATCH", `/teams/${teamId}`, { name });
    },

    /**
     * Delete a team you own. Its subscription ends at once and every member
     * loses its endpoints, so with an API key the owner approves it first:
     * show them `url`, then `wait()`.
     */
    delete: async (teamId: string): Promise<PendingApproval<DeletedTeam>> => {
      validatePathSegment(teamId, "teamId");
      const answer = await this.request<{ approval?: Approval } | undefined>(
        "DELETE",
        `/teams/${teamId}`,
        undefined,
        { repeatable: false }
      );
      return this.pendingOr(answer, "teams.delete", "Deleted the team.", () => ({
        deleted: "",
        teamId,
      }));
    },

    /** Remove a member from a team you own. Endpoints they shared with it stop being shared. */
    removeMember: async (teamId: string, userId: string): Promise<void> => {
      validatePathSegment(teamId, "teamId");
      validatePathSegment(userId, "userId");
      await this.request("DELETE", `/teams/${teamId}/members/${userId}`);
    },

    /** Leave a team you belong to. An owner deletes the team instead. */
    leave: async (teamId: string): Promise<void> => {
      validatePathSegment(teamId, "teamId");
      await this.request("POST", `/teams/${teamId}/leave`);
    },

    /** Withdraw an invite to a team you own before it is answered. */
    withdrawInvite: async (teamId: string, inviteId: string): Promise<void> => {
      validatePathSegment(teamId, "teamId");
      validatePathSegment(inviteId, "inviteId");
      await this.request("DELETE", `/teams/${teamId}/invites/${inviteId}`);
    },

    /**
     * Share an endpoint you own with a team. The team needs an active
     * subscription; requests on the endpoint then bill the team's pool.
     */
    share: async (teamId: string, slug: string): Promise<void> => {
      validatePathSegment(teamId, "teamId");
      const endpoint = await this.endpoints.get(slug);
      await this.request("POST", `/teams/${teamId}/endpoints`, { endpointId: endpoint.id });
    },

    /** Stop sharing an endpoint you own with a team. Works on suspended teams too. */
    unshare: async (teamId: string, slug: string): Promise<void> => {
      validatePathSegment(teamId, "teamId");
      const endpoint = await this.endpoints.get(slug);
      await this.request("DELETE", `/teams/${teamId}/endpoints/${endpoint.id}`);
    },

    /**
     * Invite an email address to a team you own. The invite is emailed, and
     * accepting it claims one of the team's paid seats. With an API key the
     * owner approves each invite first: show them `url`, then `wait()`; a
     * signed-in session invites at once.
     */
    invite: async (teamId: string, email: string): Promise<PendingApproval<TeamInvite>> => {
      validatePathSegment(teamId, "teamId");
      if (!email || typeof email !== "string" || !email.includes("@")) {
        throw new Error("invite requires a valid email address");
      }
      const answer = await this.request<(TeamInvite & { approval?: Approval }) | undefined>(
        "POST",
        `/teams/${teamId}/invite`,
        { email },
        { repeatable: false }
      );
      return this.pendingOr(answer, "teams.invite", "Sent the invite.", () => answer as TeamInvite);
    },

    invites: {
      /** Invites waiting for you to accept or decline. */
      list: async (): Promise<TeamInvite[]> => {
        return this.request<TeamInvite[]>("GET", "/invites");
      },

      /** Accept an invite. Fails when the team is full or suspended. */
      accept: async (inviteId: string): Promise<void> => {
        validatePathSegment(inviteId, "inviteId");
        await this.request("POST", `/invites/${inviteId}/accept`);
      },

      /** Decline an invite. */
      decline: async (inviteId: string): Promise<void> => {
        validatePathSegment(inviteId, "inviteId");
        await this.request("POST", `/invites/${inviteId}/decline`);
      },
    },
  };

  /**
   * The account's API keys. Listing and revoking work with any key of the
   * account. Creating one with an API key asks the account's owner first: it
   * returns a pending approval whose `url` the person opens (the page shows
   * `code` to compare); `wait()` resolves with the new key once they approve.
   */
  apiKeys = {
    /** The account's API keys, newest first (agent tokens are not listed). */
    list: async (): Promise<ApiKey[]> => {
      // The API answers in snake_case; the camelCase fields match every
      // other result, and the snake_case ones stay for older code.
      const keys = await this.request<
        Pick<ApiKey, "id" | "name" | "key_prefix" | "created_at" | "expires_at" | "last_used_at">[]
      >("GET", "/api-keys");
      return keys.map((key) => ({
        ...key,
        keyPrefix: key.key_prefix,
        createdAt: key.created_at,
        expiresAt: key.expires_at,
        lastUsedAt: key.last_used_at,
      }));
    },

    /**
     * Ask for a new API key. `expiresInDays` is 1 to 365 (default 90). Show
     * the person the returned `url`, then `await approval.wait()` for the key,
     * which is never shown again.
     */
    create: async (options: {
      name: string;
      expiresInDays?: number;
    }): Promise<PendingApproval<CreatedApiKey>> => {
      const answer = await this.request<{ approval?: Approval } & Partial<CreatedApiKey>>(
        "POST",
        "/api-keys",
        options,
        { repeatable: false }
      );
      if (answer.approval) {
        const approval = answer.approval;
        return {
          ...approval,
          wait: (waitOptions) => this.approvals.wait<CreatedApiKey>(approval.id, waitOptions),
        };
      }
      // A browser session creates the key at once.
      const created = answer as CreatedApiKey;
      return {
        id: "",
        status: "completed",
        action: "api_keys.create",
        summary: `Created the API key "${created.name}".`,
        code: "",
        url: "",
        expiresAt: created.expiresAt,
        wait: async () => created,
      };
    },

    /** Revoke an API key by id (from `list()`). */
    revoke: async (id: string): Promise<void> => {
      validatePathSegment(id, "id");
      await this.request("DELETE", `/api-keys?id=${encodeURIComponent(id)}`);
    },
  };

  /**
   * What the account pays for: the plan, its subscription, the add-ons and
   * every team's, changes to them, and checkout links to hand the person.
   * With an API key a change is the owner's approval, unless the agent
   * budget pays for it (more seats, a higher monthly plan), when it is made
   * at once. A checkout link charges nothing until the person enters their
   * card on Polar's page.
   */
  billing = {
    /** The plan, its subscription and add-ons, and every team's. */
    get: async (): Promise<BillingSummary> => {
      return this.request<BillingSummary>("GET", "/billing");
    },

    /** The add-ons of the account, or of a team it belongs to, for one resource. */
    capacity: async (
      options: { resource?: CapacityResource; teamId?: string } = {}
    ): Promise<CapacityState> => {
      const query = `?resource=${encodeURIComponent(options.resource ?? "requests")}`;
      const teamId = billingTeamId(options);
      if (teamId !== undefined) {
        return this.request<CapacityState>("GET", `/teams/${teamId}/billing/capacity${query}`);
      }
      return this.request<CapacityState>("GET", `/billing/capacity${query}`);
    },

    /** What changing a team's plan would cost (the team's owner only). */
    quoteTeamPlan: async (
      teamId: string,
      plan: "team" | "team_business",
      interval: "month" | "year" = "month"
    ): Promise<TeamPlanQuote> => {
      validatePathSegment(teamId, "teamId");
      return this.request<TeamPlanQuote>(
        "GET",
        `/teams/${teamId}/billing/plan?plan=${encodeURIComponent(plan)}&interval=${encodeURIComponent(interval)}`
      );
    },

    /** What changing a team's seat count would cost (the team's owner only). */
    quoteTeamSeats: async (teamId: string, seats: number): Promise<TeamSeatQuote> => {
      validatePathSegment(teamId, "teamId");
      return this.request<TeamSeatQuote>(
        "GET",
        `/teams/${teamId}/billing/seats?seats=${encodeURIComponent(String(seats))}`
      );
    },

    /**
     * Change the plan or its interval: "pro" or "business" for the account,
     * "team" or "team_business" with `teamId`. With an API key the owner
     * approves the quoted change first (what changes, when, what is charged
     * now): show them `url`, then `wait()`. A browser session changes it at
     * once.
     */
    changePlan: async (
      options: BillingTarget & {
        plan: "pro" | "business" | "team" | "team_business";
        interval?: "month" | "year";
      }
    ): Promise<PendingApproval<BillingChangeResult>> => {
      const team = options.plan === "team" || options.plan === "team_business";
      const teamId = billingTeamId(options);
      if (team !== (teamId !== undefined)) {
        throw new Error(
          team ? "a team plan needs teamId" : "pro and business are the account's own plans"
        );
      }
      return this.billingChange(teamId, teamId !== undefined ? "plan" : "change-plan", {
        plan: options.plan,
        interval: options.interval ?? "month",
      });
    },

    /** Drop a plan change waiting for the renewal. With an API key the owner approves first. */
    keepPlan: async (
      options: BillingTarget = {}
    ): Promise<PendingApproval<BillingChangeResult>> => {
      const teamId = billingTeamId(options);
      return teamId !== undefined
        ? this.billingChange(teamId, "plan", { action: "keep" })
        : this.billingChange(undefined, "change-plan", null);
    },

    /**
     * Change a team's seat count: more now (charged pro rata), fewer from the
     * renewal. With an API key the team's owner approves the quote first.
     */
    setSeats: async (
      teamId: string,
      seats: number
    ): Promise<PendingApproval<BillingChangeResult>> => {
      if (!Number.isInteger(seats) || seats < 1) throw new Error("seats must be a whole number");
      const team = billingTeamId({ teamId });
      if (team === undefined) throw new Error("setSeats needs a teamId");
      return this.billingChange(team, "seats", { seats });
    },

    /**
     * Set the add-on blocks renewed every period (0 ends them at the
     * renewal). More than now are paid at a checkout the owner is sent to on
     * approval. With an API key the owner approves the quote first.
     */
    setMonthlyBlocks: async (
      options: BillingTarget & { blocks: number; resource?: CapacityResource }
    ): Promise<PendingApproval<BillingChangeResult>> => {
      return this.billingChange(billingTeamId(options), "capacity", {
        action: "set_monthly_blocks",
        blocks: options.blocks,
        resource: options.resource ?? "requests",
      });
    },

    /** Buy one-time blocks that never expire, paid at a checkout. With an API key the owner approves first. */
    buyBlocks: async (
      options: BillingTarget & { blocks: number; resource?: "requests" | "pages" }
    ): Promise<PendingApproval<BillingChangeResult>> => {
      return this.billingChange(billingTeamId(options), "capacity", {
        action: "buy_blocks",
        blocks: options.blocks,
        resource: options.resource ?? "requests",
      });
    },

    /**
     * Turn overage on, with a maximum a period in blocks, or off. With an API
     * key the owner approves first.
     */
    setOverage: async (
      options: BillingTarget & {
        enabled: boolean;
        maxBlocks?: number;
        resource?: "requests" | "pages";
      }
    ): Promise<PendingApproval<BillingChangeResult>> => {
      return this.billingChange(billingTeamId(options), "capacity", {
        action: "set_overage",
        enabled: options.enabled,
        ...(options.maxBlocks !== undefined ? { maxBlocks: options.maxBlocks } : {}),
        resource: options.resource ?? "requests",
      });
    },

    /** Cancel the subscription at the end of the period. With an API key the owner approves first. */
    cancel: async (options: BillingTarget = {}): Promise<PendingApproval<BillingChangeResult>> => {
      return this.billingChange(billingTeamId(options), "cancel", {});
    },

    /** Undo a cancellation, so the subscription renews. With an API key the owner approves first. */
    resubscribe: async (
      options: BillingTarget = {}
    ): Promise<PendingApproval<BillingChangeResult>> => {
      return this.billingChange(billingTeamId(options), "resubscribe", {});
    },

    /**
     * A checkout link for something the account can buy: a plan, a team
     * subscription (the team's owner only), or extra capacity. Hand `url` to
     * the person: they open it signed in as the account's owner (the team's
     * owner for a team) and pay on Polar's page with their own card, so no
     * approval is asked for. At most 5 links an hour and 3 open at once per
     * account. Follow it with `waitForCheckout()`.
     */
    createCheckout: async (item: CheckoutItem): Promise<CheckoutLink> => {
      const answer = await this.request<{ checkout: CheckoutLink }>(
        "POST",
        "/billing/checkouts",
        item
      );
      return answer.checkout;
    },

    /**
     * Where a checkout link stands: open, paid, expired or superseded, and
     * what it buys. A paid link carries what was bought (`bought`) and
     * whether that is what it asked for (`matches`).
     */
    getCheckout: async (
      id: string,
      options: { timeout?: number; signal?: AbortSignal } = {}
    ): Promise<CheckoutLink> => {
      validatePathSegment(id, "id");
      const answer = await this.request<{ checkout: CheckoutLink }>(
        "GET",
        `/billing/checkouts/${id}`,
        undefined,
        { timeoutMs: options.timeout, signal: options.signal }
      );
      return answer.checkout;
    },

    /**
     * Wait until the person pays. Resolves with the paid link; throws
     * CheckoutExpiredError when it expires first (for a link the person
     * opened that expired under 20 minutes ago, after polling for
     * `expiredGrace`, a minute by default, since a late payment can still
     * turn it paid; at once otherwise; its `reason` "unsettled" when the
     * person may have paid, "cancelled" when the link was cancelled), CheckoutSupersededError when its purchase was
     * undone as a duplicate, TimeoutError when `timeout` passes first, and
     * the signal's reason when it is aborted (the poll in flight and the
     * wait between polls included). A poll that fails for now (a 5xx, a
     * 429, a request that never got an answer, or a timed-out poll) is
     * tried again until the deadline; without a `timeout`, the tenth such
     * failure in a row is thrown, so a wait cannot retry for good. Any
     * other failure is thrown at once. `matches` null on the paid link is
     * not known yet, never a mismatch.
     */
    waitForCheckout: async (
      id: string,
      options: WaitForCheckoutOptions = {}
    ): Promise<CheckoutLink> => {
      // At least a second apart: the status route allows two a second.
      const interval = Math.max(1_000, options.pollInterval ?? 3_000);
      const deadline = options.timeout === undefined ? Infinity : Date.now() + options.timeout;
      const grace = Math.max(0, options.expiredGrace ?? CHECKOUT_EXPIRED_GRACE_MS);
      // When the link first read expired, while it may still turn paid,
      // and how it last read.
      let expiredAt: number | null = null;
      let lastExpired: CheckoutLink | null = null;
      // Polls that failed for now in a row.
      let failures = 0;
      const expiredError = (checkout: CheckoutLink | null) =>
        new CheckoutExpiredError(
          id,
          undefined,
          checkout?.expiredReason === "unsettled" || checkout?.expiredReason === "cancelled"
            ? checkout.expiredReason
            : null
        );
      const timedOut = () =>
        expiredAt !== null
          ? expiredError(lastExpired)
          : new TimeoutError(options.timeout ?? 0, "Timed out waiting for the checkout to be paid");
      for (;;) {
        options.signal?.throwIfAborted();
        const left = deadline - Date.now();
        if (left <= 0) throw timedOut();
        let checkout: CheckoutLink;
        let pause = interval;
        try {
          checkout = await this.billing.getCheckout(id, {
            timeout: Number.isFinite(left) ? left : undefined,
            signal: options.signal,
          });
        } catch (error) {
          options.signal?.throwIfAborted();
          if (!failsForNow(error)) throw error;
          // Without a deadline, a failure that keeps coming back is no
          // longer for now.
          failures += 1;
          if (!Number.isFinite(deadline) && failures >= CHECKOUT_WAIT_MAX_FAILURES) throw error;
          // Our side, a rate limit or the network: poll again until the
          // deadline, as the server asked when it said how long to wait.
          if (error instanceof RateLimitError && error.retryAfter !== undefined) {
            pause = Math.max(interval, error.retryAfter * 1_000);
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw timedOut();
          await sleepUnlessAborted(Math.min(pause, remaining), options.signal);
          continue;
        }
        // Aborted while the poll ran: never an answer after cancelling.
        options.signal?.throwIfAborted();
        failures = 0;
        if (checkout.status === "paid") return checkout;
        if (checkout.status === "superseded") throw new CheckoutSupersededError(id);
        if (checkout.status === "expired") {
          if (!mayStillBePaid(checkout)) throw expiredError(checkout);
          expiredAt ??= Date.now();
          lastExpired = checkout;
          if (Date.now() - expiredAt >= grace) throw expiredError(checkout);
        } else {
          expiredAt = null;
          lastExpired = null;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw timedOut();
        await sleepUnlessAborted(Math.min(pause, remaining), options.signal);
      }
    },

    /**
     * Cancels a checkout link nobody has opened yet, so it can no longer be
     * paid; resolves with the link, now `expired`. One the person already
     * opened has a Polar checkout that cannot be ended: that is a 409 (it
     * expires on its own), as is a paid link.
     */
    cancelCheckout: async (id: string): Promise<CheckoutLink> => {
      validatePathSegment(id, "id");
      const answer = await this.request<{ checkout: CheckoutLink }>(
        "DELETE",
        `/billing/checkouts/${id}`
      );
      return answer.checkout;
    },

    /**
     * The agent spend budget of the account, or of a team you own: what
     * keys may have charged at once without the owner approving each change
     * (each change counted for 30 days or more), what is left, and the spends.
     */
    getBudget: async (options: BillingTarget = {}): Promise<AgentBudget> => {
      return this.request<AgentBudget>("GET", this.budgetPath(options.teamId));
    },

    /**
     * Set the agent budget, in cents before tax per 30 days (0 to 50000; 0
     * turns it off). With an API key, lowering it applies at once; raising
     * it is an approval the owner gives (show them `url`, then `wait()`).
     * Each change counts at its charge now plus the rise of the next renewal
     * (on a monthly plan always, on an annual one when the renewal is at most
     * 31 days away), so the budget bounds both; on an annual plan whose
     * renewal is further, at the larger of the two, so the budget bounds less
     * than both together, and a seat added more than 60 days before that
     * renewal is not bounded at it. Later renewals keep the new price.
     */
    setBudget: async (
      options: BillingTarget & { budgetCents: number }
    ): Promise<PendingApproval<AgentBudget | { budgetCents: number; previousCents: number }>> => {
      if (
        !Number.isInteger(options.budgetCents) ||
        options.budgetCents < 0 ||
        options.budgetCents > 50_000
      ) {
        throw new Error("budgetCents must be whole cents from 0 to 50000");
      }
      const answer = await this.request<(AgentBudget & { approval?: Approval }) | undefined>(
        "PUT",
        this.budgetPath(options.teamId),
        { budgetCents: options.budgetCents },
        { repeatable: false }
      );
      return this.pendingOr<AgentBudget | { budgetCents: number; previousCents: number }>(
        answer,
        "billing.agent_budget",
        "Set the agent budget.",
        () => answer as AgentBudget
      );
    },
  };

  private budgetPath(teamId: string | undefined): string {
    if (teamId !== undefined) validatePathSegment(teamId, "teamId");
    return teamId ? `/teams/${teamId}/billing/agent-budget` : "/billing/agent-budget";
  }

  /**
   * Sends a billing change to the account's billing route (or the team's);
   * `body` null is a DELETE. An API key gets the owner's approval back.
   */
  private async billingChange(
    teamId: string | undefined,
    route: string,
    body: Record<string, unknown> | null
  ): Promise<PendingApproval<BillingChangeResult>> {
    if (teamId !== undefined) validatePathSegment(teamId, "teamId");
    const path = teamId !== undefined ? `/teams/${teamId}/billing/${route}` : `/billing/${route}`;
    const answer = await this.request<Record<string, unknown> | undefined>(
      body === null ? "DELETE" : "POST",
      path,
      body ?? undefined,
      { repeatable: false }
    );
    return this.pendingOr(
      answer as { approval?: Approval } | undefined,
      "billing.change",
      "Made the billing change.",
      (): BillingChangeResult =>
        // Made on the agent budget: the route's own answer.
        answer?.executed === true
          ? (answer as BillingChangeResult)
          : typeof answer?.url === "string"
            ? { executed: true, applied: "checkout", checkout: "opened", checkoutUrl: answer.url }
            : {
                executed: true,
                applied: answer?.applied === "renewal" ? "renewal" : "now",
              }
    );
  }

  /**
   * An answer that is either an approval (an API key or agent asked) or what
   * a browser session got at once.
   */
  private pendingOr<T>(
    answer: { approval?: Approval } | undefined,
    action: string,
    summary: string,
    immediate: () => T
  ): PendingApproval<T> {
    if (answer?.approval) {
      const approval = answer.approval;
      const budget = (answer as { budget?: AgentBudgetFallback }).budget;
      return {
        ...approval,
        ...(budget ? { budget } : {}),
        wait: (waitOptions) => this.approvals.wait<T>(approval.id, waitOptions),
      };
    }
    const done = immediate();
    return {
      id: "",
      status: "completed",
      action,
      summary,
      code: "",
      url: "",
      expiresAt: new Date().toISOString(),
      wait: async () => done,
    };
  }

  /** The account itself. */
  account = {
    /**
     * Set the account's display name (null clears it). With an API key the
     * account's owner approves it first: show them `url`, then `wait()`.
     */
    rename: async (name: string | null): Promise<PendingApproval<{ name: string | null }>> => {
      const answer = await this.request<{ approval?: Approval; name?: string | null }>(
        "PATCH",
        "/account",
        { name },
        { repeatable: false }
      );
      return this.pendingOr(answer, "account.rename", "Renamed the account.", () => ({
        name: answer?.name ?? null,
      }));
    },
  };

  /**
   * Agents connected to the account. Any key of the account may list them
   * or disconnect one, since that only takes access away (an agent may
   * disconnect itself).
   */
  agents = {
    /** Connected agents, most recently connected first. */
    list: async (): Promise<ConnectedAgent[]> => {
      return this.request<ConnectedAgent[]>("GET", "/agent/registrations");
    },

    /** Disconnect an agent: its tokens stop working at once. Its endpoints stay. */
    disconnect: async (id: string): Promise<void> => {
      validatePathSegment(id, "id");
      await this.request("DELETE", `/agent/registrations/${id}`);
    },
  };

  /**
   * Public links to a frozen copy of a request (`/s/{token}`). Listing and
   * revoking work with any key; making one publishes data to whoever holds
   * the link, so with an API key the account's owner approves it first.
   */
  shareLinks = {
    /** Every live link of the account, newest first. */
    list: async (): Promise<AccountShareLink[]> => {
      return this.request<AccountShareLink[]>("GET", "/request-shares");
    },

    /** The live links to one request. */
    forRequest: async (requestId: string): Promise<ShareLink[]> => {
      validatePathSegment(requestId, "requestId");
      return this.request<ShareLink[]>("GET", `/requests/${requestId}/shares`);
    },

    /**
     * Ask for a link to a request (not an email). `expiresInDays` is 1, 7 or
     * 30 (default 7); `hideSensitive` (default true) also leaves out
     * signature and token headers, while credentials are always left out.
     * Show the person `url`, then `await approval.wait()` for the link.
     */
    create: async (
      requestId: string,
      options: { expiresInDays?: 1 | 7 | 30; hideSensitive?: boolean } = {}
    ): Promise<PendingApproval<CreatedShareLink>> => {
      validatePathSegment(requestId, "requestId");
      const answer = await this.request<{ approval?: Approval } & Partial<ShareLink>>(
        "POST",
        `/requests/${requestId}/shares`,
        {
          expiresInDays: options.expiresInDays ?? 7,
          hideSensitive: options.hideSensitive ?? true,
        },
        { repeatable: false }
      );
      return this.pendingOr(answer, "request_shares.create", "Created a share link.", () => ({
        id: answer.id ?? "",
        url: `${this.baseUrl}/s/${answer.token ?? ""}`,
        expiresAt: new Date(answer.expiresAt ?? Date.now()).toISOString(),
        redactedHeaders: answer.redactedHeaders ?? [],
      }));
    },

    /** Revoke a link: its page answers 404 from then on. */
    revoke: async (id: string): Promise<void> => {
      validatePathSegment(id, "id");
      await this.request("DELETE", `/request-shares/${id}`);
    },
  };

  /**
   * Custom inbound domains (Business, or a Team Business team with
   * `teamId`, owner only). Listing, adding, checking DNS and routing work
   * with any key; removing one gives it up (getting it back means
   * verifying it again), so with an API key the account's owner approves it
   * first.
   */
  domains = {
    /** The account's domains, or a team's. */
    list: async (options: { teamId?: string } = {}): Promise<InboundDomain[]> => {
      const answer = await this.request<{ domains: InboundDomain[] }>(
        "GET",
        `/domains${this.teamQuery(options.teamId)}`
      );
      return answer.domains;
    },

    /** Add a domain; publish the DNS records in `records`, then `verify()`. */
    add: async (domain: string, options: { teamId?: string } = {}): Promise<InboundDomain> => {
      const answer = await this.request<{ domain: InboundDomain }>(
        "POST",
        `/domains${this.teamQuery(options.teamId)}`,
        { domain },
        { repeatable: false }
      );
      return answer.domain;
    },

    /** Look the domain's TXT and MX records up now. */
    verify: async (id: string, options: { teamId?: string } = {}): Promise<DomainVerification> => {
      validatePathSegment(id, "id");
      return this.request<DomainVerification>(
        "POST",
        `/domains/${id}/verify${this.teamQuery(options.teamId)}`
      );
    },

    /**
     * Set where the domain's mail goes: `routes` by local part, everything
     * else to `catchAllEndpointId` (null refuses it). Replaces the routing.
     */
    route: async (
      id: string,
      routing: { catchAllEndpointId: string | null; routes: InboundDomainRoute[] },
      options: { teamId?: string } = {}
    ): Promise<InboundDomain> => {
      validatePathSegment(id, "id");
      const answer = await this.request<{ domain: InboundDomain }>(
        "PATCH",
        `/domains/${id}${this.teamQuery(options.teamId)}`,
        routing
      );
      return answer.domain;
    },

    /**
     * Ask to remove a domain: mail to it is refused from then on. Show the
     * person `url`, then `await approval.wait()`.
     */
    remove: async (
      id: string,
      options: { teamId?: string } = {}
    ): Promise<PendingApproval<RemovedDomain>> => {
      validatePathSegment(id, "id");
      const answer = await this.request<{ approval?: Approval } | undefined>(
        "DELETE",
        `/domains/${id}${this.teamQuery(options.teamId)}`,
        undefined,
        { repeatable: false }
      );
      return this.pendingOr(answer, "domains.remove", "Removed the domain.", () => ({
        removed: "",
        domainId: id,
      }));
    },
  };

  /**
   * Google accounts for Google Sheets destinations. Listing, disconnecting,
   * reading a spreadsheet's tabs and creating a spreadsheet work with any
   * key: the app reaches only spreadsheets it created or that were chosen
   * for it. Connecting an account and choosing an existing spreadsheet are
   * the owner's: with an API key they return a pending approval whose page
   * takes them to Google.
   */
  google = {
    /** The connected Google accounts, and whether Google Sheets is set up here. */
    connections: async (): Promise<GoogleConnections> => {
      return this.request<GoogleConnections>("GET", "/integrations/google/connections");
    },

    /**
     * Ask to connect a Google account. Show the person `url`: approving takes
     * them to Google to choose the account. `wait()` resolves with it.
     */
    connect: async (): Promise<PendingApproval<ConnectedGoogleAccount>> => {
      const answer = await this.request<{ approval?: Approval; url?: string }>(
        "POST",
        "/integrations/google/start",
        {},
        { repeatable: false }
      );
      if (!answer.approval) {
        throw new WebhooksCCError(
          400,
          `A browser session connects by going to Google directly: ${answer.url ?? ""}`
        );
      }
      return this.pendingOr<ConnectedGoogleAccount>(answer, "google.connect", "", () => {
        throw new Error("unreachable");
      });
    },

    /**
     * Ask the person to choose an existing spreadsheet from Drive with a
     * connected account. Show them `url`: the page opens Google's picker.
     * `wait()` resolves with the spreadsheet and its tabs.
     */
    pick: async (connectionId: string): Promise<PendingApproval<PickedSpreadsheet>> => {
      validatePathSegment(connectionId, "connectionId");
      const answer = await this.request<{ approval?: Approval }>(
        "POST",
        "/integrations/google/pick",
        { connectionId },
        { repeatable: false }
      );
      if (!answer.approval) {
        throw new WebhooksCCError(
          400,
          "Choosing from Drive in a browser session uses the picker directly."
        );
      }
      return this.pendingOr<PickedSpreadsheet>(answer, "google.pick", "", () => {
        throw new Error("unreachable");
      });
    },

    /** A spreadsheet's tabs (the account must reach it: created by the app, or chosen). */
    tabs: async (connectionId: string, spreadsheetId: string): Promise<string[]> => {
      const query = `connectionId=${encodeURIComponent(connectionId)}&spreadsheetId=${encodeURIComponent(spreadsheetId)}`;
      const answer = await this.request<{ tabs: string[] }>(
        "GET",
        `/integrations/google/spreadsheets?${query}`
      );
      return answer.tabs;
    },

    /**
     * Create a spreadsheet with a header row in a connected account, or, with
     * `spreadsheetId`, write the header row of one it reaches (only when its
     * first row is empty: anything there is left as it is).
     */
    createSpreadsheet: async (options: {
      connectionId: string;
      title?: string;
      spreadsheetId?: string;
      sheet?: string;
      headers: string[];
    }): Promise<SpreadsheetWrite> => {
      return this.request<SpreadsheetWrite>("POST", "/integrations/google/spreadsheets", options, {
        repeatable: false,
      });
    },

    /** Disconnect a Google account; Sheets destinations using it fail until another is chosen. */
    disconnect: async (connectionId: string): Promise<void> => {
      validatePathSegment(connectionId, "connectionId");
      await this.request("DELETE", `/integrations/google/connections/${connectionId}`);
    },
  };

  /**
   * AI setup for an endpoint's email fields and layouts: chosen emails go to
   * Anthropic's model, which proposes patterns checked against every email.
   * Nothing is saved until the proposals are applied. Sending the emails is
   * the owner's to allow, so with an API key it is a pending approval whose
   * page lists the emails; it runs when they approve.
   */
  ai = {
    /** Whether AI setup is offered, and how many assists are left in 30 days. */
    status: async (slug: string): Promise<AiSetupStatus> => {
      validatePathSegment(slug, "slug");
      return this.request<AiSetupStatus>("GET", `/endpoints/${slug}/layouts/assist`);
    },

    /**
     * Ask for AI setup on 1 to 5 of the endpoint's emails (`requestIds`).
     * Show the person `url`, then `await approval.wait()` for the proposals.
     */
    setup: async (
      slug: string,
      options: { ask: AiSetupAsk; requestIds: string[] }
    ): Promise<PendingApproval<AiSetupResult>> => {
      validatePathSegment(slug, "slug");
      const answer = await this.request<{ approval?: Approval } & Partial<AiSetupResult>>(
        "POST",
        `/endpoints/${slug}/layouts/assist`,
        options,
        { repeatable: false }
      );
      return this.pendingOr<AiSetupResult>(
        answer,
        "ai.assist",
        "AI setup ran.",
        () => answer as AiSetupResult
      );
    },
  };

  private teamQuery(teamId: string | undefined): string {
    if (teamId === undefined) return "";
    validatePathSegment(teamId, "teamId");
    return `?team=${encodeURIComponent(teamId)}`;
  }

  /** Approvals asked for by this key or agent (see `apiKeys.create`). */
  approvals = {
    /** The approval's state; once approved, the first call also carries `result`, once. */
    get: async <T = Record<string, unknown>>(
      id: string,
      options: { timeout?: number } = {}
    ): Promise<{ approval: Approval; result?: T }> => {
      validatePathSegment(id, "id");
      // Never retried: a poll may collect the result, which is handed over
      // once, so a retry after a lost answer would find it gone.
      return this.request<{ approval: Approval; result?: T }>(
        "GET",
        `/approvals/${id}`,
        undefined,
        {
          repeatable: false,
          timeoutMs: options.timeout,
        }
      );
    },

    /**
     * Wait until the person answers and collect what the approval grants.
     * Throws ApprovalDeniedError when they refuse, ApprovalExpiredError when
     * it runs out, TimeoutError when `timeout` passes first.
     */
    wait: async <T = Record<string, unknown>>(
      id: string,
      options: WaitForApprovalOptions = {}
    ): Promise<T> => {
      // At least a second apart: the poll route allows two a second.
      const interval = Math.max(1_000, options.pollInterval ?? 2_000);
      const deadline = options.timeout === undefined ? Infinity : Date.now() + options.timeout;
      const timedOut = () =>
        new TimeoutError(options.timeout ?? 0, "Timed out waiting for the approval");
      for (;;) {
        options.signal?.throwIfAborted();
        // A poll can collect the result, which is handed over once: never
        // start one past the deadline, and give it only the time left, so a
        // late answer is not collected after the caller stopped listening.
        const left = deadline - Date.now();
        if (left <= 0) throw timedOut();
        const { approval, result } = await this.approvals.get<T>(id, {
          timeout: Number.isFinite(left) ? left : undefined,
        });
        if (approval.status === "completed") {
          if (result !== undefined) return result;
          throw new WebhooksCCError(
            409,
            "This approval was already collected; what it granted is only handed over once."
          );
        }
        if (approval.status === "denied") {
          // A refused budget raise says why: the budget changed while it
          // waited, so read it again and ask again if the raise is needed.
          const code = (result as { code?: unknown } | undefined)?.code;
          if (code === "budget_changed") {
            const denied = new ApprovalDeniedError(
              id,
              "The agent budget changed while this raise waited for approval, so it was refused. Read the budget again and ask again if it should still be raised."
            );
            denied.code = code;
            throw denied;
          }
          throw new ApprovalDeniedError(id);
        }
        if (approval.status === "expired") throw new ApprovalExpiredError(id);
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw timedOut();
        await sleep(Math.min(interval, remaining));
      }
    },
  };

  /**
   * Public previews of local ports (`whk share`) and live tunnels (`whk
   * tunnel --live`). Previews are served at `<name>.sharehooks.cc`; Free
   * previews get a random name ending in `-free` and a time limit.
   */
  shares = {
    /** Your previews and live tunnels (live first, then the latest that ended), with this month's data and your limits. */
    list: async (options: { state?: "live" | "ended" } = {}): Promise<TunnelShareList> => {
      const state = options.state;
      if (state !== undefined && state !== "live" && state !== "ended") {
        throw new Error('state must be "live" or "ended"');
      }
      return this.request<TunnelShareList>("GET", state ? `/shares?state=${state}` : "/shares");
    },

    /**
     * Stop a preview or live tunnel. Its CLI is told why and exits.
     * `stopped` is false when it had already ended; `edgeReached` is false
     * when the edge could not be told at once (it ends at the next sync).
     */
    stop: async (id: string): Promise<TunnelStopResult> => {
      validatePathSegment(id, "id");
      const answer = await this.request<Partial<TunnelStopResult> | undefined>(
        "POST",
        `/shares/${id}/stop`,
        {}
      );
      return {
        ok: answer?.ok ?? true,
        stopped: answer?.stopped ?? true,
        edgeReached: answer?.edgeReached ?? true,
      };
    },

    /** The last visitor requests to a preview (no addresses, a number per visitor), newest first. */
    requests: async (id: string): Promise<TunnelVisits> => {
      validatePathSegment(id, "id");
      return this.request<TunnelVisits>("GET", `/shares/${id}/requests`);
    },

    /**
     * Share a local port at a public link with this client's account, by
     * running the whk CLI (Node.js only; see `share()`).
     */
    start: async (
      options: Omit<ShareOptions, "apiKey" | "baseUrl" | "auth" | "agentFile">
    ): Promise<LiveShare> => {
      if (this.apiKey) {
        return runShare({ ...options, apiKey: this.apiKey, baseUrl: this.baseUrl });
      }
      // An agent connection: whk reads the same credential file, so the
      // share belongs to the account this client sees, not this machine's
      // own whk login.
      if (this.agentShare) {
        return runShare({
          ...options,
          auth: "agent",
          agentFile: this.agentShare.file,
          baseUrl: this.baseUrl,
        });
      }
      throw new Error(
        "shares.start() needs a client with an API key or one from WebhooksCC.connected(): whk must share as the same account."
      );
    },
  };

  /** Reserved preview names (Pro and Business): `<name>.sharehooks.cc`. */
  names = {
    /** Your names and your teams' names, with how many your plan allows. */
    list: async (): Promise<TunnelNameList> => {
      return this.request<TunnelNameList>("GET", "/tunnel-names");
    },

    /**
     * Reserve a name; with `team` (a team id, or a name that matches one of
     * your teams) it belongs to that team and every member may share under it.
     */
    reserve: async (name: string, options: { team?: string } = {}): Promise<TunnelName> => {
      validatePathSegment(name, "name");
      const body: { name: string; team?: string } = { name };
      if (options.team) body.team = resolveTeam(await this.teams.list(), options.team).id;
      return (await this.request<{ name: TunnelName }>("POST", "/tunnel-names", body)).name;
    },

    /** Release a name you reserved (or, for a team name, as the team's owner). */
    release: async (name: string): Promise<void> => {
      validatePathSegment(name, "name");
      await this.request("DELETE", `/tunnel-names/${name}`);
    },

    /** Put a password on every preview under this name. */
    setPassword: async (name: string, password: string): Promise<void> => {
      validatePathSegment(name, "name");
      if (typeof password !== "string" || password.length < 8 || password.length > 200) {
        throw new Error("password must be 8 to 200 characters");
      }
      await this.request("PUT", `/tunnel-names/${name}/password`, { password });
    },

    /** Remove the name's password. */
    clearPassword: async (name: string): Promise<void> => {
      validatePathSegment(name, "name");
      await this.request("DELETE", `/tunnel-names/${name}/password`);
    },
  };

  /**
   * Captured emails. Every endpoint on an account receives email at
   * `{slug}@mailhooks.cc`, and at `{slug}+{tag}@mailhooks.cc` for any tag.
   * Use a fresh tag per test run to find your own email.
   *
   * @example
   * ```ts
   * const runId = `signup-${Date.now()}`;
   * await page.getByLabel("Email").fill(client.emails.address(slug, runId));
   * await page.getByRole("button", { name: "Sign up" }).click();
   * const email = await client.emails.waitFor(slug, { tag: runId });
   * const code = extractCode(email);
   * ```
   */
  emails = {
    /**
     * The address an endpoint receives email at, optionally with a tag.
     * Pass the endpoint (from `endpoints.get()`) to use the address the
     * server reports; a slug uses the client's `emailDomain`.
     */
    address: (endpoint: string | Pick<Endpoint, "slug" | "emailAddress">, tag?: string): string => {
      if (typeof endpoint !== "string" && endpoint.emailAddress) {
        if (tag === undefined) return endpoint.emailAddress;
        const at = endpoint.emailAddress.lastIndexOf("@");
        const local = endpoint.emailAddress.slice(0, at);
        if (!isValidEmailTag(tag, local)) {
          throw new Error(`Invalid email tag: "${tag}"`);
        }
        return `${local}+${tag}${endpoint.emailAddress.slice(at)}`;
      }
      const slug = typeof endpoint === "string" ? endpoint : endpoint.slug;
      return emailAddress(slug, tag, this.emailDomain);
    },

    /** Emails an endpoint captured, newest first, filtered by the criteria. */
    list: async (
      endpointSlug: string,
      options: ListEmailsOptions = {}
    ): Promise<EmailRequest[]> => {
      const { limit = 50, since, ...criteria } = options;
      const requests = await this.requests.list(endpointSlug, { kind: "email", limit, since });
      return requests.filter(matchEmail(criteria)) as EmailRequest[];
    },

    /** One captured email by request ID. Throws NotFoundError for anything else. */
    /** A captured email, with the endpoint's named fields and the reply text. */
    get: async (requestId: string): Promise<EmailRequest> => {
      validatePathSegment(requestId, "requestId");
      const request = await this.request<Request>("GET", `/requests/${requestId}?extracts=true`);
      if (!isEmailRequest(request)) {
        const error = new NotFoundError(`Request ${requestId} is not a captured email`);
        error.apiMessage = error.message;
        // The route that answered, so a caller's hint points at the endpoint's requests.
        error.path = `/requests/${requestId}`;
        throw error;
      }
      // The codes and links come from extractCode()/extractLink(); only the fields are kept.
      const email = { ...request } as EmailRequest & { extracts?: unknown };
      delete email.extracts;
      return email;
    },

    /** The newest email matching the criteria, or null. */
    latest: async (
      endpointSlug: string,
      criteria: EmailCriteria = {}
    ): Promise<EmailRequest | null> => {
      const emails = await this.emails.list(endpointSlug, { ...criteria, limit: 100 });
      return emails.sort((left, right) => right.receivedAt - left.receivedAt)[0] ?? null;
    },

    /**
     * Waits until an email matching the criteria arrives (default timeout
     * 60 seconds). Looks back five minutes unless `since` is given, so an
     * email that arrived just before waiting started is found too.
     */
    waitFor: async (
      endpointSlug: string,
      options: WaitForEmailOptions = {}
    ): Promise<EmailRequest> => {
      const [email] = await this.emails.waitForAll(endpointSlug, { ...options, count: 1 });
      return email;
    },

    /** Waits until `count` emails matching the criteria have arrived, oldest first. */
    waitForAll: async (
      endpointSlug: string,
      options: WaitForEmailsOptions
    ): Promise<EmailRequest[]> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      const { count, timeout = 60000, pollInterval = 1000, since, match, ...criteria } = options;
      const matches = matchEmail(criteria);
      const emails = await collectMatchingRequests(
        (from, limit, hold) =>
          this.requests.list(
            endpointSlug,
            holding({ since: from, limit, kind: "email" as const }, hold)
          ),
        {
          count,
          timeout,
          pollInterval,
          since,
          match: (request) => matches(request) && (!match || match(request as EmailRequest)),
        },
        {
          noun: "email",
          slug: endpointSlug,
          criteria: describeEmailCriteria(criteria),
          filtered: match !== undefined,
        }
      );
      return emails as EmailRequest[];
    },

    /**
     * Delivers a sample email (with a code and a link) to an endpoint. It is
     * captured and counted like any other email, but does not travel over
     * SMTP, so no sender checks run on it.
     */
    sendTest: async (
      endpointSlug: string,
      options: SendTestEmailOptions = {}
    ): Promise<SendTestEmailResult> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      if (options.tag !== undefined && !isValidEmailTag(options.tag, endpointSlug)) {
        throw new Error(`Invalid email tag: "${options.tag}"`);
      }
      return this.request<SendTestEmailResult>("POST", "/send-test-email", {
        slug: endpointSlug,
        ...(options.tag !== undefined ? { tag: options.tag } : {}),
        ...(options.template !== undefined ? { template: options.template } : {}),
      });
    },

    /**
     * The `email.received` JSON forwarding would post for this email. Post it
     * to a local handler with `sendTo(url, { provider: "standard-webhooks",
     * secret, body })` to test the handler without forwarding.
     */
    toJson: (
      email: EmailRequest,
      options: {
        endpoint?: { slug: string; name?: string | null };
        includeExtracts?: boolean;
        /** The endpoint's named fields, found; `emails.get()` gives them as `emailFields`. */
        fields?: Record<string, string | null> | null;
        /** What the endpoint's layouts found; the request's `parsed` by default. */
        parsed?: ParsedEmail | null;
      } = {}
    ): EmailReceivedEvent => {
      const local = email.path.slice(0, Math.max(0, email.path.lastIndexOf("@")));
      const slug = options.endpoint?.slug ?? local.split("+")[0].toLowerCase();
      return buildEmailJson(
        {
          id: email.id,
          receivedAt: email.receivedAt,
          path: email.path,
          size: email.size,
          headers: email.headers,
          email: email.email,
        },
        { slug, name: options.endpoint?.name ?? null },
        {
          includeExtracts: options.includeExtracts,
          fields: options.fields !== undefined ? options.fields : (email.emailFields ?? null),
          parsed: options.parsed !== undefined ? options.parsed : (email.parsed ?? null),
        }
      );
    },

    /**
     * The email in an inbound provider's shape (Postmark, SendGrid Inbound
     * Parse, a Mailgun route, CloudMailin JSON), built here without a
     * request. Post `body` with `contentType` to the handler you wrote for
     * that provider. A Mailgun form is signed when you pass your signing key.
     * Attachments go only when the email carries their contents (`content`);
     * `render()` has webhooks.cc include them (up to 1 MB of files).
     */
    toInbound: (
      email: EmailRequest,
      format: InboundEmailFormat,
      options: { mailgunSigningKey?: string } = {}
    ): Promise<InboundEmailPayload> => {
      if (!isInboundEmailFormat(format)) throw new Error(`Unknown inbound format: "${format}"`);
      return renderInboundEmail(
        format,
        {
          id: email.id,
          receivedAt: email.receivedAt,
          path: email.path,
          size: email.size,
          headers: email.headers,
          email: email.email,
        },
        { raw: email.body ?? null, mailgunSigningKey: options.mailgunSigningKey ?? null }
      );
    },

    /**
     * The same, rendered by webhooks.cc (what the CLI tunnels and the other
     * SDKs use): the method, headers and body to send. `format: "json"` gives
     * the `email.received` JSON, unsigned, with the endpoint's named fields.
     * With `bodyEncoding: "base64"` the body is the exact bytes in base64,
     * binary attachments included in SendGrid and Mailgun forms; decode it
     * (`Buffer.from(rendered.body, "base64")`) before posting.
     */
    render: async (requestId: string, options: RenderEmailOptions): Promise<RenderedEmail> => {
      validatePathSegment(requestId, "requestId");
      if (options.format !== "json" && !isInboundEmailFormat(options.format)) {
        throw new Error(`Unknown inbound format: "${options.format}"`);
      }
      return this.request<RenderedEmail>("POST", `/requests/${requestId}/render`, {
        format: options.format,
        ...(options.mailgunSigningKey ? { mailgunSigningKey: options.mailgunSigningKey } : {}),
        ...(options.bodyEncoding ? { bodyEncoding: options.bodyEncoding } : {}),
      });
    },
  };

  /**
   * Forwarding: send every HTTP request and email an endpoint captures to
   * your server or a Slack or Discord channel, queued, retried and logged.
   * HTTP requests go as received (verify with `verifyRelayedRequest()`) or
   * as signed JSON (`verifyForwardedRequest()`), emails as signed JSON
   * (`verifyForwardedEmail()`), either as a chat message for Slack and
   * Discord URLs. Only the endpoint's owner can manage it.
   */
  forwarding = {
    /**
     * Change the forwarding settings; only the options you pass change.
     * Saving the first URL creates the endpoint's signing secret, so you can
     * send a test delivery before turning forwarding on. Turning it (or a
     * kind) off fails the deliveries still waiting.
     */
    configure: async (
      endpointSlug: string,
      options: ConfigureForwardingOptions
    ): Promise<Endpoint> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      const fields: [keyof ConfigureForwardingOptions, string][] = [
        ["url", "forwardUrl"],
        ["enabled", "forwardEnabled"],
        ["http", "forwardHttp"],
        ["email", "forwardEmail"],
        ["format", "forwardFormat"],
        ["headers", "forwardHeaders"],
        ["appendPath", "forwardAppendPath"],
        ["retrySeconds", "forwardRetrySeconds"],
        ["keepOrder", "forwardKeepOrder"],
        ["sentField", "forwardSentField"],
      ];
      const body: Record<string, unknown> = {};
      for (const [option, field] of fields) {
        if (options[option] !== undefined) body[field] = options[option];
      }
      if (Object.keys(body).length === 0) {
        throw new Error("forwarding.configure needs at least one setting");
      }
      return this.request<Endpoint>("PATCH", `/endpoints/${endpointSlug}`, body);
    },

    /** The endpoint's signing secret (`whsec_...`). NotFoundError before a URL was saved. */
    secret: async (endpointSlug: string): Promise<string> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      const response = await this.request<{ secret: string }>(
        "GET",
        `/endpoints/${endpointSlug}/forwarding`
      );
      return response.secret;
    },

    /** Replace the signing secret. Every delivery from now on, retries included, uses the new one. */
    rotateSecret: async (endpointSlug: string): Promise<string> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      const response = await this.request<{ secret: string }>(
        "POST",
        `/endpoints/${endpointSlug}/forwarding`
      );
      return response.secret;
    },

    /**
     * Send the newest captured request of a kind (or a sample, when none has
     * arrived) to the saved URL once, exactly as a delivery would go out, and
     * report the answer. `kind` defaults to "http" when HTTP requests are
     * forwarded, otherwise "email". Works with forwarding on or off; nothing
     * is retried or logged.
     */
    test: async (
      endpointSlug: string,
      options: { kind?: "http" | "email" } = {}
    ): Promise<ForwardingTestResult> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      return this.request<ForwardingTestResult>(
        "POST",
        `/endpoints/${endpointSlug}/forwarding/test`,
        options.kind ? { kind: options.kind } : undefined
      );
    },

    /**
     * The endpoint's delivery log, newest first: `limit` 1 to 100 (default
     * 5), `status` "all", "pending" or "failed", and `before` a row's
     * `cursor` for older rows.
     */
    deliveries: async (
      endpointSlug: string,
      options: ListDeliveriesOptions = {}
    ): Promise<DeliveryLogEntry[]> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      const params = new URLSearchParams();
      if (options.limit !== undefined) params.set("limit", String(options.limit));
      if (options.status !== undefined) params.set("status", options.status);
      if (options.before !== undefined) params.set("before", options.before);
      if (options.destinationId) params.set("destination", options.destinationId);
      const query = params.toString() ? `?${params.toString()}` : "";
      return this.request<DeliveryLogEntry[]>(
        "GET",
        `/endpoints/${endpointSlug}/deliveries${query}`
      );
    },

    /**
     * Delivered and failed in the last 24 hours, waiting now, and the log's
     * totals; with `destinationId`, that destination's alone, matching a log
     * listed with the same option.
     */
    summary: async (
      endpointSlug: string,
      options: { destinationId?: string } = {}
    ): Promise<DeliverySummary> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      // An empty id means no filter, as an omitted one does.
      const query = options.destinationId
        ? `?${new URLSearchParams({ destination: options.destinationId }).toString()}`
        : "";
      return this.request<DeliverySummary>(
        "GET",
        `/endpoints/${endpointSlug}/deliveries/summary${query}`
      );
    },

    /** Every delivery of one captured request or email, with each try. */
    requestDeliveries: async (requestId: string): Promise<ForwardingDelivery[]> => {
      validatePathSegment(requestId, "requestId");
      return this.request<ForwardingDelivery[]>("GET", `/requests/${requestId}/deliveries`);
    },

    /** @deprecated Use `requestDeliveries()`, which covers HTTP requests too. */
    emailDeliveries: async (requestId: string): Promise<ForwardingDelivery[]> => {
      return this.forwarding.requestDeliveries(requestId);
    },

    /**
     * Send a captured request or email again with the current settings (it
     * also sends one that was never forwarded): to every destination that
     * takes its kind, or with `destinationId` to that one, whatever its
     * filter says. Fails with 409 when no destination takes it.
     */
    redeliver: async (
      requestId: string,
      options: { destinationId?: string } = {}
    ): Promise<{ id: string }> => {
      validatePathSegment(requestId, "requestId");
      return this.request<{ id: string }>(
        "POST",
        `/requests/${requestId}/deliveries`,
        options.destinationId !== undefined ? { destinationId: options.destinationId } : undefined
      );
    },

    /**
     * Send every request whose latest delivery failed again, oldest first,
     * with the current settings. At most 1,000 deliveries wait at a time, so
     * `queued` can be lower than the failed count. Fails with 409 when
     * forwarding is off.
     */
    redeliverFailed: async (
      endpointSlug: string,
      options: { destinationId?: string } = {}
    ): Promise<{ queued: number }> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      const query =
        options.destinationId !== undefined
          ? `?destination=${encodeURIComponent(options.destinationId)}`
          : "";
      return this.request<{ queued: number }>(
        "POST",
        `/endpoints/${endpointSlug}/deliveries/redeliver-failed${query}`
      );
    },
  };

  /**
   * Destinations: where an endpoint's captures go. Each one has its own URL,
   * what it gets (HTTP requests, emails, and a filter of conditions), how it
   * is sent (as received, signed JSON, a JSON template with {{ placeholders }},
   * or a chat message), its own signing secret and headers, retries, order,
   * and optional throttling and delay. `forwarding.*` keeps working on the
   * endpoint's primary destination. Only the endpoint's owner can manage them.
   */
  /** Alerts: when an endpoint's email fields stop matching, mail stops, or a delivery fails for good. */
  alerts = {
    get: async (slug: string): Promise<{ settings: AlertSettings; events: AlertEvent[] }> => {
      validatePathSegment(slug, "slug");
      return this.request("GET", `/endpoints/${slug}/alerts`);
    },

    update: async (slug: string, settings: Partial<AlertSettings>): Promise<AlertSettings> => {
      validatePathSegment(slug, "slug");
      return (
        await this.request<{ settings: AlertSettings }>(
          "PUT",
          `/endpoints/${slug}/alerts`,
          settings
        )
      ).settings;
    },
  };

  destinations = {
    /** The endpoint's destinations in order; `summary: true` adds the last 24 hours to each. */
    list: async (
      endpointSlug: string,
      options: { summary?: boolean } = {}
    ): Promise<Destination[]> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      return this.request<Destination[]>(
        "GET",
        `/endpoints/${endpointSlug}/destinations${options.summary ? "?summary=true" : ""}`
      );
    },

    get: async (endpointSlug: string, destinationId: string): Promise<Destination> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      validatePathSegment(destinationId, "destinationId");
      return this.request<Destination>(
        "GET",
        `/endpoints/${endpointSlug}/destinations/${destinationId}`
      );
    },

    /** Add a destination (up to 10 per endpoint); it gets a signing secret of its own. */
    create: async (endpointSlug: string, input: DestinationCreateInput): Promise<Destination> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      validateDestinationInput(input);
      return this.request<Destination>("POST", `/endpoints/${endpointSlug}/destinations`, input);
    },

    /** Change a destination; only the fields you pass change. */
    update: async (
      endpointSlug: string,
      destinationId: string,
      input: DestinationInput
    ): Promise<Destination> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      validatePathSegment(destinationId, "destinationId");
      validateDestinationInput(input);
      return this.request<Destination>(
        "PATCH",
        `/endpoints/${endpointSlug}/destinations/${destinationId}`,
        input
      );
    },

    /** Remove a destination. What of it is still waiting is marked failed; its log stays. */
    delete: async (endpointSlug: string, destinationId: string): Promise<void> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      validatePathSegment(destinationId, "destinationId");
      await this.request("DELETE", `/endpoints/${endpointSlug}/destinations/${destinationId}`);
    },

    /** Put the destinations in this order; returns them. */
    reorder: async (endpointSlug: string, destinationIds: string[]): Promise<Destination[]> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      return this.request<Destination[]>("PUT", `/endpoints/${endpointSlug}/destinations/order`, {
        ids: destinationIds,
      });
    },

    /** The destination's signing secret (`whsec_...`). */
    secret: async (endpointSlug: string, destinationId: string): Promise<string> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      validatePathSegment(destinationId, "destinationId");
      const response = await this.request<{ secret: string }>(
        "GET",
        `/endpoints/${endpointSlug}/destinations/${destinationId}/secret`
      );
      return response.secret;
    },

    /** Replace the destination's signing secret; deliveries use the new one at once. */
    rotateSecret: async (endpointSlug: string, destinationId: string): Promise<string> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      validatePathSegment(destinationId, "destinationId");
      const response = await this.request<{ secret: string }>(
        "POST",
        `/endpoints/${endpointSlug}/destinations/${destinationId}/secret`
      );
      return response.secret;
    },

    /**
     * Send one delivery to the destination now, as a real one would go out:
     * `requestId`, or the newest request of `kind`, or a sample. The filter
     * is reported (`filterPasses`), not applied. Nothing is queued. It may
     * take up to 90 seconds (a file drop's test logs in and writes a file),
     * whatever the client's own timeout.
     */
    test: async (
      endpointSlug: string,
      destinationId: string,
      options: { kind?: "http" | "email"; requestId?: string } = {}
    ): Promise<DestinationTestResult> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      validatePathSegment(destinationId, "destinationId");
      return this.request<DestinationTestResult>(
        "POST",
        `/endpoints/${endpointSlug}/destinations/${destinationId}/test`,
        options,
        { attemptTimeoutMs: DESTINATION_TEST_TIMEOUT }
      );
    },

    /**
     * A dry run: whether the destination's filter lets a captured request
     * through and the exact request it would send, for a saved destination,
     * unsaved changes, or both. Nothing is sent.
     */
    preview: async (
      endpointSlug: string,
      options: PreviewDestinationOptions
    ): Promise<DestinationPreview> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      if (options.destination) validateDestinationInput(options.destination);
      return this.request<DestinationPreview>(
        "POST",
        `/endpoints/${endpointSlug}/destinations/preview`,
        options
      );
    },
  };

  flow = (): WebhookFlowBuilder => {
    return new WebhookFlowBuilder(this);
  };

  /**
   * Build a request without sending it. Returns the computed method, URL,
   * headers, and body — including any provider signatures. Useful for
   * debugging what sendTo would actually send.
   *
   * @param url - Target URL (http or https)
   * @param options - Same options as sendTo
   * @returns The computed request details
   */
  buildRequest = async (
    url: string,
    options: SendToOptions = {}
  ): Promise<{ url: string; method: string; headers: Record<string, string>; body?: string }> => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`Invalid URL: "${url}" is not a valid URL`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Invalid URL: only http and https protocols are supported");
    }

    if (options.provider) {
      assertTemplateProvider(options.provider);
      if (
        TEMPLATE_METADATA[options.provider]?.secretRequired !== false &&
        (!options.secret || typeof options.secret !== "string")
      ) {
        throw new Error(
          `buildRequest with provider "${options.provider}" requires a non-empty secret`
        );
      }
      const sendOptions = await buildTemplateSendOptions(url, {
        provider: options.provider,
        template: options.template,
        secret: options.secret,
        event: options.event,
        body: options.body,
        method: options.method,
        headers: options.headers,
        timestamp: options.timestamp,
        messageId: options.messageId,
      });

      return {
        url,
        method: (sendOptions.method ?? "POST").toUpperCase(),
        headers: sendOptions.headers ?? {},
        body:
          sendOptions.body !== undefined
            ? typeof sendOptions.body === "string"
              ? sendOptions.body
              : JSON.stringify(sendOptions.body)
            : undefined,
      };
    }

    // Plain request without provider signing
    const method = (options.method ?? "POST").toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      throw new Error(
        `Invalid HTTP method: "${options.method}". Must be one of: ${[...ALLOWED_METHODS].join(", ")}`
      );
    }
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
    if (options.body !== undefined && !hasContentType) {
      headers["Content-Type"] = "application/json";
    }

    return {
      url,
      method,
      headers,
      body:
        options.body !== undefined
          ? typeof options.body === "string"
            ? options.body
            : JSON.stringify(options.body)
          : undefined,
    };
  };

  /**
   * Send a webhook directly to any URL with optional provider signing.
   * Use this for local integration testing — send properly signed webhooks
   * to localhost handlers without routing through webhooks.cc infrastructure.
   *
   * @param url - Target URL to send the webhook to (http or https)
   * @param options - Method, headers, body, and optional provider signing
   * @returns Raw fetch Response from the target
   */
  sendTo = async (url: string, options: SendToOptions = {}): Promise<Response> => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`Invalid URL: "${url}" is not a valid URL`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Invalid URL: only http and https protocols are supported");
    }

    if (options.provider) {
      assertTemplateProvider(options.provider);
      if (
        TEMPLATE_METADATA[options.provider]?.secretRequired !== false &&
        (!options.secret || typeof options.secret !== "string")
      ) {
        throw new Error(`sendTo with provider "${options.provider}" requires a non-empty secret`);
      }
      const sendOptions = await buildTemplateSendOptions(url, {
        provider: options.provider,
        template: options.template,
        secret: options.secret,
        event: options.event,
        body: options.body,
        method: options.method,
        headers: options.headers,
        timestamp: options.timestamp,
        messageId: options.messageId,
      });

      const method = (sendOptions.method ?? "POST").toUpperCase();
      return this.fetchImpl(url, {
        method,
        headers: sendOptions.headers ?? {},
        body:
          sendOptions.body !== undefined
            ? typeof sendOptions.body === "string"
              ? sendOptions.body
              : JSON.stringify(sendOptions.body)
            : undefined,
        signal: AbortSignal.timeout(this.timeout),
      });
    }

    // Plain request without provider signing
    const method = (options.method ?? "POST").toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      throw new Error(
        `Invalid HTTP method: "${options.method}". Must be one of: ${[...ALLOWED_METHODS].join(", ")}`
      );
    }
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
    if (options.body !== undefined && !hasContentType) {
      headers["Content-Type"] = "application/json";
    }

    return this.fetchImpl(url, {
      method,
      headers,
      body:
        options.body !== undefined
          ? typeof options.body === "string"
            ? options.body
            : JSON.stringify(options.body)
          : undefined,
      signal: AbortSignal.timeout(this.timeout),
    });
  };

  requests = {
    list: async <Options extends ListRequestsOptions = ListRequestsOptions>(
      endpointSlug: string,
      options: Options = {} as Options
    ): Promise<Listed<Options>[]> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      const params = new URLSearchParams();
      if (options.limit !== undefined) params.set("limit", String(options.limit));
      if (options.since !== undefined) params.set("since", String(options.since));
      if (options.kind !== undefined) params.set("kind", options.kind);
      if (options.bodies === false) params.set("bodies", "false");
      const hold = (options as { [HOLD]?: Hold })[HOLD];
      let onceWithinMs: number | undefined;
      if (hold?.ms !== undefined && this.longPoll) {
        hold.sent = true;
        hold.ms = Math.min(hold.ms, holdWithin(this.timeout));
        onceWithinMs = hold.ms + answerRoom(this.timeout);
        params.set("wait", String(Math.ceil(hold.ms) / 1000));
        if (hold.cursor) params.set("cursor", hold.cursor);
        // From the oldest on: an answer that starts at the newest may lack room for the others.
        else if (options.since === undefined) params.set("since", "0");
      }

      const query = params.toString();
      return this.request<Listed<Options>[]>(
        "GET",
        `/endpoints/${endpointSlug}/requests${query ? `?${query}` : ""}`,
        undefined,
        hold && {
          retriesUntil: hold.until,
          onceWithinMs,
          onHeaders: (headers) => {
            if (hold.sent) hold.next = headers.get("X-Wait-Cursor") || undefined;
          },
        }
      ).catch((error) => {
        if (hold && deadlineTimeouts.has(error)) hold.cut = true;
        throw error;
      });
    },

    listPaginated: async <
      Options extends ListPaginatedRequestsOptions = ListPaginatedRequestsOptions,
    >(
      endpointSlug: string,
      options: Options = {} as Options
    ): Promise<PaginatedResult<Listed<Options>>> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      return this.request<PaginatedResult<Listed<Options>>>(
        "GET",
        `/endpoints/${endpointSlug}/requests/paginated${buildPaginatedListQuery(options)}`
      );
    },

    get: async (requestId: string): Promise<Request> => {
      validatePathSegment(requestId, "requestId");
      return this.request<Request>("GET", `/requests/${requestId}`);
    },

    /**
     * A captured email's exact message (RFC 5322 bytes), whatever its size
     * when it was kept in storage (`email.stored`).
     */
    raw: async (requestId: string): Promise<Uint8Array> => {
      validatePathSegment(requestId, "requestId");
      return (await this.download(`/requests/${requestId}/raw`)).bytes;
    },

    /** One attachment of a stored email (`email.stored`), by its index in `email.attachments`. */
    attachment: async (requestId: string, index: number): Promise<AttachmentDownload> => {
      validatePathSegment(requestId, "requestId");
      if (!Number.isInteger(index) || index < 0 || index > 99) {
        throw new Error("index must be a whole number from 0 to 99");
      }
      return this.download(`/requests/${requestId}/attachments/${index}`);
    },

    /**
     * Sends a captured request through its endpoint's destinations again,
     * with their current settings. True when at least one delivery was queued.
     */
    redeliver: async (requestId: string): Promise<boolean> => {
      validatePathSegment(requestId, "requestId");
      return (await this.request<{ queued: boolean }>("POST", `/requests/${requestId}/replay`))
        .queued;
    },

    waitForAll: async (endpointSlug: string, options: WaitForAllOptions): Promise<Request[]> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      return collectMatchingRequests(
        (since, limit, hold) => this.requests.list(endpointSlug, holding({ since, limit }, hold)),
        options,
        { noun: "request", slug: endpointSlug }
      );
    },

    /**
     * Search retained requests: a substring match on path, headers, body and
     * decoded email fields. A search reads back through history in pages of
     * about 2 seconds; this follows the cursor until it has `limit` matches
     * (default 50), the whole range was read, or 25 seconds passed, and
     * returns the matches found. Use `searchPage()` to see how far a search
     * read and to continue it yourself.
     */
    search: async (filters: SearchFilters = {}): Promise<SearchResult[]> => {
      const base = buildSearchParams(filters, true);
      const limit =
        filters.limit !== undefined && Number.isFinite(filters.limit)
          ? Math.max(1, Math.floor(filters.limit))
          : DEFAULT_SEARCH_LIMIT;
      const deadline = Date.now() + SEARCH_DEADLINE_MS;
      const found: SearchResult[] = [];
      let cursor: string | undefined;

      while (true) {
        let page: SearchPage;
        try {
          page = await this.searchStep(
            () => this.fetchSearchPage(base, cursor, searchStopAt(deadline)),
            deadline
          );
        } catch (error) {
          // Still busy at the deadline, or a later page cut short by it: what
          // was found so far is the answer.
          if (cursor !== undefined && endedByDeadline(error)) break;
          throw error;
        }
        found.push(...page.requests);
        if (found.length >= limit || page.complete || !page.cursor) break;
        if (Date.now() >= deadline) break;
        cursor = page.cursor;
        // Later pages only need what is still missing.
        base.set("limit", String(limit - found.length));
      }
      return found.slice(0, limit);
    },

    /**
     * One page of a search: a single request that reads for about 2 seconds.
     * `complete` says whether the whole range was read, `searchedUntil` how
     * far back (or forward, with `order: "asc"`) it got, and `cursor` reads
     * on from there: pass it with the same filters. `offset` applies to the
     * first page only. Give `from` and `to` as timestamps when continuing,
     * since a duration is counted from each call's own clock.
     */
    searchPage: async (
      filters: SearchFilters = {},
      options: SearchPageOptions = {}
    ): Promise<SearchPage> => {
      return this.fetchSearchPage(buildSearchParams(filters, true), options.cursor);
    },

    /**
     * Count retained requests matching the filters. With `q` or `method` a
     * count reads history in pages; this follows the cursor until the count
     * is exact or 25 seconds passed, and returns the sum (then a lower
     * bound). Use `countPage()` to know which.
     */
    count: async (filters: SearchFilters = {}): Promise<number> => {
      const base = buildSearchParams(filters, false);
      const deadline = Date.now() + SEARCH_DEADLINE_MS;
      let total = 0;
      let cursor: string | undefined;

      while (true) {
        let page: SearchCountPage;
        try {
          page = await this.searchStep(
            () => this.fetchCountPage(base, cursor, searchStopAt(deadline)),
            deadline
          );
        } catch (error) {
          // As in search(): the sum so far is the answer.
          if (cursor !== undefined && endedByDeadline(error)) break;
          throw error;
        }
        total += page.count;
        if (page.exact || !page.cursor || Date.now() >= deadline) break;
        cursor = page.cursor;
      }
      return total;
    },

    /**
     * One page of a count: a single request. When `exact` is false, `count`
     * covers history up to `searchedUntil` only, and calling again with
     * `cursor` and the same filters counts the next stretch (add them up).
     */
    countPage: async (
      filters: SearchFilters = {},
      options: SearchPageOptions = {}
    ): Promise<SearchCountPage> => {
      return this.fetchCountPage(buildSearchParams(filters, false), options.cursor);
    },

    clear: async (endpointSlug: string, options: ClearRequestsOptions = {}): Promise<void> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      await this.request<{ deleted: number; complete: boolean }>(
        "DELETE",
        `/endpoints/${endpointSlug}/requests${buildClearQuery(options)}`,
        undefined,
        // Without `before` the server clears up to its own clock, so a repeat
        // after a clear that went through would delete what arrived since.
        { repeatable: options.before !== undefined }
      );
    },

    export: async (
      endpointSlug: string,
      options: ExportRequestsOptions
    ): Promise<RequestsExport> => {
      validatePathSegment(endpointSlug, "endpointSlug");
      const endpoint = await this.endpoints.get(endpointSlug);
      const endpointUrl = endpoint.url ?? `${this.webhookUrl}/w/${endpoint.slug}`;
      const requests: Request[] = [];
      const pageSize = normalizeExportPageSize(options.limit);
      let cursor: string | undefined;

      while (true) {
        const remaining =
          options.limit !== undefined ? Math.max(0, options.limit - requests.length) : pageSize;
        if (options.limit !== undefined && remaining === 0) {
          break;
        }

        const page = await this.requests.listPaginated(endpointSlug, {
          limit: options.limit !== undefined ? Math.min(pageSize, remaining) : pageSize,
          cursor,
          kind: "http",
        });

        for (const request of page.items) {
          if (options.since !== undefined && request.receivedAt <= options.since) {
            continue;
          }
          // HAR and cURL describe HTTP requests; emails have no URL or method to replay.
          if (isEmailKind(request)) {
            continue;
          }
          requests.push(request);
          if (options.limit !== undefined && requests.length >= options.limit) {
            break;
          }
        }

        if (!page.hasMore || !page.cursor) {
          break;
        }
        if (options.limit !== undefined && requests.length >= options.limit) {
          break;
        }
        cursor = page.cursor;
      }

      if (options.format === "curl") {
        return buildCurlExport(endpointUrl, requests);
      }
      return buildHarExport(endpointUrl, requests, SDK_VERSION);
    },

    /**
     * Polls for incoming requests until one matches or timeout expires.
     *
     * Until a request arrives it looks back to `since` (five minutes before
     * it started, by default). After that, each poll asks for requests from
     * 30 seconds before the newest one seen, by the server's clock, and skips
     * repeats, so a local clock running ahead of the server's does not make
     * it miss later ones. Server errors, rate limits, network failures and
     * polls that time out do not end the wait; the next poll tries again.
     *
     * @param endpointSlug - Endpoint to monitor
     * @param options - Timeout, poll interval, and optional match filter
     * @returns First matching request, or first request if no match filter
     * @throws Error if timeout expires or max iterations (10000) reached
     */
    waitFor: async (endpointSlug: string, options: WaitForOptions = {}): Promise<Request> => {
      const [request] = await this.requests.waitForAll(endpointSlug, {
        ...options,
        count: 1,
      });
      return request;
    },

    /**
     * Replay a captured request to a target URL.
     *
     * Fetches the original request by ID and re-sends it to the specified URL
     * with the original method, headers, and body. Hop-by-hop headers are stripped.
     */
    replay: async (requestId: string, targetUrl: string): Promise<Response> => {
      validatePathSegment(requestId, "requestId");

      // Validate target URL
      let parsed: URL;
      try {
        parsed = new URL(targetUrl);
      } catch {
        throw new Error(`Invalid targetUrl: "${targetUrl}" is not a valid URL`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`Invalid targetUrl: only http and https protocols are supported`);
      }

      const captured = await this.requests.get(requestId);
      if (isEmailKind(captured)) {
        throw new Error(
          `Request ${requestId} is a captured email, which cannot be replayed as an HTTP request. ` +
            "To send it to a handler, post emails.toJson(email) with sendTo(url, { provider: " +
            '"standard-webhooks", secret, body }), or turn on forwarding.'
        );
      }

      // Strip hop-by-hop and sensitive headers
      const headers: Record<string, string> = {};
      for (const [key, val] of Object.entries(captured.headers)) {
        const lower = key.toLowerCase();
        if (
          !HOP_BY_HOP_HEADERS.has(lower) &&
          !SENSITIVE_HEADERS.has(lower) &&
          !PROXY_HEADERS.has(lower)
        ) {
          headers[key] = val;
        }
      }

      // Don't send body on GET/HEAD requests
      // Prefer raw bytes (base64-decoded) over text body for byte-exact replay
      const upperMethod = captured.method.toUpperCase();
      let body: string | Uint8Array | undefined;
      if (upperMethod === "GET" || upperMethod === "HEAD") {
        body = undefined;
      } else if (captured.bodyRaw) {
        try {
          body = Uint8Array.from(atob(captured.bodyRaw), (c) => c.charCodeAt(0));
        } catch {
          body = captured.body ?? undefined;
        }
      } else {
        body = captured.body ?? undefined;
      }

      return this.fetchImpl(targetUrl, {
        method: captured.method,
        headers,
        body: body as BodyInit | undefined,
        signal: AbortSignal.timeout(this.timeout),
      });
    },

    /**
     * Stream incoming requests via SSE as an async iterator.
     *
     * Connects to the SSE endpoint and yields Request objects as they arrive.
     * The connection is closed when the iterator is broken, the signal is aborted,
     * or the timeout expires.
     *
     * The server rotates every stream connection after 30 minutes: it sends an
     * `event: timeout` frame and closes. With `reconnect: true` the client follows
     * that rotation transparently, reconnecting immediately and resuming from the
     * last received request so nothing is missed; rotations do not count against
     * `maxReconnectAttempts`. Without `reconnect`, the iterator completes at the
     * first rotation (after at most 30 minutes).
     *
     * An idle watchdog (`idleTimeout`, default 90 s, three server keepalive
     * intervals) guards against half-open sockets: when nothing arrives within that
     * window while waiting, the connection is dropped. With `reconnect: true` this
     * counts as a reconnect attempt (with backoff); without it, the iterator throws
     * a {@link TimeoutError}.
     *
     * Only `endpoint_deleted` ends the stream on the server's initiative.
     */
    subscribe: (slug: string, options: SubscribeOptions = {}): AsyncIterable<Request> => {
      validatePathSegment(slug, "slug");
      const { signal, timeout, reconnect = false, onReconnect } = options;
      const baseUrl = this.baseUrl;
      const fetchWithAuth = this.fetchWithAuth.bind(this);
      const timeoutMs = timeout !== undefined ? parseDuration(timeout) : undefined;
      const idleTimeoutMs = normalizeStreamIdleTimeout(options.idleTimeout);
      const maxReconnectAttempts = Math.max(0, Math.floor(options.maxReconnectAttempts ?? 5));
      const reconnectBackoffMs = normalizeReconnectBackoff(options.reconnectBackoffMs);

      return {
        [Symbol.asyncIterator](): AsyncIterableIterator<Request> {
          // Governs the whole subscription: aborted by the consumer's signal, the
          // overall timeout, return(), or once the iterator has finished.
          const controller = new AbortController();
          let timeoutId: ReturnType<typeof setTimeout> | undefined;
          let idleTimer: ReturnType<typeof setTimeout> | undefined;
          // Per-connection state, replaced on every (re)connect.
          let connection: StreamConnection | null = null;
          let iterator: AsyncGenerator<SSEFrame> | null = null;
          let reconnectAttempts = 0;
          let lastReceivedAt: number | undefined;
          // Resume floor for reconnects that happen before any request arrived:
          // the server clock at the first successful connection, so the gap is
          // replayed instead of the server starting from the new connection time.
          let resumeFloor: number | undefined;
          let connectedAt = 0;
          let rapidRotations = 0;
          const seenRequestIds = new RecentIdSet(STREAM_DEDUP_WINDOW);

          // Link external signal to our controller
          const onAbort = () => controller.abort();
          if (signal) {
            if (signal.aborted) {
              controller.abort();
            } else {
              signal.addEventListener("abort", onAbort, { once: true });
            }
          }

          if (timeoutMs !== undefined) {
            timeoutId = setTimeout(() => controller.abort(), timeoutMs);
          }

          const clearIdleTimer = () => {
            if (idleTimer !== undefined) {
              clearTimeout(idleTimer);
              idleTimer = undefined;
            }
          };

          // Armed right before waiting on the stream and re-armed on every frame
          // (keepalives included), so only time spent waiting with nothing arriving
          // counts: a slow consumer never trips it.
          const armIdleTimer = () => {
            clearIdleTimer();
            const current = connection;
            if (idleTimeoutMs <= 0 || !current) return;
            idleTimer = setTimeout(() => {
              idleTimer = undefined;
              current.idle = true;
              current.controller.abort();
            }, idleTimeoutMs);
          };

          // Tear down the current connection (if any) and release its resources.
          const closeConnection = (): Promise<void> => {
            clearIdleTimer();
            const current = connection;
            const currentIterator = iterator;
            connection = null;
            iterator = null;
            if (current) {
              current.detach();
              current.controller.abort();
            }
            if (!currentIterator) return Promise.resolve();
            return currentIterator.return(undefined).then(
              () => undefined,
              () => undefined
            );
          };

          const cleanup = () => {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
            clearIdleTimer();
            if (signal) signal.removeEventListener("abort", onAbort);
          };

          // Ends the subscription for good.
          const terminate = () => {
            void closeConnection();
            cleanup();
            controller.abort();
          };

          const finish = (): IteratorResult<Request> => {
            terminate();
            return { done: true, value: undefined };
          };

          const connect = async (): Promise<AsyncGenerator<SSEFrame>> => {
            // A per-connection controller chained to the subscription controller with
            // a removable listener, so reconnects do not pile up listeners on the
            // long-lived signal. Aborting it tears down this connection only.
            const connectionController = new AbortController();
            const abortConnection = () => connectionController.abort();
            controller.signal.addEventListener("abort", abortConnection, { once: true });
            connection = {
              controller: connectionController,
              idle: false,
              detach: () => controller.signal.removeEventListener("abort", abortConnection),
            };

            // Resume from the last request, or from the floor recorded at the first
            // connection; the very first connection sends no `since` (server default).
            const since = lastReceivedAt !== undefined ? lastReceivedAt - 1 : resumeFloor;
            const streamPath = buildStreamPath(slug, since);
            const url = `${baseUrl}${streamPath}`;
            const connectStartedAt = Date.now();
            // Bound the connect phase; the idle watchdog takes over once the stream is open
            const connectTimeout = setTimeout(
              () => connectionController.abort(),
              STREAM_CONNECT_TIMEOUT_MS
            );
            let response: globalThis.Response;
            try {
              response = await fetchWithAuth(url, connectionController.signal);
            } finally {
              clearTimeout(connectTimeout);
            }

            if (!response.ok) {
              const text = await response.text();
              throw mapStatusToError(
                response.status,
                cutText(text, ERROR_BODY_CUT),
                response,
                // The API path as the other calls name it, after /api.
                streamPath.replace(/^\/api/, ""),
                text
              );
            }

            if (!response.body) {
              throw new Error("SSE response has no body");
            }

            connectedAt = Date.now();
            if (resumeFloor === undefined) {
              // Server clock if available (at or before its connection start);
              // otherwise the client clock with a one-second margin for skew.
              resumeFloor = serverDateMs(response.headers) ?? connectStartedAt - 1000;
            }

            // Aborting the connection cancels the reader, so a pending read settles
            // instead of hanging on a half-open socket.
            return parseSSE(response.body, { signal: connectionController.signal });
          };

          // Book-keeping and backoff before a recovery reconnect. Returns true when
          // the caller should open a new connection.
          const prepareReconnect = async (): Promise<boolean> => {
            if (
              !reconnect ||
              reconnectAttempts >= maxReconnectAttempts ||
              controller.signal.aborted
            ) {
              return false;
            }

            reconnectAttempts++;
            try {
              onReconnect?.(reconnectAttempts);
            } catch {
              // Hooks must not break the subscription flow
            }

            await sleep(reconnectBackoffMs * 2 ** (reconnectAttempts - 1));
            return !controller.signal.aborted;
          };

          return {
            [Symbol.asyncIterator]() {
              return this;
            },
            async next(): Promise<IteratorResult<Request>> {
              try {
                while (!controller.signal.aborted) {
                  if (!iterator) {
                    iterator = await connect();
                  }

                  armIdleTimer();
                  const { done, value } = await iterator.next();
                  clearIdleTimer();

                  // Consumer abort, overall timeout, or return(): normal end
                  if (controller.signal.aborted) {
                    break;
                  }

                  if (done) {
                    const idle = connection?.idle === true;
                    void closeConnection();
                    if (idle) {
                      // Handled below like any other transient stream error
                      throw streamIdleTimeoutError(idleTimeoutMs);
                    }
                    // Stream ended without a terminal event (network drop, server
                    // restart): recover if allowed
                    if (await prepareReconnect()) {
                      continue;
                    }
                    break;
                  }

                  // Only yield actual request events
                  if (value.event === "request") {
                    const req = parseStreamRequest(value.data);
                    if (!req) {
                      continue;
                    }
                    // A delivered request (even a replayed one) proves the stream is
                    // healthy. `connected` alone does not: a server that accepts and
                    // immediately drops us would otherwise reset the counter forever
                    // and maxReconnectAttempts could never stop the loop.
                    reconnectAttempts = 0;
                    if (req.id && seenRequestIds.has(req.id)) {
                      continue;
                    }
                    if (req.id) {
                      seenRequestIds.add(req.id);
                    }
                    // Monotonic cursor: an out-of-order older request must not widen
                    // the next replay (which could re-yield evicted ids).
                    lastReceivedAt =
                      lastReceivedAt === undefined
                        ? req.receivedAt
                        : Math.max(lastReceivedAt, req.receivedAt);
                    rapidRotations = 0;
                    return { done: false, value: req };
                  }

                  if (value.event === "timeout") {
                    // Scheduled rotation: the server caps every connection at 30
                    // minutes. Not a failure, so reconnect right away (no backoff, no
                    // attempt consumed, no onReconnect), resuming from the last request.
                    // Guard: two rotations in a row within seconds of connecting mean
                    // the server is bouncing us; route that through normal backoff.
                    const rapid = Date.now() - connectedAt < STREAM_RAPID_ROTATION_MS;
                    rapidRotations = rapid ? rapidRotations + 1 : 0;
                    void closeConnection();
                    if (!reconnect) {
                      break;
                    }
                    if (rapidRotations >= STREAM_RAPID_ROTATION_LIMIT) {
                      if (await prepareReconnect()) {
                        continue;
                      }
                      break;
                    }
                    continue;
                  }

                  // The only terminal server event
                  if (value.event === "endpoint_deleted") {
                    break;
                  }

                  if (value.event === "comment") {
                    // Server keepalive: the connection is alive and healthy
                    reconnectAttempts = 0;
                  }

                  // Skip connected, keepalive comments, and other events
                }

                return finish();
              } catch (error) {
                // Consumer abort, overall timeout, or return(): normal end
                if (controller.signal.aborted) {
                  return finish();
                }
                const idle = connection?.idle === true;
                const connectionAborted = connection?.controller.signal.aborted === true;
                void closeConnection();
                const streamError = normalizeStreamError(error, {
                  connectionAborted,
                  idle,
                  idleTimeoutMs,
                });
                if (shouldReconnectStreamError(streamError) && (await prepareReconnect())) {
                  return this.next();
                }
                // Aborted while backing off
                if (controller.signal.aborted) {
                  return finish();
                }
                terminate();
                throw streamError;
              }
            },
            async return(): Promise<IteratorResult<Request>> {
              controller.abort();
              await closeConnection();
              cleanup();
              return { done: true, value: undefined };
            },
          };
        },
      };
    },
  };
}

/** Returns a promise that resolves after the specified milliseconds. */
/** `promise`, or a TimeoutError once `deadline` passes, whichever is first. */
function withinDeadline<T>(
  promise: Promise<T>,
  deadline: number | undefined,
  budgetMs: number | undefined
): Promise<T> {
  if (deadline === undefined) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new TimeoutError(budgetMs ?? 0)),
      Math.max(0, deadline - Date.now())
    );
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** What ends a search's or a wait's call whose time has run out, and why its attempt before failed. */
function outOfTime(cause: unknown): TimeoutError {
  return deadlineTimeout(new TimeoutError(0, "The call's time ran out", { cause }));
}

/**
 * `promise`, or a deadline timeout (see deadlineTimeout) once `stopAt` has
 * come: a search or a wait must not wait longer for an access token.
 */
function beforeStop<T>(promise: Promise<T>, stopAt: number, cause: () => unknown): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(outOfTime(cause())), Math.max(0, stopAt - Date.now()));
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A sleep the signal cuts short, rejecting with its reason. */
function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return sleep(ms);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", done);
      resolve();
    }, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * The errors of requests that never got an answer (the fetch itself
 * failed), as request() threw them: what failsForNow() counts as the
 * network. Kept beside the error rather than wrapping it, so callers still
 * get the fetch's own error.
 */
const networkFailures = new WeakSet<Error>();

/** Reads a body as text, calling `heard` at the start and for each piece that arrives. */
async function readText(body: ReadableStream<Uint8Array>, heard: () => void): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    heard();
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Reads a response's body, counting a read that fails partway (the
 * connection ending after the headers came, which fetch throws as a
 * TypeError such as "terminated") as the network, so a wait polls again
 * after it as it does after a fetch that failed. A body that is not JSON
 * (a SyntaxError) is an answer, and a timeout is the attempt's timer, so
 * neither is counted.
 */
async function readBody<T>(body: Promise<T>): Promise<T> {
  try {
    return await body;
  } catch (error) {
    if (error instanceof Error && error.name !== "AbortError" && !(error instanceof SyntaxError)) {
      networkFailures.add(error);
    }
    throw error;
  }
}

/**
 * How many polls in a row a wait with no deadline lets fail for now before
 * it throws the last failure (waitForCheckout()).
 */
const CHECKOUT_WAIT_MAX_FAILURES = 10;

/**
 * Whether a failed poll is for now only, worth asking again until the
 * wait's deadline: our side (5xx), a rate limit, a poll that timed out, or
 * a request that never got an answer (networkFailures). The API's refusals
 * (a 401, a 404 and the like) and anything else (an answer that is not
 * JSON, a token that could not be had) are final.
 */
function failsForNow(error: unknown): boolean {
  if (error instanceof WebhooksCCError) {
    return (
      error.statusCode >= 500 || error instanceof RateLimitError || error instanceof TimeoutError
    );
  }
  return error instanceof Error && networkFailures.has(error);
}

/**
 * Whether an expired checkout link may still turn paid: one the person
 * opened, expired under CHECKOUT_LATE_PAYMENT_MS ago. A server from before
 * `opened` is given the benefit of the doubt.
 */
function mayStillBePaid(checkout: CheckoutLink): boolean {
  if (checkout.opened === false) return false;
  const expiredAt = Date.parse(checkout.expiresAt);
  return !Number.isFinite(expiredAt) || Date.now() - expiredAt < CHECKOUT_LATE_PAYMENT_MS;
}

function stripTrailingSlashes(url: string): string {
  let i = url.length;
  while (i > 0 && url[i - 1] === "/") i--;
  return i === url.length ? url : url.slice(0, i);
}
