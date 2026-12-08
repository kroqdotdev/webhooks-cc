"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsPanel } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { trackToolUsed } from "@/lib/analytics";
import { explainNoAnswer, explainZapierAnswer } from "@/lib/tools/sender-answer";
import {
  ZAPIER_METHODS,
  ZAPIER_URL_EXAMPLE,
  parseSenderRequest,
  parseZapierHookUrl,
  senderCurl,
  type SenderMethod,
  type SenderRequest,
} from "@/lib/tools/sender";
import { buildZapierPayload, type ZapierPayloadMode } from "@/lib/tools/zapier";
import { cn } from "@/lib/utils";
import {
  PausedNotice,
  SenderNoAnswerResult,
  SenderResult,
  outcomeLabel,
  refusalExplanation,
  sendThroughServer,
  useSenderPaused,
  type SendOutcome,
} from "./sender-parts";
import {
  Field,
  ModeTabs,
  NO_MEMORY,
  PRIVATE_INPUT,
  ResultNextStep,
  Verdict,
  fieldNote,
} from "./tool-parts";

const SLUG = "zapier-webhook-tester";

const MODES = [
  { value: "json", label: "JSON" },
  { value: "fields", label: "Form fields" },
] as const;

const JSON_SAMPLE = `{
  "name": "Ada Lovelace",
  "email": "ada@example.com",
  "plan": "pro",
  "address": {
    "city": "London",
    "country": "GB"
  }
}`;

const FIELDS_SAMPLE = `name=Ada Lovelace
email=ada@example.com
plan=pro`;

interface Sent {
  outcome: SendOutcome;
  curl: string;
}

/**
 * Sends a test payload to a Zapier catch hook through /api/tools/send (a
 * browser cannot read Zapier's answer: catch hooks send no CORS headers) and
 * explains what Zapier answered. The route sends this tool's requests only
 * to Zapier's catch hook URLs.
 */
