import { describe, expect, it } from "vitest";
import {
  TELEGRAM_SECRET_ALPHABET,
  TELEGRAM_SECRET_GENERATED_LENGTH,
  TELEGRAM_TOKEN_EXAMPLE,
  buildDeleteWebhook,
  buildSetWebhook,
  describeUnixTime,
  displayTelegramBody,
  explainChange,
  explainCheck,
  explainCheckFailure,
  explainLastError,
  generateSecretToken,
  parseAllowedUpdates,
  hideToken,
  parseTelegramToken,
  readBot,
  readTelegramAnswer,
  readWebhookInfo,
  secretTokenProblem,
  telegramCurl,
  telegramMethodUrl,
  telegramRetryAfterMs,
  webhookUrlProblem,
} from "./telegram";

// Made up, in the documented shape: no bot has this token.
const TOKEN = "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";

describe("parseTelegramToken", () => {
  it("reads a token, and one inside a Bot API URL or with the bot prefix", () => {
    for (const input of [
      TOKEN,
      `  ${TOKEN}\n`,
      `bot${TOKEN}`,
      `https://api.telegram.org/bot${TOKEN}/getMe`,
    ]) {
      expect(parseTelegramToken(input)).toEqual({ ok: true, token: TOKEN, botId: "110201543" });
    }
    expect(parseTelegramToken(TELEGRAM_TOKEN_EXAMPLE).ok).toBe(true);
  });

  it("says what is wrong with anything else", () => {
    const problem = (input: string) => {
      const parsed = parseTelegramToken(input);
      return parsed.ok ? null : parsed.problem;
    };
    expect(problem("")).toMatch(/Paste the bot token/);
    expect(problem("AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw")).toMatch(/colon/);
    expect(problem("abc:AAHdq")).toMatch(/bot's id, a number/);
    expect(problem("110201543:")).toMatch(/part after it is missing/);
    expect(problem("110201543:AAH dq")).toMatch(/space or line break/);
    expect(problem("110201543:AAH/dq")).toMatch(/characters a token never has/);
    expect(problem("https://example.com/telegram")).toMatch(/URL, not a bot token/);
    expect(problem("https://api.telegram.org/file/x")).toMatch(/no token/);
  });
});

describe("requests", () => {
  it("builds GET URLs with the parameters in the query string", () => {
    expect(telegramMethodUrl(TOKEN, "getWebhookInfo")).toBe(
      `https://api.telegram.org/bot${TOKEN}/getWebhookInfo`
    );
    expect(
      telegramMethodUrl(TOKEN, "setWebhook", [
        ["url", "https://go.example.com/w/abc?x=1&y=2"],
        ["allowed_updates", '["message"]'],
      ])
    ).toBe(
      `https://api.telegram.org/bot${TOKEN}/setWebhook?url=https%3A%2F%2Fgo.example.com%2Fw%2Fabc%3Fx%3D1%26y%3D2&allowed_updates=%5B%22message%22%5D`
    );
  });

  it("builds setWebhook parameters from the form", () => {
    expect(
      buildSetWebhook({
        url: " https://example.com:8443/hook ",
        secretToken: "s3cret_-",
        maxConnections: "10",
        allowedUpdates: "message, callback_query message",
        dropPendingUpdates: true,
      })
    ).toEqual({
      ok: true,
      params: [
        ["url", "https://example.com:8443/hook"],
        ["secret_token", "s3cret_-"],
        ["max_connections", "10"],
        ["allowed_updates", '["message","callback_query"]'],
        ["drop_pending_updates", "true"],
      ],
    });
    expect(
      buildSetWebhook({
        url: "https://example.com/hook",
        secretToken: "",
        maxConnections: "",
        allowedUpdates: "",
        dropPendingUpdates: false,
      })
    ).toEqual({ ok: true, params: [["url", "https://example.com/hook"]] });
    const bad = buildSetWebhook({
      url: "http://example.com",
      secretToken: "has space",
      maxConnections: "101",
      allowedUpdates: "Message",
      dropPendingUpdates: false,
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.problems).toHaveLength(4);
    expect(buildDeleteWebhook(true)).toEqual([["drop_pending_updates", "true"]]);
    expect(buildDeleteWebhook(false)).toEqual([]);
  });

  it("checks the webhook URL against Telegram's rules", () => {
    expect(webhookUrlProblem("https://example.com/hook")).toBeNull();
    for (const port of [80, 88, 8443]) {
      expect(webhookUrlProblem(`https://example.com:${port}/hook`)).toBeNull();
    }
    expect(webhookUrlProblem("")).toMatch(/Enter the HTTPS URL/);
    expect(webhookUrlProblem("example.com")).toMatch(/not a URL/);
    expect(webhookUrlProblem("http://example.com")).toMatch(/only to an https/);
    expect(webhookUrlProblem("https://example.com:3000/")).toMatch(/not 3000/);
    expect(webhookUrlProblem("https://[2001:db8::1]/hook")).toMatch(/IPv6/);
    expect(webhookUrlProblem("https://api.telegram.org/x")).toMatch(/Telegram's own API/);
  });

  it("reads allowed_updates as a list or as JSON", () => {
    expect(parseAllowedUpdates("")).toEqual({ ok: true, types: [], explicit: false });
    expect(parseAllowedUpdates('["message", "poll"]')).toEqual({
      ok: true,
      types: ["message", "poll"],
      explicit: true,
    });
    // An explicit empty list is sent, so Telegram goes back to its default types.
    expect(parseAllowedUpdates("[]")).toEqual({ ok: true, types: [], explicit: true });
    expect(parseAllowedUpdates("[1]").ok).toBe(false);
    expect(parseAllowedUpdates("[oops").ok).toBe(false);
  });

  it("hides the token and secret in curl unless revealed", () => {
    const params = [
      ["url", "https://example.com/it's"],
      ["secret_token", "abc"],
    ] as const;
    const hidden = telegramCurl(TOKEN, "setWebhook", params, false);
    expect(hidden).not.toContain(TOKEN);
    expect(hidden).not.toContain("secret_token=abc");
    expect(hidden).toBe(
      [
        'curl -i -G "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook"',
        `--data-urlencode 'url=https://example.com/it'\\''s'`,
        '--data-urlencode "secret_token=$TELEGRAM_SECRET_TOKEN"',
      ].join(" \\\n  ")
    );
    const shown = telegramCurl(TOKEN, "setWebhook", params, true);
    expect(shown).toContain(`'https://api.telegram.org/bot${TOKEN}/setWebhook'`);
    expect(shown).toContain("--data-urlencode 'secret_token=abc'");
    expect(telegramCurl(TOKEN, "getWebhookInfo", [], false)).toBe(
      'curl -i "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getWebhookInfo"'
    );
  });

  it("names the token by its variable inside a parameter too, as is or encoded", () => {
    const params = [["url", `https://example.com/$x/${TOKEN}/hook`]] as const;
    const hidden = telegramCurl(TOKEN, "setWebhook", params, false);
    expect(hidden).not.toContain(TOKEN);
    expect(hidden).toContain(
      '--data-urlencode "url=https://example.com/\\$x/${TELEGRAM_BOT_TOKEN}/hook"'
    );
    const encoded = telegramCurl(
      TOKEN,
      "setWebhook",
      [["url", `https://example.com/${encodeURIComponent(TOKEN)}`]],
      false
    );
    expect(encoded).not.toContain(encodeURIComponent(TOKEN));
    // A lower-case escape, the token's own letters unchanged.
    const lower = TOKEN.replaceAll(":", "%3a");
    const lowerCurl = telegramCurl(
      TOKEN,
      "setWebhook",
      [["url", `https://example.com/${lower}`]],
      false
    );
    expect(lowerCurl).not.toContain(lower);
    // The shell gives back the URL as written, its escape's case included.
    expect(lowerCurl).toContain(
      '--data-urlencode "url=https://example.com/${TELEGRAM_BOT_TOKEN//:/%3a}"'
    );
    const upper = telegramCurl(
      TOKEN,
      "setWebhook",
      [["url", `https://example.com/${TOKEN.replaceAll(":", "%3A")}/x`]],
      false
    );
    expect(upper).toContain('"url=https://example.com/${TELEGRAM_BOT_TOKEN//:/%3A}/x"');
    expect(hideToken(`https://example.com/${lower}`, TOKEN, false)).toBe(
      "https://example.com/[bot token]"
    );
    expect(telegramCurl(TOKEN, "setWebhook", params, true)).toContain(TOKEN);
  });

  it("refuses a token URL with a broken escape instead of throwing", () => {
    expect(parseTelegramToken("https://api.telegram.org/bot110201543:abc%ZZ/getMe")).toMatchObject({
      ok: false,
    });
  });
});

describe("secret tokens", () => {
  it("generates tokens in Telegram's alphabet and length", () => {
    expect(TELEGRAM_SECRET_ALPHABET).toHaveLength(64);
    for (let i = 0; i < 20; i++) {
      const token = generateSecretToken();
      expect(token).toHaveLength(TELEGRAM_SECRET_GENERATED_LENGTH);
      expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(secretTokenProblem(token)).toBeNull();
    }
    expect(generateSecretToken(10)).toHaveLength(10);
  });

  it("uses every character of the alphabet without bias", () => {
    const all = generateSecretToken(256, (bytes) => {
      bytes.forEach((_, i) => (bytes[i] = i));
      return bytes;
    });
    expect(all).toBe(TELEGRAM_SECRET_ALPHABET.repeat(4));
  });

  it("refuses a secret Telegram would refuse", () => {
    expect(secretTokenProblem("a".repeat(256))).toBeNull();
    expect(secretTokenProblem("a".repeat(257))).toMatch(/257 characters/);
    expect(secretTokenProblem("a.b")).toMatch(/A-Z, a-z, 0-9/);
  });
});

describe("answers", () => {
  const info = {
    url: `https://example.com/${TOKEN}`,
    has_custom_certificate: false,
    pending_update_count: 3,
    last_error_date: 1_765_000_000,
    last_error_message: "Wrong response from the webhook: 502 Bad Gateway",
    max_connections: 40,
    ip_address: "203.0.113.7",
  };

  it("reads the envelope, getMe and getWebhookInfo", () => {
    const envelope = readTelegramAnswer(JSON.stringify({ ok: true, result: info }));
    expect(envelope?.ok).toBe(true);
    const read = readWebhookInfo(envelope?.result);
    expect(read).toMatchObject({
      url: info.url,
      pendingUpdateCount: 3,
      lastErrorMessage: info.last_error_message,
      lastSynchronizationErrorDate: null,
      allowedUpdates: null,
    });
    expect(readBot({ id: 1, first_name: "Deploy", username: "deploy_bot" })).toEqual({
      id: 1,
      firstName: "Deploy",
      username: "deploy_bot",
    });
    expect(readTelegramAnswer("<html>")).toBeNull();
    expect(
      telegramRetryAfterMs(
        JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 7 } })
      )
    ).toBe(7000);
  });

  it("explains a check with and without a webhook", () => {
    const bot = { id: 1, firstName: "Deploy", username: "deploy_bot" };
    const now = (info.last_error_date + 180) * 1000;
    const hooked = explainCheck(bot, readWebhookInfo(info)!, now);
    expect(hooked.title).toBe("Webhook set");
    expect(hooked.detail).toContain("3 updates are waiting");
    expect(hooked.warning).toContain("3 minutes ago");
    expect(hooked.warning).toContain("failed while handling");
    const polling = explainCheck(bot, readWebhookInfo({ url: "", pending_update_count: 1 })!, now);
    expect(polling.title).toBe("No webhook set");
    expect(polling.detail).toContain("getUpdates");
    expect(polling.detail).toContain("1 update is waiting");
  });

  it("explains refusals", () => {
    const answer = (status: number, body: object) => ({ status, body: JSON.stringify(body) });
    expect(
      explainCheckFailure(answer(401, { ok: false, error_code: 401, description: "Unauthorized" }))
        .title
    ).toBe("Unauthorized (401)");
    expect(
      explainCheckFailure(
        answer(429, {
          ok: false,
          error_code: 429,
          description: "Too Many Requests: retry after 4",
          parameters: { retry_after: 4 },
        })
      ).detail
    ).toContain("Wait 4 seconds");
    const port = explainChange(
      answer(400, { ok: false, error_code: 400, description: "Bad Request: bad webhook: port" }),
      "set",
      "https://example.com"
    );
    expect(port.title).toBe("Bad request (400)");
    expect(port.detail).toContain("443, 80, 88 or 8443");
    expect(explainCheckFailure({ status: 502, body: "<html>" }).title).toBe(
      "Telegram had a problem (502)"
    );
  });

  it("explains a change that worked", () => {
    const set = explainChange(
      {
        status: 200,
        body: JSON.stringify({ ok: true, result: true, description: "Webhook was set" }),
      },
      "set",
      "https://example.com/hook"
    );
    expect(set).toMatchObject({ outcome: "ok", title: "Webhook set" });
    expect(set.detail).toContain("https://example.com/hook");
    expect(
      explainChange({ status: 200, body: '{"ok":true,"result":true}' }, "delete", "").title
    ).toBe("Webhook deleted");
  });

  it("hides the token in what it shows", () => {
    const body = JSON.stringify({ ok: true, result: info });
    expect(displayTelegramBody(body, TOKEN, false)).not.toContain(TOKEN);
    expect(displayTelegramBody(body, TOKEN, false)).toContain("[bot token]");
    expect(displayTelegramBody(body, TOKEN, true)).toContain(TOKEN);
  });
});

