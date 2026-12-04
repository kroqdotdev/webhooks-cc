import Link from "next/link";
import { createPageMetadata } from "@/lib/seo";
import { JsonLd, breadcrumbSchema, faqSchema } from "@/lib/schemas";
import { ComparisonTable } from "@/components/compare/comparison-table";
import { ComparisonCTA } from "@/components/compare/comparison-cta";
import { CompareUpdated } from "@/components/compare/compare-updated";
import { AlternativesTable, SourceLinks } from "@/components/compare/alternatives-table";
import { Card } from "@/components/ui/card";
import { InlineCode } from "@/components/ui/code";
import { AGENT_EMAIL_INBOXES as INBOX } from "@/lib/compare-alternatives";

const PATH = "/compare/ai-agent-email-inboxes";
const NAME = "Email inboxes for AI agents compared";

const FAQ_ITEMS = [
  {
    question: "Which email inbox should my AI coding agent use?",
    answer:
      "It depends on the job. To test your app's signup, magic link or password reset email, the agent needs a test address that receives mail and hands back the code or link: webhooks.cc, receiver.email or MailSlurp. For an agent that holds its own conversations, sending and receiving as itself, use an inbox built for that: AgentMail, or Mailtrap Agent Inbox for inbound mail with replies.",
  },
  {
    question: "Can an AI agent read a verification code from an email?",
    answer:
      "Yes, through an inbox's MCP server. With webhooks.cc the agent calls wait_for_email on a tagged address, and the email comes back with its one-time codes and links already picked out, so it can type the code into the app without parsing the message itself. receiver.email extracts codes and links too, and MailSlurp's getEmailCodes finds a code automatically (or by a pattern or AI) and getEmailLinks returns the links.",
  },
  {
    question: "Which of these inboxes can send email?",
    answer:
      "AgentMail sends and receives. Mailtrap Agent Inbox replies, replies to all and forwards (replies are capped at 20 in total on a Mailtrap-hosted inbox, with no cap on your own domain). MailSlurp sends to outside addresses from its Pro plan. webhooks.cc and receiver.email only receive: webhooks.cc's capture domain never sends mail, which suits testing what your own app sends.",
  },
  {
    question: "Does Mailosaur have an MCP server?",
    answer:
      "Yes: its newsletter of 5 November 2026 announced MCP access on its Core, Enterprise and Custom plans (Core from $50 a month, billed annually); Personal and trial accounts ask its sales team for access. Without it, an agent can use Mailosaur through its API.",
  },
  {
    question: "Do I need an account for an agent email inbox?",
    answer:
      "Yes, for email on every service here. webhooks.cc's local MCP server can start in a sandbox without an account, but sandbox endpoints receive webhooks only; email needs an endpoint on an account, the free plan included (50 emails a day). AgentMail lets an agent sign itself up through its API, sending only to its human until that person verifies it.",
  },
];

const TOOLS = [
  { name: "webhooks.cc", ours: true },
  { name: "AgentMail" },
  { name: "Mailtrap Agent Inbox" },
  { name: "MailSlurp" },
  { name: "receiver.email" },
];

const ROWS = [
  [
    "Built for",
    "Testing the email your app sends",
    "Agents with their own inbox",
    "Inbound email to agents, with replies",
    "Testing, with sending and replies",
    "Testing, inbound only",
  ],
  [
    "Addresses",
    "{slug}+{tag}@mailhooks.cc, or your domain (Business)",
    "@agentmail.to, or your domain",
    "@inbound-mailtrap.io, or a catch-all on your domain",
    "A MailSlurp domain, or your domain (not on Free)",
    "{anything}-{id}@receiver.email",
  ],
  [
    "MCP server",
    "Remote (OAuth) or local (npx)",
    "Remote, with a local npx bridge",
    "Local (npx mcp-mailtrap)",
    "Remote",
    "Remote or local (npx)",
  ],
  [
    "Codes and links picked out",
    "Yes",
    "Not documented",
    "Not documented",
    "Yes: automatic, by pattern, by AI or OCR, and links",
    "Yes",
  ],
  [
    "Sends email",
    "No",
    "Yes",
    "Replies and forwards (20 replies on a hosted inbox)",
    "From Pro, 500 a month",
    "No",
  ],
  [
    "Webhook on new email",
    "Yes, signed, to up to 10 destinations",
    "Yes",
    "Yes, signed, with ids and the sender",
    "Yes",
    "Yes, signed",
  ],
  [
    "Free plan",
    "50 emails a day",
    "3 inboxes, 3,000 emails a month",
    "4,000 emails a month with sending",
    "250 received a month, temporary inboxes",
    "500 emails a month, 7-day retention",
  ],
  [
    "Cheapest paid plan",
    "$8 a month",
    "$20 a month",
    "$15 a month",
    "$19.99 a month",
    "$19 a month",
  ],
  ["Also captures webhooks", "Yes, on the same endpoint", "No", "No", "No", "No"],
] as const;

export const metadata = createPageMetadata({
  title: "Email Inboxes for AI Agents: MCP Servers Compared",
  description:
    "Email inboxes an AI agent can use over MCP, compared: webhooks.cc, AgentMail, Mailtrap Agent Inbox, MailSlurp and receiver.email. Sending, codes, pricing.",
  path: PATH,
  keywords: [
    "email inbox for ai agent",
    "email mcp server",
    "ai agent email inbox",
    "agentmail alternative",
    "mailtrap agent inbox",
    "mailslurp mcp",
    "test email mcp",
    "verification code email agent",
  ],
});

