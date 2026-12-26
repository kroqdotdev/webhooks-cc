import { ExternalLink, TextLink } from "@/components/ui/text-link";
import { GoogleChatWebhookTester } from "@/components/tools/google-chat-webhook-tester";
import {
  NextStep,
  ReferenceTable,
  ToolLink,
  ToolPageFrame,
  ToolSection,
} from "@/components/tools/tool-page";
import { CodeBox } from "@/components/ui/code";
import type { FAQItem } from "@/lib/schemas";
import { createPageMetadata } from "@/lib/seo";
import { requireTool, toolPath } from "@/lib/tools/catalog";
import { GOOGLE_CHAT_CARD_EXAMPLE } from "@/lib/tools/google-chat";

const page = requireTool("google-chat-webhook-tester");

// This page owns "google chat webhook tester" and the searches around it:
// someone with an incoming webhook URL who wants to see a message, a card or
// a thread reply land in a space.
export const metadata = createPageMetadata({
  title: page.title,
  description: page.description,
  path: toolPath(page.slug),
  keywords: [
    "google chat webhook tester",
    "test google chat webhook",
    "google chat webhook card example",
    "google chat webhook thread",
    "google chat incoming webhook",
    "google chat webhook curl",
    "google chat webhook 403",
  ],
});

// Facts below are from Google's developer documentation, read 2026-12-08.
// The error answers are what chat.googleapis.com returned the same day to
// requests with made-up keys and tokens.
const DOCS = {
  quickstart: {
    label: "Google: Build a Google Chat app as a webhook",
    href: "https://developers.google.com/workspace/chat/quickstart/webhooks",
  },
  create: {
    label: "spaces.messages.create",
    href: "https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages/create",
  },
  message: {
    label: "Message resource",
    href: "https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages",
  },
  format: {
    label: "Format messages",
    href: "https://developers.google.com/workspace/chat/format-messages",
  },
  cards: {
    label: "Cards v2",
    href: "https://developers.google.com/workspace/chat/api/reference/rest/v1/cards",
  },
  overview: {
    label: "Google Chat messages overview",
    href: "https://developers.google.com/workspace/chat/messages-overview",
  },
  limits: {
    label: "Usage limits",
    href: "https://developers.google.com/workspace/chat/limits",
  },
  structure: {
    label: "Choose a Chat app architecture",
    href: "https://developers.google.com/workspace/chat/structure",
  },
  notifier: {
    label: "Google Cloud's Cloud Build notifier for Chat",
    href: "https://github.com/GoogleCloudPlatform/cloud-build-notifiers/tree/master/googlechat",
  },
} as const;

const FAQ: FAQItem[] = [
  {
    question: "How do I test a Google Chat webhook?",
    answer:
      "Paste the webhook URL into the tester above, write a message and press Send message. Google answers 200 with the message it created (its name and its thread's name) when the message was posted, and a JSON error with a code and a status when it was not, which the tester explains. From a terminal the same test is one POST with a JSON body and the header Content-Type: application/json; charset=UTF-8; the tester shows that curl command after each send, with the token hidden until you show it.",
  },
  {
    question: "Who can create a Google Chat incoming webhook?",
    answer:
      "Google's guide asks for a Business or Enterprise Google Workspace account with access to Google Chat, in an organization that lets users add and use incoming webhooks. You add one in Chat on the web (not the mobile app): open the space's menu next to its name, choose Apps & integrations, then Add webhooks, give it a name and an optional avatar URL, and save. If Add webhooks cannot be clicked, your organization does not allow webhooks, which a Workspace admin can change.",
  },
  {
    question: "Can a Google Chat webhook send a card?",
    answer:
      "Yes. A card goes in the message's cardsV2 field: a list of cards, each with a cardId and a card made of an optional header and sections of widgets. Google's webhook guide itself only shows text, and Google Cloud's own Cloud Build notifier for Chat posts its build reports as cards through an incoming webhook. Buttons can open links, but nothing can call back: a webhook is one-way and receives no clicks.",
  },
  {
    question: "How do I reply in a thread with a webhook?",
    answer:
      "Put a thread key in the body as thread.threadKey, any string you choose, and add messageReplyOption to the webhook URL. REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD replies to the thread with that key and starts it when there is none yet; REPLY_MESSAGE_OR_FAIL replies only, and when it cannot, nothing is posted and Google answers NOT_FOUND. Send later messages with the same key to keep them in one thread. Google supports messageReplyOption only in named spaces.",
  },
  {
    question: "Why does my Google Chat webhook return 403 PERMISSION_DENIED?",
    answer:
      'Google gives the same answer, "Permission denied to perform the requested action on the specified resource, or the resource doesn\'t exist", both for a wrong token and for a wrong space id, and its words also cover a webhook that no longer exists, such as one deleted from the space. A URL with no token at all gets 403 with "The API is called without a valid token". Check that the webhook is still listed under the space\'s Apps & integrations and copy its link again.',
  },
  {
    question: "Why does Google Chat answer 429?",
    answer:
      "Webhooks share the space's quota for creating messages: 1 request per second, shared among all webhooks in the space, and Chat may reject webhook requests above 1 a second in the same space. Past it Google answers 429. Retry with exponential backoff: Google's formula waits 2 to the power n seconds plus up to a second of random jitter, up to a maximum of typically 32 or 64 seconds.",
  },
  {
    question: "Can a webhook mention people?",
    answer:
      "In text, yes: <users/all> mentions everyone in the space, and <users/{user}> mentions one person by their Chat user id. Webhook messages are read as Chat's own markup by default, not Markdown.",
  },
  {
    question: "Is it safe to paste my Google Chat webhook URL here?",
    answer:
      "The URL's token is a secret: anyone who has it can post to the space, and Google warns against sharing it, for example in a public repository. This page sends it to chat.googleapis.com from your browser and nowhere else. There is no webhooks.cc server behind the tool, the page does not store what you type, and its analytics never record the fields. Your browser's network tab shows the request, to chat.googleapis.com.",
  },
];

