"use client";

import type { Condition, MockResponse } from "@webhooks-cc/sdk";
import type { EmailField, Layout, ParsedEmail } from "@webhooks-cc/sdk/email";
import type { EmailCapture } from "@/lib/email-capture";
import type { EndpointSite } from "@/lib/site";
import type { ClickHouseRequest, Request } from "@/types/request";
import type { ReadProgress, RequestChanges } from "@/lib/recent-requests";
import { readLiveResponse } from "@/lib/live-response";

export type ResponseRuleCondition = Condition;

export interface ResponseRule {
  id?: string;
  name?: string;
  enabled?: boolean;
  logic?: "and" | "or";
  conditions: ResponseRuleCondition[];
  response: {
    status: number;
    body: string;
    headers: Record<string, string>;
    delay?: number;
  };
}

export interface DashboardEndpoint {
  id: string;
  slug: string;
  name?: string;
  url?: string;
  mockResponse?: {
    status: number;
    body: string;
    headers: Record<string, string>;
  };
  responseRules?: ResponseRule[];
  notificationUrl?: string | null;
  isEphemeral?: boolean;
  expiresAt?: number;
  createdAt: number;
  signingProvider?: string | null;
  hasSigningSecret?: boolean;
  signingHeader?: string | null;
  /** Address that delivers email here; null for endpoints without an owner. */
  emailAddress?: string | null;
  /** Show codes and links found in captured emails. */
  showEmailExtracts?: boolean;
  /** Which site's dashboard lists it (owner only to change); both addresses capture either way. */
  site?: EndpointSite;
  /** Named fields picked out of every email (owner only to change). */
  emailFields?: EmailField[];
  /** Forward captured requests and emails to forwardUrl (lib/forwarding). */
  forwardEnabled?: boolean;
  /** Owner only. */
  forwardUrl?: string | null;
  hasForwardSecret?: boolean;
  /** How many destinations captures go to. */
  destinationCount?: number;
  /** Which captured requests are forwarded. */
  forwardHttp?: boolean;
  forwardEmail?: boolean;
  /** "auto" picks from the URL. */
  forwardFormat?: ForwardFormatSetting;
  forwardAppendPath?: boolean;
  /** 0 (never), 3600 or 86400. */
  forwardRetrySeconds?: number;
  forwardKeepOrder?: boolean;
  /** Owner only: names with masked values. */
  forwardHeaders?: { name: string; value: string }[];
  /** The JSON body field that holds when the sender sent the request. */
  forwardSentField?: string | null;
  /** Days requests are kept here; null keeps them as long as the plan does. */
  retentionDays?: number | null;
  /** The longest retention this endpoint may have (its plan's). */
  retentionCapDays?: number;
  /** Requests are deleted once every delivery is settled. */
  deleteAfterDelivery?: boolean;
  /** The GitHub repository (`owner/name`) fix prompts open in (lib/fix-prompt.ts); owner only to change. */
  agentRepo?: string | null;
  /** How the endpoint reads its emails; the first that matches applies (owner only to change). */
  layouts?: Layout[];
  /** Layouts the plan uses; later ones are kept but not used. */
  layoutsCap?: number;
  /** The caller's own favourite (migration 00079); set on reads. */
  favorite?: boolean;
  /** Turned off by webhooks.cc: it captures and delivers nothing (migration 00114). */
  turnedOff?: boolean;
  /** When it was turned off; null while it is on. */
  turnedOffAt?: number | null;
}

/**
 * The endpoint the dashboard opens when the URL names none: the first
 * favourite, else the first endpoint. The switcher and the page share it so
 * they never show different endpoints.
 */
export function defaultDashboardEndpoint<T extends { slug: string; favorite?: boolean }>(
  endpoints: readonly T[]
): T | undefined {
  return endpoints.find((endpoint) => endpoint.favorite) ?? endpoints[0];
}

export type ForwardFormatSetting = "auto" | "as_received" | "json" | "chat";
export type DeliveryFormat =
  | "as_received"
  | "json"
  | "chat"
  | "template"
  | "postmark"
  | "sendgrid"
  | "mailgun"
  | "cloudmailin"
  | "sheets"
  | "file_drop";
export type DeliveryStatus = "pending" | "succeeded" | "failed" | "skipped";

export interface TeamEndpointShare {
  teamId: string;
  teamName: string;
}

export interface DashboardEndpointWithSharing extends DashboardEndpoint {
  sharedWith?: TeamEndpointShare[];
  fromTeam?: { teamId: string; teamName: string };
  fromTeams?: { teamId: string; teamName: string }[];
}

export interface DashboardEndpointsResponse {
  owned: DashboardEndpointWithSharing[];
  shared: DashboardEndpointWithSharing[];
}

const ENDPOINTS_CHANGED_EVENT = "dashboard:endpoints-changed";

