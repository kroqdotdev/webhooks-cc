import Link from "next/link";
import { createPageMetadata } from "@/lib/seo";
import { JsonLd, breadcrumbSchema, faqSchema } from "@/lib/schemas";
import { ComparisonTable } from "@/components/compare/comparison-table";
import { ComparisonCTA } from "@/components/compare/comparison-cta";
import { CompareUpdated } from "@/components/compare/compare-updated";
import { InlineCode } from "@/components/ui/code";
import { Card } from "@/components/ui/card";
import { PairLinks } from "@/components/compare/pair-links";
import { AlternativesTable, SourceLinks } from "@/components/compare/alternatives-table";
import { CodeSample } from "@/components/content/code-sample";
import { EMAIL_TESTING_ALTERNATIVES } from "@/lib/compare-alternatives";

const MAILOSAUR_SAMPLE = `// From Mailosaur's Node.js docs
const MailosaurClient = require("mailosaur");
const mailosaur = new MailosaurClient("YOUR_API_KEY_HERE");

const message = await mailosaur.messages.get("SERVER_ID", {
  sentTo: "my-test@SERVER_ID.mailosaur.net",
});
const code = message.html.codes[0].value;
const link = message.html.links[0].href;`;

const WEBHOOKS_CC_SAMPLE = `import { WebhooksCC, extractCode, extractLink } from "@webhooks-cc/sdk";
const client = new WebhooksCC({ apiKey: process.env.WHK_API_KEY! });

// The address: client.emails.address("my-app", "my-test"),
// which is my-app+my-test@mailhooks.cc
const email = await client.emails.waitFor("my-app", { tag: "my-test" });
const code = extractCode(email); // or null when there is none
const link = extractLink(email);`;

const FAQ_ITEMS = [
  {
    question: "What is a good Mailosaur alternative with a free plan?",
    answer:
      "webhooks.cc has a free plan with no time limit: 50 emails or webhooks a day, kept for 7 days, with every webhook and email feature of Pro, including real test addresses, the SDKs for TypeScript, Python and Go, the CLI and the MCP server. Mailosaur's pricing page lists a 14-day free trial and plans from $20 a month billed annually, and no free plan. Mailosaur does more around the email: SMS numbers, real-device previews and a hosted authenticator.",
  },
  {
    question: "What is the difference between webhooks.cc and Mailosaur?",
    answer:
      "Both give tests real email addresses, wait for the message and pick out its codes and links. Mailosaur is a wider, paid testing suite: SMS testing on dedicated phone numbers, email previews on real devices, TOTP authenticator codes, SMTP, POP3 and IMAP access, and client libraries in seven documented languages. webhooks.cc is smaller and cheaper: email and webhooks on the same endpoint, a webhook or Slack message when mail arrives, a CLI, open-source code, a free plan, and Pro at $8 a month.",
  },
  {
    question: "How much does Mailosaur cost, and is there a free alternative?",
    answer:
      "Mailosaur lists Personal from $20 a month (1 inbox, a daily limit of 500 emails, 1 user) and Core from $50 a month (multiple inboxes, 2,500 emails a day, 5 seats), both billed annually, with SMS testing from $37.50 a month and email previews from $25 a month as add-ons on Core. webhooks.cc is free for 50 emails a day, $8 a month for 100,000 a month on Pro and $29 for 250,000 on Business, billed monthly, so webhooks.cc is the free alternative for email in tests. Mailosaur's figures are from its pricing page in December 2026.",
  },
  {
    question: "Can webhooks.cc test SMS or two-factor authenticator codes?",
    answer:
      "No. webhooks.cc captures email and HTTP webhooks only. For one-time codes sent by SMS, or codes from an authenticator app (TOTP), Mailosaur has dedicated phone numbers and a virtual authenticator, the latter on its Core plan and above. One-time codes sent by email work on webhooks.cc: extractCode(email) returns them.",
  },
  {
    question: "How do I move a Playwright test from Mailosaur to webhooks.cc?",
    answer:
      "Replace the address anything@SERVER_ID.mailosaur.net with client.emails.address(slug, tag), which gives slug+tag@mailhooks.cc, and replace messages.get() and its search criteria with client.emails.waitFor(slug, { tag }). Where the test read message.html.codes[0].value or message.html.links[0].href, call extractCode(email) or extractLink(email). The subject, sender, text, HTML and attachments are on email.email.",
  },
  {
    question: "Do both have an MCP server for AI coding agents?",
    answer:
      "Yes. webhooks.cc has a remote MCP server with OAuth sign-in and a local one (npx @webhooks-cc/mcp), on every plan, with tools that wait for an email and return its code and link. Mailosaur's newsletter of 5 November 2026 announced MCP access for its Core, Enterprise and Custom plans; Personal and trial accounts ask its sales team for access.",
  },
];

