import { describe, expect, it } from "vitest";
import {
  ADAPTIVE_CARD_TYPE,
  TEAMS_MESSAGE_MAX_BYTES,
  buildTeamsCardPayload,
  buildTeamsJsonPayload,
  explainTeamsAnswer,
  explainTeamsFailure,
  maskTeamsUrl,
  parseTeamsWebhookUrl,
  payloadBytes,
  readTeamsError,
  retryAfterMs,
  teamsCurl,
  wrapAdaptiveCard,
} from "./teams";

// Made up, in the real shapes: no workflow has these ids or signatures.
const QUERY = "api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=abcDEF123-secretSIG";
const PP_URL = `https://default00000000000000000000000000.00.environment.api.powerplatform.com/powerautomate/automations/direct/workflows/0123456789abcdef0123456789abcdef/triggers/manual/paths/invoke?${QUERY}`;
const PP_CU_URL = PP_URL.replace("/direct/workflows/", "/direct/cu/20/workflows/");
const LOGIC_URL =
  "https://prod-27.westeurope.logic.azure.com:443/workflows/0123456789abcdef0123456789abcdef/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=abcDEF123-secretSIG";

describe("parseTeamsWebhookUrl", () => {
  it("accepts a Workflows URL on powerplatform.com, with or without a scale unit", () => {
    for (const input of [PP_URL, PP_CU_URL, `  ${PP_URL}  `, `${PP_URL}#frag`]) {
      const parsed = parseTeamsWebhookUrl(input);
      expect(parsed.ok, input).toBe(true);
      if (parsed.ok) {
        expect(parsed.host).toBe("powerplatform");
        expect(parsed.warnings).toEqual([]);
        expect(parsed.url).not.toContain("#");
      }
    }
  });

  it("accepts an older logic.azure.com URL, drops :443, and warns about the move", () => {
    const parsed = parseTeamsWebhookUrl(LOGIC_URL);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.host).toBe("logic");
    expect(parsed.url).toBe(LOGIC_URL.replace(":443", ""));
    expect(parsed.warnings.join(" ")).toMatch(/November 30, 2025/);
  });

  it("warns when the signature is missing", () => {
    const parsed = parseTeamsWebhookUrl(PP_URL.replace(/&sig=[^&]*/, ""));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.warnings.join(" ")).toMatch(/no sig= parameter/);
  });

  it("recognises a retired Office 365 Connector URL and sends nothing", () => {
    for (const input of [
      "https://contoso.webhook.office.com/webhookb2/aaaa@bbbb/IncomingWebhook/cccc/dddd",
      "https://outlook.office.com/webhook/aaaa@bbbb/IncomingWebhook/cccc/dddd",
    ]) {
      const parsed = parseTeamsWebhookUrl(input);
      expect(parsed.ok, input).toBe(false);
      if (!parsed.ok) {
        expect(parsed.retired).toBe(true);
        expect(parsed.problem).toMatch(/retired .* in May 2026/);
        expect(parsed.problem).toMatch(/Workflows app/);
      }
    }
  });

  it("says what is wrong with anything else", () => {
    const cases: [string, RegExp][] = [
      ["", /Paste a Teams Workflows webhook URL/],
      ["not a url", /not a URL/],
      [PP_URL.replace("https:", "http:"), /starts with https/],
      [PP_URL.replace(".com/", ".com:8443/"), /no user name, password or port/],
      ["https://discord.com/api/webhooks/1/abc", /Discord webhook tester/],
      ["https://hooks.slack.com/services/T/B/X", /Slack webhook tester/],
      ["https://chat.googleapis.com/v1/spaces/AAA/messages?key=k&token=t", /Google Chat/],
      ["https://example.com/workflows/1/triggers/manual/paths/invoke", /on example\.com/],
      ["https://environment.api.powerplatform.com.evil.example/x", /on environment\.api/],
      [
        "https://prod-27.usgovtexas.logic.azure.us/workflows/1/triggers/manual/paths/invoke?api-version=1",
        /government or national cloud/,
      ],
      [
        "https://default0.00.environment.api.powerplatform.com/powerautomate/flows",
        /not a workflow trigger's URL/,
      ],
      [PP_URL.split("?")[0], /lost its query/],
    ];
    for (const [input, expected] of cases) {
      const parsed = parseTeamsWebhookUrl(input);
      expect(parsed.ok, input).toBe(false);
      if (!parsed.ok) {
        expect(parsed.problem, input).toMatch(expected);
        expect(parsed.retired, input).toBeUndefined();
      }
    }
  });
});

