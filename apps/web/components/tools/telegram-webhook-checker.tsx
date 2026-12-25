"use client";

import { useRef, useState, type ReactNode } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsPanel } from "@/components/ui/tabs";
import { trackToolUsed } from "@/lib/analytics";
import type { AnswerExplanation } from "@/lib/tools/answer";
import { toolPath } from "@/lib/tools/catalog";
import { useOwnDocument } from "@/lib/tools/own-document";
import { describeWait } from "@/lib/tools/send-limit";
import { SendWaitStatus } from "./send-wait";
import {
  TELEGRAM_MAX_CONNECTIONS_DEFAULT,
  TELEGRAM_TOKEN_EXAMPLE,
  buildDeleteWebhook,
  buildSetWebhook,
  describeUnixTime,
  displayTelegramBody,
  explainChange,
  explainCheck,
  explainCheckFailure,
  explainLastError,
  explainChangeUnread,
  explainTelegramFailure,
  generateSecretToken,
  hideToken,
  parseTelegramToken,
  readBot,
  readTelegramAnswer,
  readWebhookInfo,
  telegramCurl,
  telegramCurlVariables,
  telegramMethodUrl,
  telegramRetryAfterMs,
  type TelegramBot,
  type TelegramMethod,
  type TelegramParams,
  type WebhookInfo,
} from "@/lib/tools/telegram";
import { useSendLimit } from "@/lib/tools/use-send-limit";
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

const SLUG = "telegram-webhook-checker";

type Mode = "check" | "set" | "delete";
type Action = Mode;

const MODES = [
  { value: "check", label: "Check" },
  { value: "set", label: "Set webhook" },
  { value: "delete", label: "Delete webhook" },
] as const;

interface RawAnswer {
  method: TelegramMethod;
  status: number;
  body: string;
}

interface Result {
  action: Action;
  explanation: AnswerExplanation;
  /** The token the requests used, to hide wherever it shows up. */
  token: string;
  /** Telegram's answers, the main one first. */
  answers: RawAnswer[];
  /** The request to repeat from a terminal. */
  curl: { method: TelegramMethod; params: TelegramParams };
  bot: TelegramBot | null;
  info: WebhookInfo | null;
  /** When the answer came, for "3 minutes ago". */
  at: number;
}

interface Pending {
  action: "set" | "delete";
  token: string;
  params: TelegramParams;
  url: string;
}

/**
 * Telegram's answer, null when the request failed before one arrived, or
 * `unread` when the status came but the body could not be read (the
 * request may then have done what it asked).
 */
type Answer = { status: number; body: string; unread?: boolean } | null;

/** One GET to the Bot API: no cookies, no referrer, no custom headers (so no preflight). */
async function callTelegram(
  token: string,
  method: TelegramMethod,
  params: TelegramParams = []
): Promise<Answer> {
  try {
    const response = await fetch(telegramMethodUrl(token, method, params), {
      method: "GET",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
    });
    try {
      return { status: response.status, body: await response.text() };
    } catch {
      return { status: response.status, body: "", unread: true };
    }
  } catch {
    return null;
  }
}

/**
 * Reads a Telegram bot's webhook (getMe, getWebhookInfo) and sets or deletes
 * it, from the browser. The bot token is a credential: the only requests made
 * go to api.telegram.org, and nothing typed here is sent to webhooks.cc or kept.
 */
