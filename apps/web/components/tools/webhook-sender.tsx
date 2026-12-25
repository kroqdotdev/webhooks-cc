"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsPanel } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { trackToolUsed } from "@/lib/analytics";
import type { AnswerExplanation } from "@/lib/tools/answer";
import { explainNoAnswer, explainSenderAnswer } from "@/lib/tools/sender-answer";
import {
  SENDER_MAX_BODY_BYTES,
  SENDER_METHODS,
  formatBytes,
  hasHeader,
  parseHeaderLines,
  parseSenderRequest,
  senderCurl,
  withHeaders,
  type SenderMethod,
  type SenderRequest,
} from "@/lib/tools/sender";
import {
  HMAC_ALGORITHMS,
  SIGNATURE_ENCODINGS,
  SIGNATURE_PRESETS,
  computeHmac,
  getSignaturePreset,
  signProviderPayload,
  type HmacAlgorithm,
  type SignatureEncoding,
} from "@/lib/tools/signature";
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
  Count,
  Field,
  ModeTabs,
  NO_MEMORY,
  PRIVATE_INPUT,
  ResultArea,
  ResultNextStep,
  Verdict,
  fieldNote,
} from "./tool-parts";

const SLUG = "webhook-sender";

type Tab = "body" | "headers" | "signature";

type BodyType = "json" | "form" | "text" | "xml";

const BODY_TYPES: readonly { value: BodyType; label: string; contentType: string }[] = [
  { value: "json", label: "JSON", contentType: "application/json" },
  { value: "form", label: "Form", contentType: "application/x-www-form-urlencoded" },
  { value: "text", label: "Text", contentType: "text/plain; charset=utf-8" },
  { value: "xml", label: "XML", contentType: "application/xml" },
];

const NO_SIGNATURE = "none";
const CUSTOM_HMAC = "hmac";

const JSON_SAMPLE = `{
  "id": "evt_test_1001",
  "type": "order.paid",
  "data": {
    "order_id": "ord_4821",
    "amount": 4200,
    "currency": "usd"
  }
}`;

interface Sent {
  outcome: SendOutcome;
  curl: string;
}

function jsonProblem(text: string): string | null {
  if (!text.trim()) return null;
  try {
    JSON.parse(text);
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return `Not valid JSON${message ? `: ${message}` : ""}. Fix it, or set the body type to Text to send it as it is.`;
  }
}

/**
 * Sends one webhook to any URL through /api/tools/send and shows the answer.
 * The signature is made here in the browser with the SDK's signing
 * (lib/tools/signature.ts); only the signature header goes to the server,
 * never the secret.
 */