export default function CompareAgentEmailInboxesPage() {
  return (
    <main className="min-h-screen pt-12 pb-20 px-4">
      <JsonLd
        data={breadcrumbSchema([
          { name: "Home", path: "/" },
          { name: "Compare", path: "/compare" },
          { name: NAME, path: PATH },
        ])}
      />
      <JsonLd data={faqSchema(FAQ_ITEMS)} />

      <article className="max-w-4xl mx-auto">
        <CompareUpdated path={PATH} name="Email inboxes for AI agents, compared" />
        <h1 className="text-4xl md:text-5xl font-bold mb-4">
          Email inboxes for AI agents, compared
        </h1>
        <p className="text-lg text-muted-foreground mb-4">
          An agent needs an inbox for one of two jobs. Testing: sign up in your app with a real
          address, wait for the email, and finish the flow with the code or link in it. Or acting as
          itself: an inbox it sends from and replies in. The tools below each lean one way, and each
          has an MCP server or an API an agent can call.
        </p>
        <p className="text-muted-foreground mb-10">
          webhooks.cc makes one of them, built for the testing job, so read this with that in mind.
          Everything about the other tools comes from their own docs and pricing pages, linked under
          each table.
        </p>

        <h2 className="text-2xl font-bold mb-4">Agent email inboxes at a glance</h2>
        <AlternativesTable
          alternatives={[
            INBOX.webhooksCc,
            INBOX.agentMail,
            INBOX.mailtrapAgentInbox,
            INBOX.mailSlurp,
            INBOX.receiverEmail,
            INBOX.mailosaur,
          ]}
          className="mb-10"
        />

        <h2 className="text-2xl font-bold mb-4">What each inbox can do</h2>
        <ComparisonTable tools={TOOLS} rows={ROWS} dense className="mb-3" />
        <p className="text-sm text-muted-foreground mb-10">
          &quot;Not documented&quot; means we did not find it in the tool&apos;s own docs. Prices
          are each tool&apos;s monthly list price. Sources, read on 4 December 2026:{" "}
          <SourceLinks
            links={[
              ["AgentMail pricing", "https://www.agentmail.to/pricing"],
              ["Mailtrap pricing", "https://mailtrap.io/pricing/"],
              ["Mailtrap inbound webhooks", "https://docs.mailtrap.io/inbound-email/webhooks"],
              ["MailSlurp pricing", "https://www.mailslurp.com/pricing/"],
              ["MailSlurp OTP testing", "https://www.mailslurp.com/docs/otp-mfa-testing/"],
              [
                "MailSlurp's code extraction methods",
                "https://unpkg.com/mailslurp-client@17.6.0/src/generated/models/ExtractCodesOptions.ts",
              ],
              ["receiver.email pricing", "https://www.receiver.email/pricing"],
              [
                "Mailosaur's November 2026 newsletter (MCP)",
                "https://mailosaur.com/blog/monthly-newsletter-november-issue",
              ],
            ]}
          />
          .
        </p>

        <ComparisonCTA compact />

        <h2 className="text-2xl font-bold mb-4">How to choose</h2>
        <div className="space-y-4 mb-10">
          <Card>
            <h3 className="text-lg font-bold mb-2">The agent tests your signup or login email</h3>
            <p className="text-muted-foreground">
              It needs a fresh address per run, a wait that returns when the email lands, and the
              code or link without parsing HTML. With webhooks.cc the agent tags an address (
              <InlineCode>{"{slug}+{tag}@mailhooks.cc"}</InlineCode>), calls{" "}
              <InlineCode>wait_for_email</InlineCode>, and reads the code from the answer. The same
              calls work in{" "}
              <Link
                href="/docs/guides/test-signup-emails-playwright"
                className="text-primary font-bold hover:underline"
              >
                Playwright tests
              </Link>{" "}
              through the SDK, so what the agent tried becomes a test in CI.
            </p>
          </Card>
          <Card>
            <h3 className="text-lg font-bold mb-2">The agent holds its own conversations</h3>
            <p className="text-muted-foreground">
              Choose an inbox that sends: AgentMail is built around it (threads, sending and
              receiving, custom domains on every plan), and Mailtrap Agent Inbox receives mail as a
              webhook and replies in the thread. webhooks.cc does not send mail.
            </p>
          </Card>
          <Card>
            <h3 className="text-lg font-bold mb-2">Your app sends webhooks and email</h3>
            <p className="text-muted-foreground">
              A signup that fires a webhook and a confirmation email can be checked on one
              webhooks.cc endpoint: it captures both, and the agent waits for each with{" "}
              <InlineCode>wait_for_request</InlineCode> and <InlineCode>wait_for_email</InlineCode>.
              See{" "}
              <Link
                href="/compare/webhook-mcp-servers"
                className="text-primary font-bold hover:underline"
              >
                webhook MCP servers compared
              </Link>{" "}
              for the webhook side.
            </p>
          </Card>
        </div>

        <h2 className="text-2xl font-bold mb-4">Frequently asked questions</h2>
        <div className="space-y-4 mb-6">
          {FAQ_ITEMS.map((item) => (
            <Card key={item.question}>
              <h3 className="font-bold mb-2">{item.question}</h3>
              <p className="text-muted-foreground text-sm">{item.answer}</p>
            </Card>
          ))}
        </div>

        <p className="text-sm text-muted-foreground mb-0">
          See also:{" "}
          <Link
            href="/email-testing"
            className="font-semibold hover:text-primary transition-colors"
          >
            Email testing
          </Link>
          {" · "}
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
          <Link href="/compare" className="font-semibold hover:text-primary transition-colors">
            All comparisons
          </Link>
        </p>

        <ComparisonCTA />
      </article>
    </main>
  );
}