export function TelegramWebhookChecker() {
  useOwnDocument(toolPath(SLUG));
  const limit = useSendLimit(SLUG);

  const [token, setToken] = useState("");
  const [mode, setMode] = useState<Mode>("check");
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [maxConnections, setMaxConnections] = useState("");
  const [allowedUpdates, setAllowedUpdates] = useState("");
  const [dropOnSet, setDropOnSet] = useState(false);
  const [dropOnDelete, setDropOnDelete] = useState(false);

  const [tokenProblem, setTokenProblem] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState<Action | null>(null);
  /** The change waiting for confirmation; kept while the dialog closes, so its words stay. */
  const [pending, setPending] = useState<Pending | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [reveal, setReveal] = useState(false);
  /** The bot and webhook the last check found, for the confirmation's words. */
  const [known, setKnown] = useState<{ token: string; bot: TelegramBot; info: WebhookInfo } | null>(
    null
  );
  const tokenRef = useRef<HTMLInputElement>(null);

  function readToken() {
    const parsed = parseTelegramToken(token);
    if (!parsed.ok) {
      setTokenProblem(parsed.problem);
      tokenRef.current?.focus();
      return null;
    }
    setTokenProblem(null);
    return parsed.token;
  }

  function holdOn429(answer: Answer) {
    if (answer?.status !== 429) return;
    const ms = telegramRetryAfterMs(answer.body);
    if (ms !== null) limit.hold(ms);
  }

  async function check() {
    // A check posts nothing, so the page's own limit leaves it alone, but
    // Telegram's 429 covers every call: wait as long as it asked.
    // Read again: another tab may have recorded Telegram's hold meanwhile.
    if (limit.heldNow() > 0) return;
    const bot = readToken();
    setProblems([]);
    if (!bot) return;
    setBusy("check");
    setResult(null);
    const curl = { method: "getWebhookInfo" as const, params: [] };
    const base = { action: "check" as const, token: bot, curl, at: Date.now() };
    try {
      const me = await callTelegram(bot, "getMe");
      if (!me) {
        setResult({
          ...base,
          explanation: explainTelegramFailure(),
          answers: [],
          bot: null,
          info: null,
        });
        trackToolUsed(SLUG, "check", "unreadable");
        return;
      }
      const meAnswer = { method: "getMe" as const, ...me };
      const meEnvelope = readTelegramAnswer(me.body);
      if (!meEnvelope?.ok) {
        holdOn429(me);
        setResult({
          ...base,
          explanation: explainCheckFailure(me),
          answers: [meAnswer],
          curl: { method: "getMe", params: [] },
          bot: null,
          info: null,
        });
        trackToolUsed(SLUG, "check", String(me.status));
        return;
      }
      const botInfo = readBot(meEnvelope.result);

      const hook = await callTelegram(bot, "getWebhookInfo");
      if (!hook) {
        setResult({
          ...base,
          explanation: explainTelegramFailure(),
          answers: [meAnswer],
          bot: botInfo,
          info: null,
        });
        trackToolUsed(SLUG, "check", "unreadable");
        return;
      }
      const hookAnswer = { method: "getWebhookInfo" as const, ...hook };
      const hookEnvelope = readTelegramAnswer(hook.body);
      const info = hookEnvelope?.ok ? readWebhookInfo(hookEnvelope.result) : null;
      if (!info || !botInfo) {
        holdOn429(hook);
        setResult({
          ...base,
          explanation: explainCheckFailure(hook),
          answers: [hookAnswer, meAnswer],
          bot: botInfo,
          info: null,
        });
        trackToolUsed(SLUG, "check", String(hook.status));
        return;
      }

      const at = Date.now();
      setResult({
        ...base,
        at,
        explanation: explainCheck(botInfo, info, at),
        answers: [hookAnswer, meAnswer],
        bot: botInfo,
        info,
      });
      setKnown({ token: bot, bot: botInfo, info });
      // Start the Set form from what the bot has now; the secret is never returned.
      if (info.url && !url) {
        setUrl(info.url);
        if (info.maxConnections !== null) setMaxConnections(String(info.maxConnections));
        if (info.allowedUpdates?.length) setAllowedUpdates(info.allowedUpdates.join(", "));
      }
      trackToolUsed(SLUG, "check", info.url ? "webhook" : "polling");
    } finally {
      setBusy(null);
    }
  }

  /** Validates the form and asks before changing the live bot. */
  function askToChange(action: "set" | "delete") {
    const bot = readToken();
    if (action === "set") {
      const built = buildSetWebhook({
        url,
        secretToken: secret,
        maxConnections,
        allowedUpdates,
        dropPendingUpdates: dropOnSet,
      });
      setProblems(built.ok ? [] : built.problems);
      if (!bot || !built.ok) return;
      setPending({ action, token: bot, params: built.params, url: url.trim() });
    } else {
      setProblems([]);
      if (!bot) return;
      setPending({ action, token: bot, params: buildDeleteWebhook(dropOnDelete), url: "" });
    }
    setConfirming(true);
  }

  async function change(request: Pending) {
    setConfirming(false);
    if (!limit.take()) return;
    const method: TelegramMethod = request.action === "set" ? "setWebhook" : "deleteWebhook";
    setBusy(request.action);
    setResult(null);
    try {
      const answer = await callTelegram(request.token, method, request.params);
      const base = {
        action: request.action,
        token: request.token,
        curl: { method, params: request.params },
        bot: null,
        info: null,
        at: Date.now(),
      };
      if (!answer || answer.unread) {
        // Telegram may have made the change and only its answer was lost.
        setResult({
          ...base,
          explanation: explainChangeUnread(request.action, answer ? "cut" : "none"),
          answers: [],
        });
        trackToolUsed(SLUG, request.action, "unreadable");
        return;
      }
      holdOn429(answer);
      setResult({
        ...base,
        explanation: explainChange(
          answer,
          request.action,
          hideToken(request.url, request.token, false)
        ),
        answers: [{ method, ...answer }],
      });
      // What the last check found no longer holds.
      if (readTelegramAnswer(answer.body)?.ok) setKnown(null);
      trackToolUsed(SLUG, request.action, String(answer.status));
    } finally {
      setBusy(null);
    }
  }

  const waiting = limit.wait > 0;
  const knownBot = known && pending && known.token === pending.token ? known : null;
  const botName = knownBot?.bot.username ? `@${knownBot.bot.username}` : "this bot";

  return (
    <Card
      className="space-y-5"
      render={
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (mode === "check") void check();
            else askToChange(mode);
          }}
        />
      }
    >
      <Field
        id="telegram-token"
        label="Bot token"
        error={tokenProblem}
        hint="From @BotFather, the bot's id and a secret joined by a colon. It goes to api.telegram.org and nowhere else."
      >
        <Input
          ref={tokenRef}
          id="telegram-token"
          type="text"
          value={token}
          onChange={(event) => {
            setToken(event.target.value);
            setTokenProblem(null);
          }}
          placeholder={TELEGRAM_TOKEN_EXAMPLE}
          aria-invalid={tokenProblem ? true : undefined}
          aria-describedby={fieldNote("telegram-token")}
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
        <ModeTabs label="What to do" modes={MODES} />

        <TabsPanel value="check" className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Reads the bot (getMe) and its webhook (getWebhookInfo): where updates go, how many are
            waiting, and the last delivery error. Changes nothing.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="submit"
              disabled={busy !== null || limit.held > 0}
              aria-describedby={limit.held > 0 ? "telegram-check-wait" : undefined}
            >
              {busy === "check" ? "Checking" : "Check webhook"}
            </Button>
            {limit.held > 0 && (
              <p id="telegram-check-wait" className="text-sm text-muted-foreground">
                Telegram asked to wait {describeWait(limit.held)} before the next call.
              </p>
            )}
          </div>
        </TabsPanel>

        <TabsPanel value="set" className="space-y-5">
          <Field
            id="telegram-url"
            label="Webhook URL"
            hint="HTTPS only, on port 443, 80, 88 or 8443. Telegram POSTs each update here as JSON."
          >
            <Input
              id="telegram-url"
              type="text"
              inputMode="url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://example.com/telegram"
              aria-describedby={fieldNote("telegram-url")}
              className={`${PRIVATE_INPUT} font-mono`}
              {...NO_MEMORY}
            />
          </Field>

          <Field
            id="telegram-secret"
            label="Secret token"
            aside="optional"
            hint={
              <>
                Sent in the X-Telegram-Bot-Api-Secret-Token header of every update, so your handler
                can tell the requests are from this webhook. 1 to 256 characters: A-Z, a-z, 0-9, _
                and -. Keep a copy: Telegram never shows it again.
              </>
            }
          >
            <div className="flex gap-2">
              <Input
                id="telegram-secret"
                type="text"
                value={secret}
                onChange={(event) => setSecret(event.target.value)}
                aria-describedby={fieldNote("telegram-secret")}
                className={`${PRIVATE_INPUT} font-mono`}
                {...NO_MEMORY}
              />
              <Button
                type="button"
                variant="outline"
                aria-label="Generate a secret token"
                onClick={() => setSecret(generateSecretToken())}
              >
                Generate
              </Button>
            </div>
          </Field>

          <div className="grid gap-4 sm:grid-cols-[12rem_1fr]">
            <Field id="telegram-max" label="Max connections" hint="1 to 100. Empty means 40.">
              <Input
                id="telegram-max"
                type="text"
                inputMode="numeric"
                value={maxConnections}
                onChange={(event) => setMaxConnections(event.target.value)}
                placeholder={String(TELEGRAM_MAX_CONNECTIONS_DEFAULT)}
                aria-describedby={fieldNote("telegram-max")}
                className={`${PRIVATE_INPUT} font-mono`}
                {...NO_MEMORY}
              />
            </Field>
            <Field
              id="telegram-allowed"
              label="Allowed updates"
              aside="optional"
              hint="Update types, such as message, callback_query. Empty keeps the bot's current list."
            >
              <Input
                id="telegram-allowed"
                type="text"
                value={allowedUpdates}
                onChange={(event) => setAllowedUpdates(event.target.value)}
                placeholder="message, callback_query"
                aria-describedby={fieldNote("telegram-allowed")}
                className={`${PRIVATE_INPUT} font-mono`}
                {...NO_MEMORY}
              />
            </Field>
          </div>

          <Checkbox
            checked={dropOnSet}
            onChange={setDropOnSet}
            label="Drop pending updates"
            note="Telegram throws away the updates still waiting, instead of delivering them to the new URL."
          />

          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="submit"
              disabled={busy !== null || waiting}
              aria-describedby={waiting ? "telegram-set-wait" : undefined}
            >
              {busy === "set" ? "Setting" : "Set webhook"}
            </Button>
            <WaitNote id="telegram-set-wait" wait={limit.wait} />
          </div>
        </TabsPanel>

        <TabsPanel value="delete" className="space-y-5">
          <p className="text-sm text-muted-foreground">
            Removes the webhook, so Telegram stops sending updates and the bot can poll with
            getUpdates again.
          </p>
          <Checkbox
            checked={dropOnDelete}
            onChange={setDropOnDelete}
            label="Drop pending updates"
            note="Off, the updates still waiting stay for getUpdates or the next webhook (Telegram keeps them up to 24 hours)."
          />
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="submit"
              variant="destructive"
              disabled={busy !== null || waiting}
              aria-describedby={waiting ? "telegram-delete-wait" : undefined}
            >
              {busy === "delete" ? "Deleting" : "Delete webhook"}
            </Button>
            <WaitNote id="telegram-delete-wait" wait={limit.wait} />
          </div>
        </TabsPanel>
      </Tabs>
      <SendWaitStatus waiting={limit.wait > 0} />

      {problems.length > 0 && (
        <ul role="alert" className={`${PRIVATE_INPUT} space-y-1 text-sm text-destructive-ink`}>
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}

      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open) setConfirming(false);
        }}
      >
        <AlertDialogContent className={PRIVATE_INPUT}>
          {pending?.action === "set" && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Set the webhook of {botName}?</AlertDialogTitle>
                <AlertDialogDescription>
                  Telegram starts sending the bot&apos;s updates to{" "}
                  <span className="font-mono text-foreground [overflow-wrap:anywhere]">
                    {hideToken(pending.url, pending.token, false)}
                  </span>{" "}
                  at once
                  {knownBot
                    ? knownBot.info.url
                      ? ", in place of the webhook it has now"
                      : ", and the bot can no longer poll with getUpdates"
                    : ""}
                  .
                  {pending.params.some(([key]) => key === "drop_pending_updates") &&
                    " Updates still waiting are thrown away."}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep it as it is</AlertDialogCancel>
                <AlertDialogAction onClick={() => void change(pending)}>
                  Set webhook
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
          {pending?.action === "delete" && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete the webhook of {botName}?</AlertDialogTitle>
                <AlertDialogDescription>
                  Telegram stops sending the bot&apos;s updates
                  {knownBot?.info.url ? (
                    <>
                      {" "}
                      to{" "}
                      <span className="font-mono text-foreground [overflow-wrap:anywhere]">
                        {hideToken(knownBot.info.url, pending.token, false)}
                      </span>
                    </>
                  ) : null}{" "}
                  at once. A running bot that expects the webhook stops getting messages.
                  {pending.params.length > 0 && " Updates still waiting are thrown away."}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep the webhook</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => void change(pending)}
                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                >
                  Delete webhook
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>

      <ResultArea waiting={busy !== null}>
        {result && (
          <>
            <Verdict explanation={result.explanation} />
            {result.action === "check" && result.explanation.outcome === "ok" && (
              <ResultNextStep
                tool={SLUG}
                title="See every update Telegram sends"
                docs={{ href: "/docs/cli/tunnel", label: "Forward to localhost with whk tunnel" }}
              >
                Point the webhook at a webhooks.cc endpoint and each update is captured with its
                JSON body and the X-Telegram-Bot-Api-Secret-Token header. Then run whk tunnel to
                pass them on to your bot on localhost, no public server needed.
              </ResultNextStep>
            )}
            {result.info && result.bot && (
              <WebhookSheet
                bot={result.bot}
                info={result.info}
                at={result.at}
                token={result.token}
                reveal={reveal}
              />
            )}
            {result.answers.map((answer, index) => (
              <CodeSample
                key={answer.method}
                label={`Telegram's answer to ${answer.method}`}
                aside={`HTTP ${answer.status}`}
                code={displayTelegramBody(answer.body, result.token, reveal) || "(no content)"}
                testId={index === 0 ? "tool-answer" : undefined}
              />
            ))}
            <div className="space-y-2">
              <CodeSample
                label="The same request with curl"
                code={curlText(result, reveal)}
                testId="tool-curl"
              />
              <Checkbox
                checked={reveal}
                onChange={setReveal}
                label="Show the token in the command and answers"
                note="Off, the command reads the token from $TELEGRAM_BOT_TOKEN (and a secret token from $TELEGRAM_SECRET_TOKEN), so it is safe to copy into notes or a chat."
              />
            </div>
          </>
        )}
      </ResultArea>
    </Card>
  );
}

