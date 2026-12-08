import { describe, expect, it } from "vitest";
import {
  GOOGLE_CHAT_CARD_EXAMPLE,
  GOOGLE_CHAT_DEFAULT_HOLD_MS,
  GOOGLE_CHAT_MESSAGE_MAX_BYTES,
  buildGoogleChatJsonPayload,
  buildGoogleChatPayload,
  explainGoogleChatAnswer,
  explainGoogleChatFailure,
  googleChatCurl,
  googleChatHoldMs,
  googleChatPostUrl,
  googleChatThread,
  parseGoogleChatWebhookUrl,
  type GoogleChatCardInput,
} from "./google-chat";

// Made up, in the real shape: no webhook has these values.
const KEY = "AIzaFakeKeyForTests_0123456789abcdefgh";
const TOKEN = "fakeTokenForTests-0123%3D";
const URL_OK = `https://chat.googleapis.com/v1/spaces/AAAAbCdEfGh/messages?key=${KEY}&token=${TOKEN}`;

function parsed(input: string) {
  const result = parseGoogleChatWebhookUrl(input);
  if (!result.ok) throw new Error(result.problem);
  return result;
}

function problemOf(input: string): string {
  const result = parseGoogleChatWebhookUrl(input);
  if (result.ok) throw new Error("expected a problem");
  return result.problem;
}

const NO_CARD: GoogleChatCardInput = {
  title: "",
  subtitle: "",
  imageUrl: "",
  body: "",
  buttonText: "",
  buttonUrl: "",
};

describe("parseGoogleChatWebhookUrl", () => {
  it("reads the space, the key and the decoded token", () => {
    const webhook = parsed(`  ${URL_OK}  `);
    expect(webhook.space).toBe("AAAAbCdEfGh");
    expect(webhook.key).toBe(KEY);
    expect(webhook.token).toBe("fakeTokenForTests-0123=");
    expect(webhook.ignored).toEqual([]);
  });

  it("notes parameters the tester sets itself", () => {
    const webhook = parsed(`${URL_OK}&messageReplyOption=REPLY_MESSAGE_OR_FAIL&threadKey=x`);
    expect(webhook.ignored).toEqual(["messageReplyOption", "threadKey"]);
  });

  it("explains what is wrong with other URLs", () => {
    expect(problemOf("")).toMatch(/Paste/);
    expect(problemOf("not a url")).toMatch(/not a URL/);
    expect(problemOf(URL_OK.replace("https:", "http:"))).toMatch(/https/);
    expect(problemOf("https://discord.com/api/webhooks/1/abc")).toMatch(/Discord webhook tester/);
    expect(problemOf("https://hooks.slack.com/services/T/B/X")).toMatch(/Slack webhook tester/);
    expect(problemOf("https://prod-01.westus.logic.azure.com/workflows/x")).toMatch(/Teams/);
    expect(problemOf("https://chat.google.com/room/AAAA")).toMatch(/link to a space/);
    expect(problemOf("https://mail.google.com/chat/u/0/#chat/space/AAAA")).toMatch(
      /link to a space/
    );
    expect(problemOf("https://example.com/v1/spaces/AAAA/messages?key=a&token=b")).toMatch(
      /example\.com/
    );
    expect(problemOf("https://chat.googleapis.com/v1/spaces/AAAA?key=a&token=b")).toMatch(
      /not a webhook URL/
    );
    expect(problemOf("https://chat.googleapis.com/v1/spaces/AAAA/messages?token=b")).toMatch(
      /no key=/
    );
    expect(problemOf("https://chat.googleapis.com/v1/spaces/AAAA/messages?key=a")).toMatch(
      /no token=/
    );
    expect(
      problemOf("https://chat.googleapis.com/v1/spaces/AAAA/messages?key=a%20b&token=c")
    ).toMatch(/characters/);
    expect(
      problemOf("https://user:pw@chat.googleapis.com/v1/spaces/A/messages?key=a&token=b")
    ).toMatch(/user name/);
  });
});

