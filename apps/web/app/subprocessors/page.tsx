import type { Metadata } from "next";
import Link from "next/link";
import { SiteHeader } from "@/components/nav/site-header";
import { createPageMetadata } from "@/lib/seo";

export const metadata: Metadata = createPageMetadata({
  title: "Subprocessors",
  description:
    "The companies that process personal data for webhooks.cc: what each one does, what data it receives, where it processes it, and how transfers outside the EU are covered.",
  path: "/subprocessors",
});

const linkClass = "text-primary hover:underline font-bold";

interface Subprocessor {
  name: string;
  entity: string;
  purpose: string;
  data: string;
  location: string;
  safeguard?: string;
}

const SUBPROCESSORS: readonly Subprocessor[] = [
  {
    name: "Hetzner",
    entity: "Hetzner Online GmbH, Germany",
    purpose:
      "Hosts the server that runs webhooks.cc, its database, and its backups, the server that serves shared previews, the object storage that keeps the original message and attachments of each captured email, and the standby server of StatOSS, our error and log monitoring.",
    data: "All data described in our privacy policy, including captured webhooks.",
    location:
      "Falkenstein, Germany. The server backups stay in Falkenstein, in a separate data center.",
  },
  {
    name: "Cloudflare",
    entity: "Cloudflare, Inc., United States",
    purpose:
      "DNS, attack protection, and secure delivery for every webhooks.cc address and for the previews shared on sharehooks.cc, the relay that sends endpoint notifications, the Turnstile check that keeps spam off the report form, the storage that keeps our encrypted backups of the database and of captured emails, and the network and backups of StatOSS.",
    data: "All traffic in transit, including the webhooks sent to your endpoints, the notifications sent from them, and the pages visitors load from shared previews, and visitor IP addresses. The browser signals Turnstile reads when someone sends a report. Our backups of the database and of captured emails, encrypted on our servers with a key Cloudflare does not have, kept in the European Union and deleted within about ten days. StatOSS's backups of error reports and logs, kept in Western Europe.",
    location:
      "Cloudflare's global network: requests are handled at the data center nearest the sender, and logs and metadata are kept in the United States and Europe. Our backups are stored in the European Union (R2's EU jurisdiction).",
    safeguard: "EU-US Data Privacy Framework and Standard Contractual Clauses",
  },
  {
    name: "Webdock",
    entity: "Webdock.io ApS, Denmark",
    purpose:
      "Hosts the mail server that sends our emails, and StatOSS, our own error and log monitoring service, which we are replacing with PostHog.",
    data: "Recipient email addresses and the contents of the emails we send. Error reports from our servers and from visitors' browsers, and server logs, which can include IP addresses and account IDs, never the contents of captured webhooks or emails.",
    location: "Copenhagen, Denmark",
  },
  {
    name: "Amazon SES",
    entity: "Amazon Web Services EMEA SARL, Luxembourg",
    purpose: "Delivers the emails our mail server sends.",
    data: "Recipient email addresses and the contents of the emails we send.",
    location: "Frankfurt, Germany (AWS region eu-central-1)",
  },
  {
    name: "PostHog",
    entity: "PostHog, Inc., United States",
    purpose:
      "Product analytics, and error and log monitoring, which StatOSS also receives while we move to PostHog.",
    data: "Page views, clicks, page load performance, IP addresses, an anonymous browser identifier when a visitor accepts analytics, and for account holders the account ID, plan, the account actions they take (never their contents) and daily usage counts; no email addresses since November 2, 2026. Error reports from our servers and from visitors' browsers, and server logs, which can include IP addresses and account IDs, never the contents of captured webhooks or emails; log lines are kept for 14 days and error reports for up to 2 years. Used only for our own analytics and monitoring, never shared or sold.",
    location: "Stored in PostHog's EU region in Frankfurt, Germany",
    safeguard: "EU-US Data Privacy Framework and Standard Contractual Clauses",
  },
  {
    name: "Phare",
    entity: "Lightkeeper OÜ (trading as Phare), Estonia",
    purpose:
      "Checks that our public addresses answer, receives regular signals from our servers that they are still running, and hosts our status page, status.webhooks.cc, delivered through Bunny's network.",
    data: "For people who open the status page: IP address, browser details and the address requested, used to deliver and protect the page. Server logs with IP addresses are kept for at most 14 days; there are no analytics on the page, and only the security cookies it needs. The checks and the signals from our servers carry no personal data.",
    location:
      "Germany (servers at Hetzner), with backups in France. The status page is delivered from Bunny's locations around the world.",
  },
  {
    name: "Anthropic",
    entity: "Anthropic, PBC, United States",
    purpose:
      "AI setup and repair: proposes patterns for email fields and layouts, only when a person asks for it and agrees to send the emails, each time.",
    data: "The emails picked for that request (subject, sender, recipients, text and headers, never attachments) and what the person describes they want. We do not keep what is sent; Anthropic processes it under its commercial terms.",
    location: "United States",
    safeguard: "Standard Contractual Clauses",
  },
];

