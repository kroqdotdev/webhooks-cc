import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { LOGIN_ERROR_CODES, type LoginErrorCode } from "@/lib/auth-errors";
import { admin, deleteTestUser } from "./helpers/auth";

/**
 * A Google or GitHub sign-up that GoTrue's before-user-created hook refuses
 * (migrations 00052, 00116, 00120) comes back to /auth/callback as an error,
 * and the login page says why, with the support address where there is one.
 *
 * No real provider is involved. The hook's messages come from the dev GoTrue
 * itself: each case signs up by email first, which runs the same hook and
 * hands back the same message. The redirect is then built as GoTrue v2.197.0
 * builds it for an error in the external provider callback
 * (internal/api/external.go, redirectErrors and getErrorQueryString): the
 * hook's error is an HTTPError with the hook's http_code (403) and message
 * and no error code, so the callback URL GoTrue was given keeps its own
 * query and gains `error=access_denied` (oauthErrorMap[403]),
 * `error_code=` (empty) and `error_description=<message>`, encoded by Go's
 * url.Values.Encode (keys sorted, spaces as +); the fragment repeats error
 * and error_description (an empty error_code is left out) and adds `sb=`.
 * Only the query reaches the server.
 */

const RUN = Date.now();
const PASSWORD = "E2eTestPassword123!";
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
/**
 * A /64 of its own under the IPv6 documentation prefix 3fff::/20 (RFC 9637),
 * which no other suite uses: a block on a shared range would refuse another
 * suite's sign-ups run alongside, and one network allows one live block.
 */
const NET_ID = `${Math.floor(Math.random() * 0x1000).toString(16)}:${Math.floor(
  Math.random() * 0x10000
).toString(16)}:${Math.floor(Math.random() * 0x10000).toString(16)}`;
const NETWORK = `3fff:${NET_ID}::/64`;
const NETWORK_ADDRESS = `3fff:${NET_ID}::17`;
const BLOCK_REASON = "e2e: OAuth sign-up refusal";
const BLOCKED_DOMAIN = `oauth-refused-${RUN}.example`;

const messages: Partial<Record<"capture" | "domain" | "banned" | "network", string>> = {};
let blockId: string | null = null;
let banId: string | null = null;

/** GoTrue through the dev gateway, optionally behind a proxy that names the client. */
function gotrue(forwardedFor?: string) {
  return createClient(SUPABASE_URL, ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: forwardedFor ? { "X-Forwarded-For": forwardedFor } : {} },
  });
}

/** The hook's message for a refused sign-up, as GoTrue answers it. */
async function refusal(email: string, forwardedFor?: string): Promise<string> {
  const { data, error } = await gotrue(forwardedFor).auth.signUp({ email, password: PASSWORD });
  if (data.user) {
    await deleteTestUser(data.user.id);
    throw new Error(`The sign-up for ${email} was not refused.`);
  }
  if (!error || error.status !== 403) {
    throw new Error(`Expected the hook's 403, got ${error?.status}: ${error?.message}`);
  }
  return error.message;
}

/** Go's url.QueryEscape: everything but A-Z a-z 0-9 - _ . ~ escaped, spaces as +. */
function goQueryEscape(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, "+");
}

/** Go's url.Values.Encode: keys sorted, each pair escaped. */
function goEncode(values: Record<string, string>): string {
  return Object.keys(values)
    .sort()
    .map((key) => `${goQueryEscape(key)}=${goQueryEscape(values[key])}`)
    .join("&");
}

