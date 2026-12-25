import { createHmac } from "node:crypto";
import { createClient, type Session } from "@supabase/supabase-js";
import type { Page } from "@playwright/test";
import { sessionCookieName } from "@/lib/supabase/session-cookie";
import { admin, createTestUser, deleteTestUser, type TestUser } from "./auth";

/**
 * A staff member with a real two-factor session: the account is listed in
 * `staff`, enrolls an authenticator, and passes it with a code computed here
 * (RFC 6238), so /ops admits the session exactly as it would a person's.
 */

function base32(secret: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of secret.replace(/=+$/, "").toUpperCase()) {
    const value = alphabet.indexOf(char);
    if (value < 0) continue;
    bits += value.toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

export function totp(secret: string, at = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = createHmac("sha1", base32(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return code.toString().padStart(6, "0");
}

export interface StaffUser extends TestUser {
  session: Session;
}

export async function createStaffUser(): Promise<StaffUser> {
  const user = await createTestUser();
  try {
    return { ...user, session: await becomeStaff(user) };
  } catch (error) {
    // The caller never gets the user to clean up: remove what was made.
    await deleteStaffUser(user).catch(() => {});
    throw error;
  }
}

async function becomeStaff(user: TestUser): Promise<Session> {
  const { error: staffError } = await admin.from("staff").insert({ user_id: user.id });
  if (staffError) throw new Error(`Listing staff failed: ${staffError.message}`);
  return enrollAuthenticator(user);
}

/** Gives an account an authenticator app; the session returned has passed it. */
export async function enrollAuthenticator(user: TestUser): Promise<Session> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL!;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.SUPABASE_ANON_KEY!;
  const client = createClient(supabaseUrl, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const signedIn = await client.auth.signInWithPassword({
    email: user.email,
    password: user.password,
  });
  if (signedIn.error) throw new Error(`signInWithPassword failed: ${signedIn.error.message}`);
  const enrolled = await client.auth.mfa.enroll({ factorType: "totp" });
  if (enrolled.error) throw new Error(`Enrolling TOTP failed: ${enrolled.error.message}`);
  const verified = await client.auth.mfa.challengeAndVerify({
    factorId: enrolled.data.id,
    code: totp(enrolled.data.totp.secret),
  });
  if (verified.error) throw new Error(`Passing TOTP failed: ${verified.error.message}`);
  const { data } = await client.auth.getSession();
  if (!data.session) throw new Error("No session after the second factor");
  return data.session;
}

export async function deleteStaffUser(user: TestUser): Promise<void> {
  await admin.from("staff").delete().eq("user_id", user.id);
  await deleteTestUser(user.id);
}

/** Puts the staff member's two-factor session in the browser and opens `path`. */
export async function signInStaff(page: Page, user: StaffUser, path = "/ops"): Promise<void> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL!;
  await page.goto("/login");
  await page.waitForLoadState("domcontentloaded");
  const { session } = user;
  const payload = JSON.stringify({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_in: session.expires_in,
    expires_at: session.expires_at,
    token_type: session.token_type,
    user: session.user,
  });
  await page.context().addCookies([
    {
      name: `${sessionCookieName(supabaseUrl)}.0`,
      value: `base64-${Buffer.from(payload).toString("base64")}`,
      domain: new URL(page.url()).hostname,
      path: "/",
      httpOnly: false,
      secure: false,
      sameSite: "Lax",
    },
  ]);
  await page.goto(path);
}
