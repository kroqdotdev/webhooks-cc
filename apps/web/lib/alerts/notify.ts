import { homeOrigin } from "@/lib/supabase/home-site";
import { decryptSigningSecret } from "@/lib/crypto";
import { sendEmail } from "@/lib/email/mailer";
import { reportError } from "@/lib/observability";
import { createAdminClient } from "@/lib/supabase/admin";
import type { AlertEventRow } from "@/lib/supabase/alerts";
import { NO_LAYOUT, PARSE_FAILED } from "./state";
import { byteaToBuffer } from "@/lib/supabase/destinations";
import { customChatPayload, isDiscordUrl, isSlackUrl } from "@/lib/forwarding/chat";
import { sendOptions } from "@/lib/forwarding/config";
import { isChatUrl } from "@/lib/forwarding/format";
import { isDelivered, jsonForward, sendForward } from "@/lib/forwarding/send";
import { forwardHeaders, FORWARD_USER_AGENT } from "@/lib/forwarding/sign";
import { buildFixPrompt, isAgentRepo, t3CodeLink, takesFixPrompt } from "@/lib/fix-prompt";

/**
 * Tells the owner when an alert opens or resolves: an email from
 * webhooks.cc's own sender (never the capture domain), and a message to each
 * of the endpoint's destinations chosen for alerts (a chat message to Slack
 * or Discord, otherwise a signed `alert.opened` or `alert.resolved` JSON
 * event). A failed send is tried again on the next pass, at most five times,
 * without sending again to those the notice reached.
 * Alerts carry field names and delivery errors, never an email's contents.
 * A failed-delivery email also links to T3 Code with a fix prompt when the
 * endpoint names its repository (endpoints.agent_repo, the opt-in) and keeps
 * its requests after delivery; chat and JSON notices never do, since they
 * are the owner's own payloads.
 */

const BATCH = 50;
/** As claim_alert_notices() counts: a notice that failed this often is given up. */
const MAX_ATTEMPTS = 5;

/**
 * Whom a notice still being retried has reached ("email" or a destination id),
 * by alert and state, as the webhook-id names them. Kept in memory only: after a restart a retry can reach them twice.
 */
const reachedBy = new Map<string, Set<string>>();

