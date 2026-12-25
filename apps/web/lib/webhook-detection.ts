import { detectWebhookInfo } from "@webhooks-cc/sdk";

export interface DetectedWebhookFields {
  detectedProvider: string | null;
  detectedEvent: string | null;
}

export function deriveWebhookDetection(input: {
  headers: Record<string, string>;
  body?: string;
  contentType?: string;
  /** The body was not read: only what the headers settle is named, and no event. */
  bodyOmitted?: true;
}): DetectedWebhookFields {
  const detected = detectWebhookInfo({
    headers: input.headers,
    body: input.body,
    contentType: input.contentType,
    bodyOmitted: input.bodyOmitted,
  });

  return {
    detectedProvider: detected?.provider ?? null,
    detectedEvent: detected?.event ?? null,
  };
}
