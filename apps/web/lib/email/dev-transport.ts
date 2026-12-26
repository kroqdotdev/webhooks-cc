import type { EmailMessage } from "./mailer";

/**
 * Development / test email transport. Does NOT send.
 *
 * It logs the message for local development and records the last message per
 * recipient so the integration tests can read it via `getLastMessageForEmail`
 * without sending anything. Production never imports the
 * test hooks (it sends over SMTP instead).
 */

/** Last delivered message keyed by lower-cased recipient email. */
const lastMessageByEmail = new Map<string, EmailMessage>();

export function sendViaDevTransport(message: EmailMessage): void {
  lastMessageByEmail.set(message.to.toLowerCase(), message);

  console.log(
    `[dev-email] to=${message.to} subject=${JSON.stringify(message.subject)}\n${message.text}`
  );
}

/**
 * Test hook: return the most recent full message sent to `email`, or null if
 * none. Only meaningful when the dev transport is active (non-production).
 */
export function getLastMessageForEmail(email: string): EmailMessage | null {
  return lastMessageByEmail.get(email.toLowerCase()) ?? null;
}

/** Test hook: clear the recorded messages between test cases. */
export function __resetEmailTestStore(): void {
  lastMessageByEmail.clear();
}