describe("maskTeamsUrl", () => {
  it("hides the signature and nothing else", () => {
    const masked = maskTeamsUrl(PP_URL);
    expect(masked).not.toContain("abcDEF123-secretSIG");
    expect(masked).toContain("&sig=[hidden]");
    expect(masked).toContain("api-version=1");
    expect(maskTeamsUrl("https://x.test/a?b=1")).toBe("https://x.test/a?b=1");
    // An encoded name and a repeat are hidden too; other parameters stay as written.
    expect(maskTeamsUrl("https://x.test/a?api-version=1&%73ig=SECRET&sig=TWO&b=%20#f")).toBe(
      "https://x.test/a?api-version=1&%73ig=[hidden]&sig=[hidden]&b=%20#f"
    );
  });
});

describe("buildTeamsCardPayload", () => {
  it("builds a minimal Adaptive Card in the message envelope", () => {
    const built = buildTeamsCardPayload({ title: "Deploy finished", text: "main is live." });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.warnings).toEqual([]);
    expect(built.payload).toEqual({
      type: "message",
      attachments: [
        {
          contentType: ADAPTIVE_CARD_TYPE,
          contentUrl: null,
          content: {
            $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
            type: "AdaptiveCard",
            version: "1.2",
            body: [
              {
                type: "TextBlock",
                text: "Deploy finished",
                weight: "Bolder",
                size: "Medium",
                wrap: true,
              },
              { type: "TextBlock", text: "main is live.", wrap: true },
            ],
          },
        },
      ],
    });
  });

  it("leaves out an empty title or text, and refuses both empty", () => {
    const textOnly = buildTeamsCardPayload({ title: " ", text: "Hello" });
    expect(textOnly.ok && JSON.stringify(textOnly.payload)).toContain(
      '"body":[{"type":"TextBlock","text":"Hello","wrap":true}]'
    );
    expect(buildTeamsCardPayload({ title: "", text: "" })).toEqual({
      ok: false,
      problem: "Write a title or a message to send.",
    });
  });

  it("warns past Teams' 28 KB", () => {
    const built = buildTeamsCardPayload({ title: "", text: "x".repeat(TEAMS_MESSAGE_MAX_BYTES) });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(payloadBytes(built.payload)).toBeGreaterThan(TEAMS_MESSAGE_MAX_BYTES);
      expect(built.warnings.join(" ")).toMatch(/28 KB/);
    }
  });
});

describe("buildTeamsJsonPayload", () => {
  const card = { type: "AdaptiveCard", version: "1.4", body: [{ type: "TextBlock", text: "a" }] };

  it("sends an enveloped card as written, without warnings", () => {
    const body = wrapAdaptiveCard(card);
    const built = buildTeamsJsonPayload(JSON.stringify(body));
    expect(built).toEqual({ ok: true, payload: body, warnings: [] });
  });

  it("refuses what is not a JSON object", () => {
    expect(buildTeamsJsonPayload("")).toMatchObject({ ok: false, problem: /Paste the JSON/ });
    expect(buildTeamsJsonPayload("{nope")).toMatchObject({ ok: false, problem: /not valid JSON/ });
    expect(buildTeamsJsonPayload("[1]")).toMatchObject({ ok: false, problem: /an object/ });
  });

  it("warns when the envelope is missing, or the card is bare", () => {
    const text = buildTeamsJsonPayload('{"text": "Hello"}');
    expect(text.ok && text.warnings.join(" ")).toMatch(/envelope is missing/);
    const bare = buildTeamsJsonPayload(JSON.stringify(card));
    expect(bare.ok && bare.warnings.join(" ")).toMatch(/bare Adaptive Card/);
    const bareSubmit = buildTeamsJsonPayload(
      JSON.stringify({ ...card, version: "1.7", actions: [{ type: "Action.Submit" }] })
    );
    const bareNotes = bareSubmit.ok ? bareSubmit.warnings.join(" ") : "";
    expect(bareNotes).toMatch(/version 1\.7/);
    expect(bareNotes).toMatch(/Action\.Submit/);
    const messageCard = buildTeamsJsonPayload('{"@type": "MessageCard", "text": "hi"}');
    expect(messageCard.ok && messageCard.warnings.join(" ")).toMatch(/HttpPOST buttons/);
  });

  it("checks each attachment: type, content, version, Action.Submit", () => {
    const body = {
      type: "note",
      attachments: [
        { contentType: "application/json", content: card },
        { contentType: ADAPTIVE_CARD_TYPE },
        { contentType: ADAPTIVE_CARD_TYPE, content: { ...card, version: "1.10" } },
        {
          contentType: ADAPTIVE_CARD_TYPE,
          content: {
            type: "AdaptiveCard",
            body: [],
            actions: [{ type: "Action.ShowCard", card: { actions: [{ type: "Action.Submit" }] } }],
          },
        },
      ],
    };
    const built = buildTeamsJsonPayload(JSON.stringify(body));
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const all = built.warnings.join("\n");
    expect(all).toMatch(/"type": "message"/);
    expect(all).toMatch(/Attachment 1 should have "contentType"/);
    expect(all).toMatch(/Card 2 has no "content" object/);
    expect(all).toMatch(/Card 3 is version 1\.10/);
    expect(all).toMatch(/Card 4 has no "version"/);
    expect(all).toMatch(/Card 4 uses Action\.Submit/);
    expect(buildTeamsJsonPayload('{"type":"message","attachments":[]}')).toMatchObject({
      ok: true,
      warnings: [expect.stringMatching(/empty/)],
    });
  });
});