export function WebhookSender() {
  const [method, setMethod] = useState<SenderMethod>("POST");
  const [url, setUrl] = useState("");
  const [tab, setTab] = useState<Tab>("body");
  const [bodyType, setBodyType] = useState<BodyType>("json");
  const [body, setBody] = useState(JSON_SAMPLE);
  const [headerText, setHeaderText] = useState("");

  const [scheme, setScheme] = useState<string>(NO_SIGNATURE);
  const [secret, setSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [hmacHeader, setHmacHeader] = useState("X-Signature");
  const [hmacPrefix, setHmacPrefix] = useState("sha256=");
  const [algorithm, setAlgorithm] = useState<HmacAlgorithm>("SHA-256");
  const [encoding, setEncoding] = useState<SignatureEncoding>("hex");

  const [problems, setProblems] = useState<Partial<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  /** Past the checks and on its way; `busy` starts before them. */
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<Sent | null>(null);
  const [paused, notePaused] = useSenderPaused();
  const urlRef = useRef<HTMLInputElement>(null);

  const preset =
    scheme === NO_SIGNATURE || scheme === CUSTOM_HMAC ? null : getSignaturePreset(scheme);
  const bodyBytes = new TextEncoder().encode(body).length;
  const hasBody = method !== "GET";
  const liveJsonProblem = hasBody && bodyType === "json" ? jsonProblem(body) : null;
  const headerCount = parseHeaderLines(headerText);

  function changed(field?: string) {
    if (field) setProblems((current) => ({ ...current, [field]: undefined }));
  }

  /** The request as it will be sent: headers, then the content type, then the signature. */
  async function build(): Promise<
    { ok: true; request: SenderRequest } | { ok: false; field: string; problem: string; tab?: Tab }
  > {
    const parsedHeaders = parseHeaderLines(headerText);
    if (!parsedHeaders.ok) {
      return { ok: false, field: "headers", problem: parsedHeaders.problem, tab: "headers" };
    }
    const sendBody = hasBody && body.length > 0 ? body : null;
    if (sendBody !== null && bodyType === "json") {
      const problem = jsonProblem(sendBody);
      if (problem) return { ok: false, field: "body", problem, tab: "body" };
    }
    let headers = parsedHeaders.headers;
    if (sendBody !== null && !hasHeader(headers, "content-type")) {
      const type = BODY_TYPES.find((item) => item.value === bodyType)!;
      headers = [["Content-Type", type.contentType], ...headers];
    }

    if (scheme === CUSTOM_HMAC) {
      const name = hmacHeader.trim();
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) {
        return {
          ok: false,
          field: "hmacHeader",
          problem: "Name the header the signature goes in, like X-Signature.",
          tab: "signature",
        };
      }
      const signed = await computeHmac({
        secret,
        secretEncoding: "utf8",
        payload: sendBody ?? "",
        algorithm,
        encoding,
      });
      if (!signed.ok)
        return { ok: false, field: "secret", problem: signed.problem, tab: "signature" };
      headers = withHeaders(headers, [[name, `${hmacPrefix.trim()}${signed.signature}`]]);
    } else if (preset) {
      const signed = await signProviderPayload({
        preset,
        secret,
        payload: sendBody ?? "",
        url: url.trim(),
      });
      if (!signed.ok)
        return { ok: false, field: "secret", problem: signed.problem, tab: "signature" };
      headers = withHeaders(headers, signed.headers);
    }

    const request = { tool: SLUG, method, url: url.trim(), headers, body: sendBody } as const;
    const checked = parseSenderRequest(request);
    if (!checked.ok) {
      const field = checked.field ?? "url";
      return {
        ok: false,
        field,
        problem: checked.problem,
        tab: field === "headers" ? "headers" : field === "body" ? "body" : undefined,
      };
    }
    return { ok: true, request: { ...request, headers } };
  }

  async function send() {
    setBusy(true);
    setSent(null);
    try {
      const built = await build();
      if (!built.ok) {
        setProblems({ [built.field]: built.problem });
        if (built.tab) setTab(built.tab);
        if (built.field === "url") urlRef.current?.focus();
        return;
      }
      setProblems({});
      setSending(true);
      const curl = senderCurl(built.request);
      const outcome = await sendThroughServer(built.request);
      if (outcome.kind === "refused" && outcome.refusal.field) {
        setProblems({ [outcome.refusal.field]: outcome.refusal.error });
      }
      if (outcome.kind === "refused" && outcome.refusal.code === "paused") notePaused();
      setSent({ outcome, curl });
      trackToolUsed(SLUG, "send", outcomeLabel(outcome));
    } finally {
      setSending(false);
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
      <div className="grid gap-4 sm:grid-cols-[8.5rem_1fr]">
        <Field id="sender-method" label="Method">
          <Select
            value={method}
            onValueChange={(value: SenderMethod) => {
              setMethod(value);
              changed("method");
            }}
          >
            <SelectTrigger id="sender-method" className="font-mono">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SENDER_METHODS.map((item) => (
                <SelectItem key={item} value={item} className="font-mono">
                  {item}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field
          id="sender-url"
          label="URL"
          error={problems.url ?? problems.method}
          hint="Your handler's public https URL, or a webhooks.cc capture URL to see exactly what arrives."
        >
          <Input
            ref={urlRef}
            id="sender-url"
            type="text"
            inputMode="url"
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              changed("url");
            }}
            placeholder="https://example.com/webhooks"
            aria-invalid={problems.url ? true : undefined}
            aria-describedby={fieldNote("sender-url")}
            className={`${PRIVATE_INPUT} font-mono`}
            {...NO_MEMORY}
          />
        </Field>
      </div>

      <Tabs value={tab} onValueChange={(value) => setTab(value as Tab)} className="space-y-4">
        <ModeTabs
          label="Request parts"
          modes={[
            { value: "body", label: "Body" },
            {
              value: "headers",
              label:
                headerCount.ok && headerCount.headers.length > 0
                  ? `Headers (${headerCount.headers.length})`
                  : "Headers",
            },
            {
              value: "signature",
              label:
                scheme === NO_SIGNATURE ? "Signature" : `Signature: ${preset?.label ?? "HMAC"}`,
            },
          ]}
        />

        <TabsPanel value="body" className="space-y-4">
          {hasBody ? (
            <>
              <div className="flex flex-wrap items-end gap-3">
                <Field id="sender-body-type" label="Body type" className="w-40">
                  <Select
                    value={bodyType}
                    onValueChange={(value: BodyType) => {
                      setBodyType(value);
                      changed("body");
                    }}
                  >
                    <SelectTrigger id="sender-body-type">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {BODY_TYPES.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                {bodyType === "json" && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={liveJsonProblem !== null || !body.trim()}
                    onClick={() => {
                      setBody(JSON.stringify(JSON.parse(body), null, 2));
                      changed("body");
                    }}
                  >
                    Format JSON
                  </Button>
                )}
              </div>
              <Field
                id="sender-body"
                label="Body"
                error={problems.body ?? liveJsonProblem}
                hint={
                  bodyType === "form"
                    ? "As it goes on the wire: name=value pairs joined with &, like event=paid&amount=42."
                    : `Sent exactly as written, up to ${formatBytes(SENDER_MAX_BODY_BYTES)}. The Content-Type header follows the body type unless you set one.`
                }
                aside={<Count value={bodyBytes} max={SENDER_MAX_BODY_BYTES} />}
              >
                <Textarea
                  id="sender-body"
                  value={body}
                  onChange={(event) => {
                    setBody(event.target.value);
                    changed("body");
                  }}
                  rows={10}
                  aria-invalid={problems.body || liveJsonProblem ? true : undefined}
                  aria-describedby={fieldNote("sender-body")}
                  className={`${PRIVATE_INPUT} font-mono`}
                  {...NO_MEMORY}
                />
              </Field>
            </>
          ) : (
            <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
              A GET request sends no body. Put what you want to send in the URL&apos;s query string,
              or choose POST.
            </p>
          )}
        </TabsPanel>

        <TabsPanel value="headers">
          <Field
            id="sender-headers"
            label="Headers"
            error={problems.headers}
            hint="One per line as Name: value, up to 30. Host, Content-Length, connection headers and X-Forwarded-* are set by the sending connection and left out."
          >
            <Textarea
              id="sender-headers"
              value={headerText}
              onChange={(event) => {
                setHeaderText(event.target.value);
                changed("headers");
              }}
              rows={6}
              placeholder={"Authorization: Bearer test_token\nX-Event-Type: order.paid"}
              aria-invalid={problems.headers ? true : undefined}
              aria-describedby={fieldNote("sender-headers")}
              className={`${PRIVATE_INPUT} font-mono`}
              {...NO_MEMORY}
            />
          </Field>
        </TabsPanel>

        <TabsPanel value="signature" className="space-y-4">
          <Field
            id="sender-scheme"
            label="Sign the request"
            hint={
              preset
                ? `Signed the way ${preset.label} signs, with ${preset.algorithm}, in the ${preset.header} header.`
                : scheme === CUSTOM_HMAC
                  ? "An HMAC of the body in the header you name."
                  : "Add a signature header the way a provider would, to test your verification code."
            }
          >
            <Select
              value={scheme}
              onValueChange={(value: string) => {
                setScheme(value);
                changed("secret");
              }}
            >
              <SelectTrigger id="sender-scheme" aria-describedby={fieldNote("sender-scheme")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_SIGNATURE}>No signature</SelectItem>
                <SelectItem value={CUSTOM_HMAC}>HMAC in a header I name</SelectItem>
                <SelectSeparator />
                <SelectGroup>
                  <SelectLabel>Like a provider</SelectLabel>
                  {SIGNATURE_PRESETS.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>

          {scheme !== NO_SIGNATURE && (
            <>
              <Field
                id="sender-secret"
                label="Signing secret"
                error={problems.secret}
                hint="Used here in your browser to compute the signature. Only the signature header is sent; the secret never leaves this page."
                aside={
                  <button
                    type="button"
                    onClick={() => setShowSecret((shown) => !shown)}
                    aria-pressed={showSecret}
                    className="cursor-pointer font-medium text-primary hover:underline"
                  >
                    {showSecret ? "Hide" : "Show"}
                  </button>
                }
              >
                {/* Not type="password": a browser would offer to save it. Masked instead. */}
                <Input
                  id="sender-secret"
                  type="text"
                  value={secret}
                  onChange={(event) => {
                    setSecret(event.target.value);
                    changed("secret");
                  }}
                  placeholder={preset?.signingSecretPlaceholder ?? "your webhook secret"}
                  aria-invalid={problems.secret ? true : undefined}
                  aria-describedby={fieldNote("sender-secret")}
                  className={cn(
                    PRIVATE_INPUT,
                    "font-mono",
                    !showSecret && secret && "[-webkit-text-security:disc]"
                  )}
                  {...NO_MEMORY}
                />
              </Field>

              {scheme === CUSTOM_HMAC && (
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field id="sender-hmac-header" label="Header" error={problems.hmacHeader}>
                    <Input
                      id="sender-hmac-header"
                      type="text"
                      value={hmacHeader}
                      onChange={(event) => {
                        setHmacHeader(event.target.value);
                        changed("hmacHeader");
                      }}
                      aria-describedby={fieldNote("sender-hmac-header")}
                      className={`${PRIVATE_INPUT} font-mono`}
                      {...NO_MEMORY}
                    />
                  </Field>
                  <Field id="sender-hmac-prefix" label="Prefix" aside="optional">
                    <Input
                      id="sender-hmac-prefix"
                      type="text"
                      value={hmacPrefix}
                      onChange={(event) => setHmacPrefix(event.target.value)}
                      className={`${PRIVATE_INPUT} font-mono`}
                      {...NO_MEMORY}
                    />
                  </Field>
                  <Field id="sender-hmac-algorithm" label="Algorithm">
                    <Select
                      value={algorithm}
                      onValueChange={(value: HmacAlgorithm) => setAlgorithm(value)}
                    >
                      <SelectTrigger id="sender-hmac-algorithm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {HMAC_ALGORITHMS.map((item) => (
                          <SelectItem key={item} value={item}>
                            HMAC-{item.replace("-", "")}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field id="sender-hmac-encoding" label="Encoding">
                    <Select
                      value={encoding}
                      onValueChange={(value: SignatureEncoding) => setEncoding(value)}
                    >
                      <SelectTrigger id="sender-hmac-encoding">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {SIGNATURE_ENCODINGS.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                </div>
              )}
            </>
          )}
        </TabsPanel>
      </Tabs>

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={busy || paused}>
          {busy ? "Sending" : "Send webhook"}
        </Button>
        {paused ? (
          <PausedNotice />
        ) : (
          <p className="text-sm text-muted-foreground">
            Sent once from webhooks.cc&apos;s server, because a browser cannot call most URLs.{" "}
            <a href="#how" className="font-bold text-primary hover:underline">
              How
            </a>
          </p>
        )}
      </div>

      <ResultArea waiting={sending}>{sent && <Outcome sent={sent} />}</ResultArea>
    </Card>
  );
}

function Outcome({ sent }: { sent: Sent }) {
  const { outcome, curl } = sent;
  if (outcome.kind === "answer") {
    const explanation: AnswerExplanation = explainSenderAnswer(outcome.answer);
    return (
      <SenderResult
        answer={outcome.answer}
        explanation={explanation}
        curl={curl}
        bodyLabel="The answer"
        next={
          <ResultNextStep
            tool={SLUG}
            title="See every webhook your app receives"
            docs={{ href: "/docs/requests", label: "How captured requests look" }}
          >
            Send to a webhooks.cc endpoint instead and each request is kept with its headers and
            body, so you can compare what you sent with what arrived, replay it, and forward it to
            localhost while you build the handler.
          </ResultNextStep>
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
  return explanation ? <Verdict explanation={explanation} /> : null;
}