export default function SubprocessorsPage() {
  return (
    <div className="min-h-screen">
      <SiteHeader />

      <main className="max-w-3xl mx-auto px-6 py-10 md:px-10">
        <h1 className="text-3xl md:text-4xl font-bold mb-4">Subprocessors</h1>
        <p className="text-sm text-muted-foreground mb-8">Last updated: December 25, 2026</p>

        <div className="space-y-3 text-sm text-muted-foreground">
          <p>
            enkelt.design, the business behind webhooks.cc, uses the companies below to run the
            service. Each one processes personal data on our behalf, only for the purpose listed.
            Our{" "}
            <Link href="/privacy" className={linkClass}>
              privacy policy
            </Link>{" "}
            explains what we collect and why.
          </p>
        </div>

        {SUBPROCESSORS.map((sub) => (
          <section key={sub.name} className="border-t pt-8 mt-8">
            <h2 className="text-xl font-bold mb-3">{sub.name}</h2>
            <dl className="grid grid-cols-1 sm:grid-cols-[8rem_1fr] gap-x-4 gap-y-1 text-sm text-muted-foreground">
              <dt className="font-bold text-foreground">Company</dt>
              <dd className="mb-2 sm:mb-0">{sub.entity}</dd>
              <dt className="font-bold text-foreground">Purpose</dt>
              <dd className="mb-2 sm:mb-0">{sub.purpose}</dd>
              <dt className="font-bold text-foreground">Data</dt>
              <dd className="mb-2 sm:mb-0">{sub.data}</dd>
              <dt className="font-bold text-foreground">Location</dt>
              <dd className="mb-2 sm:mb-0">{sub.location}</dd>
              {sub.safeguard && (
                <>
                  <dt className="font-bold text-foreground">Transfer basis</dt>
                  <dd>{sub.safeguard}</dd>
                </>
              )}
            </dl>
          </section>
        ))}

        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Payments</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              Paid plans are sold by Polar Software, Inc. (United States) as merchant of record: you
              buy the subscription from Polar, which handles checkout, payment through Stripe,
              invoices, and sales tax as a separate controller under its{" "}
              <a
                href="https://polar.sh/legal/privacy-policy"
                className={linkClass}
                target="_blank"
                rel="noopener noreferrer"
              >
                own privacy policy
              </a>
              . To set up a checkout we send Polar your email address, name, and account ID, or for
              a team subscription the team&apos;s name and ID and the owner&apos;s email address.
              Polar stores this data in the United States, and the transfer is covered by the
              European Commission&apos;s Standard Contractual Clauses.
            </p>
          </div>
        </section>

        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Sign-In Providers</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              If you choose to sign in with GitHub or Google, that company handles the sign-in as a
              separate controller under its own privacy policy and shares your email address, name,
              and profile picture with us. They are not our subprocessors and receive nothing else
              from webhooks.cc.
            </p>
          </div>
        </section>

        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Software We Run Ourselves</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              Supabase (database and sign-in), Redis (rate limiting), and Caddy (web server) are
              open-source software running on our own server at Hetzner. The companies behind them
              receive no data from webhooks.cc.
            </p>
          </div>
        </section>

        <section className="border-t pt-8 mt-8">
          <h2 className="text-xl font-bold mb-3">Changes</h2>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>
              We update this list when we add or replace a subprocessor. Questions? Email{" "}
              <a href="mailto:support@webhooks.cc" className={linkClass}>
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
