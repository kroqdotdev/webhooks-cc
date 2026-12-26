import { emailFieldValues } from "@/lib/email-fields";
import { serverEnv } from "@/lib/env";
import type { EndpointRecord } from "@/lib/supabase/endpoints";
import {
  getDestinationHeaders,
  getDestinationMailgunKey,
  getDestinationSecret,
  type Destination,
} from "@/lib/supabase/destinations";
import {
  getNewestRetainedRequestId,
  getRetainedRequestsByIds,
  type RequestRecord,
} from "@/lib/supabase/requests";
import { forAccount } from "@/lib/thread";
import { sendOptions } from "./config";
import type { ForwardFormat } from "./format";
import { isDelivered, sendForward } from "./send";
import { sampleEmailSource, sampleHttpRequest } from "./sample";
import { filterVerdict, outgoingFor, type DeliveryFacts } from "./worker";

/**
 * What a destination sends for one captured request, worked out the way the
 * worker does (lib/forwarding/worker.ts): for the test delivery, which sends
 * it once, and for the preview, which only shows it.
 */

/** The fields of a destination that decide what goes out. */
export type DestinationDraft = Pick<
  Destination,
  | "url"
  | "http"
  | "email"
  | "format"
  | "filter"
  | "bodyTemplate"
  | "messageTemplate"
  | "appendPath"
  | "sentField"
>;

/** The request to send: `requestId`, or the newest of the kind, or a sample. */
export async function pickRequest(
  endpoint: Pick<EndpointRecord, "id" | "slug">,
  options: {
    requestId?: string | null;
    kind?: "http" | "email" | null;
    destination: DestinationDraft;
  }
): Promise<{ request: RequestRecord; sample: boolean } | { error: string; status: number }> {
  if (options.requestId) {
    const [request] = await getRetainedRequestsByIds(endpoint.id, [options.requestId]);
    if (!request || request.endpointId !== endpoint.id) {
      return { error: "That request is not on this endpoint.", status: 404 };
    }
    return { request, sample: false };
  }
  const kind =
    options.kind ?? (options.destination.http || !options.destination.email ? "http" : "email");
  const newestId = await getNewestRetainedRequestId(endpoint.id, kind);
  const [newest] = newestId ? await getRetainedRequestsByIds(endpoint.id, [newestId]) : [];
  if (newest) return { request: newest, sample: false };
  if (kind === "http") return { request: sampleHttpRequest(endpoint.id), sample: true };
  const sample = sampleEmailSource(`${endpoint.slug}@${serverEnv().EMAIL_CAPTURE_DOMAIN}`);
  return {
    request: {
      id: sample.id,
      endpointId: endpoint.id,
      method: "EMAIL",
      path: sample.path,
      headers: sample.headers,
      queryParams: {},
      ip: "127.0.0.1",
      size: sample.size,
      receivedAt: sample.receivedAt,
      kind: "email",
      email: sample.email,
    },
    sample: true,
  };
}

export interface PreparedDelivery {
  format: ForwardFormat | null;
  /** Whether the filter lets the request through (signature still pending counts as yes). */
  passes: boolean;
  outgoing: Awaited<ReturnType<typeof outgoingFor>>;
  facts: DeliveryFacts;
}

/** The outgoing request for one destination and one captured request. */
export async function prepareDelivery(
  endpoint: Pick<
    EndpointRecord,
    "slug" | "name" | "showEmailExtracts" | "signingProvider" | "emailFields"
  >,
  destination: DestinationDraft,
  request: RequestRecord,
  secret: string,
  ownerHeaders: [string, string][],
  mailgunSigningKey: string | null = null
): Promise<PreparedDelivery> {
  const verdict = await filterVerdict(
    (destination.filter as never) ?? null,
    request,
    endpoint.signingProvider ?? null,
    Date.now(),
    await emailFieldValues(request, endpoint.emailFields ?? [])
  );
  const outgoing = await outgoingFor(request, {
    url: destination.url,
    format: destination.format === "auto" ? null : destination.format,
    appendPath: destination.appendPath,
    slug: endpoint.slug,
    name: endpoint.name ?? null,
    showEmailExtracts: endpoint.showEmailExtracts,
    ownerHeaders,
    attempt: 1,
    secret,
    sentField: destination.sentField,
    bodyTemplate: destination.bodyTemplate,
    messageTemplate: destination.messageTemplate,
    emailFields: endpoint.emailFields ?? [],
    mailgunSigningKey,
  });
  return {
    format: outgoing.facts.format,
    passes: verdict !== "skip",
    outgoing,
    facts: outgoing.facts,
  };
}

/** The outgoing request as the API shows it: text when it is UTF-8, else base64. */
export function describeOutgoing(prepared: PreparedDelivery) {
  if ("reason" in prepared.outgoing) return null;
  const { outgoing } = prepared.outgoing;
  const body = outgoing.body;
  let text: string | null = null;
  if (body) {
    const decoded = body.toString("utf8");
    text = Buffer.from(decoded, "utf8").equals(body) ? decoded : null;
  }
  return {
    method: outgoing.method,
    url: outgoing.url,
    headers: Object.fromEntries(outgoing.headers),
    body: text,
    bodyBase64: body && text === null ? body.toString("base64") : null,
  };
}

/**
 * Sends one delivery to a saved destination now, for the routes that test
 * one: what they answer, or why nothing could go out.
 */
export async function sendTestDelivery(
  userId: string,
  endpoint: EndpointRecord,
  destination: Destination,
  pick: { requestId?: string | null; kind?: "http" | "email" | null }
) {
  const picked = await pickRequest(endpoint, { ...pick, destination });
  if ("error" in picked) return picked;
  const { request, sample } = picked;
  const { format, passes, outgoing, facts } = await forAccount(userId, async () =>
    prepareDelivery(
      endpoint,
      destination,
      request,
      (await getDestinationSecret(endpoint.id, destination.id)) ?? "",
      await getDestinationHeaders(endpoint.id, destination.id),
      await getDestinationMailgunKey(endpoint.id, destination.id)
    )
  );
  if ("reason" in outgoing) return { error: outgoing.reason, status: 400 };
  const result = await sendForward(outgoing.outgoing, sendOptions());
  return {
    passes,
    requestId: sample ? null : request.id,
    answer: {
      ...result,
      delivered: isDelivered(result),
      url: outgoing.outgoing.url,
      sample,
      kind: request.kind,
      format,
      target: facts.target,
      // What was sent, for the result sentence.
      request: {
        method: request.method,
        path: request.path,
        subject: request.email?.subject ?? null,
        receivedAt: request.receivedAt,
      },
      sender: facts.sent,
    },
  };
}
