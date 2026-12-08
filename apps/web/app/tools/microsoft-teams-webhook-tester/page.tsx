import { MicrosoftTeamsWebhookTester } from "@/components/tools/microsoft-teams-webhook-tester";
import { NextStep, ReferenceTable, ToolPageFrame, ToolSection } from "@/components/tools/tool-page";
import { CodeBox } from "@/components/ui/code";
import type { FAQItem } from "@/lib/schemas";
import { createPageMetadata } from "@/lib/seo";
import { requireTool, toolPath } from "@/lib/tools/catalog";

const page = requireTool("microsoft-teams-webhook-tester");

// This page owns "teams webhook tester": someone with a Workflows webhook URL
// who wants to see a card post, or to learn why a 202 posted nothing.
export const metadata = createPageMetadata({
  title: page.title,
  description: page.description,
  path: toolPath(page.slug),
  keywords: [
    "teams webhook tester",
    "test teams webhook",
    "microsoft teams webhook test",
    "teams workflow webhook",
    "teams workflows webhook url",
    "adaptive card webhook test",
    "teams incoming webhook retired",
    "power automate webhook 202",
  ],
});

// Facts below are from Microsoft's documentation, read 2026-12-08.
const DOCS = {
  webhook: {
    label: "Create an Incoming Webhook (Teams)",
    href: "https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/how-to/add-incoming-webhook",
  },
  cards: {
    label: "Send Adaptive Cards using an Incoming Webhook",
    href: "https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/how-to/connectors-using#send-adaptive-cards-using-an-incoming-webhook",
  },
  workflows: {
    label: "Create incoming webhooks with Workflows",
    href: "https://support.microsoft.com/en-us/office/create-incoming-webhooks-with-workflows-for-microsoft-teams-8ae491c7-0394-4861-ba59-055e33f75498",
  },
  connector: {
    label: "Microsoft Teams connector reference",
    href: "https://learn.microsoft.com/en-us/connectors/teams/",
  },
  triggers: {
    label: "Troubleshoot Power Automate triggers",
    href: "https://learn.microsoft.com/en-us/troubleshoot/power-platform/power-automate/flow-run-issues/triggers-troubleshoot",
  },
  request: {
    label: "Receive and respond to inbound HTTPS calls",
    href: "https://learn.microsoft.com/en-us/azure/connectors/connectors-native-reqres",
  },
  sender: {
    label: "Send a message in Teams using Power Automate",
    href: "https://learn.microsoft.com/en-us/power-automate/teams/send-a-message-in-teams",
  },
  cardTypes: {
    label: "Card types in Teams",
    href: "https://learn.microsoft.com/en-us/microsoftteams/platform/task-modules-and-cards/cards/cards-reference",
  },
} as const;

const CARD_EXAMPLE = `{
  "type": "message",
  "attachments": [
    {
      "contentType": "application/vnd.microsoft.card.adaptive",
      "contentUrl": null,
      "content": {
        "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
        "type": "AdaptiveCard",
        "version": "1.4",
        "body": [
          {
            "type": "TextBlock",
            "text": "Deploy finished",
            "weight": "Bolder",
            "size": "Medium",
            "wrap": true
          },
          { "type": "TextBlock", "text": "main is live.", "wrap": true },
          {
            "type": "FactSet",
            "facts": [
              { "title": "Tests", "value": "412 passed" },
              { "title": "Build", "value": "2m 31s" }
            ]
          }
        ],
        "actions": [
          {
            "type": "Action.OpenUrl",
            "title": "Open the release",
            "url": "https://example.com/releases"
          }
        ]
      }
    }
  ]
}`;

