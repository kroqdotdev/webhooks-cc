import { TextLink } from "@/components/ui/text-link";
import { WebhookSender } from "@/components/tools/webhook-sender";
import {
  NextStep,
  ReferenceTable,
  ToolLink,
  ToolPageFrame,
  ToolSection,
} from "@/components/tools/tool-page";
import type { FAQItem } from "@/lib/schemas";
import { createPageMetadata } from "@/lib/seo";
import { requireTool, toolPath } from "@/lib/tools/catalog";
import {
  SENDER_LIMITS as LIMITS,
  SENDER_ANSWER_BYTES,
  SENDER_MAX_BODY_BYTES,
  SENDER_MAX_HEADERS,
  SENDER_METHODS,
  SENDER_TIMEOUT_MS,
  formatBytes,
} from "@/lib/tools/sender";
import { SIGNATURE_PRESETS } from "@/lib/tools/signature";

const page = requireTool("webhook-sender");

// This page owns "send webhook online", "test webhook online" and "webhook
// tester online": someone with a handler URL who wants to fire one request at
// it. The landing page owns capturing ("webhook tester" with a URL to receive).
export const metadata = createPageMetadata({
  title: page.title,
  description: page.description,
  path: toolPath(page.slug),
  keywords: [
    "send webhook online",
    "test webhook online",
    "webhook tester online",
    "online webhook tester",
    "send test webhook",
    "free webhook tester",
    "send signed webhook",
    "webhook sender",
  ],
});

const SECONDS = SENDER_TIMEOUT_MS / 1000;

const FAQ: FAQItem[] = [
  {
    question: "How do I send a test webhook online?",
    answer:
      "Paste your handler's URL into the sender above, pick the method (webhooks are almost always POST), write the JSON body and any headers, and press Send webhook. The page shows the status your handler answered, how long it took, its headers and its body, and the curl command for the same request so you can repeat it from a terminal.",
  },
  {
    question: "Is it safe to paste my URL, headers and body here?",
    answer:
      "They pass through webhooks.cc's server, which makes the request for you, and nothing else happens to them: they are not stored, not logged, and the page's analytics never record the fields. A signing secret does not even do that: the signature is computed in your browser and only the signature header is sent. Still, use test credentials rather than production keys, as you would with any tool you do not run yourself.",
  },
  {
    question: "Why does the request not come straight from my browser?",
    answer:
      "A web page can only read the answer from another site when that site allows it with CORS headers, and almost no webhook handler does, because webhooks come from servers. So the page hands the request to webhooks.cc, which sends it once and passes the answer back. That also means the request comes from webhooks.cc's network, not your computer: a handler that only accepts certain addresses will refuse it.",
  },
  {
    question: "Can I send a webhook to localhost?",
    answer:
      "Not directly: the sender only reaches public https URLs, never localhost or private addresses. To test a handler on your machine, create a webhooks.cc endpoint, run whk tunnel <port> --endpoint <slug> so every request it captures is forwarded to localhost, and send to the endpoint's capture URL from here.",
  },
  {
    question: "How do I sign a test webhook like Stripe or GitHub?",
    answer:
      "Open the Signature tab, pick the provider and enter the signing secret your handler verifies with. The page signs the body exactly as it will be sent, with the provider's own scheme (the same code the webhooks.cc SDK uses), and adds the signature headers. If your handler still says the signature is invalid, check that it verifies the raw body bytes rather than re-serialized JSON, and that the secret is the endpoint's signing secret, not an API key.",
  },
  {
    question: "What are the limits?",
    answer: `${SENDER_METHODS.join(", ")} requests to public https URLs, up to ${SENDER_MAX_HEADERS} headers and ${formatBytes(SENDER_MAX_BODY_BYTES)} of body, answered within ${SECONDS} seconds; the first ${formatBytes(SENDER_ANSWER_BYTES)} of the answer is shown. You can send ${LIMITS.perMinute.max} requests a minute and ${LIMITS.perDay.max} a day. Any one site gets at most ${LIMITS.perTarget.max} an hour from everyone using the tool, so it cannot be used to flood a site; on hosts where every URL is someone's own webhook, such as Slack, Discord, Zapier or a webhooks.cc capture URL, that limit counts each webhook URL on its own.`,
  },
  {
    question: "Does the sender follow redirects?",
    answer:
      "No. It shows the redirect's status and where it points, because webhook providers do not follow redirects either: a handler that answers 301 or 302 has failed the delivery as far as Stripe, GitHub and most others are concerned. Give them the final URL.",
  },
];

