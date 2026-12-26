import { TextLink } from "@/components/ui/text-link";
import { ZapierWebhookTester } from "@/components/tools/zapier-webhook-tester";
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
import { SENDER_LIMITS, SENDER_MAX_BODY_BYTES, formatBytes } from "@/lib/tools/sender";

const page = requireTool("zapier-webhook-tester");

// This page owns "zapier webhook tester": someone with a Catch Hook URL who
// wants to see what Zapier does with a request. /webhooks/zapier is about
// capturing what a Zap's webhook actions send, and its title does not say
// "tester".
export const metadata = createPageMetadata({
  title: page.title,
  description: page.description,
  path: toolPath(page.slug),
  keywords: [
    "zapier webhook tester",
    "test zapier webhook",
    "zapier catch hook",
    "zapier catch raw hook",
    "zapier webhook url",
    "zapier webhook 404",
    "webhooks by zapier test",
  ],
});

// Every fact about Zapier below is from Zapier's help center, read 2026-12-08.
const DOCS = {
  trigger: {
    label: "Zapier: Trigger Classic Zaps from webhooks",
    href: "https://help.zapier.com/hc/en-us/articles/8496288690317",
  },
  start: {
    label: "How to get started with Webhooks by Zapier",
    href: "https://help.zapier.com/hc/en-us/articles/8496083355661",
  },
  notReceiving: {
    label: "Classic Zap is not receiving webhooks",
    href: "https://help.zapier.com/hc/en-us/articles/8496215655437",
  },
  troubleshoot: {
    label: "Troubleshoot webhooks in Zapier",
    href: "https://help.zapier.com/hc/en-us/articles/8496291737485",
  },
  limits: {
    label: "Webhooks by Zapier rate limits",
    href: "https://help.zapier.com/hc/en-us/articles/29972220283789",
  },
  update: {
    label: "Maximize efficiency with updated webhook behaviour",
    href: "https://help.zapier.com/hc/en-us/articles/24290475355277",
  },
} as const;

const FAQ: FAQItem[] = [
  {
    question: "How do I test a Zapier webhook?",
    answer:
      "Copy the URL from your Zap's Webhooks by Zapier trigger (Catch Hook or Catch Raw Hook), paste it into the tester above, write some JSON or form fields and press Send to Zapier. Zapier answers 200 with a small JSON receipt whose status is success. Then go back to the Zap editor and test the trigger: Zapier shows the most recent requests the URL received in the past hour, and you pick one to map its fields into later steps.",
  },
  {
    question: "Zapier answered success, so why did my Zap not run?",
    answer:
      "A 200 from a catch hook says Zapier received the request, not that a Zap ran. Zapier answers success to a payload that is not valid JSON, XML or form data and then may ignore it; it ignores a completely empty request; for up to several hours after a Zap is turned off or deleted the URL still answers 200 before it starts answering 404; and under heavy load Zapier may answer 200 and process the request several minutes later. The Zap's run history shows whether it actually ran.",
  },
  {
    question: "What is the difference between Catch Hook and Catch Raw Hook?",
    answer:
      "Catch Hook parses the request body into fields, flattening nested JSON keys with a double underscore, and can pick off one child key. Catch Raw Hook leaves the body unparsed and includes the request headers, up to 2 MB. Both take GET, PUT and POST.",
  },
  {
    question: "Why can my web page not send to a Zapier webhook?",
    answer:
      "Zapier's troubleshooting guide says a browser rejects the request when the page sets a custom Content-Type header, such as application/json, because the CORS preflight is refused, and advises not setting one. Send from your server instead: that avoids the problem and keeps the URL out of your page's source, which matters because Zapier says to treat a catch hook URL like a password.",
  },
  {
    question: "Is it safe to paste my Zapier webhook URL here?",
    answer:
      "The URL and what you send pass through webhooks.cc's server to make the request, and are not stored or logged; the page's analytics never record the fields. This tool sends only to Zapier's own catch hook URLs. Anyone who has the URL can trigger your Zap, so do not publish it.",
  },
  {
    question: "What are Zapier's webhook rate limits?",
    answer:
      "Zapier answers 429 when a user's catch hooks receive more than 20,000 requests in 5 minutes, and older webhook URLs without a user id in them are limited to 1,000 requests every 5 minutes per Zap. A trigger payload can be up to 10 MB (2 MB for Catch Raw Hook); anything larger gets 413. Zapier recommends retrying anything other than a 200 with exponential backoff.",
  },
  {
    question: "How do I see what my app sends to Zapier?",
    answer:
      "Point your app at a webhooks.cc endpoint instead of the catch hook. Each request it sends is captured with its headers and body, and a forwarding destination passes it on to the catch hook, so the Zap keeps running while you read exactly what your app sent.",
  },
];

