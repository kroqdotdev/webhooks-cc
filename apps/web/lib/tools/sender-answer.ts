import type { AnswerExplanation } from "./answer";
import { SENDER_TIMEOUT_MS, type SenderAnswer, type SenderNoAnswer } from "./sender";

/**
 * What a target's answer means, in the words the webhook sender and the
 * Zapier tester show. The generic meanings are HTTP's own (RFC 9110) as a
 * webhook sender reads them: most providers count only a 2xx as delivered
 * and do not follow redirects. Zapier's meanings come from its help center,
 * linked on the tester's page.
 */

function header(answer: SenderAnswer, name: string): string | null {
  return answer.headers?.find(([key]) => key.toLowerCase() === name)?.[1] ?? null;
}

function retryNote(answer: SenderAnswer): string {
  const wait = header(answer, "retry-after");
  return wait ? ` It asks you to wait (Retry-After: ${wait}).` : "";
}

export function explainSenderAnswer(answer: SenderAnswer): AnswerExplanation {
  const { status } = answer;
  if (status >= 200 && status < 300) {
    return {
      outcome: "ok",
      title: `${status}: the URL accepted the request`,
      // Cut short by its size, or because it broke off or never ended.
      detail: answer.truncated
        ? "Only the first part of the answer was read: it was too long, broke off or did not end. A webhook provider counts the request as delivered only if the whole answer arrives in time."
        : "A webhook provider would count this as delivered. What the handler did with it is in the body below, if it said.",
    };
  }
  if (status >= 300 && status < 400) {
    return {
      outcome: "failed",
      title: `${status}: the URL redirects`,
      detail: answer.location
        ? `It points to ${answer.location}. Webhook providers do not follow redirects and count this as a failed delivery, so give them the final URL. This tool does not follow it either.`
        : "Webhook providers do not follow redirects and count this as a failed delivery, so give them the final URL.",
    };
  }
  const meanings: Record<number, [string, string]> = {
    400: [
      "the request was refused as malformed",
      "The handler could not read what was sent. Check the body against what it expects, and that the Content-Type header matches the body.",
    ],
    401: [
      "authentication is missing or wrong",
      "The handler wants credentials or a valid signature. If it checks a signature, make sure the secret and the scheme match what it verifies.",
    ],
    403: [
      "the request was refused",
      "The server understood the request and will not accept it: a signature it did not trust, an address it blocks, or a missing permission.",
    ],
    404: [
      "nothing answers at this URL",
      "Check the path. Some handlers also answer 404 to methods they do not route, so check the method too.",
    ],
    405: [
      "the method is not allowed here",
      "The URL exists but does not take this method. Webhooks are almost always POST.",
    ],
    408: ["the server gave up waiting", "It timed out reading the request. Try again."],
    410: [
      "the URL is gone for good",
      "The server says this URL will not come back. Many webhook senders stop sending to a URL that answers 410.",
    ],
    413: [
      "the body is too large for the server",
      "The server has a smaller size limit than the body sent.",
    ],
    415: [
      "the server does not take this content type",
      "Set the Content-Type header to what the handler parses, usually application/json.",
    ],
    422: [
      "the body was read but not accepted",
      "The handler parsed the body and found a field missing or wrong. Its answer below usually says which.",
    ],
    429: ["too many requests", "The server is rate limiting."],
  };
  const known = meanings[status];
  if (known) {
    return {
      outcome: "failed",
      title: `${status}: ${known[0]}`,
      detail: `${known[1]}${status === 429 ? retryNote(answer) : ""}`,
    };
  }
  if (status >= 500) {
    return {
      outcome: "failed",
      title: `${status}: the server failed`,
      detail:
        status === 502 || status === 503 || status === 504
          ? `A server or a proxy in front of it could not handle the request just now.${retryNote(answer)} Most webhook providers retry deliveries that fail like this.`
          : "The handler hit an error while handling the request. Its logs say more than its answer does. Most webhook providers retry deliveries that fail like this.",
    };
  }
  return {
    outcome: "failed",
    title: `${status}: the request was not accepted`,
    detail: "Webhook providers count anything but a 2xx as a failed delivery.",
  };
}

