"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CODE_PATTERN, EnterCode, formatCode, Notice } from "@/components/auth/code-entry";
import { FormAlert, NetworkNoticeBox } from "@/components/form-alert";
import { SiteHeader } from "@/components/nav/site-header";
import { InlineLoading, PageLoading } from "@/components/page-loading";
import { SupabaseAuthProvider, useAuth } from "@/components/providers/supabase-auth-provider";
import { MfaGate } from "@/components/auth/mfa-challenge";
import { trackCliDeviceAuthorized } from "@/lib/analytics";
import { askedAgo, countryName } from "@/lib/asked-from";
import { networkNotice } from "@/lib/device-login-notice";

// The page a device login is approved on. `whk auth login` opens it with the
// code in the address (?code=), so nobody types it: the person compares it
// with the terminal instead, and sees which client asked, from where, and
// whether from this browser's network. A click alone is not enough, because
// a link that approves on one click is what device-code phishing sends.

export default function CliVerifyPage() {
  return (
    <SupabaseAuthProvider>
      <MfaGate>
        <Suspense fallback={<PageLoading />}>
          <CliVerifyContent />
        </Suspense>
      </MfaGate>
    </SupabaseAuthProvider>
  );
}

interface LoginRequest {
  userCode: string;
  client: string | null;
  country: string | null;
  remote: boolean;
  network: "same" | "different" | "unknown";
  createdAt: number;
  expiresAt: number;
}

type Phase =
  | { kind: "enter" }
  | { kind: "loading" }
  | { kind: "review"; login: LoginRequest }
  | { kind: "approved"; email: string | null }
  | { kind: "denied" }
  | { kind: "gone"; message: string }
  | { kind: "failed"; message: string };

function CliVerifyContent() {
  const { isAuthenticated, isLoading, user } = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();
  const codeInUrl = formatCode(searchParams.get("code") ?? "");
  const code = CODE_PATTERN.test(codeInUrl) ? codeInUrl : null;

  const [phase, setPhase] = useState<Phase>(code ? { kind: "loading" } : { kind: "enter" });
  const [submitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      const here = code ? `/cli/verify?code=${encodeURIComponent(code)}` : "/cli/verify";
      router.replace(`/login?redirect=${encodeURIComponent(here)}`);
    }
  }, [isAuthenticated, isLoading, router, code]);

  const load = useCallback(async (userCode: string) => {
    setPhase({ kind: "loading" });
    setProblem(null);
    try {
      const response = await fetch(`/api/auth/device-request?code=${encodeURIComponent(userCode)}`);
      const result = (await response.json()) as LoginRequest & { error?: string };
      if (response.status === 404) {
        setPhase({ kind: "gone", message: result.error ?? "This code has expired." });
      } else if (!response.ok) {
        // A rate limit or a failure on our side: the code may still be good.
        setPhase({ kind: "failed", message: result.error ?? "This login could not be loaded." });
      } else {
        setPhase({ kind: "review", login: result });
      }
    } catch {
      setPhase({ kind: "failed", message: "This login could not be loaded." });
    }
  }, []);

  useEffect(() => {
    if (!isAuthenticated) return;
    if (code) void load(code);
    else setPhase({ kind: "enter" });
  }, [isAuthenticated, code, load]);

  const decide = async (userCode: string, approve: boolean) => {
    setSubmitting(true);
    setProblem(null);
    try {
      const response = await fetch(
        approve ? "/api/auth/device-authorize" : "/api/auth/device-deny",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userCode }),
        }
      );
      const result = (await response.json()) as { email?: string; error?: string };
      if (!response.ok) throw new Error(result.error || "That did not work. Try again.");
      if (approve) {
        trackCliDeviceAuthorized();
        setPhase({ kind: "approved", email: result.email ?? null });
      } else {
        setPhase({ kind: "denied" });
      }
    } catch (err) {
      setProblem(err instanceof Error ? err.message : "That did not work. Try again.");
    } finally {
      setSubmitting(false);
    }
  };

  if (isLoading || !isAuthenticated) return <PageLoading />;

  return (
    <div className="min-h-screen flex flex-col">
      <SiteHeader />

      <main className="flex-1 flex items-center justify-center px-4 pt-10 pb-12">
        <div className="w-full max-w-md" data-testid="cli-verify">
          {phase.kind === "loading" && <InlineLoading />}

          {phase.kind === "enter" && (
            <EnterCode
              title="Approve a CLI login"
              inputId="device-code"
              onSubmit={(entered) =>
                router.replace(`/cli/verify?code=${encodeURIComponent(entered)}`)
              }
            >
              Enter the code your terminal shows. Newer versions of whk open this page with the code
              already in it.
            </EnterCode>
          )}

          {phase.kind === "review" && (
            <Review
              login={phase.login}
              email={user?.email ?? null}
              problem={problem}
              submitting={submitting}
              onApprove={() => void decide(phase.login.userCode, true)}
              onDeny={() => void decide(phase.login.userCode, false)}
            />
          )}

          {phase.kind === "approved" && (
            <Notice title="Login approved">
              {phase.email
                ? `The terminal is signed in as ${phase.email}. You can close this page.`
                : "The terminal is signed in. You can close this page."}{" "}
              If that was a mistake, revoke its key under{" "}
              <Link href="/account/api-keys" className="text-primary underline">
                API keys
              </Link>
              .
            </Notice>
          )}

          {phase.kind === "failed" && (
            <div className="text-center">
              <h1 className="text-2xl font-bold mb-3">Something went wrong</h1>
              <p className="text-muted-foreground mb-6">{phase.message} The code may still work.</p>
              <Button variant="surface" onClick={() => code && void load(code)}>
                Try again
              </Button>
            </div>
          )}

          {phase.kind === "denied" && (
            <Notice title="Login refused">
              The terminal that asked gets nothing, and its code no longer works. If you did not
              start this login, someone may have sent you the link: you can ignore it.
            </Notice>
          )}

          {phase.kind === "gone" && (
            <Notice title="This code no longer works">
              {phase.message} Run <code className="font-mono">whk auth login</code> again for a new
              one.
            </Notice>
          )}
        </div>
      </main>
    </div>
  );
}

