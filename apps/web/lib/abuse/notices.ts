import { sendEmail } from "@/lib/email/mailer";
import { publicEnv } from "@/lib/env";
import { webhooksOrigin } from "@/lib/site";
import { reportError } from "@/lib/observability";
import { createAdminClient } from "@/lib/supabase/admin";
import type { ReportRow } from "@/lib/tunnels/reports";
import type { ModerationCategory } from "@/lib/moderation/categories";

/*
 * The statement of reasons an account's owner gets when staff act on a
 * report about one of its endpoints, or on the account or an endpoint from
 * the operations center (EU Digital Services Act, article 17):
 * what was done and when, the facts it rests on in staff's own words, the
 * rule in the terms, that a person decided, and how to contest it. It never
 * quotes what the endpoint captured: staff describe it, and the form says
 * so. Not sent for child sexual abuse, where the police decide when the
 * person may know.
 */

/** Where replies about reports and takedowns go. */
export const ABUSE_INBOX = "support@webhooks.cc";

/** What staff did about an endpoint (a report's actions). */
export type EndpointAction = "turned_off" | "deleted" | "suspended";
/**
 * What staff did, from a report or from the account page (migration
 * 00116): the endpoint actions, and an account suspended without one
 * endpoint behind it, timed out until a date, or banned (and deleted).
 */
export type StatementAction =
  EndpointAction | "account_suspended" | "timed_out" | "banned" | "banned_deleted";

/** Who started it: a report's source, or staff on their own. */
export type StatementSource = ReportRow["source"];

/** The terms' words (Acceptable use) for what a category breaks. */
export function termBroken(kind: ModerationCategory): string {
  if (kind === "stolen_data" || kind === "phishing" || kind === "malware") {
    return (
      "the terms forbid using webhooks.cc to collect other people's passwords, session tokens or " +
      "other credentials without their permission, or to receive data from phishing pages or malware"
    );
  }
  if (kind === "limits") {
    return "the terms forbid exceeding rate limits or getting around usage restrictions";
  }
  if (kind === "disruption") {
    return "the terms forbid abusing or disrupting the service's infrastructure";
  }
  return "the terms forbid using webhooks.cc for illegal activity, or to harm, harass or impersonate others";
}

/** What a suspended account loses, as every account statement says it. */
const SUSPENDED_EFFECTS =
  `You cannot sign in, your API keys and agent connections are refused, all of your endpoints ` +
  `are turned off, your shared previews are stopped and your share links show nothing.`;
const SUBSCRIPTION_KEPT = `Your subscription, if you have one, is not changed by this; reply to this email about it.`;