export default function WebhookSenderPage() {
  return (
    <ToolPageFrame
      page={page}
      heading="Send a test webhook online"
      lead="Fire one webhook at your handler: choose the method, headers and body, sign it the way Stripe, GitHub or Standard Webhooks would, and read exactly what came back."
      tool={<WebhookSender />}
      privacy="The URL, headers and body pass through webhooks.cc's server to make the request and are not stored or logged. A signing secret stays in your browser: only the signature it makes is sent."
      faq={FAQ}
      faqHeading="Sending test webhooks"
      footer={
        <NextStep
          title="When you need to see what arrives"
          links={[
            { href: "/", label: "Get a free endpoint" },
            { href: "/docs/cli/tunnel", label: "Forward to localhost with whk tunnel" },
            { href: "/webhooks", label: "Browse webhook providers" },
          ]}
        >
          This page shows what your handler answered. A webhooks.cc endpoint shows the other half:
          every request that reaches it, with its headers and body, kept so you can replay it and
          forward it to your machine while you build.
        </NextStep>
      }
    >
      <ToolSection id="how" title="How the request is sent">
        <p>
          A browser cannot send this request and read its answer: a page may only read a response
          from another site when that site allows it with CORS headers, and handlers built for
          webhooks have no reason to. So the page sends what you describe to webhooks.cc, which
          makes the request <strong>once</strong>, waits up to {SECONDS} seconds, and hands back the
          status, the time it took, the response headers and up to{" "}
          {formatBytes(SENDER_ANSWER_BYTES)} of the body. Nothing about the request or the answer is
          stored or written to a log.
        </p>
        <p>
          The request leaves with your method, your headers and your body byte for byte, plus a{" "}
          <code>User-Agent</code> if you set none. A few headers belong to the connection itself and
          are left out: <code>Host</code>, <code>Content-Length</code>, <code>Connection</code> and
          the other hop-by-hop headers, and the ones that would claim a client address, such as{" "}
          <code>X-Forwarded-For</code>. The page tells you when it left one out.
        </p>
        <p>
          <strong>What it will not do:</strong> send to plain http, localhost, an IP address or a
          private network; follow a redirect; send to webhooks.cc itself (capture URLs are fine); or
          send more than {LIMITS.perMinute.max} requests a minute or {LIMITS.perDay.max} a day from
          one address. Any one site gets at most {LIMITS.perTarget.max} requests an hour from
          everyone using the tool together, so it cannot be turned against someone else&apos;s site.
          On hosts where every URL is someone&apos;s own webhook (Slack, Discord, Zapier, a
          webhooks.cc capture URL and the like), each webhook URL counts on its own.
        </p>
      </ToolSection>

      <ToolSection title="Signing a test webhook like a provider">
        <p>
          Most providers sign each delivery so the handler can tell it came from them. To test that
          code path, the Signature tab signs the body the way a provider does: the same scheme, the
          same headers, a fresh timestamp where the scheme has one. The signing runs in your browser
          with the <TextLink href="/docs/sdk">webhooks.cc SDK</TextLink>&apos;s own code, which the
          dashboard and the MCP server sign test webhooks with, so the secret never leaves the page.
        </p>
        <ReferenceTable
          columns={["Provider", "Signature header", "Scheme"]}
          rows={SIGNATURE_PRESETS.map((preset) => [
            preset.label,
            <code key="header">{preset.header}</code>,
            preset.algorithm,
          ])}
        />
        <p>
          For your own scheme, choose <strong>HMAC in a header I name</strong>: the page computes an
          HMAC of the body with your secret and puts it, with an optional prefix such as{" "}
          <code>sha256=</code>, in the header you name. To check a signature you received rather
          than make one, use the{" "}
          <ToolLink
            slug="webhook-signature-checker"
            className="font-bold text-primary hover:underline"
          >
            webhook signature checker
          </ToolLink>
          .
        </p>
      </ToolSection>

      <ToolSection title="Reading the answer">
        <p>
          A webhook provider counts a delivery as done only when the handler answers with a 2xx
          status, usually within a few seconds, and retries or gives up otherwise. What each answer
          tells you:
        </p>
        <ReferenceTable
          columns={["Answer", "What it means for a webhook"]}
          codeColumn={0}
          rows={[
            ["200, 201, 202, 204", "Delivered. The body is whatever the handler chose to say."],
            ["301, 302, 307, 308", "A redirect. Providers do not follow it: use the final URL."],
            ["400, 422", "The handler read the request and refused it: check the body."],
            ["401, 403", "Missing or rejected credentials, often a signature that did not verify."],
            ["404, 405", "Nothing at that path, or not for that method."],
            [
              "413, 415",
              "The body is too large, or its Content-Type is not one the handler reads.",
            ],
            ["429", "Rate limited. Retry-After, when present, says how long to wait."],
            ["500 to 599", "The handler or something in front of it failed. Providers retry."],
            [
              "No answer",
              `Nothing within ${SECONDS} seconds. The handler may still have run: answer first, work after.`,
            ],
          ]}
        />
      </ToolSection>

      <ToolSection title="Sending to a capture URL">
        <p>
          To see exactly what a request looks like when it lands, send it to a webhooks.cc capture
          URL instead of your handler. Every header and the body show up in the dashboard, and you
          can replay the request to your handler later, or forward each one to{" "}
          <code>localhost</code> with <code>whk tunnel</code>. Capture URLs are the one webhooks.cc
          address the sender accepts. To post a message to a chat channel instead, the{" "}
          <ToolLink
            slug="discord-webhook-tester"
            className="font-bold text-primary hover:underline"
          >
            Discord
          </ToolLink>{" "}
          and{" "}
          <ToolLink slug="slack-webhook-tester" className="font-bold text-primary hover:underline">
            Slack
          </ToolLink>{" "}
          testers explain those services&apos; own answers.
        </p>
      </ToolSection>
    </ToolPageFrame>
  );
}
