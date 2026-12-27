import { captureMail, captureWebhook, type CaptureAnswer } from "../../integration/helpers/capture";
import { admin, createTestUser, type TestUser } from "./auth";

/** An ISO time `days` from now; negative for the past. */
export const daysFromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

export async function updateUser(userId: string, fields: Record<string, unknown>): Promise<void> {
  const { error } = await admin.from("users").update(fields).eq("id", userId);
  if (error) throw error;
}

/** A test user ten days into a 30-day period, put on `users` for the suite's cleanup. */
export async function userWith(
  users: TestUser[],
  fields: Record<string, unknown>
): Promise<TestUser> {
  const user = await createTestUser();
  users.push(user);
  await updateUser(user.id, {
    period_start: daysFromNow(-10),
    period_end: daysFromNow(20),
    ...fields,
  });
  return user;
}

/** Puts a test user on Pro, with quota to spare; `fields` override. */
export function makePro(userId: string, fields: Record<string, unknown> = {}): Promise<void> {
  return updateUser(userId, {
    plan: "pro",
    request_limit: 10_000,
    requests_used: 0,
    period_end: daysFromNow(1),
    ...fields,
  });
}

/** An endpoint with a slug of its own, made straight in the database. */
export async function createEndpoint(
  userId: string,
  slugPrefix: string,
  name: string
): Promise<{ id: string; slug: string }> {
  const slug = `${slugPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const { data, error } = await admin
    .from("endpoints")
    .insert({ slug, name, user_id: userId })
    .select("id, slug")
    .single();
  if (error) throw error;
  return data;
}

/** The request id of a capture; one that was refused fails here, not on a row that never shows. */
function stored(slug: string, { status, request_id }: CaptureAnswer): string {
  if (!request_id) throw new Error(`The capture on ${slug} was refused: ${status}`);
  return request_id;
}

/** Captures an HTTP request as the receiver does; its request id. */
export async function captureRequest(
  slug: string,
  path: string,
  {
    body = JSON.stringify({ path }),
    contentType = "application/json",
    receivedAt = new Date(),
  }: { body?: string; contentType?: string; receivedAt?: Date } = {}
): Promise<string> {
  const answer = await captureWebhook(slug, {
    p_path: path,
    p_headers: { "content-type": contentType },
    p_body: body,
    p_content_type: contentType,
    p_received_at: receivedAt.toISOString(),
  });
  return stored(slug, answer);
}

/** The same for an email. */
export async function captureEmail(
  slug: string,
  subject: string,
  text: string,
  {
    from = { name: "Acme", address: "orders@acme.example" },
    tag,
  }: { from?: { name: string; address: string }; tag?: string } = {}
): Promise<string> {
  const to = `${slug}${tag ? `+${tag}` : ""}@mailhooks.cc`;
  const sender = `${from.name} <${from.address}>`;
  const answer = await captureMail(
    slug,
    { subject, from: [from], to: [{ name: null, address: to }], ...(tag && { tag }), text },
    {
      p_path: to,
      p_headers: { subject, from: sender },
      p_body: `From: ${sender}\r\nSubject: ${subject}\r\n\r\n${text.replace(/\n/g, "\r\n")}`,
    }
  );
  return stored(slug, answer);
}
