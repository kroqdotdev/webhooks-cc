"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsPanel } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { trackToolUsed } from "@/lib/analytics";
import { characterCount, type AnswerExplanation } from "@/lib/tools/answer";
import { toolPath } from "@/lib/tools/catalog";
import { useOwnDocument } from "@/lib/tools/own-document";
import { useSendLimit } from "@/lib/tools/use-send-limit";
import { ChatConnectStep } from "@/components/connect/chat-connect-step";
import { SendWait, SendWaitStatus } from "./send-wait";
import {
  SLACK_RATE_LIMIT_FALLBACK_MS,
  SLACK_TEXT_ADVISED_MAX,
  SLACK_URL_EXAMPLE,
  buildSlackJsonPayload,
  buildSlackTextPayload,
  explainSlackAnswer,
  explainSlackFailure,
  parseSlackWebhookUrl,
  slackCurl,
  slackFormBody,
  slackRetryAfterMs,
} from "@/lib/tools/slack";
import {
  CodeSample,
  Count,
  Field,
  ModeTabs,
  NO_MEMORY,
  PRIVATE_INPUT,
  ResultArea,
  Verdict,
  fieldNote,
} from "./tool-parts";
import { Card } from "@/components/ui/card";

const SLUG = "slack-webhook-tester";

type Mode = "text" | "json";

const MODES = [
  { value: "text", label: "Text" },
  { value: "json", label: "JSON" },
] as const;

const JSON_SAMPLE = `{
  "text": "Deploy finished",
  "blocks": [
    {
      "type": "section",
      "text": { "type": "mrkdwn", "text": "*Deploy finished*\\nmain is live." }
    }
  ]
}`;

interface Result {
  explanation: AnswerExplanation;
  /** Null when the browser could not read an answer. */
  status: number | null;
  body: string;
  curl: string;
  /** The webhook URL the message went to, for the connect step. */
  url: string;
}

/**
 * Posts a message to a Slack incoming webhook from the browser. The URL is a
 * credential: the only request made goes to hooks.slack.com, and nothing
 * typed here is sent to webhooks.cc or kept, unless the person asks for an
 * endpoint that posts to the channel (the connect step after a working
 * answer), which saves the URL on it. How it is sent, and why not as the JSON
 * request Slack documents, is in lib/tools/slack.ts. Sends are paced
 * (lib/tools/send-limit.ts), and a 429 holds Send for as long as Slack asks.
 */
