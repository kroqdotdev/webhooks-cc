import { adminClient } from "./clients";

export interface CaptureAnswer {
  status: string;
  request_id: string;
  billing_key?: string;
  retry_after?: number | null;
  live?: boolean;
}

/**
 * Stores a webhook as the receiver does, through capture_webhook(), and returns
 * its answer: one that was refused is an answer too. A JSON POST to "/" unless
 * `args`, named as the function's own, say otherwise.
 */
export async function captureWebhook(
  slug: string,
  args: Record<string, unknown> = {}
): Promise<CaptureAnswer> {
  const { data, error } = await adminClient().rpc("capture_webhook", {
    p_slug: slug,
    p_method: "POST",
    p_path: "/",
    p_headers: { "content-type": "application/json" },
    p_body: "{}",
    p_query_params: {},
    p_content_type: "application/json",
    p_ip: "192.0.2.10",
    p_received_at: new Date().toISOString(),
    ...args,
  });
  if (error) throw error;
  return data;
}

/** The same for an email, whose parsed form is `email`. */
export function captureMail(
  slug: string,
  email: { subject: string } & Record<string, unknown>,
  args: Record<string, unknown> = {}
): Promise<CaptureAnswer> {
  return captureWebhook(slug, {
    p_method: "EMAIL",
    p_path: `${slug}@mailhooks.cc`,
    p_headers: { subject: email.subject },
    p_body: `Subject: ${email.subject}\r\n\r\n${email.text ?? "body"}\r\n`,
    p_content_type: "message/rfc822",
    p_kind: "email",
    p_email: email,
    ...args,
  });
}