const FAQ: FAQItem[] = [
  {
    question: "How do I test a Microsoft Teams webhook?",
    answer:
      "Paste the workflow's webhook URL into the tester above, write a title and a message, and press Send message. The tester builds an Adaptive Card in the envelope the Workflows templates read and posts it from your browser. A 202 answer means the workflow accepted the request; the message appears in the channel shortly after if the workflow ran. From a terminal the same test is one POST with a JSON body and a Content-Type: application/json header; the tester shows that curl command after each send.",
  },
  {
    question: "Do Office 365 Connector incoming webhooks still work in Teams?",
    answer:
      'No. Microsoft\'s Teams documentation says Office 365 Connectors in Teams, including connector-based incoming webhooks, were retired in May 2026. Those URLs were on webhook.office.com. To post to a channel or chat from a webhook now, create a workflow in the Workflows app, for example from the "Send webhook alerts to a channel" template, and send to the URL it gives you.',
  },
  {
    question: "Why does my Teams webhook answer 202 but nothing shows up?",
    answer:
      "The workflow answers 202 Accepted as soon as it receives the request and runs afterwards, so the 202 only says the request was accepted. Open the workflow's run history (the Workflows app in Teams, or My flows in Power Automate) and read the step that failed. The usual causes are a body without the message envelope, a card the post action cannot read, a message over 28 KB, or a connection that needs signing in again.",
  },
  {
    question: "What JSON does a Teams Workflows webhook expect?",
    answer:
      'The templates read a message envelope: "type": "message" and an "attachments" array, where each attachment has "contentType": "application/vnd.microsoft.card.adaptive", "contentUrl": null, and the Adaptive Card itself in "content". Microsoft documents MessageCard payloads as supported too, without their HttpPOST buttons. A workflow you build yourself can read any JSON you design for it.',
  },
  {
    question: "Why did my logic.azure.com webhook URL stop working?",
    answer:
      "Power Automate moved HTTP and Teams webhook trigger URLs that contain logic.azure.com to new URLs on api.powerplatform.com. For flows on the Logic Apps environment architecture, the old URLs stopped working on November 30, 2025. Open the flow, copy the new URL from its trigger card, and update every system that calls it. The new URL can be longer than 255 characters.",
  },
  {
    question: "Does the message post as me or as Flow bot?",
    answer:
      "Whichever the workflow's post action says. The Microsoft Teams connector can post as the Flow bot, as the user signed in to its connection (usually the workflow's owner), or as a Copilot Studio agent. Flow bot is available only in commercial tenants; in government clouds, post as the user. Edit the workflow to change it.",
  },
  {
    question: "Is it safe to paste my workflow URL here?",
    answer:
      "The URL's sig= parameter is a signature: for a workflow that anyone may trigger, whoever has the URL can run it. This page sends the URL from your browser to the workflow's own host and nowhere else. There is no webhooks.cc server behind the tool, the page does not store what you type, its analytics never record the fields, and the curl command hides the signature until you choose to show it.",
  },
];