function curlText(result: Result, reveal: boolean): string {
  const command = telegramCurl(result.token, result.curl.method, result.curl.params, reveal);
  if (reveal) return command;
  const names = telegramCurlVariables(result.curl.params);
  return `# Set ${names.join(" and ")} first.\n${command}`;
}

// Not a live region: the countdown changes every second, and a screen reader
// would read each one out. The disabled button points at it instead.
function WaitNote({ id, wait }: { id: string; wait: number }) {
  if (wait <= 0) return null;
  return (
    <p id={id} className="text-sm text-muted-foreground">
      Wait {describeWait(wait)} before changing the webhook again.
    </p>
  );
}

function Checkbox({
  checked,
  onChange,
  label,
  note,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  note: string;
}) {
  return (
    <label className="flex items-start gap-2.5 text-sm">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-0.5 size-4 shrink-0 accent-primary"
      />
      <span>
        {label}
        <span className="block text-muted-foreground">{note}</span>
      </span>
    </label>
  );
}

const DEFAULT_ALLOWED =
  "Telegram's default: every type except chat_member, message_reaction and message_reaction_count";

/** getWebhookInfo laid out field by field, with the last error explained. */
function WebhookSheet({
  bot,
  info,
  at,
  token,
  reveal,
}: {
  bot: TelegramBot;
  info: WebhookInfo;
  at: number;
  token: string;
  reveal: boolean;
}) {
  const lastError = info.lastErrorMessage !== null ? explainLastError(info.lastErrorMessage) : null;
  const rows: [string, ReactNode][] = [
    [
      "getMe",
      <>
        {bot.firstName}
        {bot.username && <span className="text-muted-foreground"> @{bot.username}</span>}
        {bot.id !== null && <span className="text-muted-foreground"> (id {bot.id})</span>}
      </>,
    ],
    [
      "url",
      info.url ? (
        <span className="font-mono [overflow-wrap:anywhere]">
          {hideToken(info.url, token, reveal)}
        </span>
      ) : (
        "Empty: no webhook, the bot polls with getUpdates"
      ),
    ],
    ["pending_update_count", info.pendingUpdateCount.toLocaleString("en-US")],
    [
      "last_error_date",
      info.lastErrorDate !== null ? describeUnixTime(info.lastErrorDate, at) : "None",
    ],
  ];
  if (info.lastErrorMessage !== null && lastError) {
    rows.push([
      "last_error_message",
      <div key="error" className="space-y-2">
        <p className="font-mono [overflow-wrap:anywhere]">
          {hideToken(info.lastErrorMessage, token, reveal)}
        </p>
        <div className="border-l-2 border-destructive/50 pl-3 text-muted-foreground">
          <p className="text-foreground">{lastError.meaning}</p>
          <p className="mt-1">{lastError.fix}</p>
        </div>
      </div>,
    ]);
  }
  rows.push(
    [
      "last_synchronization_error_date",
      info.lastSynchronizationErrorDate !== null
        ? describeUnixTime(info.lastSynchronizationErrorDate, at)
        : "None",
    ],
    ["max_connections", info.maxConnections !== null ? String(info.maxConnections) : "Not set"],
    [
      "allowed_updates",
      info.allowedUpdates && info.allowedUpdates.length > 0 ? (
        <span className="font-mono">{info.allowedUpdates.join(", ")}</span>
      ) : (
        DEFAULT_ALLOWED
      ),
    ],
    ["ip_address", info.ipAddress ?? "Not given"],
    ["has_custom_certificate", info.hasCustomCertificate ? "Yes, an uploaded certificate" : "No"]
  );

  return (
    <section
      aria-label="Webhook status"
      data-testid="tool-webhook-info"
      className="rounded-lg border"
    >
      <h3 className="border-b px-4 py-2.5 text-sm font-bold">What Telegram has for this bot</h3>
      <dl className="divide-y text-sm">
        {rows.map(([name, value]) => (
          <div
            key={name}
            className="grid gap-1 px-4 py-2.5 sm:grid-cols-[minmax(0,15rem)_1fr] sm:gap-4"
          >
            <dt className="font-mono text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
              {name}
            </dt>
            <dd className="min-w-0">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
