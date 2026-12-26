import { createClient, type Session } from "@supabase/supabase-js";
import type { Page } from "@playwright/test";
import { sessionCookieName } from "@/lib/supabase/session-cookie";

if (!process.env.SUPABASE_URL) throw new Error("SUPABASE_URL env var required");
const SUPABASE_URL = process.env.SUPABASE_URL;
/** The address the browser uses, which the session cookie is named after. */
const PUBLIC_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

export const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

export interface TestUser {
  id: string;
  email: string;
  password: string;
}

export async function createTestUser(): Promise<TestUser> {
  const email = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@webhooks-test.local`;
  const password = "E2eTestPassword123!";

  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: {
      full_name: "E2E Test User",
      // Inline, so no request leaves for it: a remote URL that is not an
      // image (pages allow any https image) is blocked by the browser's
      // ORB check, and Playwright never sees that request end, so
      // waitForLoadState("networkidle") hangs.
      avatar_url:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    },
  });

  if (error) throw new Error(`Failed to create test user: ${error.message}`);

  return { id: data.user!.id, email, password };
}

export async function deleteTestUser(userId: string): Promise<void> {
  // deleteUser returns an auth error rather than throwing it. A 404 is an
  // account the test deleted itself.
  const { error } = await admin.auth.admin.deleteUser(userId);
  if (error && error.status !== 404) {
    throw new Error(`Failed to delete test user ${userId}: ${error.message}`);
  }
}

/** Deletes each account that was made; one that fails stops none of the rest, and is named at the end. */
export async function deleteTestUsers(...users: (TestUser | undefined)[]): Promise<void> {
  const failures: string[] = [];
  for (const user of users) {
    if (user) await deleteTestUser(user.id).catch((error: Error) => failures.push(error.message));
  }
  if (failures.length > 0) throw new Error(failures.join("\n"));
}

/**
 * Resolve the auth user id for an account created through the UI (sign-up
 * form), via the public.users row the handle_new_user trigger writes at
 * signup, so the spec can clean it up.
 */
export async function findUserIdByEmail(email: string): Promise<string | null> {
  const { data, error } = await admin.from("users").select("id").eq("email", email).maybeSingle();
  if (error) throw error;
  return data?.id ?? null;
}

/**
 * Mint a recovery token hash without sending mail, for driving /auth/confirm
 * directly. `properties.hashed_token` is what our email templates carry; the
 * returned action_link points at GoTrue's own verify endpoint, which the app
 * deliberately bypasses.
 */
export async function generateRecoveryTokenHash(email: string): Promise<string> {
  const { data, error } = await admin.auth.admin.generateLink({ type: "recovery", email });
  if (error) throw new Error(`generateLink failed: ${error.message}`);
  return data.properties!.hashed_token;
}

/** Magic-link token hash: verifies under `type=email`, like a signup confirmation. */
export async function generateMagicLinkTokenHash(email: string): Promise<string> {
  const { data, error } = await admin.auth.admin.generateLink({ type: "magiclink", email });
  if (error) throw new Error(`generateLink failed: ${error.message}`);
  return data.properties!.hashed_token;
}

/** Signs the account in with its password, outside any browser. */
export async function passwordSession(user: TestUser): Promise<Session> {
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.SUPABASE_ANON_KEY!;
  const client = createClient(PUBLIC_URL, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data, error } = await client.auth.signInWithPassword({
    email: user.email,
    password: user.password,
  });
  if (error) throw new Error(`signInWithPassword failed: ${error.message}`);
  return data.session!;
}

/** Puts a session in the browser, in the cookie the app reads, and opens `targetPath`. */
export async function openWithSession(
  page: Page,
  session: Session,
  targetPath: string,
  origin = ""
): Promise<void> {
  // Navigate to any page to establish the correct origin
  await page.goto(`${origin}/login`);
  await page.waitForLoadState("domcontentloaded");

  // @supabase/ssr stores the session as chunked cookies, under the name the
  // app gives them (named after the public address, lib/supabase/session-cookie.ts).
  const sessionPayload = JSON.stringify({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_in: session.expires_in,
    expires_at: session.expires_at,
    token_type: session.token_type,
    user: session.user,
  });
  await page.context().addCookies([
    {
      name: `${sessionCookieName(PUBLIC_URL)}.0`,
      value: `base64-${Buffer.from(sessionPayload).toString("base64")}`,
      domain: new URL(page.url()).hostname,
      path: "/",
      httpOnly: false,
      secure: false,
      sameSite: "Lax",
    },
  ]);
  await page.goto(`${origin}${targetPath}`);
}

/** Signs a test user in without the login form, and waits until the page has settled. */
export async function signInTestUser(
  page: Page,
  testUser: TestUser,
  targetPath = "/account",
  /** Another site's origin (mailhooks.cc's); sessions are per host. Default: baseURL. */
  origin?: string
): Promise<void> {
  await openWithSession(page, await passwordSession(testUser), targetPath, origin);
  await page.waitForLoadState("networkidle");
}
