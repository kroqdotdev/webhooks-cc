"use client";

import { useEffect, useState, type ReactNode } from "react";
import { CirclePause, TriangleAlert } from "lucide-react";
import { formatAnswerBody, type AnswerExplanation } from "@/lib/tools/answer";
import {
  SENDER_ANSWER_BYTES,
  formatBytes,
  type SenderAnswer,
  type SenderNoAnswer,
  type SenderRefusal,
  type SenderRequest,
} from "@/lib/tools/sender";
import { explainNoAnswer } from "@/lib/tools/sender-answer";
import { CodeSample, Verdict } from "./tool-parts";

/**
 * The parts the two server-backed tools share (lib/tools/sender.ts): the
 * call to /api/tools/send and the panel that shows what came back.
 */

export type SendOutcome =
  | { kind: "answer"; answer: SenderAnswer }
  | { kind: "no-answer"; result: SenderNoAnswer }
  | { kind: "refused"; refusal: SenderRefusal }
  | { kind: "offline" }
  /** Something answered, but not our route: an error page of the proxy in front of it. */
  | { kind: "unreadable" };

/** What was sent and what became of it, as the result area shows it. */
export interface Sent {
  outcome: SendOutcome;
  curl: string;
}

/** Posts the request to our sender. Same origin, so the browser sends the Origin the route checks. */
export async function sendThroughServer(request: SenderRequest): Promise<SendOutcome> {
  let response: Response;
  try {
    response = await fetch("/api/tools/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
      cache: "no-store",
      credentials: "omit",
    });
  } catch {
    return { kind: "offline" };
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { kind: "unreadable" };
  }
  if (!response.ok) {
    const refusal = data as Partial<SenderRefusal>;
    return {
      kind: "refused",
      refusal: {
        error: typeof refusal.error === "string" ? refusal.error : "The request was refused.",
        code: refusal.code ?? "invalid",
        ...(refusal.field ? { field: refusal.field } : {}),
        ...(typeof refusal.retryAfter === "number" ? { retryAfter: refusal.retryAfter } : {}),
      },
    };
  }
  const body = data as SenderAnswer | SenderNoAnswer;
  return body.sent ? { kind: "answer", answer: body } : { kind: "no-answer", result: body };
}

/**
 * Whether staff paused the sender (/ops/switches), asked once when the page
 * loads, so it can say so before anyone types a request. A send refused as
 * paused says it too, through `notePaused`.
 */
export function useSenderPaused(): [boolean, () => void] {
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    let live = true;
    fetch("/api/tools/send", { cache: "no-store", credentials: "omit" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { paused?: unknown } | null) => {
        if (live && data?.paused === true) setPaused(true);
      })
      // Unknown reads as running: a send still hears the truth.
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return [paused, () => setPaused(true)];
}

/** Shown in place of the send button's note while the sender is paused. */
export function PausedNotice() {
  return (
    <p role="status" className="flex gap-1.5 text-sm text-muted-foreground">
      <CirclePause aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
      <span>
        The free sender is paused for now, so nothing can be sent from this page. Send the request
        with curl or your own HTTP client instead.
      </span>
    </p>
  );
}

/** The analytics outcome: the status, or why there is none. */
export function outcomeLabel(outcome: SendOutcome): string {
  switch (outcome.kind) {
    case "answer":
      return String(outcome.answer.status);
    case "no-answer":
      return outcome.result.code;
    case "refused":
      return outcome.refusal.code === "rate_limited" || outcome.refusal.code === "paused"
        ? outcome.refusal.code
        : "refused";
    case "offline":
    case "unreadable":
      return "unreadable";
  }
}