/** A moment as the statement writes it: the UTC date and time. */
export function utcMoment(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const DONE: Record<
  StatementAction,
  { subject: string; what: (endpoint: string, until: Date | null) => string }
> = {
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
  account_suspended: {
    subject: "We suspended your webhooks.cc account",
    what: () =>
      `We suspended your webhooks.cc account until we decide otherwise. ${SUSPENDED_EFFECTS} ` +
      SUBSCRIPTION_KEPT,
  },
  timed_out: {
    subject: "We suspended your webhooks.cc account for a while",
    what: (_endpoint, until) =>
      `We suspended your webhooks.cc account until ${until ? utcMoment(until) : "further notice"}. ` +
      `Until then, ${SUSPENDED_EFFECTS.charAt(0).toLowerCase()}${SUSPENDED_EFFECTS.slice(1)} When the suspension ends, your account and the endpoints ` +
      `it turned off work again on their own, and we will email you. ${SUBSCRIPTION_KEPT}`,
  },
  banned: {
    subject: "We closed your webhooks.cc account",
    what: () =>
      `We closed your webhooks.cc account for good. ${SUSPENDED_EFFECTS} This email address can ` +
      `no longer be used for a new account. ${SUBSCRIPTION_KEPT}`,
  },
  banned_deleted: {
    subject: "We closed and deleted your webhooks.cc account",
    what: () =>
      `We closed your webhooks.cc account for good and deleted it, with its endpoints and what ` +
      `they captured. Any subscription it had was cancelled. This email address can no longer be ` +
      `used for a new account.`,
  },
};

/** The text of the statement; exported for tests. */
export function statementText(input: {
  action: StatementAction;
  /** The endpoint as its owner knows it; account actions have none. */
  endpoint?: string;
  /** A timeout's end. */
  until?: Date | null;
  facts: string;
  kind: ModerationCategory;
  source: StatementSource;
  decidedAt: Date;
  origin: string;
}): { subject: string; text: string } {
  const done = DONE[input.action];
  const about = input.endpoint ? "the endpoint" : "your account";
  const decided =
    input.source === "staff"
      ? `How we decided: A person at webhooks.cc looked into how ${about} was used and made ` +
        `this decision. No automated system decided it.`
      : `How we decided: ${
          input.source === "form" || input.source === "email"
            ? `Someone reported ${about} to us.`
            : `Our own checks pointed to ${about}.`
        } A person at webhooks.cc reviewed the report, and where the ` +
        `decision needed it what the endpoint received, as our privacy policy allows ` +
        `(${input.origin}/privacy), and made this decision. ` +
        `No automated system decided it.`;
  const term = termBroken(input.kind);
  return {
    subject: done.subject,
    text:
      `${done.what(input.endpoint ?? "", input.until ?? null)}\n\n` +
      `When: ${input.decidedAt.toISOString().slice(0, 10)}\n\n` +
      `Why: ${input.facts.trim()}\n\n` +
      `The rule: ${term[0].toUpperCase()}${term.slice(1)} (${input.origin}/terms).\n\n` +
      `${decided}\n\n` +
      `How to contest it: reply to this email and say why you think the decision is wrong. A person ` +
      `at webhooks.cc will look at it again and answer you. You may also take the matter to the ` +
      `Danish courts.\n`,
  };
}

/** The endpoint as its owner knows it: its name and capture URL. */
export function endpointLabel(slug: string, name: string | null): string {
  const url = `${publicEnv().NEXT_PUBLIC_WEBHOOK_URL}/w/${slug}`;
  return name ? `"${name}" (${url})` : url;
}

/**
 * Sends a statement of reasons to an account's owner (`to`, else the
 * account's address). Whether it went. Never throws: it runs after the
 * action, which must still be answered and audited; staff are told when it
 * did not go and write to the owner. Never sent for child sexual abuse.
 */
export async function sendStatement(input: {
  userId: string | null;
  to?: string | null;
  action: StatementAction;
  facts: string;
  kind: ModerationCategory;
  source: StatementSource;
  endpoint?: { slug: string; name: string | null };
  until?: Date | null;
}): Promise<boolean> {
  if (input.kind === "csam") return false;
  try {
    let to = input.to ?? null;
    if (!to && input.userId) {
      const { data: owner, error } = await createAdminClient()
        .from("users")
        .select("email")
        .eq("id", input.userId)
        .maybeSingle();
      if (error) throw error;
      to = owner?.email ?? null;
    }
    if (!to) return false;
    const statement = statementText({
      action: input.action,
      endpoint: input.endpoint
        ? endpointLabel(input.endpoint.slug, input.endpoint.name)
        : undefined,
      until: input.until,
      facts: input.facts,
      kind: input.kind,
      source: input.source,
      decidedAt: new Date(),
      origin: webhooksOrigin(),
    });
    try {
      await sendEmail({
        to,
        kind: "endpoint_statement",
        subject: statement.subject,
        text: statement.text,
        headers: { "Auto-Submitted": "auto-generated", "Reply-To": ABUSE_INBOX },
      });
    } catch (err) {
      console.error("[abuse] statement not sent", err instanceof Error ? err.message : err);
      return false;
    }
    return true;
  } catch (err) {
    reportError("[abuse] statement of reasons not sent", err);
    return false;
  }
}

/**
 * Sends the owner the statement for an action on a report and records on the
 * report that it went. Whether it went; never throws.
 */
/**
 * Whether the account or the endpoint is restricted for child sexual abuse
 * now, or a report of it about either is open or was acted on: the account
 * suspended for it, the endpoint's current takedown made under it, or such
 * a report. Then no statement goes about the endpoint or the account, since
 * the person is never told of that restriction or of what follows from it.
 * A restriction that was lifted, and a report resolved without action, no
 * longer hold statements back. Read again just before a send, since another
 * staff member may act meanwhile.
 */
export async function heldForChildAbuse(
  endpointId: string | null,
  userId: string
): Promise<boolean> {
  const admin = createAdminClient();
  const about = endpointId ? `user_id.eq.${userId},endpoint_id.eq.${endpointId}` : null;
  const [suspension, report, takedown] = await Promise.all([
    admin
      .from("account_suspensions")
      .select("user_id")
      .eq("user_id", userId)
      .eq("category", "csam")
      .maybeSingle(),
    (about
      ? admin.from("abuse_reports").select("id").or(about)
      : admin.from("abuse_reports").select("id").eq("user_id", userId)
    )
      .eq("kind", "csam")
      .or("status.eq.open,acted_at.not.is.null")
      .limit(1),
    endpointId ? endpointTakedownCategory(endpointId) : Promise.resolve(null),
  ]);
  if (suspension.error) throw suspension.error;
  if (report.error) throw report.error;
  return suspension.data !== null || (report.data ?? []).length > 0 || takedown === "csam";
}

/** The category staff turned the endpoint off under, while that takedown stands. */
async function endpointTakedownCategory(endpointId: string): Promise<string | null> {
  const admin = createAdminClient();
  const { data: endpoint, error } = await admin
    .from("endpoints")
    .select("disabled_at, disabled_reason")
    .eq("id", endpointId)
    .maybeSingle();
  if (error) throw error;
  if (!endpoint?.disabled_at || endpoint.disabled_reason !== "staff") return null;
  const { data: action, error: actionError } = await admin
    .from("moderation_actions")
    .select("category")
    .eq("endpoint_id", endpointId)
    .eq("action", "turn_off")
    .gte("created_at", endpoint.disabled_at)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (actionError) throw actionError;
  return action?.category ?? null;
}

export async function sendEndpointStatement(
  report: ReportRow,
  action: EndpointAction,
  facts: string,
  endpointName: string | null
): Promise<boolean> {
  if (report.kind === "csam" || !report.user_id || !report.slug) return false;
  const sent = await sendStatement({
    userId: report.user_id,
    action,
    facts,
    kind: report.kind,
    source: report.source,
    endpoint: { slug: report.slug, name: endpointName },
  });
  if (!sent) return false;
  const { error: markError } = await createAdminClient()
    .from("abuse_reports")
    .update({ statement_sent_at: new Date().toISOString() })
    .eq("id", report.id);
  // It went; only the record of it did not.
  if (markError) reportError("[abuse] statement sent but not recorded", markError);
  return true;
}
