import type { EmailMessage } from "@/lib/email/mailer";

/*
 * What an account's owner is told when staff change its access or its email
 * address from the operations center. Pure, so the text is unit-tested.
 * Short and plain: what was done, by support, and what to do if they did not
 * ask for it. Never a secret, a key or a client's own name an agent chose.
 */

const SUPPORT = "support@webhooks.cc";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** One change staff made to how the account is reached. */
export type AccessChange =
  | { kind: "api_keys"; count: number; all: boolean }
  | { kind: "agents"; count: number; all: boolean }
  | { kind: "oauth"; count: number; all: boolean }
  | { kind: "sessions" };

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** A line per change, as the owner reads it. */
export function accessChangeLine(change: AccessChange): string {
  switch (change.kind) {
    case "api_keys":
      return change.all
        ? "We revoked all of your API keys. Anything that used them, the CLI and scripts included, is signed out."
        : `We revoked ${change.count === 1 ? "one of your API keys" : `${change.count} of your API keys`}. Anything that used ${change.count === 1 ? "it" : "them"} is signed out.`;
    case "agents":
      return change.all
        ? "We disconnected every agent connected to your account."
        : `We disconnected ${plural(change.count, "agent", "agents")} from your account.`;
    case "oauth":
      return change.all
        ? "We disconnected every app you had connected through sign-in with webhooks.cc (OAuth), such as AI assistants using the hosted MCP server."
        : `We disconnected ${plural(change.count, "app", "apps")} you had connected through sign-in with webhooks.cc (OAuth).`;
    case "sessions":
      return "We signed your account out on every browser and device.";
  }
}

export function buildAccessChangedEmail(params: {
  to: string;
  changes: AccessChange[];
  appUrl: string;
}): EmailMessage {
  const lines = params.changes.map(accessChangeLine);
  const signIn = `${params.appUrl}/login`;
  const keys = `${params.appUrl}/account/api-keys`;
  const signedOut = params.changes.some((change) => change.kind === "sessions");
  const revoked = params.changes.some((change) => change.kind !== "sessions");
  const after = [
    signedOut ? "Sign in again to keep working." : null,
    revoked ? "Make new API keys or connect agents and apps again where you need them." : null,
  ]
    .filter(Boolean)
    .join(" ");
  const notYou = `If you did not ask us for this, reply to this email or write to ${SUPPORT}.`;
  return {
    to: params.to,
    kind: "ops_access_changed",
    subject: "Support changed how your webhooks.cc account is accessed",
    headers: { "Auto-Submitted": "auto-generated", "Reply-To": SUPPORT },
    text: [
      "Support at webhooks.cc made these changes to your account:",
      "",
      ...lines.map((line) => `- ${line}`),
      "",
      after,
      `Sign in: ${signIn}`,
      `API keys: ${keys}`,
      "",
      notYou,
    ].join("\n"),
    html: [
      "<p>Support at webhooks.cc made these changes to your account:</p>",
      `<ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>`,
      `<p>${escapeHtml(after)} <a href="${escapeHtml(signIn)}">Sign in</a> or open <a href="${escapeHtml(keys)}">API keys</a>.</p>`,
      `<p>${escapeHtml(notYou)}</p>`,
    ].join("\n"),
  };
}

/**
 * An address with most of its local part hidden, for the old mailbox: its
 * reader learns that the address changed and roughly to what, enough to
 * report a change they did not ask for, without the whole new address.
 */
export function maskAddress(address: string): string {
  const at = address.lastIndexOf("@");
  if (at <= 0) return "***";
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  return `${local[0]}${"*".repeat(Math.min(Math.max(local.length - 1, 3), 8))}@${domain}`;
}

/** Sent to both addresses after staff changed the account's email. */
export function buildEmailChangedEmail(params: {
  to: string;
  side: "old" | "new";
  oldAddress: string;
  newAddress: string;
  appUrl: string;
}): EmailMessage {
  const signIn = `${params.appUrl}/login`;
  const notYou = `If you did not ask us for this, reply to this email or write to ${SUPPORT} at once.`;
  if (params.side === "new") {
    const what = `Support changed the email address of your webhooks.cc account to ${params.newAddress}, as you asked. Sign in with this address from now on; your password, endpoints and plan are unchanged.`;
    return {
      to: params.to,
      kind: "ops_email_changed",
      subject: "Your webhooks.cc account now uses this address",
      headers: { "Auto-Submitted": "auto-generated", "Reply-To": SUPPORT },
      text: `${what}\n\nSign in: ${signIn}\n\n${notYou}`,
      html:
        `<p>${escapeHtml(what)}</p>` +
        `<p><a href="${escapeHtml(signIn)}">Sign in</a></p>` +
        `<p>${escapeHtml(notYou)}</p>`,
    };
  }
  const what = `Support changed the email address of your webhooks.cc account from ${params.oldAddress} to ${maskAddress(params.newAddress)}. This address no longer signs in to it, and the account's mail now goes to the new address.`;
  return {
    to: params.to,
    kind: "ops_email_changed",
    subject: "The email address of your webhooks.cc account was changed",
    headers: { "Auto-Submitted": "auto-generated", "Reply-To": SUPPORT },
    text: `${what}\n\n${notYou}`,
    html: `<p>${escapeHtml(what)}</p><p>${escapeHtml(notYou)}</p>`,
  };
}