describe("googleChatPostUrl", () => {
  const webhook = parsed(URL_OK);

  it("rebuilds the URL with the token encoded again", () => {
    expect(googleChatPostUrl(webhook, null)).toBe(URL_OK);
  });

  it("adds the reply option only with a thread key", () => {
    expect(
      googleChatPostUrl(webhook, googleChatThread("REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD", "k"))
    ).toBe(`${URL_OK}&messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`);
    expect(googleChatPostUrl(webhook, googleChatThread("REPLY_MESSAGE_OR_FAIL", ""))).toBe(URL_OK);
    expect(googleChatThread("new", "ignored")).toBeNull();
  });
});

describe("buildGoogleChatPayload", () => {
  it("sends text as written", () => {
    expect(buildGoogleChatPayload({ text: "*Deploy* done", card: null, thread: null })).toEqual({
      ok: true,
      payload: { text: "*Deploy* done" },
    });
  });

  it("refuses an empty message", () => {
    const built = buildGoogleChatPayload({ text: "  ", card: null, thread: null });
    expect(built.ok).toBe(false);
  });

  it("builds a cardsV2 card with a header, text and a link button", () => {
    const built = buildGoogleChatPayload({
      text: "",
      card: {
        title: "Build 42",
        subtitle: "main",
        imageUrl: "https://example.com/icon.png",
        body: "<b>Passed</b>",
        buttonText: "Open",
        buttonUrl: "https://example.com/builds/42",
      },
      thread: null,
    });
    expect(built).toEqual({
      ok: true,
      payload: {
        cardsV2: [
          {
            cardId: "test-card",
            card: {
              header: {
                title: "Build 42",
                subtitle: "main",
                imageUrl: "https://example.com/icon.png",
                imageType: "CIRCLE",
              },
              sections: [
                {
                  widgets: [
                    { textParagraph: { text: "<b>Passed</b>" } },
                    {
                      buttonList: {
                        buttons: [
                          {
                            text: "Open",
                            onClick: { openLink: { url: "https://example.com/builds/42" } },
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    });
  });

  it("keeps a card of only a header free of empty sections", () => {
    const built = buildGoogleChatPayload({
      text: "hi",
      card: { ...NO_CARD, title: "Only a title" },
      thread: null,
    });
    expect(built).toEqual({
      ok: true,
      payload: {
        text: "hi",
        cardsV2: [{ cardId: "test-card", card: { header: { title: "Only a title" } } }],
      },
    });
  });

  it("says what is missing from a card", () => {
    const empty = buildGoogleChatPayload({ text: "hi", card: NO_CARD, thread: null });
    expect(empty.ok ? [] : empty.problems).toEqual(["The card needs a title, text or a button."]);

    const broken = buildGoogleChatPayload({
      text: "",
      card: { ...NO_CARD, subtitle: "sub", imageUrl: "http://x", buttonText: "Go" },
      thread: null,
    });
    const problems = broken.ok ? [] : broken.problems;
    expect(problems.join(" ")).toMatch(/needs a title/);
    expect(problems.join(" ")).toMatch(/https:\/\//);
    expect(problems.join(" ")).toMatch(/needs a link/);
  });

  it("puts the thread key in the body", () => {
    const built = buildGoogleChatPayload({
      text: "hi",
      card: null,
      thread: googleChatThread("REPLY_MESSAGE_OR_FAIL", "deploy-42"),
    });
    expect(built).toEqual({
      ok: true,
      payload: { text: "hi", thread: { threadKey: "deploy-42" } },
    });
  });

  it("asks for a key when replying", () => {
    const built = buildGoogleChatPayload({
      text: "hi",
      card: null,
      thread: googleChatThread("REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD", " "),
    });
    expect(built.ok ? [] : built.problems).toEqual(["Write a thread key, or pick New thread."]);
  });

  it("refuses a message over Google's size", () => {
    const built = buildGoogleChatPayload({
      text: "é".repeat(GOOGLE_CHAT_MESSAGE_MAX_BYTES / 2),
      card: null,
      thread: null,
    });
    expect(built.ok ? "" : built.problems[0]).toMatch(/32,000/);
  });
});

describe("buildGoogleChatJsonPayload", () => {
  it("sends an object with text or cards, adding the thread key", () => {
    expect(
      buildGoogleChatJsonPayload(
        '{"cardsV2":[{"cardId":"a","card":{}}]}',
        googleChatThread("REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD", "k")
      )
    ).toEqual({
      ok: true,
      payload: { cardsV2: [{ cardId: "a", card: {} }], thread: { threadKey: "k" } },
    });
  });

  it("explains JSON that cannot be sent", () => {
    const problems = (json: string, key = "") => {
      const built = buildGoogleChatJsonPayload(
        json,
        key ? googleChatThread("REPLY_MESSAGE_OR_FAIL", key) : null
      );
      return built.ok ? [] : built.problems;
    };
    expect(problems("")[0]).toMatch(/Paste/);
    expect(problems("{bad")[0]).toMatch(/not valid JSON/);
    expect(problems("[]")[0]).toMatch(/object/);
    expect(problems('{"text": ""}')[0]).toMatch(/"text" or "cardsV2"/);
    expect(problems('{"text": "a", "thread": {"threadKey": "x"}}', "y")[0]).toMatch(
      /its own "thread"/
    );
  });
});

describe("googleChatCurl", () => {
  const webhook = parsed(URL_OK);

  it("hides the token unless revealed", () => {
    const hidden = googleChatCurl(webhook, { text: "it's" }, null, false);
    expect(hidden).not.toContain("fakeTokenForTests");
    expect(hidden).toContain("token=HIDDEN");
    expect(hidden).toContain("Content-Type: application/json; charset=UTF-8");
    expect(hidden).toContain(`-d '{"text":"it'\\''s"}'`);

    const shown = googleChatCurl(
      webhook,
      { text: "x" },
      googleChatThread("REPLY_MESSAGE_OR_FAIL", "k"),
      true
    );
    expect(shown).toContain(`token=${TOKEN}&messageReplyOption=REPLY_MESSAGE_OR_FAIL`);
  });
});

/** Google's error body, in the shape chat.googleapis.com answered on 2026-12-08. */
function googleError(code: number, status: string, message: string, details: object[] = []) {
  return JSON.stringify({ error: { code, message, status, details } });
}

describe("explainGoogleChatAnswer", () => {
  it("reads the created message", () => {
    const body = JSON.stringify({
      name: "spaces/AAAA/messages/BBBB.BBBB",
      thread: { name: "spaces/AAAA/threads/CCCC" },
    });
    const ok = explainGoogleChatAnswer({ status: 200, body }, null);
    expect(ok.outcome).toBe("ok");
    expect(ok.detail).toContain("spaces/AAAA/messages/BBBB.BBBB in spaces/AAAA");
    expect(ok.detail).toContain("in thread spaces/AAAA/threads/CCCC");

    const keyed = explainGoogleChatAnswer(
      { status: 200, body },
      googleChatThread("REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD", "k")
    );
    expect(keyed.detail).toContain("same thread key");
  });

  it("explains a bad key, bad JSON, an empty message and a bad field", () => {
    const key = explainGoogleChatAnswer(
      {
        status: 400,
        body: googleError(
          400,
          "INVALID_ARGUMENT",
          "API key not valid. Please pass a valid API key.",
          [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }]
        ),
      },
      null
    );
    expect(key.title).toBe("Invalid key (400)");

    const json = explainGoogleChatAnswer(
      {
        status: 400,
        body: googleError(400, "INVALID_ARGUMENT", "Invalid JSON payload received. Expected : ..."),
      },
      null
    );
    expect(json.title).toBe("Invalid JSON (400)");

    const empty = explainGoogleChatAnswer(
      { status: 400, body: googleError(400, "INVALID_ARGUMENT", "Message cannot be empty.") },
      null
    );
    expect(empty.title).toBe("Empty message (400)");

    const field = explainGoogleChatAnswer(
      {
        status: 400,
        body: googleError(
          400,
          "INVALID_ARGUMENT",
          "Invalid value at 'message.text' (TYPE_STRING), 5",
          [
            {
              "@type": "type.googleapis.com/google.rpc.BadRequest",
              fieldViolations: [
                {
                  field: "message.text",
                  description: "Invalid value at 'message.text' (TYPE_STRING), 5",
                },
              ],
            },
          ]
        ),
      },
      null
    );
    expect(field.title).toBe("Bad request (400)");
    expect(field.detail).toContain("message.text");
  });

  it("explains a missing or wrong token", () => {
    const missing = explainGoogleChatAnswer(
      {
        status: 403,
        body: googleError(
          403,
          "PERMISSION_DENIED",
          "The API is called without a valid token. Instructions on how to use incoming webhooks can be found at ..."
        ),
      },
      null
    );
    expect(missing.title).toBe("Missing token (403)");

    const denied = explainGoogleChatAnswer(
      {
        status: 403,
        body: googleError(
          403,
          "PERMISSION_DENIED",
          "Permission denied to perform the requested action on the specified resource, or the resource doesn't exist."
        ),
      },
      null
    );
    expect(denied.title).toBe("Permission denied (403)");
    expect(denied.detail).toMatch(/deleted/);
  });

  it("tells a failed reply from a missing space", () => {
    const body = googleError(404, "NOT_FOUND", "Requested entity was not found.");
    expect(
      explainGoogleChatAnswer({ status: 404, body }, googleChatThread("REPLY_MESSAGE_OR_FAIL", "k"))
        .title
    ).toBe("No thread to reply to (404)");
    expect(explainGoogleChatAnswer({ status: 404, body }, null).title).toBe("Not found (404)");
  });

  it("explains quota and server errors", () => {
    const limited = explainGoogleChatAnswer(
      { status: 429, body: googleError(429, "RESOURCE_EXHAUSTED", "Quota exceeded") },
      null
    );
    expect(limited.title).toBe("Too many requests (429)");
    expect(limited.detail).toMatch(/1 message a second/);
    expect(explainGoogleChatAnswer({ status: 503, body: "" }, null).title).toBe(
      "Google had a problem (503)"
    );
    expect(explainGoogleChatAnswer({ status: 418, body: "" }, null).title).toBe(
      "Google answered 418"
    );
    expect(explainGoogleChatFailure().outcome).toBe("unreadable");
  });
});

describe("googleChatHoldMs", () => {
  it("holds only after a quota answer, for the delay Google names", () => {
    expect(googleChatHoldMs({ status: 200, body: "{}" }, null)).toBeNull();
    expect(googleChatHoldMs({ status: 400, body: "{}" }, "10")).toBeNull();
    expect(googleChatHoldMs({ status: 429, body: "" }, null)).toBe(GOOGLE_CHAT_DEFAULT_HOLD_MS);
    expect(googleChatHoldMs({ status: 429, body: "" }, "7")).toBe(7000);
    expect(
      googleChatHoldMs(
        {
          status: 429,
          body: googleError(429, "RESOURCE_EXHAUSTED", "Quota exceeded", [
            { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "2.5s" },
          ]),
        },
        "60"
      )
    ).toBe(2500);
    expect(
      googleChatHoldMs(
        { status: 400, body: googleError(400, "RESOURCE_EXHAUSTED", "Quota exceeded") },
        null
      )
    ).toBe(GOOGLE_CHAT_DEFAULT_HOLD_MS);
  });
});

describe("GOOGLE_CHAT_CARD_EXAMPLE", () => {
  it("is a message the JSON tab sends as written", () => {
    const built = buildGoogleChatJsonPayload(GOOGLE_CHAT_CARD_EXAMPLE, null);
    expect(built).toEqual({ ok: true, payload: JSON.parse(GOOGLE_CHAT_CARD_EXAMPLE) });
  });
});