interface AlertContext {
  slug: string;
  name: string | null;
  ownerEmail: string | null;
  /** The origin the owner's links lead to (their site). */
  origin: string;
  notifyEmail: boolean;
  destinationIds: string[];
  destinationNames: Map<string, string>;
  /** Each destination's format, to leave fix prompts off Sheets, drops and chat. */
  destinationFormats: Map<string, string | null>;
  /** The GitHub repository fix prompts open in; null leaves the link out. */
  agentRepo: string | null;
  /** Requests go once delivered, so a fix prompt's ids would name nothing. */
  deleteAfterDelivery: boolean;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** One-line summary and a few lines of explanation, for email and chat alike. */
export function describeAlert(
  event: Pick<AlertEventRow, "kind" | "subject" | "details" | "resolved_at">,
  endpointLabel: string,
  destinationName: string | null
): { summary: string; lines: string[] } {
  const details = (event.details ?? {}) as Record<string, unknown>;
  const resolved = event.resolved_at !== null;
  if (event.kind === "fields") {
    const all = Array.isArray(details.missing) ? (details.missing as string[]) : [];
    const noLayout = all.includes(NO_LAYOUT);
    const failed = all.includes(PARSE_FAILED);
    const missing = all.filter((name) => name !== NO_LAYOUT && name !== PARSE_FAILED);
    const what = missing.length > 0 ? missing.join(", ") : "a required field";
    const streak = typeof details.streak === "number" && details.streak > 0 ? details.streak : 0;
    if (resolved) {
      return {
        summary: `${endpointLabel}: email fields match again`,
        lines: ["The latest email had every required field."],
      };
    }
    const [summary, missed] = noLayout
      ? [`${endpointLabel}: no layout matched`, "matched no layout"]
      : failed
        ? [`${endpointLabel}: emails could not be parsed`, "could not be parsed"]
        : [`${endpointLabel}: ${what} stopped matching`, `missed ${what}`];
    return {
      summary,
      lines: [
        streak > 0
          ? `${plural(streak, "email", "emails")} in a row ${missed}.`
          : `Recent emails ${missed}.`,
        ...(typeof details.missedPercent === "number"
          ? [`${details.missedPercent}% of the last 20 emails missed a field.`]
          : []),
        noLayout
          ? "The sender may have changed its emails. Fix a layout's match conditions, then replay the emails that missed."
          : "The sender may have changed its layout. Fix the pattern, then replay the emails that missed.",
      ],
    };
  }
  if (event.kind === "silence") {
    const hours = typeof details.hours === "number" ? details.hours : null;
    return resolved
      ? { summary: `${endpointLabel}: email is arriving again`, lines: ["A new email arrived."] }
      : {
          summary: `${endpointLabel}: no email${hours ? ` for ${plural(hours, "hour", "hours")}` : ""}`,
          lines: [
            typeof details.lastEmailAt === "string"
              ? `The last email arrived at ${details.lastEmailAt}.`
              : "No email has arrived since alerts were turned on.",
          ],
        };
  }
  const name = destinationName ?? "A destination";
  return resolved
    ? {
        summary: `${endpointLabel}: ${name} is receiving deliveries again`,
        lines: ["A later delivery to it succeeded."],
      }
    : {
        summary: `${endpointLabel}: deliveries to ${name} are failing`,
        lines: [
          `${plural(typeof details.failed === "number" ? details.failed : 1, "delivery", "deliveries")} failed after every retry.`,
          ...(typeof details.lastError === "string" ? [`Last error: ${details.lastError}`] : []),
          "Redeliver them from the endpoint's delivery log once the destination is fixed.",
        ],
      };
}

async function contextFor(endpointId: string): Promise<AlertContext | null> {
  const admin = createAdminClient();
  const { data: endpoint, error } = await admin
    .from("endpoints")
    .select("slug, name, user_id, agent_repo, delete_after_delivery")
    .eq("id", endpointId)
    .maybeSingle<{
      slug: string;
      name: string | null;
      user_id: string | null;
      agent_repo: string | null;
      delete_after_delivery: boolean | null;
    }>();
  if (error) throw error;
  if (!endpoint) return null;
  const [
    { data: owner, error: ownerError },
    { data: settings, error: settingsError },
    { data: destinations, error: destinationsError },
  ] = await Promise.all([
    endpoint.user_id
      ? admin
          .from("users")
          .select("email, home_site")
          .eq("id", endpoint.user_id)
          .maybeSingle<{ email: string; home_site: string }>()
      : Promise.resolve({ data: null, error: null }),
    admin
      .from("endpoint_alerts")
      .select("notify_email, notify_destination_ids")
      .eq("endpoint_id", endpointId)
      .maybeSingle<{ notify_email: boolean; notify_destination_ids: string[] }>(),
    admin
      .from("endpoint_destinations")
      .select("id, name, url, format")
      .eq("endpoint_id", endpointId),
  ]);
  // A failed read must not look like "no owner" or "notify no one".
  if (ownerError) throw ownerError;
  if (settingsError) throw settingsError;
  if (destinationsError) throw destinationsError;
  const names = new Map<string, string>();
  const formats = new Map<string, string | null>();
  for (const row of (destinations ?? []) as {
    id: string;
    name: string | null;
    url: string;
    format: string | null;
  }[]) {
    formats.set(row.id, alertDestinationFormat(row.format, row.url));
    let label = row.name;
    if (!label) {
      try {
        label = new URL(row.url).host;
      } catch {
        label = "a destination";
      }
    }
    names.set(row.id, label);
  }
  return {
    slug: endpoint.slug,
    name: endpoint.name,
    ownerEmail: owner?.email ?? null,
    // Where the owner's session is (users.home_site).
    origin: homeOrigin(owner?.home_site),
    notifyEmail: settings?.notify_email ?? true,
    destinationIds: settings?.notify_destination_ids ?? [],
    destinationNames: names,
    destinationFormats: formats,
    agentRepo: endpoint.agent_repo ?? null,
    deleteAfterDelivery: endpoint.delete_after_delivery === true,
  };
}

/**
 * A destination's format as the worker resolves it (`resolveFormat`): unset
 * means automatic, which is the chat message for a Slack or Discord URL.
 */
export function alertDestinationFormat(format: string | null, url: string): string | null {
  return format ?? (isChatUrl(url) ? "chat" : null);
}

/** A failed-delivery alert's fix prompt, its T3 Code link and the repository it opens in. */
export type AlertFix = { prompt: string; link: string; repo: string };

/**
 * The fix prompt and its T3 Code link for an open failed-delivery alert, when
 * the endpoint names its repository, keeps its requests after delivery (with
 * `delete_after_delivery` the request and its deliveries are gone a few
 * minutes after the failure, so the prompt's ids would 404), and the
 * destination is a handler (not Sheets, a file drop or chat); null otherwise.
 */
export function alertFixPrompt(
  event: Pick<AlertEventRow, "kind" | "subject" | "details" | "resolved_at">,
  agentRepo: string | null,
  destinationFormat: string | null | undefined,
  deleteAfterDelivery = false
): AlertFix | null {
  if (event.kind !== "destination" || event.resolved_at !== null || !isAgentRepo(agentRepo))
    return null;
  if (deleteAfterDelivery) return null;
  if (!takesFixPrompt(destinationFormat)) return null;
  const details = (event.details ?? {}) as Record<string, unknown>;
  const prompt = buildFixPrompt({
    id: typeof details.lastDeliveryId === "string" ? details.lastDeliveryId : "",
    requestId: typeof details.lastRequestId === "string" ? details.lastRequestId : "",
    lastStatus: typeof details.lastStatus === "number" ? details.lastStatus : null,
    lastError: typeof details.lastError === "string" ? details.lastError : null,
  });
  return prompt ? { prompt, link: t3CodeLink(prompt, agentRepo), repo: agentRepo } : null;
}

/** The alert email's subject and text. */
export function alertEmail(
  event: Pick<AlertEventRow, "kind" | "subject" | "details" | "resolved_at">,
  summary: string,
  lines: string[],
  endpointLink: string,
  fix: AlertFix | null
): { subject: string; text: string } {
  const text = [summary, "", ...lines, "", `Open the endpoint: ${endpointLink}`];
  if (fix) {
    text.push(
      "",
      // The repository in words, so a link someone changed shows, and the
      // link in angle brackets, so a mail client's autolinker takes all of it.
      `Hand it to a coding agent in T3 Code, in ${fix.repo}: <${fix.link}>`,
      "",
      "Or give this prompt to any agent with the webhooks.cc MCP server or whk:",
      fix.prompt
    );
  }
  return {
    subject: `${event.resolved_at ? "Resolved" : "Alert"}: ${summary}`,
    text: `${text.join("\n")}\n\nYou get this because alerts are on for this endpoint. Change them in its settings.\n`,
  };
}

/** Whether it was delivered, or null when there is nothing to send. */
async function sendToDestination(
  destinationId: string,
  event: AlertEventRow,
  context: AlertContext,
  text: string
): Promise<boolean | null> {
  const { data, error } = await createAdminClient()
    .from("endpoint_destinations")
    .select("url, format, enabled, secret_encrypted")
    .eq("id", destinationId)
    .maybeSingle<{
      url: string;
      format: string | null;
      enabled: boolean;
      secret_encrypted: string | null;
    }>();
  if (error) throw error;
  // Gone or switched off: nothing to send, and nothing to retry.
  if (!data || !data.enabled || data.format === "sheets" || data.format === "file_drop")
    return null;
  const chat = data.format === "chat" || isSlackUrl(data.url) || isDiscordUrl(data.url);
  let outgoing;
  if (chat) {
    outgoing = jsonForward(
      data.url,
      { "content-type": "application/json", "user-agent": FORWARD_USER_AGENT },
      JSON.stringify(customChatPayload(text, data.url))
    );
  } else {
    if (!data.secret_encrypted) return null;
    const secret = decryptSigningSecret(byteaToBuffer(data.secret_encrypted));
    const body = JSON.stringify({
      type: event.resolved_at ? "alert.resolved" : "alert.opened",
      timestamp: new Date().toISOString(),
      data: {
        id: event.id,
        kind: event.kind,
        destinationId: event.subject,
        endpoint: { slug: context.slug, name: context.name },
        openedAt: event.opened_at,
        resolvedAt: event.resolved_at,
        details: event.details,
        message: text,
      },
    });
    // The webhook-id is per alert and state, so a retried notice is recognisably the same one.
    outgoing = jsonForward(
      data.url,
      forwardHeaders(secret, `${event.id}${event.resolved_at ? "r" : "o"}`, body),
      body
    );
  }
  const result = await sendForward(outgoing, sendOptions());
  return isDelivered(result);
}

async function notifyOne(event: AlertEventRow, reached: Set<string>): Promise<boolean> {
  const context = await contextFor(event.endpoint_id);
  if (!context) return true;
  const label = context.name?.trim() || context.slug;
  const destinationName = event.subject
    ? (context.destinationNames.get(event.subject) ?? null)
    : null;
  const { summary, lines } = describeAlert(event, label, destinationName);
  const link = `${context.origin.replace(/\/+$/, "")}/dashboard?endpoint=${encodeURIComponent(context.slug)}`;
  let ok = true;
  if (context.notifyEmail && context.ownerEmail && !reached.has("email")) {
    const fix = alertFixPrompt(
      event,
      context.agentRepo,
      event.subject ? context.destinationFormats.get(event.subject) : undefined,
      context.deleteAfterDelivery
    );
    const email = alertEmail(event, summary, lines, link, fix);
    try {
      await sendEmail({
        to: context.ownerEmail,
        kind: "alert",
        subject: email.subject,
        text: email.text,
      });
      reached.add("email");
    } catch (error) {
      ok = false;
      reportError("[alerts] email failed", error, { alert: event.id });
    }
  }
  for (const destinationId of context.destinationIds) {
    if (reached.has(destinationId)) continue;
    try {
      const delivered = await sendToDestination(
        destinationId,
        event,
        context,
        `${summary}\n${lines.join("\n")}\n${link}`
      );
      if (delivered) reached.add(destinationId);
      else if (delivered === false) ok = false;
    } catch (error) {
      ok = false;
      reportError("[alerts] destination notice failed", error, { alert: event.id });
    }
  }
  return ok;
}

/** Sends what opened or resolved since the last pass; notices are leased, so each goes once. */
export async function notifyAlerts(): Promise<number> {
  const admin = createAdminClient();
  const { data, error } = await admin.rpc("claim_alert_notices", { p_limit: BATCH });
  if (error) throw error;
  let sent = 0;
  for (const event of (data ?? []) as AlertEventRow[]) {
    const now = new Date().toISOString();
    const key = `${event.id}${event.notified_open_at === null ? "o" : "r"}`;
    const reached = reachedBy.get(key) ?? new Set();
    // Resolved while its opening was still to be sent: that notice is dropped,
    // and the end is told only if someone had heard of the alert.
    if (event.notified_open_at === null && event.resolved_at !== null) {
      // After a restart a notice that was tried may have reached someone.
      const heard = reachedBy.get(key)?.size ?? event.notify_attempts;
      const { error: dropError } = await admin
        .from("alert_events")
        .update({
          notified_open_at: now,
          ...(heard === 0 && { notified_resolve_at: now }),
          notify_attempts: 0,
          notify_claimed_until: null,
        })
        .eq("id", event.id);
      if (dropError) throw dropError;
      reachedBy.delete(key);
      continue;
    }
    reachedBy.set(key, reached);
    let ok = false;
    try {
      ok = await notifyOne(event, reached);
    } catch (error) {
      // One alert's failed read is retried with its attempts; the rest of the
      // batch is still sent.
      reportError("[alerts] notice failed", error, { alert: event.id });
    }
    const attempts = event.notify_attempts + 1;
    // Sent or given up. The resolved notice gets tries of its own.
    const settled = ok || attempts >= MAX_ATTEMPTS;
    const update = settled
      ? {
          ...(event.notified_open_at === null
            ? { notified_open_at: now }
            : { notified_resolve_at: now }),
          notify_attempts: 0,
          notify_claimed_until: null,
        }
      : { notify_attempts: attempts, notify_claimed_until: null };
    const { error: updateError } = await admin
      .from("alert_events")
      .update(update)
      .eq("id", event.id);
    if (updateError) throw updateError;
    if (settled) reachedBy.delete(key);
    if (ok) sent++;
  }
  return sent;
}