const FORMAT_ROWS: (readonly [string, string, string])[] = [
  ["*bold*", "Bold", "Markdown's **bold** is not Chat markup."],
  ["_italic_", "Italic", ""],
  ["~strikethrough~", "Strikethrough", ""],
  ["`monospace`", "Monospace", ""],
  ["```block```", "Monospace block", "Three backquotes on their own lines around the text."],
  ["* item  or  - item", "Bulleted list", "An asterisk or hyphen, then a space."],
  ["<https://example.com|Example>", "Link with text", "The text after the pipe is shown."],
  ["<users/123456789012345678901>", "Mention a person", "By user id."],
  ["<users/all>", "Mention everyone", ""],
];

export default function GoogleChatWebhookTesterPage() {
  return (
    <ToolPageFrame
      page={page}
      heading="Google Chat webhook tester"
      lead="Paste an incoming webhook URL, write a message or build a card, start or reply in a thread, and send it. The request goes from your browser straight to Google, and the answer is explained in plain words."
      tool={<GoogleChatWebhookTester />}
      privacy="A webhook URL contains a secret token. This tool sends it to chat.googleapis.com and nowhere else: nothing you type reaches webhooks.cc, and nothing is stored."
      faq={FAQ}
      faqHeading="Google Chat webhook questions"
      footer={
        <NextStep
          title="Testing what your app sends to Google Chat"
          links={[
            { href: "/", label: "Get a free endpoint" },
            { href: "/docs/requests", label: "Inspect and replay requests" },
            { href: "/docs/cli/tunnel", label: "Forward to localhost with whk tunnel" },
          ]}
        >
          Point your app at a webhooks.cc endpoint in place of the webhook URL while you build. It
          keeps every message your app would post, with the headers and the JSON body, so you can
          check a card before it reaches a real space, replay it, and forward it to your machine
          with whk tunnel.
        </NextStep>
      }
    >
      <ToolSection title="How Google Chat incoming webhooks work">
        <p>
          An incoming webhook is a URL that posts messages into one Google Chat space. It is
          one-way: a webhook cannot read replies or receive button clicks, which is why Google
          recommends webhooks for alerts and status reports (
          <ExternalLink href={DOCS.structure.href}>{DOCS.structure.label}</ExternalLink>
          ). Each webhook works only in the space where it was added, and in direct messages only
          when all users there have Chat apps enabled.
        </p>
        <p>
          <strong>Who can make one.</strong> Google&apos;s guide asks for a Business or Enterprise
          Google Workspace account with access to Chat, in an organization that lets users add and
          use incoming webhooks. In Chat on the web (webhooks cannot be set up in the mobile app),
          open the space&apos;s menu next to its name, choose{" "}
          <strong>Apps &amp; integrations</strong>, then <strong>Add webhooks</strong>, give it a
          name and an avatar URL, and save. The webhook&apos;s <strong>More</strong> menu then has{" "}
          <strong>Copy link</strong>. If Add webhooks cannot be clicked, your organization does not
          allow them.
        </p>
        <p>
          <strong>The URL.</strong> It has the form{" "}
          <code>
            https://chat.googleapis.com/v1/spaces/SPACE_ID/messages?key=KEY&amp;token=TOKEN
          </code>
          . The <code>key</code> is shared between webhooks; the <code>token</code> is unique to
          this one and is the secret. Google warns against publishing the URL, for example in a
          public repository.
        </p>
        <p>
          <strong>The request.</strong> A <code>POST</code> of the message as JSON with{" "}
          <code>Content-Type: application/json; charset=UTF-8</code>. Google lets a web page send
          that request and read the answer, so this tester sends exactly what Google documents. For
          a webhook, the answer is not the full message: Google fills in only the message&apos;s{" "}
          <code>name</code> and its <code>thread.name</code>, besides what the request sent (
          <ExternalLink href={DOCS.create.href}>{DOCS.create.label}</ExternalLink>
          ).
        </p>
      </ToolSection>

      <ToolSection title="Message formatting cheatsheet">
        <p>
          Webhook messages use Chat&apos;s own markup (<code>MARKUP_SYNTAX_CHAT</code>) by default,
          not Markdown. Underline does not exist in it, and custom emoji cannot be sent from a
          webhook.
        </p>
        <ReferenceTable
          columns={["Write", "Shows as", "Note"]}
          codeColumn={0}
          rows={FORMAT_ROWS}
          source={[DOCS.format, DOCS.message]}
        />
        <p>
          The first link to an image, video or web page in a message gets a preview chip. Text
          inside a card is formatted differently, with a few HTML tags: <code>&lt;b&gt;</code>,{" "}
          <code>&lt;i&gt;</code>, <code>&lt;u&gt;</code>, <code>&lt;s&gt;</code>,{" "}
          <code>&lt;font color=&quot;#FF0000&quot;&gt;</code>,{" "}
          <code>&lt;a href=&quot;...&quot;&gt;</code>, <code>&lt;time&gt;</code> and{" "}
          <code>&lt;br&gt;</code>.
        </p>
      </ToolSection>

      <ToolSection title="A Google Chat webhook card example">
        <p>
          This message posts a line of text and a card under it: a header with a title and subtitle,
          a section with two labelled values, and a button that opens a link. Paste it into the JSON
          tab above to send it to your space.
        </p>
        <CodeBox render={<pre />} className="overflow-x-auto text-sm text-foreground">
          {GOOGLE_CHAT_CARD_EXAMPLE}
        </CodeBox>
        <p>
          A card goes in <code>cardsV2</code>, a list of cards, each with a <code>cardId</code>{" "}
          (required when a message has more than one card) and a <code>card</code>. A card has an
          optional <code>header</code> (its <code>title</code> is required, with an optional{" "}
          <code>subtitle</code> and an HTTPS <code>imageUrl</code> cropped by <code>imageType</code>{" "}
          <code>SQUARE</code> or <code>CIRCLE</code>) and <code>sections</code>, each holding at
          least one widget: <code>textParagraph</code>, <code>decoratedText</code>,{" "}
          <code>buttonList</code>, <code>image</code>, <code>divider</code> and more. A card takes
          up to 100 widgets; a section that goes past 100 is dropped with every section after it.
          Add <code>fallbackText</code> for places that cannot show the card, such as mobile
          notifications.
        </p>
        <p>
          Google&apos;s webhook guide shows only text, and{" "}
          <ExternalLink href={DOCS.notifier.href}>{DOCS.notifier.label}</ExternalLink> posts its
          build reports as cards through an incoming webhook. Buttons can only open links (
          <code>onClick.openLink</code>): a webhook receives no interaction events, so a button that
          calls back to an app has nowhere to go.
        </p>
        <ReferenceTable
          columns={["Field", "What it is"]}
          codeColumn={0}
          rows={[
            ["text", "The message's text, in Chat markup."],
            ["cardsV2[].cardId", "Names the card within the message."],
            ["card.header.title", "Required in a header. One line, or two without a subtitle."],
            ["card.sections[].widgets", "At least one widget per section; 100 per card."],
            ["fallbackText", "Plain text shown where the card cannot be."],
            ["thread.threadKey", "Puts the message in a thread you name (see below)."],
          ]}
          source={[DOCS.overview, DOCS.cards, DOCS.message]}
        />
      </ToolSection>

      <ToolSection title="Threads: threadKey and messageReplyOption">
        <p>
          By default every webhook message starts a thread of its own. To group messages, choose a
          key, any string such as <code>deploy-412</code>, and send it in the body as{" "}
          <code>&quot;thread&quot;: &#123;&quot;threadKey&quot;: &quot;deploy-412&quot;&#125;</code>
          . Then add <code>messageReplyOption</code> to the webhook URL to say what happens with it.
          Without the option, Google starts a new thread and ignores the key.
        </p>
        <ReferenceTable
          columns={["messageReplyOption", "What happens"]}
          codeColumn={0}
          rows={[
            ["(none)", "Starts a new thread. A thread key in the body is ignored."],
            [
              "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD",
              "Replies to the thread with this key; when there is none, starts a new thread with it.",
            ],
            [
              "REPLY_MESSAGE_OR_FAIL",
              "Replies to the thread with this key; when the reply fails, nothing is posted and Google answers NOT_FOUND.",
            ],
          ]}
          source={[DOCS.quickstart, DOCS.create]}
        />
        <p>
          The first message with a new key starts the thread; later ones with the same key reply in
          it. The answer to each send names the thread (<code>thread.name</code>, as{" "}
          <code>spaces/SPACE_ID/threads/THREAD_ID</code>). Google supports{" "}
          <code>messageReplyOption</code> only in named spaces. The older <code>threadKey</code>{" "}
          query parameter is deprecated in favour of <code>thread.threadKey</code> in the body.
        </p>
      </ToolSection>

      <ToolSection title="Limits">
        <p>
          A space takes <strong>1 message a second</strong> from webhooks: they are subject to the
          space&apos;s quota for creating messages, shared among all webhooks in the space, and Chat
          may reject webhook requests above 1 a second in the same space. Past a limit Google
          answers <code>429</code>. Google asks for exponential backoff: wait{" "}
          <code>min((2^n) + random milliseconds up to 1,000, maximum_backoff)</code>, where the
          maximum is typically 32 or 64 seconds.
        </p>
        <p>
          A message weighs at most <strong>32,000 bytes</strong>, text and cards included; send a
          longer report as several messages. When the tester gets a 429 it holds its send button for
          a few seconds, longer if Google names a delay.
        </p>
        <p>
          Source: <ExternalLink href={DOCS.quickstart.href}>{DOCS.quickstart.label}</ExternalLink>,{" "}
          <ExternalLink href={DOCS.limits.href}>{DOCS.limits.label}</ExternalLink>,{" "}
          <ExternalLink href={DOCS.create.href}>{DOCS.create.label}</ExternalLink>.
        </p>
      </ToolSection>

      <ToolSection title="Troubleshooting Google's answers">
        <p>
          An error is JSON:{" "}
          <code>
            &#123;&quot;error&quot;: &#123;&quot;code&quot;, &quot;message&quot;,
            &quot;status&quot;&#125;&#125;
          </code>
          . Google says the messages may change, so code should check the error&apos;s{" "}
          <code>code</code>, not its text. These are the answers chat.googleapis.com gave us on 8
          December 2026 to requests with made-up keys and tokens:
        </p>
        <ReferenceTable
          columns={["Status", "Google said", "What it means"]}
          codeColumn={0}
          rows={[
            [
              "400",
              "API key not valid (API_KEY_INVALID)",
              "The key= part of the URL is wrong. Copy the link again.",
            ],
            [
              "400",
              "Invalid JSON payload received",
              "The body is not valid JSON, or a field name is misspelled (Unknown name).",
            ],
            ["400", "Invalid value at 'message.text'", "A field has the wrong type."],
            ["400", "Message cannot be empty.", "Neither text nor a card."],
            ["403", "The API is called without a valid token", "The token= part is missing."],
            [
              "403",
              "Permission denied ... or the resource doesn't exist",
              "A wrong token or space id, or a webhook that no longer exists: Google does not say which.",
            ],
            ["404", "NOT_FOUND", "With REPLY_MESSAGE_OR_FAIL, the reply could not be made."],
            ["429", "Too many requests", "Over 1 message a second in the space. Back off."],
          ]}
          source={[DOCS.quickstart, DOCS.create, DOCS.limits]}
        />
        <p>
          If the browser gets no answer at all, an extension, a firewall or a network filter is in
          the way, or you are offline. The tester says so rather than guess, and its curl command
          shows Google&apos;s answer in a terminal.
        </p>
      </ToolSection>

      <ToolSection title="Other chat webhooks">
        <p>
          Posting to Slack or Discord instead? The{" "}
          <ToolLink slug="slack-webhook-tester" className="font-bold text-primary hover:underline">
            Slack webhook tester
          </ToolLink>{" "}
          and the{" "}
          <ToolLink
            slug="discord-webhook-tester"
            className="font-bold text-primary hover:underline"
          >
            Discord webhook tester
          </ToolLink>{" "}
          work the same way. To see what a service sends you, use the free{" "}
          <TextLink href="/">webhook tester</TextLink>.
        </p>
      </ToolSection>
    </ToolPageFrame>
  );
}
