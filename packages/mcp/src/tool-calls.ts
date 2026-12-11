import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Which tool an API call was made for, so webhooks.cc can count how often
 * each tool is used (daily counts per account, never what a tool was given
 * or returned). Every tool runs inside {@link runAsTool}; the stdio server
 * then names the tool in a header on the first API call that tool makes, so
 * one tool call counts once however many requests it needs. The hosted
 * server at webhooks.cc/mcp counts its tool calls itself and sends no header.
 */

/** The header the web app counts (apps/web/lib/api-auth.ts). */
export const TOOL_HEADER = "X-Webhooks-CC-Tool";

interface ToolCall {
  name: string;
  /** Set once the tool's first API call carried the header. */
  named: boolean;
}

const current = new AsyncLocalStorage<ToolCall>();

/** Runs a tool's handler with its name as the current tool call. */
export function runAsTool<T>(name: string, run: () => T): T {
  return current.run({ name, named: false }, run);
}

/**
 * The header for a request about to go to the API, once per tool call: the
 * tool's name on its first request, nothing after that or outside a tool.
 */
export function toolHeaderForNextCall(): string | null {
  const call = current.getStore();
  if (!call || call.named) return null;
  call.named = true;
  return call.name;
}

function requestUrl(input: Parameters<typeof fetch>[0]): URL | null {
  try {
    if (typeof input === "string") return new URL(input);
    if (input instanceof URL) return input;
    return new URL(input.url);
  } catch {
    return null;
  }
}

/**
 * Wraps `fetch` so calls to the API at `apiBase` name the current tool.
 * Requests anywhere else (a URL a tool posts to) are sent untouched. The
 * stdio server installs it on its own process (bin/mcp.ts), which covers
 * every client it makes, the sandbox's and a saved connection's included.
 */
export function namingToolCalls(base: typeof fetch, apiBase: string): typeof fetch {
  let origin: string;
  try {
    origin = new URL(apiBase).origin;
  } catch {
    return base;
  }
  return (input, init) => {
    const url = requestUrl(input);
    if (!url || url.origin !== origin) return base(input, init);
    const tool = toolHeaderForNextCall();
    if (!tool) return base(input, init);
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    headers.set(TOOL_HEADER, tool);
    return base(input, { ...init, headers });
  };
}
