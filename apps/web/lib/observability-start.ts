import { format } from "node:util";
import * as StatOSS from "@statoss/sdk";
import { APP_VERSION } from "./changelog";
import { capturePostHogLog, startPostHogErrors } from "./observability-posthog";
import { redactEvent, redactText } from "./observability-redact";

/**
 * Starts error and log reporting for the Node server (`instrumentation.ts`):
 * PostHog when POSTHOG_KEY is set, StatOSS when STATOSS_DSN is, both while
 * the move from one to the other is checked. Errors are reported through
 * `lib/observability.ts`.
 *
 * Log lines: `console.error`, `warn` and `info` are also sent as log lines
 * (worker summaries, Next's own error output). Not `console.log`, which only
 * the dev email transport and Next's banner use, and not the `[audit]` lines,
 * which `audit_events` keeps and whose metadata can hold an invited address.
 * At most LINES_PER_MINUTE lines a minute go out; the console itself always
 * gets every line.
 *
 * Email addresses and URL queries are removed from every line and event sent
 * (`observability-redact.ts`).
 */

const LINES_PER_MINUTE = 600;
const LEVELS = ["error", "warn", "info"] as const;

export function startObservability(): boolean {
  const sha = process.env.GIT_SHA?.trim();
  const release = `webhooks-web@${APP_VERSION}${sha ? `+${sha.slice(0, 12)}` : ""}`;
  const posthog = startPostHogErrors({
    environment: process.env.POSTHOG_ENVIRONMENT?.trim() || process.env.NODE_ENV,
    release,
  });
  const statoss = startStatOSS(release);
  if (!posthog && !statoss) return false;
  bridgeConsole();
  return true;
}

function startStatOSS(release: string): boolean {
  const dsn = process.env.STATOSS_DSN?.trim();
  if (!dsn) return false;
  StatOSS.init({
    dsn,
    environment: process.env.STATOSS_ENVIRONMENT?.trim() || process.env.NODE_ENV,
    release,
    logs: true,
    beforeSend: (event) => redactEvent(event),
    // Fetch breadcrumbs would carry forwarding destinations, and a chat
    // webhook URL holds its secret in the path.
    integrations: { fetch: false },
  });
  return true;
}

function send(level: (typeof LEVELS)[number], line: string): void {
  StatOSS.logger[level](line);
  capturePostHogLog(level, line);
}

function bridgeConsole(): void {
  let windowStart = Date.now();
  let sent = 0;
  let held = 0;
  let inside = false;
  for (const level of LEVELS) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      if (inside) return;
      inside = true;
      try {
        const now = Date.now();
        if (now - windowStart >= 60_000) {
          if (held > 0) send("warn", `${held} log lines were not sent last minute`);
          windowStart = now;
          sent = 0;
          held = 0;
        }
        const line = format(...args);
        if (level === "info" && line.startsWith("[audit] ")) {
          // Kept in audit_events; see above.
        } else if (sent < LINES_PER_MINUTE) {
          sent++;
          send(level, redactText(line));
        } else {
          held++;
        }
      } catch {
        // Logging must never throw into the caller.
      } finally {
        inside = false;
      }
    };
  }
}