/** Where GoTrue sends the browser when it, or the hook, refuses an OAuth sign-in. */
function refusedCallback(message: string, errorCode = ""): string {
  // What the sign-in buttons pass as redirectTo (components/auth/oauth-signin-buttons.tsx).
  const own = { next: "/dashboard" };
  const query = goEncode({
    ...own,
    error: "access_denied",
    error_code: errorCode,
    error_description: message,
  });
  const fragment = goEncode({ error: "access_denied", error_description: message, sb: "" });
  return `/auth/callback?${query}#${fragment}`;
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  // The capture domain (00052).
  messages.capture = await refusal(`oauth-refused-${RUN}@mailhooks.cc`);

  // A domain on staff's sign-up block list (00116).
  const { error: domainError } = await admin
    .from("signup_blocked_domains")
    .insert({ domain: BLOCKED_DOMAIN, reason: "e2e: OAuth sign-up refusal" });
  if (domainError) throw domainError;
  messages.domain = await refusal(`someone@${BLOCKED_DOMAIN}`);

  // A banned address (00116): the ban outlives the account it was made on.
  const bannedEmail = `oauth-banned-${RUN}@webhooks-test.local`;
  const { data: created, error: createError } = await admin.auth.admin.createUser({
    email: bannedEmail,
    password: PASSWORD,
    email_confirm: true,
  });
  if (createError) throw createError;
  try {
    const banned = await admin.rpc("ops_moderate_account", {
      p_user_id: created.user!.id,
      p_action: "ban",
      p_until: null,
      p_category: "spam",
      p_reason: "e2e: OAuth sign-up refusal for a banned address.",
      p_staff_id: null,
    });
    if (banned.error) throw banned.error;
    const { data: ban, error: banError } = await admin
      .from("banned_emails")
      .select("id")
      .eq("user_id", created.user!.id)
      .single();
    if (banError) throw banError;
    banId = ban.id;
  } finally {
    await deleteTestUser(created.user!.id);
  }
  messages.banned = await refusal(bannedEmail);

  // A network blocked for sign-ups (00120), as GoTrue sees it behind a proxy.
  const block = await admin.rpc("ops_network_block_add", {
    p_network: NETWORK,
    p_surfaces: ["signups"],
    p_reason: BLOCK_REASON,
    // Ends on its own, so a run that dies before afterAll leaves nothing live.
    p_expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    p_staff: randomUUID(),
  });
  if (block.error) throw block.error;
  blockId = (block.data as { id: string }).id;
  messages.network = await refusal(`oauth-network-${RUN}@webhooks-test.local`, NETWORK_ADDRESS);
});

test.afterAll(async () => {
  await admin.from("signup_blocked_domains").delete().eq("domain", BLOCKED_DOMAIN);
  if (banId) await admin.from("banned_emails").delete().eq("id", banId);
  if (blockId) await admin.from("network_blocks").delete().eq("id", blockId);
  // Blocks an interrupted run left behind stopped applying when they ended;
  // the daily cleanup only removes blocks someone ended, so they go here.
  await admin
    .from("network_blocks")
    .delete()
    .eq("reason", BLOCK_REASON)
    .lt("expires_at", new Date().toISOString());
});

const CASES: {
  name: string;
  key: keyof typeof messages;
  code: LoginErrorCode;
  support: boolean;
}[] = [
  {
    name: "an address at the capture domain",
    key: "capture",
    code: "capture_domain_email",
    support: false,
  },
  {
    name: "an address at a blocked domain",
    key: "domain",
    code: "signup_email_refused",
    support: true,
  },
  { name: "a banned address", key: "banned", code: "signup_email_refused", support: true },
  { name: "a blocked network", key: "network", code: "signup_network_blocked", support: true },
];

for (const refused of CASES) {
  test(`an OAuth sign-up refused for ${refused.name} says why on the login page`, async ({
    page,
  }) => {
    const message = messages[refused.key]!;
    await page.goto(refusedCallback(message));
    // The callback's empty fragment replaces GoTrue's, which the browser
    // would otherwise carry to the login page.
    await expect(page).toHaveURL(new RegExp(`/login\\?error=${refused.code}#?$`));
    expect(await page.evaluate(() => window.location.hash)).toBe("");
    const copy = LOGIN_ERROR_CODES[refused.code];
    await expect(page.getByText(copy, { exact: true })).toBeVisible();
    if (refused.support) expect(copy).toContain("support@webhooks.cc");
    await expect(page.getByText(/cancelled/i)).toHaveCount(0);
    await expect(page.getByText(LOGIN_ERROR_CODES.oauth_error)).toHaveCount(0);
  });
}

test("a provider error that is not the hook's still reads as cancelled", async ({ page }) => {
  // A person who turns down the provider's consent screen: access_denied
  // with the provider's own description, which names none of the hook's.
  await page.goto(refusedCallback("The user denied the request."));
  await expect(page).toHaveURL(/\/login\?error=oauth_denied#?$/);
  await expect(page.getByText(LOGIN_ERROR_CODES.oauth_denied, { exact: true })).toBeVisible();
});

test("a suspended account's sign-in says the account is disabled", async ({ page }) => {
  await page.goto(refusedCallback("User is banned", "user_banned"));
  await expect(page).toHaveURL(/\/login\?error=user_banned#?$/);
  await expect(page.getByText("This account has been disabled", { exact: true })).toBeVisible();
});
