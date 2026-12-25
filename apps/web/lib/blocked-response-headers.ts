/**
 * Headers the receiver never sends from a mock response, in lower case
 * (`BLOCKED_HEADERS` in apps/receiver-rs/src/handlers/webhook.rs).
 */
export const BLOCKED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "set-cookie",
  "strict-transport-security",
  "content-security-policy",
  "x-frame-options",
  "transfer-encoding",
  "content-length",
]);