export function ZapierWebhookTester() {
  const [url, setUrl] = useState("");
  const [method, setMethod] = useState<SenderMethod>("POST");
  const [mode, setMode] = useState<ZapierPayloadMode>("json");
  const [json, setJson] = useState(JSON_SAMPLE);
  const [fields, setFields] = useState(FIELDS_SAMPLE);

  const [urlProblem, setUrlProblem] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<Sent | null>(null);
  const [paused, notePaused] = useSenderPaused();
  const urlRef = useRef<HTMLInputElement>(null);

  const hook = url.trim() ? parseZapierHookUrl(url) : null;

  async function send() {
    const parsedHook = parseZapierHookUrl(url);
    setUrlProblem(parsedHook.ok ? null : parsedHook.problem);
    if (!parsedHook.ok) {
      urlRef.current?.focus();
      return;
    }
    const payload = buildZapierPayload({
      url: parsedHook.url,
      method,
      mode,
      json,
      fields,
    });
    setProblem(payload.ok ? null : payload.problem);
    if (!payload.ok) return;

    const request: SenderRequest = {
      tool: SLUG,
      method,
      url: payload.url,
      headers: payload.headers,
      body: payload.body,
    };
    const checked = parseSenderRequest(request);
    if (!checked.ok) {
      if (checked.field === "url") setUrlProblem(checked.problem);
      else setProblem(checked.problem);
      return;
    }

    setBusy(true);
    setSent(null);
    try {
      const curl = senderCurl(request);
      const outcome = await sendThroughServer(request);
      if (outcome.kind === "refused" && outcome.refusal.field === "url") {
        setUrlProblem(outcome.refusal.error);
      }
      if (outcome.kind === "refused" && outcome.refusal.code === "paused") notePaused();
      setSent({ outcome, curl });
      trackToolUsed(SLUG, "send", outcomeLabel(outcome));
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
      <div className="grid gap-4 sm:grid-cols-[1fr_8.5rem]">
        <Field
          id="zapier-url"
          label="Catch hook URL"
          error={urlProblem}
          hint={
            hook?.ok
              ? `A catch hook of Zapier user ${hook.userId}${hook.hookIds.length > 1 ? `, triggering ${hook.hookIds.length} hooks at once` : ""}${hook.silent ? ", in silent mode" : ""}.`
              : "From your Zap's trigger: Webhooks by Zapier, Catch Hook or Catch Raw Hook, Copy."
          }
        >
          <Input
            ref={urlRef}
            id="zapier-url"
            type="text"
            inputMode="url"
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              setUrlProblem(null);
            }}
            placeholder={ZAPIER_URL_EXAMPLE}
            aria-invalid={urlProblem ? true : undefined}
            aria-describedby={fieldNote("zapier-url")}
            className={`${PRIVATE_INPUT} font-mono`}
            {...NO_MEMORY}
          />
        </Field>
        <Field id="zapier-method" label="Method">
          <Select
            value={method}
            onValueChange={(value: SenderMethod) => {
              setMethod(value);
              setProblem(null);
              if (value === "GET") setMode("fields");
            }}
          >
            <SelectTrigger id="zapier-method" className="font-mono">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ZAPIER_METHODS.map((item) => (
                <SelectItem key={item} value={item} className="font-mono">
                  {item}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </div>

      <Tabs
        value={mode}
        onValueChange={(value) => {
          setMode(value as ZapierPayloadMode);
          setProblem(null);
        }}
        className="space-y-4"
      >
        <ModeTabs label="What to send" modes={MODES} />
        <TabsPanel value="json">
          <Field
            id="zapier-json"
            label="JSON payload"
            error={mode === "json" ? problem : null}
            hint="Zapier flattens nested keys with a double underscore: address.city arrives as address__city. A top-level array runs the Zap once per object."
          >
            <Textarea
              id="zapier-json"
              value={json}
              onChange={(event) => {
                setJson(event.target.value);
                setProblem(null);
              }}
              rows={10}
              aria-describedby={fieldNote("zapier-json")}
              className={`${PRIVATE_INPUT} font-mono`}
              {...NO_MEMORY}
            />
          </Field>
        </TabsPanel>
        <TabsPanel value="fields">
          <Field
            id="zapier-fields"
            label="Fields"
            error={mode === "fields" ? problem : null}
            hint={
              method === "GET"
                ? "One name=value per line, sent in the URL's query string."
                : "One name=value per line, sent form-encoded, as an HTML form posts them."
            }
          >
            <Textarea
              id="zapier-fields"
              value={fields}
              onChange={(event) => {
                setFields(event.target.value);
                setProblem(null);
              }}
              rows={6}
              aria-describedby={fieldNote("zapier-fields")}
              className={`${PRIVATE_INPUT} font-mono`}
              {...NO_MEMORY}
            />
          </Field>
        </TabsPanel>
      </Tabs>

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={busy || paused}>
          {busy ? "Sending" : "Send to Zapier"}
        </Button>
        {paused ? (
          <PausedNotice />
        ) : (
          <p className="text-sm text-muted-foreground">
            Sent once from webhooks.cc&apos;s server, because Zapier&apos;s answer cannot be read
            from a web page.{" "}
            <a href="#how" className="font-bold text-primary hover:underline">
              How
            </a>
          </p>
        )}
      </div>

      {sent && <Outcome sent={sent} />}
    </Card>
  );
}

function Outcome({ sent }: { sent: Sent }) {
  const { outcome, curl } = sent;
  if (outcome.kind === "answer") {
    return (
      <SenderResult
        answer={outcome.answer}
        explanation={explainZapierAnswer(outcome.answer)}
        curl={curl}
        bodyLabel="Zapier's answer"
        next={
          outcome.answer.status >= 200 && outcome.answer.status < 300 ? (
            <ResultNextStep
              tool={SLUG}
              title="See what your app sends before Zapier does"
              docs={{ href: "/docs/forwarding", label: "How forwarding works" }}
            >
              Point your app at a webhooks.cc endpoint and every request it sends is kept with its
              headers and body. Forward each one on to this catch hook, and you can check what
              arrived whenever a field in the Zap comes out empty.
            </ResultNextStep>
          ) : undefined
        }
      />
    );
  }
  if (outcome.kind === "no-answer") {
    return (
      <SenderNoAnswerResult
        explanation={explainNoAnswer(outcome.result)}
        dropped={outcome.result.dropped}
        curl={curl}
      />
    );
  }
  const explanation = refusalExplanation(outcome);
  return explanation ? (
    <div className={cn(PRIVATE_INPUT, "border-t border-border pt-5")}>
      <Verdict explanation={explanation} />
    </div>
  ) : null;
}