const ROWS = [
  ["Primary focus", "Capturing real email and webhooks for tests", "Email and SMS testing suite"],
  [
    "How mail gets in",
    "A real address per endpoint ({slug}@mailhooks.cc), from any sender",
    "Real addresses at {inbox}.mailosaur.net, or SMTP to the inbox",
  ],
  ["Free plan", "50 emails or webhooks a day, Pro's email features", "None; 14-day free trial"],
  [
    "Paid plans",
    "Pro $8/mo, Business $29/mo, billed monthly",
    "Personal from $25/mo and Core from $62.50/mo on monthly billing ($20 and $50 billed annually)",
  ],
  [
    "Email volume",
    "100,000 a month on Pro, 250,000 on Business",
    "500 a day on Personal, 2,500 a day on Core",
  ],
  [
    "One address per test run",
    "Yes, any +tag on the endpoint's address",
    "Yes, unlimited addresses per inbox",
  ],
  [
    "Codes and links picked out",
    "Yes: dashboard, API, SDKs and MCP",
    "Yes (codes and links arrays)",
  ],
  ["Wait for an email in a test", "Yes (emails.waitFor)", "Yes (messages.get)"],
  ["SDKs", "TypeScript, Python and Go", "Node.js, Python, Java, .NET, Ruby, PHP, Go"],
  ["Cypress", "Through the SDK or the REST API", "Official plugin (cypress-mailosaur)"],
  ["CLI", "Yes (whk)", "Not documented"],
  [
    "MCP server for AI agents",
    "Yes, every plan, remote (OAuth) or local",
    "Yes, Core and up (Personal on request)",
  ],
  [
    "Webhook when an email arrives",
    "Yes, signed JSON with retries, up to 10 destinations",
    "Not documented; forwarding rules send to email addresses",
  ],
  [
    "Sender checks",
    "SPF, DKIM, DMARC, spam score (rspamd), deliverability report",
    "SPF, DKIM, DMARC, SpamAssassin, blocklists",
  ],
  ["SMS testing", "No", "Add-on on Core, from $37.50/mo on annual billing"],
  [
    "Email client screenshots",
    "No; desktop and mobile width preview",
    "Add-on on Core, from $25/mo on annual billing",
  ],
  [
    "Authenticator (TOTP) codes",
    "No",
    "Yes, on Core or above; its pricing page lists it with the SMS add-on",
  ],
  ["Send or reply from the inbox", "No, receive only", "Yes, Core and up, to verified addresses"],
  ["Your own domain", "Business", "Enterprise only"],
  ["Webhook capture on the same endpoint", "Yes", "No"],
  ["Team seats", "Teams from $12/seat/mo", "1 on Personal (up to 3), 5 on Core"],
  ["SSO", "No", "Enterprise, or a bolt-on to Core (SAML2, OIDC)"],
  ["Open source", "Yes (AGPL + MIT)", "Client libraries on GitHub"],
] as const;

export const metadata = createPageMetadata({
  title: "Mailosaur Alternative with a Free Plan (2026)",
  description:
    "webhooks.cc vs Mailosaur for email tests in Playwright and CI: real addresses and code extraction on both. A free plan and $8 Pro against plans from $25, billed monthly.",
  path: "/compare/mailosaur",
  keywords: [
    "mailosaur alternative",
    "mailosaur alternatives",
    "mailosaur free alternative",
    "mailosaur vs",
    "mailosaur pricing",
    "webhooks.cc vs mailosaur",
    "email testing tool",
    "playwright email testing",
  ],
});

