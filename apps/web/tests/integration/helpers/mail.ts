import { signMailRequest } from "@/lib/test-email";

/** The receiver's private mail listener (`make dev-receiver` opens it). */
export const MAIL_URL = (process.env.MAIL_INGEST_URL ?? "http://127.0.0.1:3002").replace(/\/$/, "");

/** Posts to the receiver's mail API, signed as the MX host signs. */
export function signedMailPost(
  path: string,
  body: string,
  secret = process.env.CAPTURE_SHARED_SECRET!
): Promise<Response> {
  const timestamp = Math.floor(Date.now() / 1000);
  return fetch(`${MAIL_URL}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-mail-timestamp": String(timestamp),
      "x-mail-signature": signMailRequest(secret, timestamp, "POST", path, body),
    },
    body,
  });
}

/** Polls the dev Inbucket (mailbox = the address's local part) for a matching message. */
export async function waitForMail(mailbox: string, subject: RegExp) {
  const base = process.env.INBUCKET_URL ?? "http://localhost:9000";
  for (let attempt = 0; attempt < 20; attempt++) {
    const res = await fetch(`${base}/api/v1/mailbox/${encodeURIComponent(mailbox)}`);
    const messages = res.ok ? ((await res.json()) as { from: string; subject: string }[]) : [];
    const match = messages.find((message) => subject.test(message.subject));
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`No message matching ${subject} in Inbucket mailbox ${mailbox}`);
}