function withAuthHeaders(accessToken: string, init?: RequestInit): RequestInit {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${accessToken}`);
  return {
    ...init,
    headers,
  };
}

async function readJson<T>(response: Response): Promise<T> {
  const data = (await response.json().catch(() => null)) as
    (T & { error?: string }) | { error?: string } | null;

  if (!response.ok) {
    const message =
      data && typeof data === "object" && "error" in data && typeof data.error === "string"
        ? data.error
        : `Request failed (${response.status})`;
    throw Object.assign(new Error(message), { status: response.status });
  }

  return data as T;
}

function toDashboardRequest(record: {
  id: string;
  endpointId: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
  bodyRaw?: string;
  queryParams: Record<string, string>;
  queryRaw?: string;
  contentType?: string;
  ip: string;
  size: number;
  receivedAt: number;
  signatureVerified?: boolean | null;
  signatureError?: string | null;
  signingProvider?: string | null;
  responseStatus?: number | null;
  responseRule?: string | null;
  detectedProvider?: string | null;
  detectedEvent?: string | null;
  kind?: "http" | "email";
  email?: EmailCapture | null;
  parsed?: ParsedEmail | null;
  liveResponse?: unknown;
}): Request {
  return {
    _id: record.id,
    _creationTime: record.receivedAt,
    endpointId: record.endpointId,
    method: record.method,
    path: record.path,
    headers: record.headers,
    body: record.body,
    bodyRaw: record.bodyRaw,
    queryParams: record.queryParams,
    queryRaw: record.queryRaw,
    contentType: record.contentType,
    ip: record.ip,
    size: record.size,
    receivedAt: record.receivedAt,
    signatureVerified: record.signatureVerified ?? null,
    signatureError: record.signatureError ?? null,
    signingProvider: record.signingProvider ?? null,
    responseStatus: record.responseStatus ?? null,
    responseRule: record.responseRule ?? null,
    detectedProvider: record.detectedProvider ?? null,
    detectedEvent: record.detectedEvent ?? null,
    kind: record.kind ?? "http",
    email: record.email ?? null,
    ...(record.parsed !== undefined ? { parsed: record.parsed } : {}),
    ...(record.liveResponse != null ? { liveResponse: readLiveResponse(record.liveResponse) } : {}),
  };
}

/**
 * Delivers a sample email to the endpoint (see app/api/send-test-email); with
 * `template` (a layout template's id), that template's sample email.
 */
export async function sendTestEmail(
  accessToken: string,
  slug: string,
  template?: string
): Promise<{ status: "captured"; requestId: string | null }> {
  const response = await fetch(
    "/api/send-test-email",
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(template ? { slug, template } : { slug }),
    })
  );
  return readJson<{ status: "captured"; requestId: string | null }>(response);
}

export interface DeliveryAttempt {
  /** When the result was recorded: the end of the try. It started durationMs earlier. */
  attemptedAt: number;
  status: number | null;
  durationMs: number;
  error: string | null;
  responseExcerpt: string | null;
}

/** One forwarded copy of a captured request, with its tries (newest first). */
/** Where a delivery went, as the log names it; null for deliveries from before destinations. */
export interface DeliveryDestinationRef {
  id: string;
  name: string | null;
  url: string;
}

export interface RequestDelivery {
  id: string;
  requestId: string;
  kind: "http" | "email";
  status: DeliveryStatus;
  destination: DeliveryDestinationRef | null;
  attempts: number;
  createdAt: number;
  finishedAt: number | null;
  nextAttemptAt: number | null;
  lastStatus: number | null;
  lastError: string | null;
  /** Recorded with the first try; null while queued. */
  format: DeliveryFormat | null;
  /** Host and path (host only for chat webhooks and for team members); null while queued. */
  target: string | null;
  /** The sender's own timestamp and where it was read. */
  senderAt: number | null;
  senderSource: string | null;
  attemptLog: DeliveryAttempt[];
}

/** @deprecated Use RequestDelivery: deliveries carry HTTP requests too. */
export type EmailDelivery = RequestDelivery;

/** One row of an endpoint's delivery log. */
export interface LogDelivery {
  id: string;
  requestId: string;
  kind: "http" | "email";
  status: DeliveryStatus;
  destination: DeliveryDestinationRef | null;
  attempts: number;
  createdAt: number;
  finishedAt: number | null;
  lastStatus: number | null;
  lastError: string | null;
  lastDurationMs: number | null;
  subject: string | null;
  method: string | null;
  path: string | null;
  receivedAt: number | null;
  nextAttemptAt: number | null;
  format: DeliveryFormat | null;
  senderAt: number | null;
  senderSource: string | null;
  /** Pass as `before` for older rows. */
  cursor: string;
}

export interface DeliverySummary {
  last24h: { delivered: number; failed: number };
  /** Queued or retrying now. */
  pending: number;
  /** Among the deliveries still kept. */
  failed: number;
  total: number;
}

export type DeliveryLogFilter = "all" | "pending" | "failed" | "skipped";

export interface ForwardTestResult {
  status: number | null;
  durationMs: number;
  excerpt: string | null;
  error: string | null;
  delivered: boolean;
  /** Nothing had arrived yet, so a sample was sent. */
  sample: boolean;
  kind: "http" | "email";
  format: DeliveryFormat;
  /** The URL the test went to, path appended where it applies. */
  url: string;
  target: string | null;
  request: { method: string; path: string; subject: string | null; receivedAt: number };
  sender: { at: number; source: string; wholeSeconds: boolean } | null;
}

const endpointPath = (slug: string) => `/api/endpoints/${encodeURIComponent(slug)}`;

export interface ResponsePreviewResult {
  rule: { index: number; name: string | null } | null;
  response: { status: number; headers: Record<string, string>; body: string; delay: number } | null;
  unknownPlaceholders: string[];
  email: boolean;
  request: {
    id: string | null;
    method: string;
    path: string;
    receivedAt: number;
    sample: boolean;
  };
}

/**
 * What a sender would get back for a captured request (the newest HTTP
 * request when `requestId` is left out), with the given unsaved settings or
 * the saved ones.
 */
export async function previewResponses(
  accessToken: string,
  slug: string,
  settings: {
    requestId?: string | null;
    mockResponse?: MockResponse | null;
    responseRules?: ResponseRule[] | null;
  },
  signal?: AbortSignal
): Promise<ResponsePreviewResult> {
  const response = await fetch(
    `${endpointPath(slug)}/responses/preview`,
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(settings.requestId ? { requestId: settings.requestId } : {}),
        ...("mockResponse" in settings ? { mockResponse: settings.mockResponse } : {}),
        ...("responseRules" in settings ? { responseRules: settings.responseRules } : {}),
      }),
      signal,
    })
  );
  return readJson<ResponsePreviewResult>(response);
}

/** Adds a ready-made layout (lib/layout-templates.ts) to the end of the endpoint's layouts. */
export async function addLayoutTemplate(
  accessToken: string,
  slug: string,
  template: string
): Promise<{ layoutId: string }> {
  const response = await fetch(
    `${endpointPath(slug)}/layouts/template`,
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ template }),
    })
  );
  return readJson<{ layoutId: string }>(response);
}

export async function fetchForwardSecret(accessToken: string, slug: string): Promise<string> {
  const response = await fetch(`${endpointPath(slug)}/forwarding`, withAuthHeaders(accessToken));
  return (await readJson<{ secret: string }>(response)).secret;
}

export async function rotateForwardSecret(accessToken: string, slug: string): Promise<string> {
  const response = await fetch(
    `${endpointPath(slug)}/forwarding`,
    withAuthHeaders(accessToken, { method: "POST" })
  );
  return (await readJson<{ secret: string }>(response)).secret;
}

export async function sendForwardTest(
  accessToken: string,
  slug: string,
  kind?: "http" | "email"
): Promise<ForwardTestResult> {
  const response = await fetch(
    `${endpointPath(slug)}/forwarding/test`,
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(kind ? { kind } : {}),
    })
  );
  return readJson<ForwardTestResult>(response);
}

export async function fetchDeliveryLog(
  accessToken: string,
  slug: string,
  options: {
    limit?: number;
    status?: DeliveryLogFilter;
    before?: string | null;
    destinationId?: string | null;
  } = {}
): Promise<LogDelivery[]> {
  // URLSearchParams encodes the "+" in a cursor's offset.
  const params = new URLSearchParams({
    limit: String(options.limit ?? 50),
    status: options.status ?? "all",
  });
  if (options.before) params.set("before", options.before);
  if (options.destinationId) params.set("destination", options.destinationId);
  const response = await fetch(
    `${endpointPath(slug)}/deliveries?${params.toString()}`,
    withAuthHeaders(accessToken)
  );
  return readJson<LogDelivery[]>(response);
}

/** The endpoint's delivery counts, or with `destinationId` that destination's alone. */
export async function fetchDeliverySummary(
  accessToken: string,
  slug: string,
  destinationId: string | null = null
): Promise<DeliverySummary> {
  const query = destinationId ? `?destination=${encodeURIComponent(destinationId)}` : "";
  const response = await fetch(
    `${endpointPath(slug)}/deliveries/summary${query}`,
    withAuthHeaders(accessToken)
  );
  return readJson<DeliverySummary>(response);
}

export class ForwardingOffError extends Error {}

export type DestinationFormatSetting =
  | "auto"
  | "as_received"
  | "json"
  | "chat"
  | "template"
  | "postmark"
  | "sendgrid"
  | "mailgun"
  | "cloudmailin"
  | "sheets"
  | "file_drop";

/** Where an endpoint's captures go (lib/supabase/destinations.ts). */
export interface DashboardDestination {
  id: string;
  position: number;
  name: string | null;
  enabled: boolean;
  url: string;
  hasSecret: boolean;
  /** Whether a Mailgun signing key is saved (never the key). */
  hasMailgunSigningKey?: boolean;
  /** Whether a file drop's password, private key or secret key is saved (never the secret). */
  hasDropSecret?: boolean;
  http: boolean;
  email: boolean;
  format: DestinationFormatSetting;
  filter: { logic: "and" | "or"; conditions: Condition[] } | null;
  bodyTemplate: unknown;
  messageTemplate: string | null;
  /** Names and masked values. */
  headers: { name: string; value: string }[];
  appendPath: boolean;
  retrySeconds: number;
  keepOrder: boolean;
  sentField: string | null;
  throttleSeconds: number;
  delaySeconds: number;
  /** How an email's stored attachments travel. */
  attachments?: "links" | "inline" | "none";
  /** Settings of a Google Sheets destination, or a file drop. */
  config?: SheetsDestinationConfig | FileDropDestinationConfig | null;
  role: "forward" | "notify" | null;
  createdAt: number;
  updatedAt: number;
  summary?: {
    last24h: { delivered: number; failed: number; skipped: number };
    pending: number;
  };
}

/** Fields to create or change; header values left null keep what is stored. */
export type DestinationInput = Partial<
  Omit<
    DashboardDestination,
    | "id"
    | "hasSecret"
    | "hasMailgunSigningKey"
    | "hasDropSecret"
    | "headers"
    | "role"
    | "createdAt"
    | "updatedAt"
    | "summary"
  >
> & {
  headers?: { name: string; value: string | null }[];
  /** For format "mailgun": a new key to sign with, or null to remove it. */
  mailgunSigningKey?: string | null;
  /** For format "file_drop": the password, private key or S3 secret key (write only). */
  dropSecret?: { password?: string; privateKey?: string; secretAccessKey?: string } | null;
};

export async function fetchDestinations(
  accessToken: string,
  slug: string,
  options: { summary?: boolean } = {}
): Promise<DashboardDestination[]> {
  const response = await fetch(
    `${endpointPath(slug)}/destinations${options.summary ? "?summary=true" : ""}`,
    withAuthHeaders(accessToken)
  );
  return readJson<DashboardDestination[]>(response);
}

export async function createDestination(
  accessToken: string,
  slug: string,
  /** A file drop has no URL: its address comes from its config. */
  input: DestinationInput & { url?: string }
): Promise<DashboardDestination> {
  const response = await fetch(
    `${endpointPath(slug)}/destinations`,
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    })
  );
  return readJson<DashboardDestination>(response);
}

export async function updateDestination(
  accessToken: string,
  slug: string,
  id: string,
  input: DestinationInput
): Promise<DashboardDestination> {
  const response = await fetch(
    `${endpointPath(slug)}/destinations/${encodeURIComponent(id)}`,
    withAuthHeaders(accessToken, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    })
  );
  return readJson<DashboardDestination>(response);
}

export async function deleteDestination(
  accessToken: string,
  slug: string,
  id: string
): Promise<void> {
  const response = await fetch(
    `${endpointPath(slug)}/destinations/${encodeURIComponent(id)}`,
    withAuthHeaders(accessToken, { method: "DELETE" })
  );
  await readJson<{ deleted: boolean }>(response);
}

export async function reorderDestinations(
  accessToken: string,
  slug: string,
  ids: string[]
): Promise<DashboardDestination[]> {
  const response = await fetch(
    `${endpointPath(slug)}/destinations/order`,
    withAuthHeaders(accessToken, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
    })
  );
  return readJson<DashboardDestination[]>(response);
}

export async function fetchDestinationSecret(
  accessToken: string,
  slug: string,
  id: string
): Promise<string> {
  const response = await fetch(
    `${endpointPath(slug)}/destinations/${encodeURIComponent(id)}/secret`,
    withAuthHeaders(accessToken)
  );
  return (await readJson<{ secret: string }>(response)).secret;
}

export async function rotateDestinationSecret(
  accessToken: string,
  slug: string,
  id: string
): Promise<string> {
  const response = await fetch(
    `${endpointPath(slug)}/destinations/${encodeURIComponent(id)}/secret`,
    withAuthHeaders(accessToken, { method: "POST" })
  );
  return (await readJson<{ secret: string }>(response)).secret;
}

export async function sendDestinationTest(
  accessToken: string,
  slug: string,
  id: string,
  options: { kind?: "http" | "email"; requestId?: string } = {}
): Promise<ForwardTestResult & { filterPasses: boolean }> {
  const response = await fetch(
    `${endpointPath(slug)}/destinations/${encodeURIComponent(id)}/test`,
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(options),
    })
  );
  return readJson<ForwardTestResult & { filterPasses: boolean }>(response);
}

export interface DestinationPreviewResult {
  request: {
    id: string | null;
    kind: "http" | "email";
    method: string;
    path: string;
    subject: string | null;
    receivedAt: number;
    sample: boolean;
  };
  /** Whether the destination takes this kind at all. */
  takesKind: boolean;
  /** Whether its filter lets the request through. */
  filterPasses: boolean;
  format: DeliveryFormat;
  delivery: {
    method: string;
    url: string;
    headers: Record<string, string>;
    body: string | null;
    bodyBase64: string | null;
  } | null;
  /** Why nothing would be sent (a template that cannot be filled in, a path that escapes). */
  error: string | null;
}

/** A dry run of a destination (saved, unsaved changes, or both) against a captured request. */
export async function previewDestination(
  accessToken: string,
  slug: string,
  body: { destinationId?: string; destination?: DestinationInput; requestId?: string | null },
  signal?: AbortSignal
): Promise<DestinationPreviewResult> {
  const response = await fetch(
    `${endpointPath(slug)}/destinations/preview`,
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, requestId: body.requestId ?? undefined }),
      signal,
    })
  );
  return readJson<DestinationPreviewResult>(response);
}

/** Queues every failed delivery again, oldest first. Throws ForwardingOffError on 409. */
export async function redeliverAllFailed(
  accessToken: string,
  slug: string,
  destinationId: string | null = null
): Promise<{ queued: number }> {
  const query = destinationId ? `?destination=${encodeURIComponent(destinationId)}` : "";
  const response = await fetch(
    `${endpointPath(slug)}/deliveries/redeliver-failed${query}`,
    withAuthHeaders(accessToken, { method: "POST" })
  );
  if (response.status === 409) {
    const data = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new ForwardingOffError(data?.error ?? "Turn forwarding on first.");
  }
  return readJson<{ queued: number }>(response);
}

/** What unsaved named fields find in the endpoint's newest email (or `requestId`). */
export interface EmailFieldsPreview {
  problems: string[];
  request: { id: string; subject: string | null; receivedAt: number } | null;
  values: Record<string, string | null> | null;
}

export async function previewEmailFields(
  accessToken: string,
  slug: string,
  emailFields: EmailField[],
  requestId?: string
): Promise<EmailFieldsPreview> {
  const response = await fetch(
    `/api/endpoints/${encodeURIComponent(slug)}/email-fields/preview`,
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ emailFields, ...(requestId ? { requestId } : {}) }),
    })
  );
  return readJson<EmailFieldsPreview>(response);
}

export interface LayoutsPreview {
  problems: string[];
  layoutsCap: number;
  request: { id: string; subject: string | null; receivedAt: number } | null;
  parsed: ParsedEmail | null;
}

/** What layouts (the saved ones when left out) find in an email; no pages are used. */
export async function previewLayouts(
  accessToken: string,
  slug: string,
  layouts?: Layout[],
  requestId?: string
): Promise<LayoutsPreview> {
  const response = await fetch(
    `/api/endpoints/${encodeURIComponent(slug)}/layouts/preview`,
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(layouts ? { layouts } : {}),
        ...(requestId ? { requestId } : {}),
      }),
    })
  );
  return readJson<LayoutsPreview>(response);
}

/**
 * What an opened email needs from the server: its named field values (RE2
 * runs there; null when the endpoint has none) and its whole parsed result
 * (lists carry only a summary).
 */
export async function fetchEmailDetails(
  accessToken: string,
  requestId: string
): Promise<{ emailFields: Record<string, string | null> | null; parsed: ParsedEmail | null }> {
  const response = await fetch(
    `/api/requests/${encodeURIComponent(requestId)}?extracts=true`,
    withAuthHeaders(accessToken)
  );
  const data = await readJson<{
    emailFields?: Record<string, string | null> | null;
    parsed?: ParsedEmail | null;
  }>(response);
  return { emailFields: data.emailFields ?? null, parsed: data.parsed ?? null };
}

/** The exact message from object storage (emails with `stored`). */
export async function fetchRawEmail(
  accessToken: string,
  requestId: string
): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(
    `/api/requests/${encodeURIComponent(requestId)}/raw`,
    withAuthHeaders(accessToken)
  );
  if (!response.ok) {
    throw new Error(
      response.status === 404 ? "The message is no longer kept." : "Download failed."
    );
  }
  return new Uint8Array(await response.arrayBuffer());
}

/** One attachment of a stored email, with the name to save it under. */
export async function fetchAttachment(
  accessToken: string,
  requestId: string,
  index: number
): Promise<{ blob: Blob; filename: string }> {
  const response = await fetch(
    `/api/requests/${encodeURIComponent(requestId)}/attachments/${index}`,
    withAuthHeaders(accessToken)
  );
  if (!response.ok) {
    throw new Error(
      response.status === 404 ? "The attachment is no longer kept." : "Download failed."
    );
  }
  const disposition = response.headers.get("content-disposition") ?? "";
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  const plain = /filename="([^"]*)"/i.exec(disposition)?.[1];
  let filename = plain || `attachment-${index + 1}`;
  if (encoded) {
    try {
      filename = decodeURIComponent(encoded);
    } catch {
      // keep the plain name
    }
  }
  return { blob: await response.blob(), filename };
}

export async function fetchRequestDeliveries(
  accessToken: string,
  requestId: string
): Promise<RequestDelivery[]> {
  const response = await fetch(
    `/api/requests/${encodeURIComponent(requestId)}/deliveries`,
    withAuthHeaders(accessToken)
  );
  return readJson<RequestDelivery[]>(response);
}

/**
 * Forwards the request again with the current settings: to one destination,
 * or to every destination that takes its kind. Throws ForwardingOffError on 409.
 */
export async function redeliverRequest(
  accessToken: string,
  requestId: string,
  destinationId: string | null = null
): Promise<void> {
  const response = await fetch(
    `/api/requests/${encodeURIComponent(requestId)}/deliveries`,
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(destinationId ? { destinationId } : {}),
    })
  );
  if (response.status === 409) {
    const data = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new ForwardingOffError(data?.error ?? "Turn forwarding on first.");
  }
  await readJson<{ id: string }>(response);
}

/** A share link of a request (migration 00062). */
export interface RequestShareLink {
  id: string;
  token: string;
  createdAt: number;
  expiresAt: number;
  redactedHeaders: string[];
}

/** The user's live share links for one request. */
export async function fetchRequestShares(
  accessToken: string,
  requestId: string
): Promise<RequestShareLink[]> {
  const response = await fetch(
    `/api/requests/${encodeURIComponent(requestId)}/shares`,
    withAuthHeaders(accessToken)
  );
  return readJson<RequestShareLink[]>(response);
}

export async function createRequestShare(
  accessToken: string,
  requestId: string,
  options: { expiresInDays: number; hideSensitive: boolean }
): Promise<RequestShareLink> {
  const response = await fetch(
    `/api/requests/${encodeURIComponent(requestId)}/shares`,
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(options),
    })
  );
  return readJson<RequestShareLink>(response);
}

export async function revokeRequestShare(accessToken: string, shareId: string): Promise<void> {
  const response = await fetch(
    `/api/request-shares/${encodeURIComponent(shareId)}`,
    withAuthHeaders(accessToken, { method: "DELETE" })
  );
  // 404: already revoked or expired, which is what the user asked for.
  if (!response.ok && response.status !== 404) await readJson<unknown>(response);
}

/** One captured request by id, for opening a delivery whose request the list has not loaded. */
export async function fetchDashboardRequestById(
  accessToken: string,
  requestId: string
): Promise<Request | null> {
  const response = await fetch(
    `/api/requests/${encodeURIComponent(requestId)}`,
    withAuthHeaders(accessToken)
  );
  if (response.status === 404) return null;
  return toDashboardRequest(await readJson<Parameters<typeof toDashboardRequest>[0]>(response));
}

export async function fetchDashboardEndpoints(
  accessToken: string,
  init?: RequestInit
): Promise<DashboardEndpointsResponse> {
  const response = await fetch("/api/endpoints", withAuthHeaders(accessToken, init));
  return readJson<DashboardEndpointsResponse>(response);
}

export async function fetchDashboardEndpoint(
  accessToken: string,
  slug: string
): Promise<DashboardEndpoint> {
  const response = await fetch(
    `/api/endpoints/${encodeURIComponent(slug)}`,
    withAuthHeaders(accessToken)
  );
  return readJson<DashboardEndpoint>(response);
}

export async function createDashboardEndpoint(
  accessToken: string,
  body: Record<string, unknown>
): Promise<DashboardEndpoint> {
  const response = await fetch(
    "/api/endpoints",
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
  return readJson<DashboardEndpoint>(response);
}

export async function claimGuestEndpointForUser(
  accessToken: string,
  slug: string
): Promise<DashboardEndpoint | null> {
  const response = await fetch(
    "/api/endpoints/claim",
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug }),
    })
  );
  if (response.status === 404) return null;
  return readJson<DashboardEndpoint>(response);
}

export async function updateDashboardEndpoint(
  accessToken: string,
  slug: string,
  body: Record<string, unknown>
): Promise<DashboardEndpoint> {
  const response = await fetch(
    `/api/endpoints/${encodeURIComponent(slug)}`,
    withAuthHeaders(accessToken, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
  return readJson<DashboardEndpoint>(response);
}

export async function setDashboardEndpointFavorite(
  accessToken: string,
  slug: string,
  favorite: boolean
): Promise<void> {
  const response = await fetch(
    `/api/endpoints/${encodeURIComponent(slug)}/favorite`,
    withAuthHeaders(accessToken, { method: favorite ? "PUT" : "DELETE" })
  );
  await readJson(response);
}

export async function deleteDashboardEndpoint(accessToken: string, slug: string): Promise<void> {
  const response = await fetch(
    `/api/endpoints/${encodeURIComponent(slug)}`,
    withAuthHeaders(accessToken, {
      method: "DELETE",
    })
  );

  if (!response.ok) {
    await readJson(response);
  }
}

type RequestRecordJson = Parameters<typeof toDashboardRequest>[0];

export async function fetchDashboardRequests(
  accessToken: string,
  slug: string,
  limit: number = 50,
  kind?: "http" | "email"
): Promise<Request[]> {
  const response = await fetch(
    `/api/endpoints/${encodeURIComponent(slug)}/requests?limit=${limit}${kind ? `&kind=${kind}` : ""}`,
    withAuthHeaders(accessToken)
  );
  const records = await readJson<RequestRecordJson[]>(response);

  return records.map(toDashboardRequest);
}

/** `response`, calling `onBytes` for every part of its body as it arrives. */
function watchBody(response: Response, onBytes: () => void): Response {
  if (!response.body) return response;
  const watched = response.body.pipeThrough(
    new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(part, controller) {
        onBytes();
        controller.enqueue(part);
      },
    })
  );
  return new Response(watched, response);
}

/**
 * The newest page for the live list: with `have` only what the caller does
 * not hold (lib/recent-requests.ts), with null all of it. A server from
 * before `have` answers with all of it either way.
 */
export async function fetchDashboardRecentRequests(
  accessToken: string,
  slug: string,
  limit: number,
  have: string | null,
  signal?: AbortSignal,
  onProgress?: ReadProgress
): Promise<Request[] | RequestChanges<Request>> {
  const answered = await fetch(
    `/api/endpoints/${encodeURIComponent(slug)}/requests?limit=${limit}${have === null ? "" : `&have=${have}`}`,
    // Chrome sends a second GET of the same address only once the first has
    // its answer, or after 20 seconds: a read beside a hung one would wait
    // with it. Not when neither may use the cache.
    withAuthHeaders(accessToken, { signal, cache: "no-store" })
  );
  onProgress?.(true);
  const response = watchBody(answered, () => onProgress?.(true));
  const answer = await readJson<RequestRecordJson[] | RequestChanges<RequestRecordJson> | null>(
    response
  );
  // The connection ended before the answer did.
  if (!answer) throw new Error("The answer was cut short");
  onProgress?.(false);
  return Array.isArray(answer)
    ? answer.map(toDashboardRequest)
    : { recent: answer.recent, requests: answer.requests.map(toDashboardRequest) };
}

/** One page of a search: what matched, and how far back the search read. */
export interface DashboardSearchPage {
  requests: ClickHouseRequest[];
  /** Whether the whole range was read. When false, `cursor` continues it. */
  complete: boolean;
  /** How far back the search read (epoch ms), when the server said. */
  searchedUntil: number | null;
  /** Send back with the same params to continue; null when complete. */
  cursor: string | null;
}

/** The account already runs as many searches as it may (another tab, or an agent). */
export class SearchBusyError extends Error {
  constructor(readonly retryAfterSeconds: number | null) {
    super("search_busy");
    this.name = "SearchBusyError";
  }
}

/** Whether a fetch failed because its signal was aborted. */
export function isAbortError(err: unknown): boolean {
  return (
    typeof err === "object" && err !== null && "name" in err && (err as Error).name === "AbortError"
  );
}

function searchUrl(path: string, params: Record<string, string>): string {
  const url = new URL(path, window.location.origin);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  // The dashboard pages with the cursor, which gets the short time budget;
  // without this the server takes the caller for an older client and reads
  // for much longer before it answers.
  url.searchParams.set("paged", "true");
  return url.toString();
}

/** The longest a busy search waits before its one retry. */
const SEARCH_BUSY_MAX_WAIT_MS = 3000;
const SEARCH_BUSY_DEFAULT_WAIT_MS = 1000;

/** Waits, or rejects with an AbortError as soon as the signal aborts. */
function abortableWait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = () => new DOMException("The operation was aborted.", "AbortError");
    if (signal?.aborted) return reject(aborted());
    const onAbort = () => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The account's other searches (another tab, an agent) usually finish within
 * a moment, so a busy answer is tried once more after the wait the server
 * names (3 s at most) before the caller hears about it.
 */
async function retryOnceWhenBusy<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof SearchBusyError)) throw err;
    const waitMs =
      err.retryAfterSeconds === null
        ? SEARCH_BUSY_DEFAULT_WAIT_MS
        : Math.min(err.retryAfterSeconds * 1000, SEARCH_BUSY_MAX_WAIT_MS);
    await abortableWait(waitMs, signal);
    return run();
  }
}

async function throwIfSearchBusy(response: Response): Promise<void> {
  if (response.status !== 429) return;
  const data = (await response
    .clone()
    .json()
    .catch(() => null)) as { error?: string } | null;
  if (data?.error !== "search_busy") return;
  const retryAfter = Number(response.headers.get("Retry-After"));
  throw new SearchBusyError(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null);
}

/** Reads the X-Search-* headers of a search answer. */
export function readSearchProgress(headers: Headers): Omit<DashboardSearchPage, "requests"> {
  const cursor = headers.get("X-Search-Cursor");
  const until = headers.get("X-Search-Searched-Until");
  const untilMs = until === null || until === "" ? NaN : Number(until);
  return {
    // A server from before bounded search sends no header and read everything.
    complete: headers.get("X-Search-Complete") !== "false",
    searchedUntil: Number.isFinite(untilMs) ? untilMs : null,
    cursor: cursor ? cursor : null,
  };
}

export async function fetchDashboardSearch(
  accessToken: string,
  params: Record<string, string>,
  signal?: AbortSignal
): Promise<DashboardSearchPage> {
  return retryOnceWhenBusy(async () => {
    const response = await fetch(
      searchUrl("/api/search/requests", params),
      withAuthHeaders(accessToken, { signal })
    );
    await throwIfSearchBusy(response);
    const requests = await readJson<ClickHouseRequest[]>(response);
    return { requests, ...readSearchProgress(response.headers) };
  }, signal);
}

export async function fetchDashboardSearchCount(
  accessToken: string,
  params: Record<string, string>,
  signal?: AbortSignal
): Promise<{ count: number; exact: boolean }> {
  return retryOnceWhenBusy(async () => {
    const response = await fetch(
      searchUrl("/api/search/requests/count", params),
      withAuthHeaders(accessToken, { signal })
    );
    await throwIfSearchBusy(response);
    const data = await readJson<{ count: number; exact?: boolean }>(response);
    // Only an explicit false is a lower bound.
    return { count: data.count, exact: data.exact !== false };
  }, signal);
}

export function emitDashboardEndpointsChanged() {
  window.dispatchEvent(new Event(ENDPOINTS_CHANGED_EVENT));
}

export function subscribeDashboardEndpointsChanged(callback: () => void) {
  window.addEventListener(ENDPOINTS_CHANGED_EVENT, callback);
  return () => window.removeEventListener(ENDPOINTS_CHANGED_EVENT, callback);
}

export interface DashboardAlertSettings {
  enabled: boolean;
  fieldFailures: number | null;
  fieldFailureShare: number | null;
  requiredFields: string[] | null;
  silenceHours: number | null;
  destinationFailures: boolean;
  notifyEmail: boolean;
  notifyDestinationIds: string[];
}

export interface DashboardAlertEvent {
  id: string;
  kind: "fields" | "silence" | "destination";
  subject: string | null;
  openedAt: number;
  resolvedAt: number | null;
  details: Record<string, unknown>;
}

export async function fetchAlerts(
  accessToken: string,
  slug: string
): Promise<{ settings: DashboardAlertSettings; events: DashboardAlertEvent[] }> {
  const response = await fetch(
    `/api/endpoints/${encodeURIComponent(slug)}/alerts`,
    withAuthHeaders(accessToken)
  );
  return readJson(response);
}

export async function saveAlerts(
  accessToken: string,
  slug: string,
  settings: Partial<DashboardAlertSettings>
): Promise<DashboardAlertSettings> {
  const response = await fetch(
    `/api/endpoints/${encodeURIComponent(slug)}/alerts`,
    withAuthHeaders(accessToken, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(settings),
    })
  );
  return (await readJson<{ settings: DashboardAlertSettings }>(response)).settings;
}

/** Sends an endpoint's requests in a time range through its destinations again. */
export async function replayEndpoint(
  accessToken: string,
  slug: string,
  range: { since?: number; until?: number; kind?: "email" | "http" }
): Promise<{ requests: number; queued: number }> {
  const response = await fetch(
    `/api/endpoints/${encodeURIComponent(slug)}/replay`,
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(range),
    })
  );
  return readJson(response);
}

/** Sends one request through its endpoint's destinations again. */
export async function replayRequest(accessToken: string, requestId: string): Promise<boolean> {
  const response = await fetch(
    `/api/requests/${encodeURIComponent(requestId)}/replay`,
    withAuthHeaders(accessToken, { method: "POST" })
  );
  return (await readJson<{ queued: boolean }>(response)).queued;
}

/** A file drop's settings (lib/drops/config.ts); its secret is never here. */
export interface FileDropDestinationConfig {
  protocol: "sftp" | "ftp" | "ftps" | "s3";
  host?: string | null;
  port?: number | null;
  username?: string | null;
  folder: string;
  hostKey?: string | null;
  tlsFingerprint?: string | null;
  endpoint?: string | null;
  region?: string | null;
  bucket?: string | null;
  accessKeyId?: string | null;
  file: "csv" | "json" | "xml";
  rows: "email" | "line_items";
  columns: { header: string; value: string }[];
  prefix: string;
  batch: boolean;
}

/** Connects to a saved file drop and writes its test file. */
export async function testFileDrop(
  accessToken: string,
  slug: string,
  id: string
): Promise<{ ok: boolean; error?: string; file?: string; hostKey?: string | null }> {
  const response = await fetch(
    `${endpointPath(slug)}/destinations/${encodeURIComponent(id)}/test`,
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    })
  );
  return readJson<{ ok: boolean; error?: string; file?: string; hostKey?: string | null }>(
    response
  );
}

export interface SheetsDestinationConfig {
  connectionId: string;
  spreadsheetId: string;
  sheet: string;
  rows: "email" | "line_items";
  columns: { header: string; value: string }[];
}

export interface GoogleConnectionsInfo {
  /** Google Sheets is set up on this server. */
  available: boolean;
  connections: { id: string; email: string | null; createdAt: number }[];
}

export async function fetchGoogleConnections(accessToken: string): Promise<GoogleConnectionsInfo> {
  const response = await fetch(
    "/api/integrations/google/connections",
    withAuthHeaders(accessToken)
  );
  return readJson(response);
}

/** The Google consent URL; the browser comes back to `returnTo`. */
export async function startGoogleConnect(accessToken: string, returnTo: string): Promise<string> {
  const response = await fetch(
    "/api/integrations/google/start",
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ returnTo }),
    })
  );
  return (await readJson<{ url: string }>(response)).url;
}

/** A spreadsheet's tabs, in order. */
export async function fetchSpreadsheetTabs(
  accessToken: string,
  connectionId: string,
  spreadsheetId: string
): Promise<string[]> {
  const params = new URLSearchParams({ connectionId, spreadsheetId });
  const response = await fetch(
    `/api/integrations/google/spreadsheets?${params}`,
    withAuthHeaders(accessToken)
  );
  return (await readJson<{ tabs: string[] }>(response)).tabs;
}

export async function createGoogleSpreadsheet(
  accessToken: string,
  input: {
    connectionId: string;
    title?: string;
    spreadsheetId?: string;
    sheet: string;
    headers: string[];
    /** The headers this destination wrote before, which may be replaced. */
    previousHeaders?: string[];
  }
): Promise<{ id: string; url?: string; headerWritten?: boolean }> {
  const response = await fetch(
    "/api/integrations/google/spreadsheets",
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    })
  );
  return readJson(response);
}

/**
 * The URL of Google's Drive picker for a connection's account, to open in a
 * pop-up; the pick comes back on a BroadcastChannel with `nonce`.
 */
export async function startDrivePick(
  accessToken: string,
  connectionId: string,
  nonce: string
): Promise<string> {
  const response = await fetch(
    "/api/integrations/google/pick",
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ connectionId, nonce }),
    })
  );
  return (await readJson<{ url: string }>(response)).url;
}

/** AI setup and repair for an endpoint (app/api/endpoints/[slug]/layouts/assist). */
export interface AiAssistInfo {
  /** The server can make assists. */
  offered: boolean;
  /** Turned off for now by staff (offered is then false). Absent from older servers. */
  paused?: boolean;
  /** Assists the plan has in a rolling 30 days, and used of them. */
  allowed: number;
  used: number;
  /** When the oldest counted assist stops counting (ISO time); null when none is counted. */
  nextAt?: string | null;
}

export type AiAssistAsk =
  | { kind: "field"; name: string; description: string }
  | { kind: "layout"; description: string }
  | { kind: "repair"; field: EmailField };

export interface AiAssistResult extends AiAssistInfo {
  /** Fields that found a value in every sample, with those values. */
  fields: { field: EmailField; values: string[] }[];
  match: Condition | null;
  layoutName: string | null;
  /** Proposals dropped because they missed a sample or did not compile. */
  dropped: number;
}

export async function fetchAiAssists(accessToken: string, slug: string): Promise<AiAssistInfo> {
  const response = await fetch(
    `${endpointPath(slug)}/layouts/assist`,
    withAuthHeaders(accessToken, { cache: "no-store" })
  );
  return readJson<AiAssistInfo>(response);
}

export async function askAiAssist(
  accessToken: string,
  slug: string,
  input: { ask: AiAssistAsk; requestIds: string[]; consent: true }
): Promise<AiAssistResult> {
  const response = await fetch(
    `${endpointPath(slug)}/layouts/assist`,
    withAuthHeaders(accessToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    })
  );
  return readJson<AiAssistResult>(response);
}