export default function MicrosoftTeamsWebhookTesterPage() {
  return (
    <ToolPageFrame
      page={page}
      heading="Microsoft Teams webhook tester"
      lead="Paste a Workflows webhook URL, write a message or an Adaptive Card, and send it. The request goes from your browser straight to the workflow, and the answer is explained, including what a 202 does and does not prove."
      tool={<MicrosoftTeamsWebhookTester />}
      privacy="A workflow URL carries a signature that lets anyone run it. This tool sends it to the workflow's own Microsoft host and nowhere else: nothing you type reaches webhooks.cc, and nothing is stored."
      faq={FAQ}
      faqHeading="Teams webhook questions"
      footer={
        <NextStep
          title="See what your app sends before Teams does"
          links={[
            { href: "/", label: "Get a free endpoint" },
            { href: "/docs/requests", label: "Inspect captured requests" },
            { href: "/docs/cli/tunnel", label: "Forward to localhost with whk tunnel" },
          ]}
        >
          A 202 from a workflow tells you little about the request itself. Point the sender at a
          webhooks.cc endpoint first: every request is kept with its headers and JSON body, so you
          can check the envelope and the card, replay a request, and forward it to your machine
          while you build.
        </NextStep>
      }
    >
      <ToolSection title="Teams incoming webhooks moved to Workflows">
        <p>
          The old incoming webhook was an Office 365 Connector with a URL on{" "}
          <code>webhook.office.com</code>. Microsoft&apos;s Teams documentation says Office 365
          Connectors in Teams, including connector-based incoming webhooks, were{" "}
          <strong>retired in May 2026</strong>. The tester recognises those URLs and says so instead
          of sending.
        </p>
        <p>
          Webhooks are now workflows, run by Power Automate. In Teams, open the channel&apos;s More
          options, choose Workflows and pick a template such as{" "}
          <strong>Send webhook alerts to a channel</strong> (there are versions for chats, and ones
          that accept requests only from specific people or from people in your organisation). Save
          it and copy the URL it shows. A workflow built from scratch starts with the trigger{" "}
          <strong>When a Teams webhook request is received</strong>. Microsoft notes that these
          templates and the trigger need no premium licence.
        </p>
        <p>
          The URL is on a host ending in <code>environment.api.powerplatform.com</code>, with a path
          ending in <code>/triggers/manual/paths/invoke</code> and a query with{" "}
          <code>api-version</code>, <code>sp</code>, <code>sv</code> and <code>sig</code>. Older
          URLs were on <code>prod-NN.&lt;region&gt;.logic.azure.com</code>: Power Automate moved
          those, and for flows on the Logic Apps environment architecture the old URLs stopped
          working on November 30, 2025. Since June 2, 2026 a new URL can also name a scale unit, as
          in <code>/direct/cu/20/workflows/...</code>; the form without it keeps working.
        </p>
        <p>
          A workflow belongs to the people who own it, not to the channel. If its only owner leaves
          the organisation it becomes an orphan, so give it a co-owner.
        </p>
      </ToolSection>

      <ToolSection title="The message envelope and a working Adaptive Card">
        <p>
          The webhook templates post the cards they find in a message envelope:{" "}
          <code>&quot;type&quot;: &quot;message&quot;</code>, and an <code>attachments</code> array
          whose items have <code>contentType</code>{" "}
          <code>application/vnd.microsoft.card.adaptive</code>, <code>contentUrl</code> null, and
          the card in <code>content</code>. This body posts a card with a title, a line of text, two
          facts and a link button:
        </p>
        <CodeBox
          render={<pre />}
          className="overflow-x-auto whitespace-pre text-sm text-foreground"
        >
          {CARD_EXAMPLE}
        </CodeBox>
        <p>
          Every Adaptive Card element works except <code>Action.Submit</code>; the buttons that work
          in a webhook card are <code>Action.OpenUrl</code>, <code>Action.ShowCard</code> and{" "}
          <code>Action.ToggleVisibility</code>. Teams documents support for cards up to version{" "}
          <strong>1.6</strong>; Microsoft&apos;s webhook examples use 1.0 and 1.2. Text takes basic
          Markdown, and HTML in a card is shown as plain text. MessageCard payloads (the old
          connector format) still render, but their HttpPOST buttons do not work.
        </p>
        <p>
          A bare card without the envelope, or a body like{" "}
          <code>&#123;&quot;text&quot;: &quot;Hello&quot;&#125;</code>, gives a template nothing to
          post, and the URL may still answer 202. The JSON tab above flags both and can wrap a bare
          card for you.
        </p>
      </ToolSection>

      <ToolSection title="Limits">
        <ReferenceTable
          columns={["Limit", "Value"]}
          rows={[
            ["Message size", 'About 28 KB; larger fails with "Request Entity too large"'],
            ["Trigger calls", "4,500 per 5 minutes on the Low plan, 45,000 on others"],
            ["Posts as Flow bot", "25 per 300 seconds per connection"],
            ["Mentions in one message", "20 users and 20 tags"],
            ["Adaptive Card version", "Up to 1.6"],
            ["Request method", "POST only"],
          ]}
          source={[DOCS.webhook, DOCS.connector, DOCS.cardTypes]}
        />
        <p>
          Microsoft&apos;s pages disagree on private channels: the Teams platform guide says
          Workflows webhooks support them, while the Teams connector reference says posting a card
          to a private channel is not supported. Test in the channel you will use.
        </p>
      </ToolSection>

      <ToolSection title="What the workflow's answers mean">
        <ReferenceTable
          columns={["Status", "Meaning"]}
          codeColumn={0}
          rows={[
            [
              "202",
              "Accepted. The workflow answers before it runs, so nothing is known yet about the post.",
            ],
            [
              "400",
              "The body was refused before the workflow ran: a trigger that validates its schema refuses a body that does not match.",
            ],
            [
              "401 / 403",
              "The caller was refused: a wrong or missing sig=, a trigger that only accepts signed-in people, or (as WorkflowNotFound) no workflow with this id.",
            ],
            ["404", "No trigger at this address. Copy the URL again."],
            ["429", "Throttled. Wait and send again."],
            [
              "502",
              "A workflow with Response actions skipped all of them; otherwise a problem on Microsoft's side.",
            ],
          ]}
          source={[DOCS.request, DOCS.connector]}
        />
      </ToolSection>

      <ToolSection title="When a 202 posts nothing">
        <p>
          A <code>202 Accepted</code> only means the request reached the workflow. To see what
          happened next, open the run history: in Teams, the Workflows app, then your workflow; in
          Power Automate, My flows, the flow and its 28-day run history. A failed run shows the step
          that failed and its error. The usual causes:
        </p>
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <strong>No envelope.</strong> The templates read the cards from <code>attachments</code>
            ; a body without them gives the post step nothing to post.
          </li>
          <li>
            <strong>A card the post step cannot read.</strong> It lacks <code>type</code> or{" "}
            <code>version</code>, uses <code>Action.Submit</code>, or has a version Teams does not
            render.
          </li>
          <li>
            <strong>Too large.</strong> Over about 28 KB the post step fails with &quot;Request
            Entity too large&quot;.
          </li>
          <li>
            <strong>Flow bot in a government cloud.</strong> Flow bot exists only in commercial
            tenants; elsewhere the step fails with BotNotInConversationRoster. Post as the user
            instead.
          </li>
          <li>
            <strong>The workflow cannot run.</strong> It was turned off, its connection needs
            signing in again, a data loss prevention policy suspended it, or the Workflows app is
            not allowed in the Teams admin center.
          </li>
        </ul>
      </ToolSection>

      <ToolSection title="Flow bot or a person">
        <p>
          Who the message comes from is set in the workflow&apos;s post action, not in the request.
          The Microsoft Teams connector offers three senders: <strong>Flow bot</strong>, a generic
          sender tied to no one; <strong>User</strong>, the person signed in to the connection,
          usually the workflow&apos;s owner; and a <strong>Copilot Studio agent</strong>. To change
          it, edit the workflow and pick another option under Post as.
        </p>
        <p>
          See{" "}
          <a
            href={DOCS.sender.href}
            rel="noopener"
            className="font-bold text-primary hover:underline"
          >
            {DOCS.sender.label}
          </a>{" "}
          and{" "}
          <a
            href={DOCS.workflows.href}
            rel="noopener"
            className="font-bold text-primary hover:underline"
          >
            {DOCS.workflows.label}
          </a>
          ; the move away from logic.azure.com is described in{" "}
          <a
            href={DOCS.triggers.href}
            rel="noopener"
            className="font-bold text-primary hover:underline"
          >
            {DOCS.triggers.label}
          </a>
          , and the envelope in{" "}
          <a
            href={DOCS.cards.href}
            rel="noopener"
            className="font-bold text-primary hover:underline"
          >
            {DOCS.cards.label}
          </a>
          .
        </p>
      </ToolSection>
    </ToolPageFrame>
  );
}
