import { serverEnv } from "@/lib/env";

/**
 * Where this process reaches itself: the remote MCP server's API calls
 * (lib/mcp/hosted.ts) and the rendered markdown twins (app/page.md). Default
 * http://127.0.0.1:$PORT; MCP_INTERNAL_API_URL overrides it.
 */
export function internalApiUrl(): string {
  const configured = serverEnv().MCP_INTERNAL_API_URL;
  if (configured) return configured.replace(/\/+$/, "");
  return `http://127.0.0.1:${process.env.PORT || 3000}`;
}