export default function ZapierWebhookTesterPage() {
  return (
    <ToolPageFrame
      page={page}
      heading="Zapier webhook tester"
      lead="Paste a Catch Hook URL, send JSON or form fields, and see what Zapier answers, explained. Useful before you build the rest of the Zap, and when a Zap stops running."
      tool={<ZapierWebhookTester />}
      privacy="The URL and what you send pass through webhooks.cc's server to make the request to Zapier and are not stored or logged. This tool sends only to Zapier's catch hook URLs."
      faq={FAQ}
      faqHeading="Zapier webhook questions"
      footer={
        <NextStep
          title="Seeing what your app sends to Zapier"
          links={[
            { href: "/", label: "Get a free endpoint" },
            { href: "/docs/forwarding", label: "Forward captured requests" },
            { href: "/webhooks/zapier", label: "Capture what Zaps send" },
          ]}
        >
          A catch hook shows you Zapier&apos;s reading of a request, not the request. Send your
          app&apos;s webhooks to a webhooks.cc endpoint first and every request is kept with its
          headers and body; a forwarding destination passes each one on to the catch hook, so the
          Zap runs as before.
        </NextStep>
      }
    >
      <ToolSection id="how" title="How the tester sends">
        <p>
          A web page cannot do this on its own. Zapier&apos;s troubleshooting guide notes that a
          browser rejects a request to a catch hook when the page sets its own{" "}
          <code>Content-Type</code>, and catch hooks send no CORS headers, so a page could not read
          Zapier&apos;s answer anyway. So the tester hands the request to webhooks.cc&apos;s server,
          which sends it to Zapier <strong>once</strong> and passes back Zapier&apos;s status,
          headers and body. Nothing is stored or logged.
        </p>
        <p>
          The server sends this tool&apos;s requests only to Zapier&apos;s catch hook URLs, up to{" "}
          {formatBytes(SENDER_MAX_BODY_BYTES)} of body. You can send {SENDER_LIMITS.perMinute.max} a
          minute and {SENDER_LIMITS.perDay.max} a day, and one catch hook gets at most{" "}
          {SENDER_LIMITS.perTarget.max} an hour from everyone using the tester. To send to a URL
          that is not Zapier&apos;s, with any headers or a signature, use the{" "}
          <ToolLink slug="webhook-sender" className="font-bold text-primary hover:underline">
            webhook sender
          </ToolLink>
          .
        </p>
      </ToolSection>

      <ToolSection title="The catch hook URL">
        <p>
          Adding a Webhooks by Zapier trigger to a Zap gives it a URL such as{" "}
          <code>https://hooks.zapier.com/hooks/catch/1234567/f8f22dgg/</code>. The number after{" "}
          <code>/catch/</code> is the Zap owner&apos;s Zapier user id, so the URL changes only when
          the Zap is transferred to another user. Zapier&apos;s examples also use{" "}
          <code>zapier.com/hooks/catch/...</code>, and two forms that the tester accepts too:
        </p>
        <ul className="list-disc space-y-2 pl-6">
          <li>
            Several hook ids after one user id, separated by commas, trigger every one of those
            hooks at once. It works only for hooks owned by the same user.
          </li>
          <li>
            A URL ending in <code>silent</code> makes Zapier answer with an empty body, for apps
            that cannot handle its JSON receipt.
          </li>
        </ul>
        <p>
          Zapier says the URL is secured only by being hard to guess: anyone who finds it can
          trigger the Zap, so treat it like a password.
        </p>
        <p className="text-sm">
          Source:{" "}
          <a
            href={DOCS.trigger.href}
            rel="noopener"
            className="font-bold text-primary hover:underline"
          >
            {DOCS.trigger.label}
          </a>
          ,{" "}
          <a
            href={DOCS.start.href}
            rel="noopener"
            className="font-bold text-primary hover:underline"
          >
            {DOCS.start.label}
          </a>
          .
        </p>
      </ToolSection>

      <ToolSection title="Catch Hook or Catch Raw Hook">
        <ReferenceTable
          columns={["", "Catch Hook", "Catch Raw Hook"]}
          rows={[
            ["Methods", "GET, PUT, POST", "GET, PUT, POST"],
            [
              "Body",
              "Parsed into fields. Nested JSON keys are flattened with a double underscore: address.city becomes address__city.",
              "Left unparsed, and the request headers are included.",
            ],
            ["Size", "Up to 10 MB.", "Up to 2 MB."],
            [
              "Options",
              "Pick off a child key: keep only one key of the payload. Send the header X-Recurse-Parse: false to stop Zapier parsing nested JSON and XML.",
              "Silent mode: add silent to the end of the URL for an empty answer.",
            ],
          ]}
          source={[DOCS.trigger, DOCS.start]}
        />
        <p>
          Zapier reads JSON, XML and form-encoded bodies. A top-level JSON array of objects runs the
          Zap once for each object; wrap the array in an object to run it once. A completely empty
          request is ignored.
        </p>
      </ToolSection>

      <ToolSection title="What Zapier answers">
        <ReferenceTable
          columns={["Answer", "Meaning"]}
          codeColumn={0}
          rows={[
            [
              "200",
              'Received. The body is a receipt like {"attempt": "...", "id": "...", "request_id": "...", "status": "success"}, or empty in silent mode. It does not prove the Zap ran: see below.',
            ],
            [
              "404",
              "The Zap is turned off or deleted. Zapier starts answering 404 up to several hours after the change; until then the URL still answers 200.",
            ],
            ["413", "The payload is over 10 MB (2 MB for Catch Raw Hook)."],
            [
              "429",
              "More than 20,000 requests in 5 minutes for the Zap owner's account, or 1,000 per Zap on older URLs without a user id.",
            ],
          ]}
          source={[DOCS.trigger, DOCS.notReceiving, DOCS.troubleshoot, DOCS.limits, DOCS.update]}
        />
        <p>
          <strong>A 200 is not a run.</strong> Zapier answers success to a payload it cannot read
          and may then ignore it, keeps answering 200 for a while after a Zap is turned off, and
          under heavy load may answer 200 and process the request several minutes later. When a Zap
          does not run, look at its history, then send again here and compare.
        </p>
      </ToolSection>

      <ToolSection title="When the Zap editor finds no request">
        <p>
          The trigger test in the Zap editor shows the three most recent requests the URL received
          in the past hour, so it needs one to have arrived first. Send a test from this page, then
          test the trigger again. If the fields you expected are missing, check the payload&apos;s
          shape: nested keys arrive flattened, and a payload that is not JSON, XML or form data is
          answered with success and then ignored. Sources:{" "}
          <a
            href={DOCS.troubleshoot.href}
            rel="noopener"
            className="font-bold text-primary hover:underline"
          >
            {DOCS.troubleshoot.label}
          </a>
          ,{" "}
          <a
            href={DOCS.notReceiving.href}
            rel="noopener"
            className="font-bold text-primary hover:underline"
          >
            {DOCS.notReceiving.label}
          </a>
          .
        </p>
        <p>
          To see the requests your own app sends, before Zapier parses them, capture them on a
          webhooks.cc endpoint: see <TextLink href="/webhooks/zapier">Zapier webhooks</TextLink> for
          what a Zap&apos;s own webhook actions send out.
        </p>
      </ToolSection>
    </ToolPageFrame>
  );
}
