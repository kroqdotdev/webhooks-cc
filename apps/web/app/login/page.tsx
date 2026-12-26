"use client";

import { FormAlert } from "@/components/form-alert";
import { PageLoading } from "@/components/page-loading";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { AuthPageShell } from "@/components/auth/auth-page-shell";
import { OAuthSignInButtons } from "@/components/auth/oauth-signin-buttons";
import { EmailPasswordForm, type EmailPasswordMode } from "@/components/auth/email-password-form";
import { SiteLink } from "@/components/nav/site-link";
import { useAuth } from "@/components/providers/supabase-auth-provider";
import { useSite } from "@/components/providers/site-provider";
import { sanitizeNextPath } from "@/lib/auth-redirect";
import { describeLoginError } from "@/lib/auth-errors";
import { loginPageSource } from "@/lib/signup-source";

export default function LoginPage() {
  return (
    <Suspense fallback={<PageLoading />}>
      <LoginContent />
    </Suspense>
  );
}

function LoginContent() {
  const { isAuthenticated, isLoading } = useAuth();
  const site = useSite();
  const router = useRouter();
  const searchParams = useSearchParams();

  const rawRedirect = searchParams.get("redirect");
  // A path on this site only (lib/auth-redirect.ts).
  const redirectTo = sanitizeNextPath(rawRedirect);
  // Set by /auth/callback (OAuth errors) and /auth/confirm (bad email links).
  const urlError = describeLoginError(searchParams.get("error"));
  // ?mode=sign-up opens the form on account creation (the sign-up links on the landing pages).
  const initialMode: EmailPasswordMode =
    searchParams.get("mode") === "sign-up" ? "sign-up" : "sign-in";
  const [mode, setMode] = useState<EmailPasswordMode>(initialMode);
  // Where the sign-up or sign-in link came from (lib/signup-source.ts), else
  // the page the sign-in was asked for, else "login".
  const signupSource = loginPageSource(searchParams.get("from"), rawRedirect);

  useEffect(() => {
    if (!isLoading && isAuthenticated) {
      router.replace(redirectTo);
    }
  }, [isAuthenticated, isLoading, router, redirectTo]);

  if (isLoading || isAuthenticated) {
    return <PageLoading />;
  }

  return (
    <AuthPageShell>
      <div className="text-center mb-8">
        <h1 className="text-2xl font-bold mb-2">
          {mode === "sign-up" ? `Create your ${site.name} account` : `Sign in to ${site.name}`}
        </h1>
        <p className="text-muted-foreground">Continue with GitHub, Google, or email</p>
      </div>

      {urlError ? <FormAlert className="mb-4">{urlError}</FormAlert> : null}

      <OAuthSignInButtons redirectTo={redirectTo} signupSource={signupSource} />

      <div className="flex items-center gap-3 my-6" aria-hidden="true">
        <div className="h-px flex-1 bg-border" />
        <span className="text-xs text-muted-foreground">or</span>
        <div className="h-px flex-1 bg-border" />
      </div>

      <EmailPasswordForm
        redirectTo={redirectTo}
        initialMode={initialMode}
        signupSource={signupSource}
        onModeChange={(next) => {
          setMode(next);
          // The address says which form is open, so it can be shared or reloaded.
          // Not router.replace(): when its request fails, Next loads the page
          // anew, without the email typed so far.
          const params = new URLSearchParams(searchParams.toString());
          if (next === "sign-up") params.set("mode", "sign-up");
          else params.delete("mode");
          const query = params.toString();
          window.history.replaceState(null, "", query ? `/login?${query}` : "/login");
        }}
      />

      <p className="text-center text-sm text-muted-foreground mt-8">
        By signing in or creating an account, you agree to our{" "}
        <SiteLink href="/terms" className="underline hover:text-foreground">
          Terms of Service
        </SiteLink>{" "}
        and{" "}
        <SiteLink href="/privacy" className="underline hover:text-foreground">
          Privacy Policy
        </SiteLink>
        .
      </p>
      <p className="text-center text-xs text-muted-foreground mt-3">
        We record how your account is used to improve the service. That stays with us: we never sell
        or share it.{" "}
        <SiteLink href="/privacy#analytics" className="underline hover:text-foreground">
          How analytics work
        </SiteLink>
      </p>
    </AuthPageShell>
  );
}
