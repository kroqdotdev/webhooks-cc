"use client";

import type { Database, Json } from "@/lib/supabase/database";
import type { Request } from "@/types/request";
import { deriveWebhookDetection } from "@/lib/webhook-detection";

type RequestRow = Pick<
  Database["public"]["Tables"]["requests"]["Row"],
  | "id"
  | "endpoint_id"
  | "method"
  | "path"
  | "headers"
  | "body"
  | "query_params"
  | "query_raw"
  | "content_type"
  | "ip"
  | "size"
  | "received_at"
>;

export interface GuestEndpointRecord {
  id: string;
  slug: string;
  isEphemeral?: boolean;
  expiresAt?: number;
  requestCount: number;
  /** Turned off by webhooks.cc: it captures nothing. */
  turnedOff?: boolean;
}

function parseMillis(timestamp: string | null): number | undefined {
  if (!timestamp) return undefined;
  const value = Date.parse(timestamp);
  return Number.isFinite(value) ? value : undefined;
}

function asStringRecord(value: Json): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => typeof item === "string")
  ) as Record<string, string>;
}

function normalizeRequest(row: RequestRow): Request {
  const receivedAt = parseMillis(row.received_at) ?? Date.now();
  const headers = asStringRecord(row.headers);
  const body = row.body ?? undefined;
  const detection = deriveWebhookDetection({
    headers,
    body,
    contentType: row.content_type ?? undefined,
  });
  return {
    _id: row.id,
    _creationTime: receivedAt,
    endpointId: row.endpoint_id,
    method: row.method,
    path: row.path,
    headers,
    body,
    queryParams: asStringRecord(row.query_params),
    queryRaw: row.query_raw ?? undefined,
    contentType: row.content_type ?? undefined,
    ip: row.ip,
    size: row.size,
    receivedAt,
    detectedProvider: detection.detectedProvider,
    detectedEvent: detection.detectedEvent,
  };
}

/** Error carrying the API's stable machine-readable `code` alongside the message. */
export class GuestApiError extends Error {
  constructor(
    message: string,
    public readonly code?: string
  ) {
    super(message);
    this.name = "GuestApiError";
  }
}

async function readJson<T>(response: Response): Promise<T> {
  const data = (await response.json().catch(() => null)) as
    (T & { error?: string; code?: string }) | { error?: string; code?: string } | null;

  if (!response.ok) {
    const message =
      data && typeof data === "object" && "error" in data && typeof data.error === "string"
        ? data.error
        : `Request failed (${response.status})`;
    const code =
      data && typeof data === "object" && "code" in data && typeof data.code === "string"
        ? data.code
        : undefined;
    throw new GuestApiError(message, code);
  }

  return data as T;
}

export async function createGuestDashboardEndpoint(): Promise<GuestEndpointRecord> {
  const response = await fetch("/api/go/endpoint", {
    method: "POST",
  });
  return readJson<GuestEndpointRecord>(response);
}

export async function fetchGuestDashboardEndpoint(
  slug: string
): Promise<GuestEndpointRecord | null> {
  const response = await fetch(`/api/go/endpoint/${encodeURIComponent(slug)}`);
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Failed to fetch endpoint (${response.status})`);
  }
  return response.json() as Promise<GuestEndpointRecord>;
}

export async function fetchGuestDashboardRequests(slug: string, limit: number): Promise<Request[]> {
  const response = await fetch(
    `/api/go/endpoint/${encodeURIComponent(slug)}/requests?limit=${limit}`
  );
  if (!response.ok) {
    throw new Error(`Failed to fetch requests (${response.status})`);
  }
  const rows = (await response.json()) as RequestRow[];
  return rows.map(normalizeRequest);
}
