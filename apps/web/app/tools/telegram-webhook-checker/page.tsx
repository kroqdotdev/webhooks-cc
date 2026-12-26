import { TextLink } from "@/components/ui/text-link";
import { TelegramWebhookChecker } from "@/components/tools/telegram-webhook-checker";
import { NextStep, ReferenceTable, ToolPageFrame, ToolSection } from "@/components/tools/tool-page";
import type { FAQItem } from "@/lib/schemas";
import { createPageMetadata } from "@/lib/seo";
import { requireTool, toolPath } from "@/lib/tools/catalog";

const page = requireTool("telegram-webhook-checker");

// This page owns "telegram webhook checker", "getwebhookinfo", "telegram set
// webhook online" and the secret token generator searches: someone with a bot
// token who wants to see where its updates go and why they fail.
// /webhooks/telegram is about capturing the updates Telegram sends.
export const metadata = createPageMetadata({
  title: page.title,
  description: page.description,
  path: toolPath(page.slug),
  keywords: [
    "telegram webhook checker",
    "telegram getwebhookinfo",
    "getwebhookinfo",
    "telegram set webhook online",
    "telegram setwebhook",
    "telegram delete webhook",
    "telegram webhook secret token generator",
    "telegram webhook last_error_message",
  ],
});

// Facts below are from Telegram's Bot API documentation, its webhook guide
// and its bots FAQ, read 2026-12-08.
const DOCS = {
  setWebhook: {
    label: "Telegram Bot API: setWebhook",
    href: "https://core.telegram.org/bots/api#setwebhook",
  },
  getWebhookInfo: {
    label: "getWebhookInfo",
    href: "https://core.telegram.org/bots/api#getwebhookinfo",
  },
  webhookInfo: {
    label: "WebhookInfo",
    href: "https://core.telegram.org/bots/api#webhookinfo",
  },
  updates: {
    label: "Getting updates",
    href: "https://core.telegram.org/bots/api#getting-updates",
  },
  getUpdates: {
    label: "getUpdates",
    href: "https://core.telegram.org/bots/api#getupdates",
  },
  guide: {
    label: "Telegram: Marvin's Marvellous Guide to All Things Webhook",
    href: "https://core.telegram.org/bots/webhooks",
  },
  faq: {
    label: "Bots FAQ: problems with webhooks",
    href: "https://core.telegram.org/bots/faq#im-having-problems-with-webhooks",
  },
} as const;

const FAQ: FAQItem[] = [
  {
    question: "How do I check my Telegram bot's webhook?",
    answer:
      "Paste the bot token into the checker above and press Check webhook. It calls getMe to confirm the token and getWebhookInfo to read the webhook: the URL Telegram posts to, how many updates are waiting, and the date and message of the last failed delivery, explained in plain words. From a terminal, the same check is a GET request to https://api.telegram.org/bot<token>/getWebhookInfo.",
  },
  {
    question: "Why is my Telegram webhook not receiving updates?",
    answer:
      "Check the webhook and read pending_update_count and last_error_message. Updates piling up with an error means Telegram cannot deliver them: the URL must be https:// on port 443, 80, 88 or 8443, reachable over IPv4, with a certificate whose name matches the domain and a complete chain, and the handler must answer with a 2XX status without redirecting. An empty url means no webhook is set, and the bot has to fetch its updates with getUpdates.",
  },
  {
    question: "How do I set a Telegram bot webhook online?",
    answer:
      "Paste the token, open Set webhook, enter the HTTPS URL and, if you like, a secret token, then press Set webhook and confirm. The page calls setWebhook from your browser and shows Telegram's answer with the matching curl command. Delete webhook removes it again, so the bot can switch back to getUpdates.",
  },
  {
    question: "How do I generate a secret token for a Telegram webhook?",
    answer:
      "Press Generate next to Secret token. The page makes 64 random characters from A-Z, a-z, 0-9, _ and - with your browser's cryptographic random number generator; Telegram accepts 1 to 256 characters from that set. Keep a copy for your handler before you set the webhook: getWebhookInfo never returns the secret.",
  },
  {
    question: "Can I use getUpdates while a webhook is set?",
    answer:
      "No. Webhooks and getUpdates are two mutually exclusive ways of getting updates, and getUpdates does not work while an outgoing webhook is set. Call deleteWebhook first (the Delete webhook tab here), then poll.",
  },
  {
    question: "Is it safe to paste my bot token here?",
    answer:
      "The token controls the bot, so treat it as a password. This page sends it to api.telegram.org from your browser and nowhere else: there is no webhooks.cc server behind the tool, the page stores nothing you type, and its analytics never record the fields. Your browser's network tab shows the requests, all to api.telegram.org. If a token has leaked, send /token to @BotFather to generate a new one.",
  },
  {
    question: "How can I see the updates Telegram sends to my webhook?",
    answer:
      "Set the bot's webhook to a webhooks.cc endpoint URL. Each update is captured with its full JSON body and the X-Telegram-Bot-Api-Secret-Token header, so you can read what your handler will receive. Run whk tunnel to forward the updates on to your bot on localhost while you develop.",
  },
];

