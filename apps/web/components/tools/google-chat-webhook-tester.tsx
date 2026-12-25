"use client";

import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import { Tabs, TabsPanel } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { trackToolUsed } from "@/lib/analytics";
import type { AnswerExplanation } from "@/lib/tools/answer";
import { toolPath } from "@/lib/tools/catalog";
import {
  GOOGLE_CHAT_CARD_EXAMPLE,
  GOOGLE_CHAT_THREAD_CHOICES,
  GOOGLE_CHAT_URL_EXAMPLE,
  buildGoogleChatJsonPayload,
  buildGoogleChatPayload,
  displayGoogleChatBody,
  explainGoogleChatAnswer,
  explainGoogleChatFailure,
  googleChatCurl,
  googleChatHoldMs,
  googleChatPostUrl,
  googleChatThread,
  parseGoogleChatWebhookUrl,
  type GoogleChatPayload,
  type GoogleChatThread,
  type GoogleChatThreadChoice,
  type GoogleChatWebhook,
} from "@/lib/tools/google-chat";
import { useOwnDocument } from "@/lib/tools/own-document";
import { useSendLimit } from "@/lib/tools/use-send-limit";
import { SendWait, SendWaitStatus } from "./send-wait";
import {
  CodeSample,
  Field,
  ModeTabs,
  NO_MEMORY,
  PRIVATE_INPUT,
  ResultArea,
  ResultNextStep,
  Verdict,
  fieldNote,
} from "./tool-parts";

const SLUG = "google-chat-webhook-tester";

type Mode = "form" | "json";

const MODES = [
  { value: "form", label: "Message" },
  { value: "json", label: "JSON" },
] as const;

interface Result {
  explanation: AnswerExplanation;
  /** Null when no answer could be read. */
  status: number | null;
  body: string;
  /** What was sent, for the curl command (whose token is hidden until shown). */
  webhook: Pick<GoogleChatWebhook, "space" | "key" | "token">;
  payload: GoogleChatPayload;
  thread: GoogleChatThread | null;
}

/**
 * Posts a message to a Google Chat incoming webhook from the browser. The URL
 * is a credential: the only request made goes to chat.googleapis.com, and
 * nothing typed here is sent to webhooks.cc or kept. Google allows the JSON
 * request from a page (lib/tools/google-chat.ts), so it goes as documented.
 */
