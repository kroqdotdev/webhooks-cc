import { createHmac } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import type { Page } from "@playwright/test";
import { sessionCookieName } from "@/lib/supabase/session-cookie";
import { admin, createTestUser, type TestUser } from "./auth";

/**
 * A staff member signed in past two-factor, as /ops requires: a test user
 * listed in `staff`, with an authenticator enrolled and verified the way the
 * browser does it, and the resulting aal2 session handed to the page.
 */

function totp(secret: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of secret.replace(/=+$/, "").toUpperCase()) {
    bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  }
  const key: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) key.push(parseInt(bits.slice(i, i + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const hmac = createHmac("sha1", Buffer.from(key)).update(counter).digest();
  const offset = hmac[19] & 15;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** Authenticators enrolled in this process, so a second sign-in reuses one. */
const factors = new Map<string, { id: string; secret: string }>();

export async function createStaffUser(): Promise<TestUser> {
  const user = await createTestUser();
  const { error } = await admin.from("staff").insert({ user_id: user.id });
  if (error) throw new Error(`staff insert failed: ${error.message}`);
  return user;
}

export async function removeStaffUser(user: TestUser): Promise<void> {
  await admin.from("staff").delete().eq("user_id", user.id);
  await admin.auth.admin.deleteUser(user.id);
}

export async function signInStaff(page: Page, user: TestUser, targetPath: string): Promise<void> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL!;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.SUPABASE_ANON_KEY!;
  const client = createClient(supabaseUrl, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { error: signInError } = await client.auth.signInWithPassword({
    email: user.email,
    password: user.password,
  });
  if (signInError) throw new Error(`signInWithPassword failed: ${signInError.message}`);
  let factor = factors.get(user.id);
  if (!factor) {
    const { data, error: enrollError } = await client.auth.mfa.enroll({ factorType: "totp" });
    if (enrollError) throw new Error(`mfa enroll failed: ${enrollError.message}`);
    factor = { id: data.id, secret: data.totp.secret };
    factors.set(user.id, factor);
  }
  const { data: verified, error: verifyError } = await client.auth.mfa.challengeAndVerify({
    factorId: factor.id,
    code: totp(factor.secret),
  });
  if (verifyError) throw new Error(`mfa verify failed: ${verifyError.message}`);

  await page.goto("/login");
  await page.waitForLoadState("domcontentloaded");
  const payload = JSON.stringify({
    access_token: verified.access_token,
    refresh_token: verified.refresh_token,
    expires_in: verified.expires_in,
    expires_at: Math.floor(Date.now() / 1000) + verified.expires_in,
    token_type: verified.token_type,
    user: verified.user,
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
  await page.goto(targetPath);
}