function Review(props: {
  login: LoginRequest;
  email: string | null;
  problem: string | null;
  submitting: boolean;
  onApprove: () => void;
  onDeny: () => void;
}) {
  const { login } = props;

  return (
    <div>
      <h1 className="text-2xl font-bold mb-2 text-center">Approve a CLI login</h1>
      <p className="text-muted-foreground mb-6 text-center">
        A terminal asks to sign in to webhooks.cc
        {props.email ? (
          <>
            {" "}
            as <span className="font-mono text-foreground">{props.email}</span>
          </>
        ) : null}
        .
      </p>

      <div className="text-center mb-6">
        <p
          className="font-mono text-4xl sm:text-5xl font-semibold tracking-[0.12em] text-foreground"
          data-testid="device-code"
        >
          {login.userCode}
        </p>
        <p className="mt-3 text-sm text-muted-foreground">
          Is this the code in your terminal? Approve only if it matches.
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          If you did not just run <code className="font-mono">whk auth login</code> yourself, choose
          This wasn&apos;t me.
        </p>
      </div>

      <Card className="p-4 mb-4 space-y-2 text-sm" render={<dl />}>
        <div className="flex justify-between gap-4">
          <dt className="text-muted-foreground">Client</dt>
          <dd className="text-right">
            <span className="break-all">{login.client ?? "Not given"}</span>
            <span className="block text-xs text-muted-foreground">as it describes itself</span>
          </dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-muted-foreground">From</dt>
          <dd className="text-right">{login.country ? countryName(login.country) : "Unknown"}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-muted-foreground">Asked</dt>
          <dd className="text-right">{askedAgo(login.createdAt)}</dd>
        </div>
      </Card>

      <NetworkNoticeBox notice={networkNotice(login.network, login.remote)} />

      <p className="text-sm text-muted-foreground mb-6">
        Approving gives that terminal an API key with access to your account for 90 days. You can
        revoke it under API keys in your account.
      </p>

      {props.problem && <FormAlert className="mb-4">{props.problem}</FormAlert>}

      <div className="grid gap-3">
        <Button
          className="w-full h-12 text-base"
          disabled={props.submitting}
          onClick={props.onApprove}
        >
          Approve login
        </Button>
        <Button
          variant="surface"
          className="w-full h-11 text-sm"
          disabled={props.submitting}
          onClick={props.onDeny}
        >
          This wasn&apos;t me
        </Button>
      </div>
    </div>
  );
}
