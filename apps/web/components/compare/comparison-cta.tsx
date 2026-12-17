"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { OAuthSignInButtons } from "@/components/auth/oauth-signin-buttons";
import {
  SupabaseAuthProvider,
  useIsAuthenticated,
} from "@/components/providers/supabase-auth-provider";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";

const DEFAULT_HEADING = "Start testing webhooks in under a minute";
const DEFAULT_LABEL = "Try it yourself";

interface ComparisonCTAProps {
  compact?: boolean;
  /** The full-size card's heading; the mail comparisons say email. */
  heading?: string;
  /** The compact card's label: short, it sits beside the sign-in buttons. */
  label?: string;
  /**
   * The steps of moving over from the compared tool, after getting an
   * endpoint (which this card words for signed-in and signed-out visitors),
   * shown on the full-size card in place of the generic line.
   */
  steps?: ReactNode[];
}

export function ComparisonCTA({
  compact = false,
  heading = DEFAULT_HEADING,
  label = DEFAULT_LABEL,
  steps,
}: ComparisonCTAProps) {
  return (
    <SupabaseAuthProvider>
      <ComparisonCTAInner compact={compact} heading={heading} label={label} steps={steps} />
    </SupabaseAuthProvider>
  );
}

function ComparisonCTAInner({
  compact,
  heading,
  label,
  steps,
}: Required<Omit<ComparisonCTAProps, "steps">> & Pick<ComparisonCTAProps, "steps">) {
  const isAuthenticated = useIsAuthenticated();

  // Signed-out is the default branch so the CTA is part of the prerendered
  // HTML; authenticated visitors see it swap to the dashboard link.
  if (compact) {
    return (
      <Card className="bg-card mb-10 flex flex-col sm:flex-row sm:items-center gap-4">
        <p className="font-bold shrink-0">{label}</p>
        {isAuthenticated ? (
          <Button variant="primary" className="text-sm" render={<Link href="/dashboard" />}>
            Go to Dashboard
            <ArrowRight className="inline-block ml-1.5 h-4 w-4" />
          </Button>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <OAuthSignInButtons
              redirectTo="/dashboard"
              layout="horizontal"
              raised
              buttonClassName="h-10 text-sm px-4"
            />
            <span className="text-sm text-muted-foreground">
              or{" "}
              <Link
                href="/"
                className="text-foreground font-semibold hover:text-primary transition-colors"
              >
                try the webhook tester without an account
              </Link>
            </span>
          </div>
        )}
      </Card>
    );
  }

  return (
    <Card className="bg-card mt-12" render={<section />}>
      <h2 className="text-2xl font-bold mb-2">{heading}</h2>
      {steps?.length ? (
        <ol className="list-decimal pl-5 text-muted-foreground space-y-1.5 mb-5">
          <li>
            {isAuthenticated
              ? "Open the dashboard and pick the endpoint to use, or make one with New endpoint."
              : "Sign in below with GitHub or Google. A new account gets its first endpoint at once, on the free plan, with no card."}
          </li>
          {steps.map((step, i) => (
            <li key={i}>{step}</li>
          ))}
        </ol>
      ) : (
        <p className="text-muted-foreground mb-5">
          Sign up with one click. No credit card, no setup wizard, no trial limits on core features.
        </p>
      )}

      {isAuthenticated ? (
        <Button variant="primary" render={<Link href="/dashboard" />}>
          Go to Dashboard
          <ArrowRight className="inline-block ml-2 h-5 w-5" />
        </Button>
      ) : (
        <div className="space-y-4">
          <OAuthSignInButtons
            redirectTo="/dashboard"
            layout="horizontal"
            raised
            buttonClassName="h-11 text-base px-5"
          />
          <p className="text-sm text-muted-foreground">
            or{" "}
            <Link
              href="/"
              className="text-foreground font-semibold hover:text-primary transition-colors"
            >
              try the webhook tester without an account
              <ArrowRight className="inline-block ml-1 h-3.5 w-3.5" />
            </Link>
          </p>
        </div>
      )}
    </Card>
  );
}
