import { ABUSE_INBOX, utcMoment } from "@/lib/abuse/notices";
import { sendEmail } from "@/lib/email/mailer";
import { webhooksOrigin } from "@/lib/site";

/*
 * The plain notices of moderation (migration 00116), beside the statements
 * of reasons in lib/abuse/notices.ts: access back after a suspension or a
 * timeout, and an account staff deleted at its owner's request. Each send
 * throws on failure; callers record or report it.
 */

/** The text of the notice that a suspension ended; exported for tests. */
export function accessRestoredText(input: {
  /** Ended by itself at its end (a timeout), lifted by staff, or a ban lifted. */
  ended: "timeout" | "lifted" | "unbanned";
  origin: string;
}): { subject: string; text: string } {
  return {
    subject: "Your webhooks.cc account works again",
    text:
      (input.ended === "timeout"
        ? "The suspension of your webhooks.cc account has ended."
        : input.ended === "unbanned"
          ? "We reopened your webhooks.cc account, which we had closed, and lifted the ban on its email address."
          : "We lifted the suspension of your webhooks.cc account.") +
      ` You can sign in again at ${input.origin}/login, your API keys and agent connections work ` +
      `again, and the endpoints the suspension turned off capture again. An endpoint we turned ` +
      `off on its own stays off; reply to this email about it.\n\n` +
      `Please keep to the terms (${input.origin}/terms): a further breach can close the account ` +
      `for good.\n`,
  };
}

/** The text of the notice that staff deleted an account as asked; exported for tests. */
export function accountDeletedText(input: { origin: string }): { subject: string; text: string } {
  return {
    subject: "We deleted your webhooks.cc account",
    text:
      `As you asked, we deleted your webhooks.cc account and what it held: its endpoints and ` +
      `what they captured, its API keys and agent connections, and the teams it owned. Any ` +
      `subscription it had was cancelled, so you will not be charged again.\n\n` +
      `What we deleted leaves our backups within about ten days, as our privacy policy ` +
      `describes (${input.origin}/privacy). Records of purchases stay with Polar, our payment ` +
      `provider, as the law requires.\n`,
  };
}

export async function sendAccessRestored(
  to: string,
  ended: "timeout" | "lifted" | "unbanned"
): Promise<void> {
  const notice = accessRestoredText({ ended, origin: webhooksOrigin() });
  await sendEmail({
    to,
    kind: "account_access_restored",
    subject: notice.subject,
    text: notice.text,
    headers: { "Auto-Submitted": "auto-generated", "Reply-To": ABUSE_INBOX },
  });
}

export async function sendAccountDeleted(to: string): Promise<void> {
  const notice = accountDeletedText({ origin: webhooksOrigin() });
  await sendEmail({
    to,
    kind: "account_deleted_by_staff",
    subject: notice.subject,
    text: notice.text,
    headers: { "Auto-Submitted": "auto-generated", "Reply-To": ABUSE_INBOX },
  });
}

export { utcMoment };