export function GoogleChatWebhookTester() {
  useOwnDocument(toolPath(SLUG));
  const limit = useSendLimit(SLUG);
  const threadLabelId = useId();

  const [url, setUrl] = useState("");
  const [mode, setMode] = useState<Mode>("form");
  const [text, setText] = useState("This is a test message.");
  const [json, setJson] = useState(GOOGLE_CHAT_CARD_EXAMPLE);
  const [withCard, setWithCard] = useState(false);
  const [cardTitle, setCardTitle] = useState("");
  const [cardSubtitle, setCardSubtitle] = useState("");
  const [cardImage, setCardImage] = useState("");
  const [cardBody, setCardBody] = useState("");
  const [buttonText, setButtonText] = useState("");
  const [buttonUrl, setButtonUrl] = useState("");
  const [threadChoice, setThreadChoice] = useState<GoogleChatThreadChoice>("new");
  const [threadKey, setThreadKey] = useState("");

  const [urlProblem, setUrlProblem] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [showToken, setShowToken] = useState(false);
  const urlRef = useRef<HTMLInputElement>(null);

  // Parameters the pasted URL carries that the tester sets or leaves out.
  const pasted = parseGoogleChatWebhookUrl(url);
  const ignoredNote =
    pasted.ok && pasted.ignored.length > 0
      ? `Left out of the request: ${pasted.ignored.join(", ")}. The thread choice below sets messageReplyOption.`
      : null;

  function readUrl() {
    const webhook = parseGoogleChatWebhookUrl(url);
    if (!webhook.ok) {
      setUrlProblem(webhook.problem);
      urlRef.current?.focus();
      return null;
    }
    setUrlProblem(null);
    return webhook;
  }

  async function send() {
    const webhook = readUrl();
    const thread = googleChatThread(threadChoice, threadKey);
    const built =
      mode === "json"
        ? buildGoogleChatJsonPayload(json, thread)
        : buildGoogleChatPayload({
            text,
            card: withCard
              ? {
                  title: cardTitle,
                  subtitle: cardSubtitle,
                  imageUrl: cardImage,
                  body: cardBody,
                  buttonText,
                  buttonUrl,
                }
              : null,
            thread,
          });
    setProblems(built.ok ? [] : built.problems);
    if (!webhook || !built.ok) return;
    if (!limit.take()) return;

    const sent = { webhook, payload: built.payload, thread };
    setBusy(true);
    setResult(null);
    setShowToken(false);
    try {
      // No cookies, no referrer: Google learns nothing but the request itself.
      const response = await fetch(googleChatPostUrl(webhook, thread), {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify(built.payload),
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      });
      const body = await response.text();
      const answer = { status: response.status, body };
      const hold = googleChatHoldMs(answer, response.headers.get("retry-after"));
      if (hold !== null) limit.hold(hold);
      setResult({
        ...sent,
        explanation: explainGoogleChatAnswer(answer, thread),
        status: response.status,
        body: displayGoogleChatBody(body),
      });
      trackToolUsed(SLUG, "send", String(response.status));
    } catch {
      setResult({ ...sent, explanation: explainGoogleChatFailure(), status: null, body: "" });
      trackToolUsed(SLUG, "send", "unreadable");
    } finally {
      setBusy(false);
    }
  }

  const waiting = limit.wait > 0;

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
        id="gchat-url"
        label="Webhook URL"
        error={urlProblem}
        hint={
          ignoredNote ??
          "From the space in Chat on the web: Apps & integrations, then the webhook's More menu, Copy link."
        }
      >
        <Input
          ref={urlRef}
          id="gchat-url"
          type="text"
          inputMode="url"
          value={url}
          onChange={(event) => {
            setUrl(event.target.value);
            setUrlProblem(null);
          }}
          placeholder={GOOGLE_CHAT_URL_EXAMPLE}
          aria-invalid={urlProblem ? true : undefined}
          aria-describedby={fieldNote("gchat-url")}
          className={`${PRIVATE_INPUT} font-mono`}
          {...NO_MEMORY}
        />
      </Field>

      <Tabs
        value={mode}
        onValueChange={(value) => {
          setMode(value as Mode);
          setProblems([]);
        }}
        className="space-y-4"
      >
        <ModeTabs label="What to send" modes={MODES} />
        <TabsPanel value="form" className="space-y-5">
          <Field
            id="gchat-text"
            label="Message"
            hint={
              <>
                Chat&apos;s own formatting: *bold*, _italic_, ~strikethrough~, `code`,
                &lt;https://example.com|a link&gt;, and &lt;users/all&gt; to mention everyone.
              </>
            }
          >
            <Textarea
              id="gchat-text"
              value={text}
              onChange={(event) => setText(event.target.value)}
              rows={4}
              aria-describedby={fieldNote("gchat-text")}
              className={PRIVATE_INPUT}
              {...NO_MEMORY}
              spellCheck
            />
          </Field>

          <div className="space-y-3">
            <label className="flex items-center gap-2.5 text-sm font-medium">
              <input
                type="checkbox"
                checked={withCard}
                onChange={(event) => setWithCard(event.target.checked)}
                className="size-4 shrink-0 accent-primary"
              />
              Add a card
            </label>
            {withCard && (
              <div className="grid gap-4 border-l-2 border-border pl-4 sm:grid-cols-2">
                <Field
                  id="gchat-card-title"
                  label="Card title"
                  hint="The header's first line. Needed for a subtitle or an image."
                >
                  <Input
                    id="gchat-card-title"
                    type="text"
                    value={cardTitle}
                    onChange={(event) => setCardTitle(event.target.value)}
                    aria-describedby={fieldNote("gchat-card-title")}
                    className={PRIVATE_INPUT}
                    {...NO_MEMORY}
                  />
                </Field>
                <Field id="gchat-card-subtitle" label="Subtitle" aside="optional">
                  <Input
                    id="gchat-card-subtitle"
                    type="text"
                    value={cardSubtitle}
                    onChange={(event) => setCardSubtitle(event.target.value)}
                    className={PRIVATE_INPUT}
                    {...NO_MEMORY}
                  />
                </Field>
                <Field
                  id="gchat-card-image"
                  label="Header image URL"
                  aside="optional"
                  className="sm:col-span-2"
                  hint="An https:// image, cropped to a circle beside the title."
                >
                  <Input
                    id="gchat-card-image"
                    type="text"
                    inputMode="url"
                    value={cardImage}
                    onChange={(event) => setCardImage(event.target.value)}
                    placeholder="https://example.com/icon.png"
                    aria-describedby={fieldNote("gchat-card-image")}
                    className={`${PRIVATE_INPUT} font-mono`}
                    {...NO_MEMORY}
                  />
                </Field>
                <Field
                  id="gchat-card-body"
                  label="Card text"
                  className="sm:col-span-2"
                  hint="Cards take a few HTML tags, not Chat's *bold*: <b>, <i>, <u>, <s>, <font color>, <a href> and <br>."
                >
                  <Textarea
                    id="gchat-card-body"
                    value={cardBody}
                    onChange={(event) => setCardBody(event.target.value)}
                    rows={3}
                    aria-describedby={fieldNote("gchat-card-body")}
                    className={PRIVATE_INPUT}
                    {...NO_MEMORY}
                    spellCheck
                  />
                </Field>
                <Field id="gchat-button-text" label="Button label" aside="optional">
                  <Input
                    id="gchat-button-text"
                    type="text"
                    value={buttonText}
                    onChange={(event) => setButtonText(event.target.value)}
                    className={PRIVATE_INPUT}
                    {...NO_MEMORY}
                  />
                </Field>
                <Field id="gchat-button-url" label="Button link" aside="optional">
                  <Input
                    id="gchat-button-url"
                    type="text"
                    inputMode="url"
                    value={buttonUrl}
                    onChange={(event) => setButtonUrl(event.target.value)}
                    placeholder="https://example.com"
                    className={`${PRIVATE_INPUT} font-mono`}
                    {...NO_MEMORY}
                  />
                </Field>
              </div>
            )}
          </div>
        </TabsPanel>
        <TabsPanel value="json">
          <Field
            id="gchat-json"
            label="JSON body"
            hint='The whole message as Google documents it, sent as written: "text", "cardsV2" with several cards or widgets, "fallbackText". A thread key below is added as "thread".'
          >
            <Textarea
              id="gchat-json"
              value={json}
              onChange={(event) => {
                setJson(event.target.value);
                setProblems([]);
              }}
              rows={14}
              aria-describedby={fieldNote("gchat-json")}
              className={`${PRIVATE_INPUT} font-mono`}
              {...NO_MEMORY}
            />
          </Field>
        </TabsPanel>
      </Tabs>

      <div className="space-y-3">
        <p id={threadLabelId} className="text-sm font-medium">
          Thread
        </p>
        <RadioGroup
          value={threadChoice}
          onValueChange={(next) => {
            setThreadChoice(next as GoogleChatThreadChoice);
            setProblems([]);
          }}
          aria-labelledby={threadLabelId}
          className="grid gap-2 sm:grid-cols-3"
        >
          {GOOGLE_CHAT_THREAD_CHOICES.map((choice) => (
            <Radio
              key={choice.value}
              value={choice.value}
              className="group flex cursor-pointer items-start gap-2.5 rounded-md border p-3 text-left text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none data-checked:border-primary data-checked:bg-selected data-checked:text-selected-foreground"
            >
              <span
                aria-hidden
                className="mt-0.5 size-4 shrink-0 rounded-full border border-input bg-background group-data-checked:border-[5px] group-data-checked:border-primary"
              />
              <span className="min-w-0">
                <span className="block font-medium">{choice.label}</span>
                <span className="mt-0.5 block text-muted-foreground group-data-checked:text-selected-foreground">
                  {choice.detail}
                </span>
              </span>
            </Radio>
          ))}
        </RadioGroup>
        {threadChoice !== "new" && (
          <Field
            id="gchat-thread-key"
            label="Thread key"
            hint="Any text you choose, such as deploy-412. The same key in a later message lands in the same thread. Threads work in named spaces, not in direct messages."
          >
            <Input
              id="gchat-thread-key"
              type="text"
              value={threadKey}
              onChange={(event) => {
                setThreadKey(event.target.value);
                setProblems([]);
              }}
              aria-describedby={fieldNote("gchat-thread-key")}
              className={`${PRIVATE_INPUT} font-mono`}
              {...NO_MEMORY}
            />
          </Field>
        )}
      </div>

      {problems.length > 0 && (
        <ul role="alert" className={`${PRIVATE_INPUT} space-y-1 text-sm text-destructive-ink`}>
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          disabled={busy || waiting}
          aria-describedby={waiting ? "gchat-send-wait" : undefined}
        >
          {busy ? "Sending" : "Send message"}
        </Button>
        <p className="text-sm text-muted-foreground">
          Posts to the space for real: everyone in it sees the message.
        </p>
      </div>
      <SendWaitStatus waiting={limit.wait > 0} />

      <ResultArea
        waiting={busy}
        note={waiting && <SendWait id="gchat-send-wait" wait={limit.wait} />}
      >
        {result && (
          <>
            <Verdict explanation={result.explanation} />
            {result.explanation.outcome === "ok" && (
              <ResultNextStep
                tool={SLUG}
                title="See what your app sends before it reaches Google Chat"
                docs={{
                  href: "/docs/guides/test-webhooks-locally",
                  label: "How to test webhooks locally",
                }}
              >
                While you build, point your app at a free webhooks.cc endpoint instead of this URL.
                Each message it would post is kept with its headers and JSON body to inspect and
                replay, and whk tunnel forwards the requests to a server on your machine.
              </ResultNextStep>
            )}
            {result.status !== null && (
              <CodeSample
                label="Google's answer"
                aside={`HTTP ${result.status}`}
                code={result.body || "(no content)"}
                testId="tool-answer"
              />
            )}
            <CodeSample
              label="The same request with curl"
              aside={
                <button
                  type="button"
                  onClick={() => setShowToken((shown) => !shown)}
                  aria-pressed={showToken}
                  className="cursor-pointer font-sans font-medium text-primary hover:underline"
                >
                  {showToken ? "Hide token" : "Show token"}
                </button>
              }
              code={googleChatCurl(result.webhook, result.payload, result.thread, showToken)}
              testId="tool-curl"
            />
          </>
        )}
      </ResultArea>
    </Card>
  );
}