export function SlackWebhookTester() {
  useOwnDocument(toolPath(SLUG));

  const [url, setUrl] = useState("");
  const [mode, setMode] = useState<Mode>("text");
  const [text, setText] = useState("This is a test message.");
  const [json, setJson] = useState(JSON_SAMPLE);

  const [urlProblem, setUrlProblem] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const limit = useSendLimit(SLUG);

  async function send() {
    const webhook = parseSlackWebhookUrl(url);
    setUrlProblem(webhook.ok ? null : webhook.problem);
    if (!webhook.ok) urlRef.current?.focus();
    const built = mode === "text" ? buildSlackTextPayload(text) : buildSlackJsonPayload(json);
    setProblem(built.ok ? null : built.problem);
    if (!webhook.ok || !built.ok) return;
    // Counted only once the message would go: a typo costs nothing.
    if (!limit.take()) return;

    const curl = slackCurl(webhook.url, built.payload);
    setBusy(true);
    setResult(null);
    try {
      // A form body needs no preflight, and Slack's answer is readable from
      // any origin. No cookies, no referrer.
      const response = await fetch(webhook.url, {
        method: "POST",
        body: slackFormBody(built.payload),
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      });
      const body = await response.text();
      let holdMs: number | undefined;
      if (response.status === 429) {
        // Retry-After is readable only if Slack exposes it to pages.
        holdMs =
          slackRetryAfterMs(response.headers.get("Retry-After")) ?? SLACK_RATE_LIMIT_FALLBACK_MS;
        limit.hold(holdMs);
      }
      setResult({
        explanation: explainSlackAnswer({ status: response.status, body }, { holdMs }),
        status: response.status,
        body,
        curl,
        url: webhook.url,
      });
      trackToolUsed(SLUG, "send", String(response.status));
    } catch {
      setResult({
        explanation: explainSlackFailure(),
        status: null,
        body: "",
        curl,
        url: webhook.url,
      });
      trackToolUsed(SLUG, "send", "unreadable");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      className="space-y-5"
      render={
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        />
      }
    >
      <Field
        id="slack-url"
        label="Webhook URL"
        error={urlProblem}
        hint="From your Slack app's settings: Incoming Webhooks, Copy."
      >
        <Input
          ref={urlRef}
          id="slack-url"
          type="text"
          inputMode="url"
          value={url}
          onChange={(event) => {
            setUrl(event.target.value);
            setUrlProblem(null);
          }}
          placeholder={SLACK_URL_EXAMPLE}
          aria-invalid={urlProblem ? true : undefined}
          aria-describedby={fieldNote("slack-url")}
          className={`${PRIVATE_INPUT} font-mono`}
          {...NO_MEMORY}
        />
      </Field>

      <Tabs
        value={mode}
        onValueChange={(value) => {
          setMode(value as Mode);
          setProblem(null);
        }}
        className="space-y-4"
      >
        <ModeTabs label="What to send" modes={MODES} />
        <TabsPanel value="text">
          <Field
            id="slack-text"
            label="Message"
            error={mode === "text" ? problem : null}
            hint="Slack's own formatting works: *bold*, _italic_, `code`, <https://example.com|a link>."
            aside={<Count value={characterCount(text)} max={SLACK_TEXT_ADVISED_MAX} />}
          >
            <Textarea
              id="slack-text"
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                setProblem(null);
              }}
              rows={4}
              aria-describedby={fieldNote("slack-text")}
              className={PRIVATE_INPUT}
              {...NO_MEMORY}
              spellCheck
            />
          </Field>
        </TabsPanel>
        <TabsPanel value="json">
          <Field
            id="slack-json"
            label="JSON payload"
            error={mode === "json" ? problem : null}
            hint="The whole message as JSON, for Block Kit blocks or attachments."
          >
            <Textarea
              id="slack-json"
              value={json}
              onChange={(event) => {
                setJson(event.target.value);
                setProblem(null);
              }}
              rows={10}
              aria-describedby={fieldNote("slack-json")}
              className={`${PRIVATE_INPUT} font-mono`}
              {...NO_MEMORY}
            />
          </Field>
        </TabsPanel>
      </Tabs>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          disabled={busy || limit.wait > 0}
          aria-describedby={limit.wait > 0 ? "slack-send-wait" : undefined}
        >
          {busy ? "Sending" : "Send message"}
        </Button>
        <p className="text-sm text-muted-foreground">
          Sent from your browser as a form field, because a web page cannot send Slack the JSON
          request directly.{" "}
          <a href="#browser" className="font-bold text-primary hover:underline">
            Why
          </a>
        </p>
      </div>
      <SendWaitStatus waiting={limit.wait > 0} />

      <ResultArea
        waiting={busy}
        note={limit.wait > 0 && <SendWait id="slack-send-wait" wait={limit.wait} />}
      >
        {result && (
          <>
            <Verdict explanation={result.explanation} />
            {result.explanation.outcome === "ok" && (
              <ChatConnectStep
                tool={SLUG}
                provider="slack"
                url={result.url}
                docs={{
                  href: "/docs/notification-webhooks",
                  label: "How Slack notifications work",
                }}
              />
            )}
            {result.status !== null && (
              <CodeSample
                label="Slack's answer"
                aside={`HTTP ${result.status}`}
                code={result.body || "(no content)"}
                testId="tool-answer"
              />
            )}
            <CodeSample label="The same message with curl" code={result.curl} testId="tool-curl" />
          </>
        )}
      </ResultArea>
    </Card>
  );
}
