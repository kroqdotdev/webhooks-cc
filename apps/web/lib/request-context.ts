import {
  emailTemplateContext,
  requestTemplateContext,
  type RuleSubject,
  type SignatureState,
} from "@webhooks-cc/sdk";
import {
  buildEmailJson,
  extractFromEmailSteps,
  type EmailCapture,
  type EmailReceivedEvent,
} from "@webhooks-cc/sdk/email";
import type { RequestRecord } from "@/lib/supabase/requests";
import { inTurns, rest } from "@/lib/turns";

/**
 * A stored request as conditions and placeholders read it: the rule subject
 * (lib/rules.ts) and the template context (`{{ ... }}`). The receiver builds
 * the same for mock responses in Rust; the shared vectors keep them equal.
 */

/** Where the signature check stands: verified, failed, or missing (none ran yet). */
export function signatureState(request: RequestRecord): SignatureState {
  if (request.signatureVerified === true) return "verified";
  if (request.signatureVerified === false) return "failed";
  return "missing";
}

/**
 * The rule subject for a stored request, email or HTTP. `fields` are the
 * endpoint's named email fields, found (lib/email-fields.ts).
 */
export function ruleSubjectFor(
  request: RequestRecord,
  fields: Record<string, string | null> | null = null
): RuleSubject {
  const email = request.kind === "email" ? request.email : null;
  return {
    kind: request.kind,
    method: request.method,
    path: request.path,
    headers: request.headers ?? {},
    query: request.queryParams ?? {},
    body: request.body ?? "",
    contentType: request.contentType ?? null,
    size: request.size,
    email: email
      ? {
          subject: email.subject,
          from: email.from[0]?.address ?? null,
          to: [...email.to, ...email.cc]
            .map((address) => address.address)
            .filter((address): address is string => !!address),
          text: email.text,
          tag: email.tag,
          spamScore: email.spam?.score ?? null,
          auth: {
            spf: email.auth?.spf?.result ?? null,
            dkim: email.auth?.dkim?.some((check) => check.result === "pass")
              ? "pass"
              : (email.auth?.dkim?.[0]?.result ?? null),
            dmarc: email.auth?.dmarc?.result ?? null,
          },
          fields,
        }
      : null,
    signature: signatureState(request),
  };
}

export interface ContextOptions {
  /** Codes and links for emails (the endpoint's "Show codes and links" setting). */
  includeExtracts?: boolean;
  /** Add `signature` (forwarded payloads; mock responses are sent before the check). */
  withSignature?: boolean;
  /** The endpoint's named email fields, found: `{{ fields.name }}`. */
  fields?: Record<string, string | null> | null;
}

/** buildEmailJson() for a captured email, with other work let in between its long parts. */
export async function emailJsonFor(
  request: RequestRecord & { email: EmailCapture },
  endpoint: { slug: string; name: string | null },
  options: Pick<ContextOptions, "includeExtracts" | "fields"> = {}
): Promise<EmailReceivedEvent> {
  const includeExtracts = options.includeExtracts !== false;
  await rest();
  const extracts = includeExtracts
    ? await inTurns(extractFromEmailSteps(request.email))
    : undefined;
  await rest();
  const event = buildEmailJson(request, endpoint, {
    includeExtracts,
    extracts,
    fields: options.fields ?? null,
    parsed: request.parsed ?? null,
  });
  await rest();
  return event;
}

/** The template context for a stored request. */
export async function templateContextFor(
  request: RequestRecord,
  endpoint: { slug: string; name: string | null },
  options: ContextOptions = {}
): Promise<Record<string, unknown>> {
  const extra = options.withSignature ? { signature: signatureState(request) } : {};
  if (request.kind === "email" && request.email) {
    const event = await emailJsonFor({ ...request, email: request.email }, endpoint, options);
    return emailTemplateContext(event.data as unknown as Record<string, unknown>, extra);
  }
  return requestTemplateContext(
    {
      id: request.id,
      method: request.method,
      path: request.path,
      headers: request.headers ?? {},
      query: request.queryParams ?? {},
      body: request.body ?? "",
      contentType: request.contentType ?? null,
      ip: request.ip,
      size: request.size,
      receivedAt: request.receivedAt,
      endpoint,
    },
    extra
  );
}