export function explainNoAnswer(result: SenderNoAnswer): AnswerExplanation {
  if (result.code === "timeout") {
    return {
      outcome: "unreadable",
      title: `No answer within ${SENDER_TIMEOUT_MS / 1000} seconds`,
      detail:
        "The request was sent, but the server did not answer in time, so whether it handled it is unknown. Webhook providers wait only seconds for an answer, so a handler should answer first and do slow work afterwards.",
    };
  }
  // The connection opened and then broke, so the request may have arrived.
  if (/^The connection (was reset|failed)\.$/.test(result.error)) {
    return {
      outcome: "unreadable",
      title: "The connection broke before an answer",
      detail: `${result.error} The server may have got the request, so check its logs before you send it again.`,
    };
  }
  return {
    outcome: "failed",
    title: "The URL could not be reached",
    detail: `${result.error} Nothing was delivered.`,
  };
}

/** What Zapier's catch hooks answer with, when the body has it. */
export interface ZapierReceipt {
  status: string;
  requestId: string | null;
}

export function zapierReceipt(body: string): ZapierReceipt | null {
  try {
    const data: unknown = JSON.parse(body);
    if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
    const record = data as Record<string, unknown>;
    if (typeof record.status !== "string") return null;
    const requestId = typeof record.request_id === "string" ? record.request_id : null;
    return { status: record.status, requestId };
  } catch {
    return null;
  }
}

/**
 * A 200 from a catch hook proves less than it seems: for up to several
 * hours after a Zap is turned off, Zapier still answers 200, and it answers
 * success to a payload it then ignores. Said on every 200.
 */
const ZAPIER_200_CAVEAT =
  "A 200 does not prove the Zap ran: Zapier still answers 200 for up to several hours after a Zap is turned off, and to a payload it ignores. Check the Zap's history to see the run.";

export function explainZapierAnswer(answer: SenderAnswer): AnswerExplanation {
  const { status } = answer;
  if (status >= 200 && status < 300) {
    const receipt = zapierReceipt(answer.body);
    if (receipt?.status === "success") {
      return {
        outcome: "ok",
        title: "Zapier accepted the request",
        detail: `It answered status "success"${receipt.requestId ? ` with request id ${receipt.requestId}` : ""}. In the Zap editor, test the trigger to see the fields Zapier read from it.`,
        warning: ZAPIER_200_CAVEAT,
      };
    }
    if (answer.body.trim() === "" && !answer.truncated) {
      return {
        outcome: "ok",
        title: `${status}: Zapier accepted the request, silently`,
        detail:
          "An empty answer is what a URL ending in silent gives: Zapier leaves out the JSON receipt for apps that cannot handle one.",
        warning: ZAPIER_200_CAVEAT,
      };
    }
    return {
      outcome: "ok",
      title: `${status}: Zapier accepted the request`,
      detail: "Its answer is below.",
      warning: ZAPIER_200_CAVEAT,
    };
  }
  if (status === 404) {
    return {
      outcome: "failed",
      title: "404: the Zap is off or deleted",
      detail:
        "Zapier answers 404 to a catch hook whose Zap is turned off or deleted. Turn the Zap on, or copy the URL again from its trigger: the URL changes only when the Zap moves to another owner.",
    };
  }
  if (status === 413) {
    return {
      outcome: "failed",
      title: "413: the payload is too large",
      detail:
        "Zapier takes up to 10 MB on a catch hook trigger and 2 MB on Catch Raw Hook. Send less, or send a link to the data instead.",
    };
  }
  if (status === 429) {
    return {
      outcome: "failed",
      title: "429: Zapier is rate limiting this account",
      detail: `Zapier allows 20,000 webhook requests every 5 minutes per user. Retry with exponential backoff.${retryNote(answer)}`,
    };
  }
  return explainSenderAnswer(answer);
}