export default function TelegramWebhookCheckerPage() {
  return (
    <ToolPageFrame
      page={page}
      heading="Telegram webhook checker"
      lead="Paste a bot token to see where Telegram sends its updates, how many are waiting and why the last one failed. Then set or delete the webhook, with a secret token."
      tool={<TelegramWebhookChecker />}
      privacy="A bot token is a credential. This tool sends it to api.telegram.org and nowhere else: nothing you type reaches webhooks.cc, and nothing is stored."
      faq={FAQ}
      faqHeading="Telegram webhook questions"
      footer={
        <NextStep
          title="See the updates your bot receives"
          links={[
            { href: "/webhooks/telegram", label: "Capture Telegram webhooks" },
            { href: "/docs/cli/tunnel", label: "Forward to localhost with whk tunnel" },
            { href: "/", label: "Get a free endpoint" },
          ]}
        >
          This checker reads and changes where a bot&apos;s updates go. To see the updates
          themselves, set the webhook to a webhooks.cc endpoint: every update is captured with its
          headers and JSON body, can be replayed, and can be forwarded to your bot on localhost.
        </NextStep>
      }
    >
      <ToolSection title="How Telegram bot webhooks work">
        <p>
          A bot gets its updates (messages, button presses, edits) in one of two ways, and never
          both at once. With <code>getUpdates</code> the bot asks Telegram for them. With a webhook,
          set by <code>setWebhook</code>, Telegram sends an HTTPS <code>POST</code> with each update
          as JSON to a URL you choose. Updates wait on Telegram&apos;s side until the bot receives
          them either way, for up to 24 hours.
        </p>
        <p>
          A delivery that gets anything but a 2XX status counts as failed, and Telegram repeats it
          before giving up after what its documentation calls a reasonable number of attempts. The
          URL has to meet these requirements, or no update arrives at all.
        </p>
        <ReferenceTable
          columns={["Requirement", "What Telegram needs"]}
          rows={[
            ["HTTPS", "An https:// URL, TLS 1.2 or later. Plain HTTP is not possible."],
            [
              "Ports",
              "443, 80, 88 or 8443. Other ports do not work; no port in the URL means 443.",
            ],
            ["IPv4", "The server must be reachable over IPv4. IPv6 is not supported for webhooks."],
            [
              "Certificate",
              "The CN or a SAN must match the webhook's domain, and the server must send every intermediate certificate. A self-signed certificate works only when uploaded with setWebhook's certificate parameter.",
            ],
            ["No redirects", "Telegram does not follow redirects, so set the final URL."],
            [
              "Firewall",
              "If you allow only Telegram, let in 149.154.160.0/20 and 91.108.4.0/22. Telegram says these ranges may change.",
            ],
          ]}
          source={[DOCS.guide, DOCS.setWebhook, DOCS.faq]}
        />
      </ToolSection>

      <ToolSection title="getWebhookInfo fields">
        <p>
          <code>getWebhookInfo</code> takes no parameters and answers with a WebhookInfo object. The
          checker shows each field, with times converted from Unix time.
        </p>
        <ReferenceTable
          columns={["Field", "What it tells you"]}
          codeColumn={0}
          rows={[
            ["url", "Where updates go. Empty when no webhook is set and the bot uses getUpdates."],
            [
              "has_custom_certificate",
              "True when a certificate was uploaded with setWebhook for the certificate check.",
            ],
            ["pending_update_count", "How many updates are waiting for delivery."],
            ["ip_address", "The IP address Telegram currently uses for the webhook."],
            ["last_error_date", "Unix time of the most recent failed delivery."],
            [
              "last_error_message",
              "Why that delivery failed, in Telegram's words. Read it together with the date: an old error may already be fixed.",
            ],
            [
              "last_synchronization_error_date",
              "Unix time of the most recent error synchronizing updates with Telegram's datacenters. Not a problem with your server.",
            ],
            [
              "max_connections",
              "The most simultaneous HTTPS connections Telegram opens to the webhook (1 to 100; 40 unless set).",
            ],
            [
              "allowed_updates",
              "The update types the bot receives. Left out, all types except chat_member, message_reaction and message_reaction_count.",
            ],
          ]}
          source={[DOCS.getWebhookInfo, DOCS.webhookInfo, DOCS.setWebhook]}
        />
      </ToolSection>

      <ToolSection title="What the last error usually means">
        <p>
          Telegram does not list its <code>last_error_message</code> texts, but they say what went
          wrong. These are the kinds you meet, and what to check for each; the checker explains the
          message it finds in the same way.
        </p>
        <ReferenceTable
          columns={["The message mentions", "What to check"]}
          rows={[
            [
              "A wrong response with a 5xx status",
              "Your handler crashed, or a proxy in front of it could not reach the app. Read the server's logs for the request.",
            ],
            [
              "A 404 or 405 status",
              "No route handles POST at this path. Compare the webhook URL with your app's routes.",
            ],
            [
              "A 401 or 403 status",
              "Something refused the request: a login, a firewall, or a handler whose secret token differs from the one the webhook was set with.",
            ],
            [
              "A 3xx status",
              "A redirect, which Telegram does not follow. Set the URL the redirect points to.",
            ],
            [
              "SSL or a certificate",
              "The certificate's name does not match the domain, the chain lacks an intermediate certificate, the server speaks a TLS version older than 1.2, or a self-signed certificate was not uploaded.",
            ],
            [
              "A timeout or a refused connection",
              "The server is not reachable on the URL's port, a firewall blocks Telegram's ranges, or the handler is too slow to answer.",
            ],
            [
              "Resolving the host",
              "The domain has no IPv4 address that Telegram can find. Check the name and its A record.",
            ],
          ]}
          source={[DOCS.guide, DOCS.faq, DOCS.setWebhook]}
        />
        <p>
          Once the cause is fixed, the waiting updates go out on the next attempts. Set the webhook
          again with Drop pending updates ticked if you would rather the bot did not receive the
          backlog.
        </p>
      </ToolSection>

      <ToolSection title="The secret token">
        <p>
          A webhook URL can be called by anyone who finds it. To tell Telegram&apos;s requests
          apart, pass <code>secret_token</code> to <code>setWebhook</code>: every update then
          carries it in the <code>X-Telegram-Bot-Api-Secret-Token</code> header, and your handler
          refuses requests without the right value. Telegram takes 1 to 256 characters, using only{" "}
          <code>A-Z</code>, <code>a-z</code>, <code>0-9</code>, <code>_</code> and <code>-</code>.
        </p>
        <p>
          The Generate button makes a 64-character token from those characters with your
          browser&apos;s cryptographic random generator, in the page, so it never leaves your
          machine except in the <code>setWebhook</code> call. Store it where your handler reads its
          configuration before you set the webhook: <code>getWebhookInfo</code> does not return it.
        </p>
      </ToolSection>

      <ToolSection title="setWebhook or getUpdates">
        <p>
          <code>getUpdates</code> (long polling) suits a bot that runs on your own machine with no
          public address; Telegram&apos;s guide says there is nothing wrong with it. A webhook
          delivers each update as soon as it arrives, with no polling loop, but needs a server
          Telegram can reach. While a webhook is set, <code>getUpdates</code> does not work: delete
          the webhook to poll again.
        </p>
        <ReferenceTable
          columns={["Method", "What it does"]}
          codeColumn={0}
          rows={[
            [
              "setWebhook",
              "Sets the URL, and optionally secret_token, max_connections, allowed_updates, drop_pending_updates, ip_address and an uploaded certificate. An empty url removes the webhook.",
            ],
            ["deleteWebhook", "Removes the webhook, optionally with drop_pending_updates."],
            ["getWebhookInfo", "Reads the webhook's current status."],
            ["getUpdates", "Fetches waiting updates; refused while a webhook is set."],
          ]}
          source={[DOCS.setWebhook, DOCS.getUpdates, DOCS.updates]}
        />
        <p>
          The checker sends each call as a GET request with its parameters in the address, which the
          Bot API accepts for every method. The one thing it cannot send is a certificate file,
          which has to go up as a multipart form, as in Telegram&apos;s guide:{" "}
          <code>
            curl -F &quot;url=https://example.com/hook&quot; -F &quot;certificate=@cert.pem&quot;
            https://api.telegram.org/bot&lt;token&gt;/setWebhook
          </code>
          . To see what your bot receives once the webhook is set, point it at a{" "}
          <TextLink href="/webhooks/telegram">webhooks.cc endpoint for Telegram</TextLink>.
        </p>
      </ToolSection>
    </ToolPageFrame>
  );
}
