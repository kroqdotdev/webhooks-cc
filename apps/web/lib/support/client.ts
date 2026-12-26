"use client";

/**
 * Browser calls to the support and ops routes, with the session's bearer
 * token. Errors carry the route's own message, which is written for people.
 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export async function apiFetch<T>(
  token: string | null | undefined,
  path: string,
  init: RequestInit & { json?: unknown } = {}
): Promise<T> {
  if (!token) throw new ApiError("You are signed out. Sign in again.", 401);
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(init.json);
  }
  const response = await fetch(path, { ...init, headers, body, cache: "no-store" });
  if (response.status === 204) return undefined as T;
  // Undefined when the answer is not JSON or was cut off.
  const data: unknown = await response.json().catch(() => undefined);
  if (response.ok && data === undefined) {
    // Not "try again": what was sent may be stored.
    throw new ApiError(
      "The server's answer could not be read. If you sent something, reload the page to see whether it was saved.",
      response.status
    );
  }
  if (!response.ok) {
    const record = (data ?? {}) as { error?: string; code?: string };
    throw new ApiError(
      record.error ?? `The request failed (${response.status}). Try again.`,
      response.status,
      record.code
    );
  }
  return data as T;
}

/** "2 hours ago", "just now", for times in the past. */
export function timeAgo(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} days ago`;
}

/** "26 h", "40 min", "3 d": how long something has waited. */
export function waitLabel(iso: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 72) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}

export function shortDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function shortDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