export default function CompareMailosaurPage() {
  return (
    <main className="min-h-screen pt-12 pb-20 px-4">
      <JsonLd
        data={breadcrumbSchema([
          { name: "Home", path: "/" },
          { name: "Compare", path: "/compare" },
          { name: "webhooks.cc vs Mailosaur", path: "/compare/mailosaur" },
        ])}
      />
      <JsonLd data={faqSchema(FAQ_ITEMS)} />

      <article className="max-w-4xl mx-auto">
        <CompareUpdated
          path="/compare/mailosaur"
          name="Mailosaur alternative with a free plan: webhooks.cc vs Mailosaur"
        />
        <h1 className="text-4xl md:text-5xl font-bold mb-4">
          Mailosaur alternative with a free plan: webhooks.cc vs Mailosaur
        </h1>
        <p className="text-lg text-muted-foreground mb-10">
          Mailosaur and webhooks.cc solve the same problem for an end-to-end test: give it a real
          email address, wait for the message, and hand over the code or the link inside. Mailosaur
          is the wider suite, with SMS numbers, real-device previews and an authenticator, on paid
          plans from $20 a month, billed annually. webhooks.cc does{" "}
          <Link href="/email-testing" className="text-primary font-bold hover:underline">
            email testing
          </Link>{" "}
          and webhook testing on one endpoint, with a free plan and Pro at $8 a month. If you are
          looking for a Mailosaur alternative, this is where each one is stronger.
        </p>

        {/* Feature table */}
        <h2 className="text-2xl font-bold mb-4">Feature comparison</h2>
        <ComparisonTable
          tools={[{ name: "webhooks.cc", ours: true }, { name: "Mailosaur" }]}
          rows={ROWS}
          className="mb-3"
        />
        <p className="text-sm text-muted-foreground mb-10">
          Mailosaur as listed on mailosaur.com and in its docs in December 2026; &quot;not
          documented&quot; means we did not find it there. Check its pricing before you buy.
          Sources:{" "}
          <SourceLinks
            links={[
              ["Mailosaur pricing", "https://mailosaur.com/pricing"],
              [
                "its November 2026 newsletter (MCP)",
                "https://mailosaur.com/blog/monthly-newsletter-november-issue",
              ],
              [
                "Managing domains (inbound domains on Enterprise only)",
                "https://mailosaur.com/docs/managing-your-account/managing-domains",
              ],
            ]}
          />
          .
        </p>

        <ComparisonCTA compact />

        {/* Key differences */}
        <h2 className="text-2xl font-bold mb-4">Key differences</h2>
        <div className="space-y-6 mb-10">
          <Card>
            <h3 className="text-lg font-bold mb-2">The same test, written almost the same way</h3>
            <p className="text-muted-foreground">
              In Mailosaur a test sends to any address at its inbox&apos;s domain, calls{" "}
              <InlineCode>messages.get()</InlineCode>, which waits for the message, and reads{" "}
              <InlineCode>html.codes</InlineCode> or <InlineCode>html.links</InlineCode>. In
              webhooks.cc it sends to the endpoint&apos;s address with a tag for the run, calls{" "}
              <InlineCode>emails.waitFor()</InlineCode>, and reads{" "}
              <InlineCode>extractCode()</InlineCode> or <InlineCode>extractLink()</InlineCode>.
              Mailosaur has client libraries for more languages and an official Cypress plugin;
              webhooks.cc has SDKs for TypeScript, Python and Go and a REST API for the rest.
            </p>
          </Card>

          <Card>
            <h3 className="text-lg font-bold mb-2">Free plan and price</h3>
            <p className="text-muted-foreground">
              Mailosaur has a 14-day trial and no free plan; Personal starts at $20 a month and Core
              at $50, billed annually, with daily limits of 500 and 2,500 emails. webhooks.cc is
              free for 50 emails a day with every webhook and email feature of Pro, and Pro is $8 a
              month for 100,000 emails or webhooks a month. A small project&apos;s signup and login
              tests fit in the free plan.
            </p>
          </Card>

          <Card>
            <h3 className="text-lg font-bold mb-2">Where Mailosaur does more</h3>
            <p className="text-muted-foreground">
              Mailosaur tests more than email. It rents dedicated phone numbers for SMS tests,
              screenshots an email in real clients on real devices, and generates authenticator
              (TOTP) codes for two-factor logins; SMS and previews are add-ons on its Core plan. It
              also checks blocklists, lets an inbox send and reply to verified addresses, and offers
              SSO on Enterprise or as a bolt-on to Core. webhooks.cc has none of those: it receives
              email and webhooks, and never sends.
            </p>
          </Card>

          <Card>
            <h3 className="text-lg font-bold mb-2">Where webhooks.cc does more</h3>
            <p className="text-muted-foreground">
              The same endpoint captures the webhooks your app fires, so a signup that sends an
              email and a webhook is checked in one place. Each endpoint can send what it receives
              to up to 10 destinations: your server as signed JSON with retries, Slack, Discord,
              Google Sheets, Zapier or Make. The <InlineCode>whk</InlineCode> CLI tunnels captured
              mail to a handler on localhost, the MCP server is on every plan, and the code is open
              source.
            </p>
          </Card>
        </div>

        <h2 className="text-2xl font-bold mb-4">The same test in each SDK</h2>
        <p className="text-muted-foreground mb-4">
          Waiting for the email and reading its code and link, as Mailosaur&apos;s Node.js docs show
          it and as it reads with the webhooks.cc SDK.
        </p>
        <div className="grid gap-4 lg:grid-cols-2 mb-3">
          <CodeSample code={MAILOSAUR_SAMPLE} language="typescript" label="Mailosaur" />
          <CodeSample code={WEBHOOKS_CC_SAMPLE} language="typescript" label="webhooks.cc" />
        </div>
        <p className="text-sm text-muted-foreground mb-10">
          Source:{" "}
          <a
            href="https://mailosaur.com/docs/email-testing/nodejs"
            className="font-semibold hover:text-primary transition-colors"
            rel="noopener"
          >
            Mailosaur&apos;s Node.js email testing docs
          </a>
          , read in December 2026.
        </p>

        <h2 className="text-2xl font-bold mb-4">Other Mailosaur alternatives</h2>
        <AlternativesTable
          alternatives={[
            EMAIL_TESTING_ALTERNATIVES.mailtrapSandbox,
            EMAIL_TESTING_ALTERNATIVES.mailslurp,
            EMAIL_TESTING_ALTERNATIVES.mailpit,
            EMAIL_TESTING_ALTERNATIVES.mailhog,
          ]}
          className="mb-10"
        />

        {/* When to choose */}
        <div className="grid md:grid-cols-2 gap-4 mb-10">
          <Card>
            <h2 className="text-xl font-bold mb-3">Choose webhooks.cc when you need</h2>
            <ul className="list-disc list-inside text-muted-foreground space-y-1.5">
              <li>Signup, magic link and password reset tests without a paid plan</li>
              <li>Email and webhooks captured on the same endpoint</li>
              <li>A webhook or a Slack message when an email arrives</li>
              <li>A CLI and an MCP server on every plan</li>
              <li>Monthly billing from $8</li>
              <li>Open-source code you can inspect</li>
            </ul>
          </Card>
          <Card>
            <h2 className="text-xl font-bold mb-3">Choose Mailosaur when you need</h2>
            <ul className="list-disc list-inside text-muted-foreground space-y-1.5">
              <li>SMS testing on dedicated phone numbers</li>
              <li>Screenshots of the email on real devices and clients</li>
              <li>Authenticator (TOTP) codes for two-factor tests</li>
              <li>Client libraries for Java, .NET, Ruby or PHP</li>
              <li>An inbox that sends and replies</li>
              <li>SSO, SCIM and per-team permissions</li>
            </ul>
          </Card>
        </div>

        {/* FAQ */}
        <h2 className="text-2xl font-bold mb-4">Frequently asked questions</h2>
        <div className="space-y-4 mb-4">
          {FAQ_ITEMS.map((item) => (
            <Card key={item.question}>
              <h3 className="font-bold mb-2">{item.question}</h3>
              <p className="text-muted-foreground text-sm">{item.answer}</p>
            </Card>
          ))}
        </div>

        {/* More comparisons */}
        <PairLinks tool="/compare/mailosaur" />
        <p className="text-sm text-muted-foreground mb-0">
          See also:{" "}
          <Link
            href="/compare/mailtrap"
            className="font-semibold hover:text-primary transition-colors"
          >
            Mailtrap alternative
          </Link>
          {" · "}
          <Link
            href="/compare/mailslurp"
            className="font-semibold hover:text-primary transition-colors"
          >
            MailSlurp alternative
          </Link>
          {" · "}
          <Link
            href="/docs/guides/test-signup-emails-playwright"
            className="font-semibold hover:text-primary transition-colors"
          >
            Email testing in Playwright
          </Link>
          {" · "}
          <Link href="/compare" className="font-semibold hover:text-primary transition-colors">
            All comparisons
          </Link>
        </p>

        {/* CTA */}
        <ComparisonCTA heading="Start testing email in under a minute" />
      </article>
    </main>
  );
}