describe("explainLastError", () => {
  it("reads what the message mentions", () => {
    const meaning = (message: string) => explainLastError(message).meaning;
    expect(meaning("Wrong response from the webhook: 301 Moved Permanently")).toMatch(/redirect/);
    expect(meaning("Wrong response from the webhook: 401 Unauthorized")).toMatch(/refused/);
    expect(explainLastError("Wrong response from the webhook: 403 Forbidden").fix).toContain(
      "X-Telegram-Bot-Api-Secret-Token"
    );
    expect(meaning("Wrong response from the webhook: 404 Not Found")).toMatch(/no handler/);
    expect(meaning("Wrong response from the webhook: 500 Internal Server Error")).toMatch(
      /failed while handling/
    );
    expect(meaning("Wrong response from the webhook: 429 Too Many Requests")).toMatch(/2XX/);
    expect(meaning("SSL error {error:0A000086:SSL routines::certificate verify failed}")).toMatch(
      /secure connection/
    );
    expect(meaning("Connection timed out")).toMatch(/stopped waiting/);
    expect(meaning("Connection refused")).toMatch(/Nothing accepted/);
    expect(meaning("Failed to resolve host: Name or service not known")).toMatch(/address/);
    expect(meaning("Conflict: can't use getUpdates method while webhook is active")).toMatch(
      /getUpdates/
    );
    expect(meaning("Something new")).toMatch(/could not deliver/);
  });
});

describe("describeUnixTime", () => {
  it("gives the UTC time and how long ago", () => {
    const at = Date.UTC(2026, 11, 8, 12, 0, 0) / 1000;
    expect(describeUnixTime(at, at * 1000 + 5_000)).toBe("2026-12-08 12:00 UTC (just now)");
    expect(describeUnixTime(at, at * 1000 + 60_000)).toBe("2026-12-08 12:00 UTC (1 minute ago)");
    expect(describeUnixTime(at, at * 1000 + 2 * 3_600_000)).toBe(
      "2026-12-08 12:00 UTC (2 hours ago)"
    );
    expect(describeUnixTime(at, at * 1000 - 5_000)).toBe("2026-12-08 12:00 UTC");
  });
});
