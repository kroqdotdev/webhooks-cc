import { NextResponse } from "next/server";
import { DEFAULT_EMAIL_DOMAIN } from "@webhooks-cc/sdk/email";
import { createClient } from "@/lib/supabase/server";
import { resolveRedirectBase, sanitizeNextPath } from "@/lib/auth-redirect";
import { siteForHost } from "@/lib/site";
import { signupRefusalLoginCode } from "@/lib/auth-errors";
import { rememberHomeSite } from "@/lib/supabase/home-site";
import { recordSignupSource } from "@/lib/supabase/signup-source";
import { parseSignupSource } from "@/lib/signup-source";

/**
 * The login page with one of our error codes. GoTrue puts its error in the
 * fragment as well as the query, and a browser keeps a fragment across a
 * redirect whose Location has none, so the login page would carry
 * `#error=...&error_description=...`: supabase-js reads that as a failed
 * sign-in from the URL and skips restoring the stored session, and the
 * provider's text would sit in the address bar. An empty fragment replaces it.
 */
function loginError(base: string, code: string) {
  return NextResponse.redirect(`${base}/login?error=${code}#`);
}

export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get("code");
  const base = resolveRedirectBase(request, origin);

  // Validate next param to prevent open redirect
  const next = sanitizeNextPath(searchParams.get("next"));

  // Surface OAuth provider errors (e.g. user denied consent) as one of our
  // own codes; the login page only renders known codes, never provider text.
  const providerError = searchParams.get("error");
  const description = searchParams.get("error_description");
  if (providerError || description) {
    // GoTrue reports our signup hook's refusals (migrations 00052, 00072,
    // 00116, 00120) as access_denied too, with the hook's message.
    const code =
      signupRefusalLoginCode(description) ??
      (description?.includes(DEFAULT_EMAIL_DOMAIN)
        ? "capture_domain_email"
        : searchParams.get("error_code") === "user_banned"
          ? "user_banned"
          : providerError === "access_denied"
            ? "oauth_denied"
            : "oauth_error");
    return loginError(base, code);
  }

  if (code) {
    const supabase = await createClient();
    const { data, error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) {
      if (data.user) {
        await rememberHomeSite(data.user.id, siteForHost(new URL(base).host));
        // Where an account this sign-in just made came from (lib/signup-source.ts).
        const source = parseSignupSource(searchParams.get("from"));
        if (source) await recordSignupSource(data.user, source);
      }
      return NextResponse.redirect(`${base}${next}`);
    }
  }

  return loginError(base, "auth_callback_error");
}
