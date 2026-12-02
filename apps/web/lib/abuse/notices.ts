import { sendEmail } from "@/lib/email/mailer";
import { publicEnv } from "@/lib/env";
import { webhooksOrigin } from "@/lib/site";
import { reportError } from "@/lib/observability";
import { createAdminClient } from "@/lib/supabase/admin";
import type { ReportRow } from "@/lib/tunnels/reports";

/*
 * The statement of reasons an account's owner gets when staff act on a
 * report about one of its endpoints (EU Digital Services Act, article 17):
 * what was done and when, the facts it rests on in staff's own words, the
 * rule in the terms, that a person decided, and how to contest it. It never
 * quotes what the endpoint captured: staff describe it, and the form says
 * so. Not sent for child sexual abuse, where the police decide when the
 * person may know.
 */

/** Where replies about reports and takedowns go. */
const ABUSE_INBOX = "support@webhooks.cc";

export type EndpointAction = "turned_off" | "deleted" | "suspended";

/** The terms' words (Acceptable use) for what a kind of report breaks. */
export function termBroken(kind: ReportRow["kind"]): string {
  if (kind === "stolen_data" || kind === "phishing" || kind === "malware") {
    return (
      "the terms forbid using webhooks.cc to collect other people's passwords, session tokens or " +
      "other credentials without their permission, or to receive data from phishing pages or malware"
    );
  }
  return "the terms forbid using webhooks.cc for illegal activity, or to harm, harass or impersonate others";
}

const DONE: Record<EndpointAction, { subject: string; what: (endpoint: string) => string }> = {
  turned_off: {
    subject: "We turned off one of your endpoints",
    what: (endpoint) =>
      `We turned off your endpoint ${endpoint}. It no longer captures requests or email, and its ` +
      `destinations no longer deliver, and links you shared to its requests show nothing. What it ` +
      `captured before stays in your account until its usual retention ends.`,
  },
  deleted: {
    subject: "We deleted one of your endpoints",
    what: (endpoint) => `We deleted your endpoint ${endpoint} and what it had captured.`,
  },
  suspended: {
    subject: "We suspended your webhooks.cc account",
    what: (endpoint) =>
      `Because of your endpoint ${endpoint}, we suspended your webhooks.cc account. You cannot ` +
      `sign in, your API keys and agent connections are refused, all of your endpoints are ` +
      `turned off, your shared previews are stopped and your share links show nothing. Your ` +
      `subscription, if you have one, is ` +
      `not changed by this; reply to this email about it.`,
  },
};

/** The text of the statement; exported for tests. */
export function statementText(input: {
  action: EndpointAction;
  endpoint: string;
  facts: string;
  kind: ReportRow["kind"];
  source: ReportRow["source"];
  decidedAt: Date;
  origin: string;
}): { subject: string; text: string } {
  const done = DONE[input.action];
  const found =
    input.source === "form" || input.source === "email"
      ? "Someone reported the endpoint to us."
      : "Our own checks pointed to the endpoint.";
  const term = termBroken(input.kind);
  return {
    subject: done.subject,
    text:
      `${done.what(input.endpoint)}\n\n` +
      `When: ${input.decidedAt.toISOString().slice(0, 10)}\n\n` +
      `Why: ${input.facts.trim()}\n\n` +
      `The rule: ${term[0].toUpperCase()}${term.slice(1)} (${input.origin}/terms).\n\n` +
      `How we decided: ${found} A person at webhooks.cc reviewed the report, and where the ` +
      `decision needed it what the endpoint received, as our privacy policy allows ` +
      `(${input.origin}/privacy), and made this decision. ` +
      `No automated system decided it.\n\n` +
      `How to contest it: reply to this email and say why you think the decision is wrong. A person ` +
      `at webhooks.cc will look at it again and answer you. You may also take the matter to the ` +
      `Danish courts.\n`,
  };
}

/** The endpoint as its owner knows it: its name and capture URL. */
function endpointLabel(slug: string, name: string | null): string {
  const url = `${publicEnv().NEXT_PUBLIC_WEBHOOK_URL}/w/${slug}`;
  return name ? `"${name}" (${url})` : url;
}

/**
 * Sends the owner the statement and records that it went. Whether it went.
 * Never throws: it runs after the action, which must still be answered and
 * audited; staff are told when it did not go and write to the owner.
 */
export async function sendEndpointStatement(
  report: ReportRow,
  action: EndpointAction,
  facts: string,
  endpointName: string | null
): Promise<boolean> {
  if (report.kind === "csam" || !report.user_id || !report.slug) return false;
  try {
    return await send(report, report.user_id, report.slug, action, facts, endpointName);
  } catch (err) {
    reportError("[abuse] statement of reasons not sent", err);
    return false;
  }
}

async function send(
  report: ReportRow,
  userId: string,
  slug: string,
  action: EndpointAction,
  facts: string,
  endpointName: string | null
): Promise<boolean> {
  const admin = createAdminClient();
  const { data: owner, error } = await admin
    .from("users")
    .select("email")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!owner?.email) return false;
  const statement = statementText({
    action,
    endpoint: endpointLabel(slug, endpointName),
    facts,
    kind: report.kind,
    source: report.source,
    decidedAt: new Date(),
    origin: webhooksOrigin(),
  });
  try {
    await sendEmail({
      to: owner.email,
      kind: "endpoint_statement",
      subject: statement.subject,
      text: statement.text,
      headers: { "Auto-Submitted": "auto-generated", "Reply-To": ABUSE_INBOX },
    });
  } catch (err) {
    console.error("[abuse] statement not sent", err instanceof Error ? err.message : err);
    return false;
  }
  const { error: markError } = await admin
    .from("abuse_reports")
    .update({ statement_sent_at: new Date().toISOString() })
    .eq("id", report.id);
  // It went; only the record of it did not.
  if (markError) reportError("[abuse] statement sent but not recorded", markError);
  return true;
}