/** "Try again in 40 seconds", "in 3 minutes", "in 2 hours". */
export function waitText(seconds: number): string {
  if (seconds < 90) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes} minutes`;
  return `${Math.round(minutes / 60)} hours`;
}

/** Why nothing came back from the target, in the words shown above the result. */
function refusalExplanation(
  outcome: Exclude<SendOutcome, { kind: "answer" | "no-answer" }>
): AnswerExplanation {
  if (outcome.kind === "offline") {
    return {
      outcome: "unreadable",
      title: "webhooks.cc could not be reached",
      detail: "The request never left your browser. Check your connection and try again.",
    };
  }
  if (outcome.kind === "unreadable") {
    return {
      outcome: "unreadable",
      title: "webhooks.cc answered with an error",
      detail:
        "We cannot tell whether your request was sent on. Check the receiving side before you send it again.",
    };
  }
  const { refusal } = outcome;
  if (refusal.code === "paused") {
    return { outcome: "unreadable", title: "The sender is paused", detail: refusal.error };
  }
  if (refusal.code === "rate_limited") {
    return {
      outcome: "failed",
      title: "Not sent: the free sender's limit",
      detail: `${refusal.error}${refusal.retryAfter ? ` Try again in ${waitText(refusal.retryAfter)}.` : ""}`,
    };
  }
  return { outcome: "failed", title: "Not sent", detail: refusal.error };
}

interface SenderResultProps {
  answer: SenderAnswer;
  explanation: AnswerExplanation;
  curl: string;
  /** Under the verdict: what to do next. */
  next?: ReactNode;
  /** What the body panel is called ("The answer", "Zapier's answer"). */
  bodyLabel: string;
}

/** What the target answered: the verdict, then its status, headers and body, then curl. */
export function SenderResult({ answer, explanation, curl, next, bodyLabel }: SenderResultProps) {
  const headers = answer.headers
    ? answer.headers.map(([name, value]) => `${name}: ${value}`).join("\n")
    : null;
  return (
    <>
      <Verdict explanation={explanation} />
      {next}
      <dl className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
        <div>
          <dt className="text-muted-foreground">Status</dt>
          <dd className="font-mono text-lg font-medium tabular-nums" data-testid="tool-status">
            {answer.status}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Time</dt>
          <dd className="font-mono text-lg font-medium tabular-nums">
            {answer.durationMs.toLocaleString("en-US")} ms
          </dd>
        </div>
        {answer.location && (
          <div className="min-w-0">
            <dt className="text-muted-foreground">Redirects to</dt>
            <dd className="break-all font-mono text-lg font-medium">{answer.location}</dd>
          </div>
        )}
      </dl>
      <DroppedNote dropped={answer.dropped} />
      <CodeSample
        label={bodyLabel}
        aside={answer.truncated ? `first ${formatBytes(SENDER_ANSWER_BYTES)}` : undefined}
        code={answer.body ? formatAnswerBody(answer.body) : "(no content)"}
        testId="tool-answer"
      />
      {headers !== null ? (
        <CodeSample label="Response headers" code={headers || "(none)"} />
      ) : (
        <p className="text-sm text-muted-foreground">
          The response headers could not be passed on this time.
        </p>
      )}
      <CodeSample label="The same request with curl" code={curl} testId="tool-curl" />
    </>
  );
}

/** A send without an answer from the target: why, and curl when the request went out. */
export function UnansweredResult({
  outcome,
  curl,
}: {
  outcome: Exclude<SendOutcome, { kind: "answer" }>;
  curl: string;
}) {
  if (outcome.kind !== "no-answer") return <Verdict explanation={refusalExplanation(outcome)} />;
  return (
    <>
      <Verdict explanation={explainNoAnswer(outcome.result)} />
      <DroppedNote dropped={outcome.result.dropped} />
      <CodeSample label="The same request with curl" code={curl} testId="tool-curl" />
    </>
  );
}

function DroppedNote({ dropped }: { dropped: string[] }) {
  if (dropped.length === 0) return null;
  return (
    <p className="flex gap-1.5 text-sm text-muted-foreground">
      <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
      <span>
        Left out, because the sending connection sets them or they claim a client address:{" "}
        {dropped.map((name, index) => (
          <span key={name}>
            {index > 0 && ", "}
            <code className="font-mono text-foreground">{name}</code>
          </span>
        ))}
        .
      </span>
    </p>
  );
}
