"use client";

import { useMemo, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsPanel } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { trackToolUsed } from "@/lib/analytics";
import { formatAnswerBody, type AnswerExplanation } from "@/lib/tools/answer";
import { toolPath } from "@/lib/tools/catalog";
import { useOwnDocument } from "@/lib/tools/own-document";
import {
  TEAMS_DEFAULT_HOLD_MS,
  TEAMS_URL_EXAMPLE,
  buildTeamsCardPayload,
  buildTeamsJsonPayload,
  explainTeamsAnswer,
  explainTeamsFailure,
  maskTeamsUrl,
  parseTeamsWebhookUrl,
  retryAfterMs,
  teamsCurl,
  wrapAdaptiveCard,
  type TeamsPayload,
} from "@/lib/tools/teams";
import { useSendLimit } from "@/lib/tools/use-send-limit";
import { SendWait, SendWaitStatus } from "./send-wait";
import { cn } from "@/lib/utils";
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

const SLUG = "microsoft-teams-webhook-tester";

type Mode = "card" | "json";

const MODES = [
  { value: "card", label: "Card" },
  { value: "json", label: "JSON" },
] as const;

const JSON_SAMPLE = `{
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

interface Result {
  explanation: AnswerExplanation;
  /** Null when the browser could not read an answer. */
  status: number | null;
  body: string;
  url: string;
  payload: TeamsPayload;
}

/** Things to know before sending, under a field: a URL that moved, an envelope that is missing. */
function Notes({ id, notes }: { id?: string; notes: readonly string[] }) {
  if (notes.length === 0) return null;
  return (
    <ul id={id} className={cn(PRIVATE_INPUT, "space-y-1.5 text-sm text-foreground")}>
      {notes.map((note) => (
        <li key={note} className="flex gap-2 leading-relaxed">
          <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          <span>{note}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Posts a message to a Microsoft Teams Workflows webhook from the browser.
 * The URL is a credential (its sig= lets anyone run the workflow): the only
 * request made goes to the workflow's own host, and nothing typed here is
 * sent to webhooks.cc or kept. What the answers mean is in lib/tools/teams.ts.
 */
export function MicrosoftTeamsWebhookTester() {
  useOwnDocument(toolPath(SLUG));
  const limit = useSendLimit(SLUG);

  const [url, setUrl] = useState("");
  const [mode, setMode] = useState<Mode>("card");
  const [title, setTitle] = useState("Test from webhooks.cc");
  const [text, setText] = useState("This is a test message.");
  const [json, setJson] = useState(JSON_SAMPLE);

  const [urlProblem, setUrlProblem] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [revealed, setRevealed] = useState(false);
  const urlRef = useRef<HTMLInputElement>(null);

  // Read as typed, so a URL that moved or lacks its signature is flagged before sending.
  const parsedUrl = useMemo(() => (url.trim() ? parseTeamsWebhookUrl(url) : null), [url]);
  const urlNotes = parsedUrl?.ok ? parsedUrl.warnings : [];

  const jsonBuilt = useMemo(
    () => (mode === "json" ? buildTeamsJsonPayload(json) : null),
    [mode, json]
  );
  const jsonNotes = jsonBuilt?.ok ? jsonBuilt.warnings : [];
  // The card's own warnings (its size), shown as it is written.
  const cardBuilt = useMemo(
    () => (mode === "card" ? buildTeamsCardPayload({ title, text }) : null),
    [mode, title, text]
  );
  const cardNotes = cardBuilt?.ok ? cardBuilt.warnings : [];
  const bareCard = useMemo(() => {
    if (!jsonBuilt?.ok || jsonBuilt.payload.type !== "AdaptiveCard") return null;
    return jsonBuilt.payload;
  }, [jsonBuilt]);

  async function send() {
    const webhook = parseTeamsWebhookUrl(url);
    setUrlProblem(webhook.ok ? null : webhook.problem);
    if (!webhook.ok) {
      urlRef.current?.focus();
      if (webhook.retired) trackToolUsed(SLUG, "send", "retired_url");
    }
    const built =
      mode === "card" ? buildTeamsCardPayload({ title, text }) : buildTeamsJsonPayload(json);
    setProblem(built.ok ? null : built.problem);
    if (!webhook.ok || !built.ok) return;
    if (!limit.take()) return;

    setBusy(true);
    setResult(null);
    setRevealed(false);
    try {
      // The JSON request Microsoft documents; both workflow hosts allow it
      // from any origin. No cookies, no referrer.
      const response = await fetch(webhook.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(built.payload),
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      });
      const body = await response.text();
      if (response.status === 429) {
        // Retry-After is not among the headers these hosts let a page read, so
        // usually the default hold applies.
        limit.hold(retryAfterMs(response.headers.get("retry-after")) ?? TEAMS_DEFAULT_HOLD_MS);
      }
      setResult({
        explanation: explainTeamsAnswer({ status: response.status, body }),
        status: response.status,
        body,
        url: webhook.url,
        payload: built.payload,
      });
      trackToolUsed(SLUG, "send", String(response.status));
    } catch {
      setResult({
        explanation: explainTeamsFailure(),
        status: null,
        body: "",
        url: webhook.url,
        payload: built.payload,
      });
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
      <div className="space-y-2">
        <Field
          id="teams-url"
          label="Workflow webhook URL"
          error={urlProblem}
          hint={
            urlNotes.length > 0
              ? null
              : 'In Teams: the channel\'s More options, Workflows, "Send webhook alerts to a channel", then copy the URL it shows.'
          }
        >
          <Input
            ref={urlRef}
            id="teams-url"
            type="text"
            inputMode="url"
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              setUrlProblem(null);
            }}
            placeholder={TEAMS_URL_EXAMPLE}
            aria-invalid={urlProblem ? true : undefined}
            aria-describedby={urlNotes.length > 0 ? "teams-url-notes" : fieldNote("teams-url")}
            className={`${PRIVATE_INPUT} font-mono`}
            {...NO_MEMORY}
          />
        </Field>
        {!urlProblem && <Notes id="teams-url-notes" notes={urlNotes} />}
      </div>

      <Tabs
        value={mode}
        onValueChange={(value) => {
          setMode(value as Mode);
          setProblem(null);
        }}
        className="space-y-4"
      >
        <ModeTabs label="What to send" modes={MODES} />
        <TabsPanel value="card" className="space-y-4">
          <Field id="teams-title" label="Title" aside="optional">
            <Input
              id="teams-title"
              type="text"
              value={title}
              onChange={(event) => {
                setTitle(event.target.value);
                setProblem(null);
              }}
              className={PRIVATE_INPUT}
              {...NO_MEMORY}
              spellCheck
            />
          </Field>
          <Field
            id="teams-text"
            label="Message"
            error={mode === "card" ? problem : null}
            hint="Sent as an Adaptive Card in the envelope the Workflows templates read. Cards take basic Markdown: **bold**, _italic_, [a link](https://example.com)."
          >
            <Textarea
              id="teams-text"
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                setProblem(null);
              }}
              rows={4}
              aria-describedby={fieldNote("teams-text")}
              className={PRIVATE_INPUT}
              {...NO_MEMORY}
              spellCheck
            />
          </Field>
          <Notes notes={cardNotes} />
        </TabsPanel>
        <TabsPanel value="json" className="space-y-3">
          <Field
            id="teams-json"
            label="JSON body"
            error={mode === "json" ? problem : null}
            hint="The whole body, sent as written: the message envelope with one or more Adaptive Cards in attachments."
          >
            <Textarea
              id="teams-json"
              value={json}
              onChange={(event) => {
                setJson(event.target.value);
                setProblem(null);
              }}
              rows={14}
              aria-describedby={fieldNote("teams-json")}
              className={`${PRIVATE_INPUT} font-mono`}
              {...NO_MEMORY}
            />
          </Field>
          <Notes notes={jsonNotes} />
          {bareCard && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setJson(JSON.stringify(wrapAdaptiveCard(bareCard), null, 2));
                setProblem(null);
              }}
            >
              Wrap in the envelope
            </Button>
          )}
        </TabsPanel>
      </Tabs>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          disabled={busy || waiting}
          aria-describedby={waiting ? "teams-send-wait" : undefined}
        >
          {busy ? "Sending" : "Send message"}
        </Button>
        {!waiting && (
          <p className="text-sm text-muted-foreground">
            Sent from your browser straight to the workflow.
          </p>
        )}
      </div>
      {waiting && <SendWait id="teams-send-wait" wait={limit.wait} />}
      <SendWaitStatus waiting={limit.wait > 0} />

      <ResultArea waiting={busy}>
        {result && (
          <>
            <Verdict explanation={result.explanation} />
            {result.explanation.outcome === "ok" && (
              <ResultNextStep
                tool={SLUG}
                title="See what your app sends before it reaches Teams"
                docs={{ href: "/docs/cli/tunnel", label: "Forward requests with whk tunnel" }}
              >
                Point your app or a service at a webhooks.cc endpoint instead of the workflow, and
                every request is kept with its headers and JSON body: check the card before Teams
                renders it, replay it, or forward it to your machine with whk tunnel while you
                build.
              </ResultNextStep>
            )}
            {result.status !== null && (
              <CodeSample
                label="The workflow's answer"
                aside={`HTTP ${result.status}`}
                code={formatAnswerBody(result.body) || "(no content)"}
                testId="tool-answer"
              />
            )}
            <div className="space-y-2">
              <CodeSample
                label="The same request with curl"
                code={teamsCurl(revealed ? result.url : maskTeamsUrl(result.url), result.payload)}
                testId="tool-curl"
              />
              <p className="text-sm text-muted-foreground">
                {revealed
                  ? "The command shows the URL's signature: anyone with it can run the workflow. "
                  : "The URL's signature is hidden, so this copy will not run as is. "}
                <button
                  type="button"
                  className="font-bold text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setRevealed((shown) => !shown)}
                >
                  {revealed ? "Hide it" : "Show the signature"}
                </button>
              </p>
            </div>
          </>
        )}
      </ResultArea>
    </Card>
  );
}