describe("teamsCurl", () => {
  it("is the documented JSON request, quoted for a shell", () => {
    const curl = teamsCurl(maskTeamsUrl(PP_URL), { type: "message", text: "it's" });
    expect(curl).toContain("curl -i -X POST");
    expect(curl).toContain("-H 'Content-Type: application/json'");
    expect(curl).toContain(`-d '{"type":"message","text":"it'\\''s"}'`);
    expect(curl).toContain("sig=[hidden]");
    expect(curl).not.toContain("secretSIG");
  });
});

describe("readTeamsError and retryAfterMs", () => {
  it("reads the error code a workflow answers with", () => {
    expect(
      readTeamsError(
        '{"error":{"code":"WorkflowNotFound","message":"The workflow could not be found."}}'
      )
    ).toEqual({ code: "WorkflowNotFound", message: "The workflow could not be found." });
    expect(readTeamsError("")).toBeNull();
    expect(readTeamsError('{"error":"x"}')).toBeNull();
  });

  it("reads Retry-After as seconds or a date", () => {
    expect(retryAfterMs("12")).toBe(12_000);
    expect(retryAfterMs(new Date(61_000).toUTCString(), 1_000)).toBe(60_000);
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs("soon")).toBeNull();
  });
});

describe("explainTeamsAnswer", () => {
  it("says nothing was posted only when the platform's error code shows it refused", () => {
    const platform = JSON.stringify({
      error: { code: "DirectApiAuthorizationRequired", message: "x" },
    });
    for (const status of [401, 403, 404, 413, 429]) {
      expect(explainTeamsAnswer({ status, body: platform }).detail, String(status)).toMatch(
        /Nothing was posted\./
      );
      // A bare status may come from the workflow's own Response action.
      const custom = explainTeamsAnswer({ status, body: "" }).detail;
      expect(custom, String(status)).not.toMatch(/Nothing was posted/);
      expect(custom, String(status)).toMatch(/steps before it may have run/);
    }
    expect(explainTeamsAnswer({ status: 400, body: "" }).detail).not.toMatch(/Nothing was posted/);
  });

  it("reads 202 as accepted, not as proof of a post", () => {
    const answer = explainTeamsAnswer({ status: 202, body: "" });
    expect(answer.outcome).toBe("ok");
    expect(answer.title).toMatch(/Accepted \(202\)/);
    expect(answer.detail).toMatch(/not that a message was posted/);
    expect(answer.detail).toMatch(/run history/);
    expect(explainTeamsAnswer({ status: 200, body: "{}" }).outcome).toBe("ok");
  });

  it("names the error code and says what to do", () => {
    const notFound = explainTeamsAnswer({
      status: 401,
      body: '{"error":{"code":"WorkflowNotFound","message":"x"}}',
    });
    expect(notFound).toMatchObject({ outcome: "failed", title: "Workflow not found (401)" });

    const sig = explainTeamsAnswer({
      status: 401,
      body: '{"error":{"code":"DirectApiAuthorizationRequired","message":"x"}}',
    });
    expect(sig.title).toBe("DirectApiAuthorizationRequired (401)");
    expect(sig.detail).toMatch(/sig=/);

    expect(explainTeamsAnswer({ status: 403, body: "" }).title).toBe("Forbidden (403)");
    expect(explainTeamsAnswer({ status: 400, body: "" }).detail).toMatch(/envelope/);
    expect(explainTeamsAnswer({ status: 404, body: "" }).title).toBe("Not found (404)");
    expect(explainTeamsAnswer({ status: 413, body: "" }).detail).toMatch(/28 KB/);
    expect(explainTeamsAnswer({ status: 429, body: "" }).title).toBe("Throttled (429)");
    expect(explainTeamsAnswer({ status: 503, body: "" }).title).toMatch(/problem \(503\)/);
    expect(
      explainTeamsAnswer({ status: 409, body: '{"error":{"code":"Conflict","message":"Busy."}}' })
    ).toMatchObject({ outcome: "failed", title: "Conflict (409)", detail: /Busy\./ });
  });

  it("never claims a post when nothing could be read", () => {
    const failure = explainTeamsFailure();
    expect(failure.outcome).toBe("unreadable");
    expect(failure.detail).toMatch(/may still have run/);
  });
});
