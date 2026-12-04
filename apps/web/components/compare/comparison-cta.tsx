"use client";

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

export function ComparisonCTA({
  compact = false,
  heading = DEFAULT_HEADING,
}: {
  compact?: boolean;
  /** The full-size card's heading; the mail comparisons say email. */
  heading?: string;
}) {
  return (
    <SupabaseAuthProvider>
      <ComparisonCTAInner compact={compact} heading={heading} />
    </SupabaseAuthProvider>
  );
}

function ComparisonCTAInner({ compact, heading }: { compact: boolean; heading: string }) {
  const isAuthenticated = useIsAuthenticated();

  // Signed-out is the default branch so the CTA is part of the prerendered
  // HTML; authenticated visitors see it swap to the dashboard link.
  if (compact) {
    return (
      <Card className="bg-card mb-10 flex flex-col sm:flex-row sm:items-center gap-4">
        <p className="font-bold shrink-0">Try it yourself</p>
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
      <p className="text-muted-foreground mb-5">
        Sign up with one click. No credit card, no setup wizard, no trial limits on core features.
      </p>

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
