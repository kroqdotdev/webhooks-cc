import { createHash, randomBytes } from "node:crypto";
import { adminClient, anonClient } from "./clients";

/** The password of every account made here. */
export const TEST_PASSWORD = "TestPassword123!";

/**
 * Creates an account through GoTrue's admin API, which sends no mail, and
 * returns its id. The address is confirmed unless `confirmed` is false.
 */
export async function createTestAccount(
  email: string,
  options: {
    name?: string;
    confirmed?: boolean;
    /** Written to the account's `users` row. */
    fields?: Record<string, unknown>;
    /** The suite's cleanup list; the id is on it before `fields` are written. */
    track?: string[];
  } = {}
): Promise<string> {
  const admin = adminClient();
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: TEST_PASSWORD,
    email_confirm: options.confirmed ?? true,
    ...(options.name ? { user_metadata: { full_name: options.name } } : {}),
  });
  if (error) throw error;
  const { id } = data.user;
  options.track?.push(id);
  if (options.fields && Object.keys(options.fields).length > 0) {
    // Unchecked, a failed update would run a paid case as Free and could still pass.
    const { error: updateError } = await admin.from("users").update(options.fields).eq("id", id);
    if (updateError) {
      // The caller never gets the id, and may keep no cleanup list.
      await admin.auth.admin.deleteUser(id);
      throw updateError;
    }
  }
  return id;
}

/** A client with a new session of the account's. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as in clients.ts
export async function signedInClient<Db = any>(email: string) {
  const client = anonClient<Db>();
  const { error } = await client.auth.signInWithPassword({
    email,
    password: TEST_PASSWORD,
  });
  if (error) throw error;
  return client;
}

/** The access token of a new session of the account's. */
export async function signIn(email: string): Promise<string> {
  const { data } = await (await signedInClient(email)).auth.getSession();
  return data.session!.access_token;
}

/** A working API key of the account: its raw value and its row's id. */
export async function createApiKey(
  userId: string,
  name = "test key"
): Promise<{ raw: string; id: string }> {
  const raw = `whcc_${randomBytes(24).toString("hex")}`;
  const { data, error } = await adminClient()
    .from("api_keys")
    .insert({
      user_id: userId,
      name,
      key_hash: createHash("sha256").update(raw).digest("hex"),
      key_prefix: raw.slice(0, 12),
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })
    .select("id")
    .single();
  if (error) throw error;
  return { raw, id: data.id };
}
