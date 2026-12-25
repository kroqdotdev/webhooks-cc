import type { Metadata } from "next";
import Link from "next/link";
import { SiteHeader } from "@/components/nav/site-header";
import { createPageMetadata } from "@/lib/seo";

export const metadata: Metadata = createPageMetadata({
  title: "Terms of Service",
  description:
    "Read the webhooks.cc terms of service covering acceptable use, account responsibilities, billing, plan limits, and legal terms.",
  path: "/terms",
});

export default function TermsPage() {
  return (
    <div className="min-h-screen">
      <SiteHeader />

      <main className="max-w-3xl mx-auto px-6 py-10 md:px-10">
        <h1 className="text-3xl md:text-4xl font-bold mb-4">Terms of Service</h1>
        <p className="text-sm text-muted-foreground mb-8">Last updated: December 25, 2026</p>

        <div className="space-y-3 text-sm text-muted-foreground">
          <p>
            These terms are an agreement between you and enkelt.design, a personally owned Danish
            business (CVR 45871290, Lille Bygade 13, 2635 Ishøj, Denmark) that runs webhooks.cc. By
            using webhooks.cc, you agree to these terms. If you disagree with any part, do not use
            the service.
          </p>
        </div>

        {/* The Service */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">The Service</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              webhooks.cc lets you capture, inspect, and forward HTTP webhook requests for
              development and testing purposes.
            </p>
          </div>
        </section>

        {/* Your Account */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Your Account</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              You authenticate via GitHub or Google OAuth, or with an email address and password.
              You are responsible for all activity under your account and for keeping your
              credentials secure.
            </p>
          </div>
        </section>

        {/* Acceptable Use */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Acceptable Use</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>You agree not to:</p>
            <ul className="list-disc pl-5 space-y-1">
              <li>Use the service for illegal activity</li>
              <li>Abuse or disrupt the service infrastructure</li>
              <li>Exceed rate limits or circumvent usage restrictions</li>
              <li>Use the service to harm, harass, or impersonate others</li>
              <li>
                Collect other people&apos;s passwords, session tokens, or other credentials without
                their permission, or receive data from phishing pages or malware
              </li>
              <li>
                Use addresses that receive mail through the service to open accounts on, or get past
                email verification at, other services in ways they do not allow, such as bulk or
                fake sign-ups
              </li>
            </ul>
            <p>
              To report an endpoint or account that breaks these rules, use{" "}
              <Link href="/report" className="text-primary hover:underline font-bold">
                webhooks.cc/report
              </Link>{" "}
              or email{" "}
              <a
                href="mailto:support@webhooks.cc"
                className="text-primary hover:underline font-bold"
              >
                support@webhooks.cc
              </a>
              , with its address and what it is used for. We review each report, and to decide we
              may read what the reported endpoint and the account&apos;s other endpoints captured,
              as our{" "}
              <Link
                href="/privacy#webhook-contents"
                className="text-primary hover:underline font-bold"
              >
                Privacy Policy
              </Link>{" "}
              describes. We may delete endpoints, turn them off, or suspend the account for a time
              or until further notice, or close it, without notice when the use is clearly unlawful
              or harmful. When we close an account for a serious breach, we may also refuse new
              accounts with its email address, and new accounts at email domains used to get around
              these rules. When we do, we send the account&apos;s owner a statement of the reasons
              and how to contest the decision, except for child sexual abuse material, which we
              report to the authorities instead, and we tell the person who reported it what we
              decided and how to contest it.
            </p>
          </div>
        </section>

        {/* Shared previews */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Shared Previews</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              <code>whk share</code> makes a site on your computer reachable by anyone with its link
              on sharehooks.cc. You are responsible for what your previews serve. You agree not to
              use them for:
            </p>
            <ul className="list-disc pl-5 space-y-1">
              <li>
                Phishing, or pages that imitate another site or brand to collect sign-ins or payment
                details
              </li>
              <li>Malware, or files meant to harm the computers of people who open them</li>
              <li>Child sexual abuse material, or any other illegal content</li>
              <li>Infringing other people&apos;s copyright or trademarks</li>
              <li>
                Hosting files or media for download: previews serve web pages, and the rest is
                refused
              </li>
            </ul>
            <p>
              Anyone can report a preview, without an account, through the Report button on every
              preview or at{" "}
              <Link href="/report" className="text-primary hover:underline font-bold">
                webhooks.cc/report
              </Link>
              . We review each report and may stop a preview, block its name, or suspend sharing or
              the account, without notice when the content is clearly unlawful or harmful. When we
              take a preview down, we send its owner a statement of the reasons and how to contest
              the decision, and we tell the person who reported it what we decided and how to
              contest it. We report child sexual abuse material to the authorities.
            </p>
          </div>
        </section>

        {/* Webhook Data */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Webhook Data</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              You are responsible for the data sent to your endpoints. Do not send sensitive
              information such as passwords, payment card numbers, or personal health data through
              the service. Where captured requests contain personal data, we process it on your
              behalf and only to provide the service, except that we look into reports of abuse for
              our own part. See our{" "}
              <Link href="/privacy" className="text-primary hover:underline font-bold">
                Privacy Policy
              </Link>{" "}
              for details on data handling.
            </p>
          </div>
        </section>

        {/* Service Availability */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Service Availability</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              The service is provided &ldquo;as is&rdquo; without warranties of any kind. We do not
              guarantee uptime, and we may modify or discontinue features at any time.
            </p>
          </div>
        </section>

        {/* Governing Law */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Governing Law</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              These terms are governed by Danish law, and disputes are settled by the Danish courts.
              If you use webhooks.cc as a consumer, you keep any protection that the mandatory
              consumer law of the country where you live gives you, including the right to bring a
              case there.
            </p>
          </div>
        </section>

        {/* Changes */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Changes</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              We may update these terms. We will update the date at the top of this page when we do.
              Continued use of the service after changes constitutes acceptance of the revised
              terms.
            </p>
          </div>
        </section>

        {/* Contact */}
        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Contact</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              Questions about these terms? Email{" "}
              <a
                href="mailto:support@webhooks.cc"
                className="text-primary hover:underline font-bold"
              >
                support@webhooks.cc
              </a>
              .
            </p>
          </div>
        </section>
      </main>
    </div>
  );
}
