import { test, expect, type Page, type Request, type Route } from "@playwright/test";

/**
 * The Telegram webhook checker. api.telegram.org is always stubbed: no test
 * ever reaches a real bot. The stubs also prove the page's own
 * Content-Security-Policy lets the requests out, since a blocked request never
 * reaches a route.
 */

// Made up, in the documented shape: no bot has this token.
const TOKEN = "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";
const SECRET_PART = "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";
const API = `https://api.telegram.org/bot${TOKEN}`;
const CORS = { "access-control-allow-origin": "*" };

// The backstop: any Telegram request no test stubbed is aborted, so a test
// written later cannot reach a real bot. A page's own routes come first.
test.beforeEach(async ({ context }) => {
  await context.route(/^https:\/\/api\.telegram\.org\//, (route) => route.abort());
});

type Answers = Record<string, { status?: number; body: object }>;

/** Answers each Bot API method from `answers`, and records every request. */
async function stubTelegram(
  page: Page,
  answers: Answers
): Promise<{ sent: Request[]; preflights: Request[] }> {
  const sent: Request[] = [];
  const preflights: Request[] = [];
  page.on("request", (request) => {
    if (request.method() === "OPTIONS") preflights.push(request);
  });
  await page.route("https://api.telegram.org/**", async (route: Route) => {
    const request = route.request();
    sent.push(request);
    const method = new URL(request.url()).pathname.split("/").pop() ?? "";
    const answer = answers[method] ?? {
      status: 404,
      body: { ok: false, error_code: 404, description: "Not Found" },
    };
    await route.fulfill({
      status: answer.status ?? 200,
      contentType: "application/json",
      headers: CORS,
      body: JSON.stringify(answer.body),
    });
  });
  return { sent, preflights };
}

const BOT = {
  ok: true,
  result: { id: 110201543, is_bot: true, first_name: "Deploy", username: "deploy_bot" },
};

/** Nothing typed may reach webhooks.cc: no request but Telegram's carries the token. */
function expectNothingLeaked(requests: Request[]) {
  for (const request of requests) {
    const url = request.url();
    if (url.startsWith("https://api.telegram.org/")) continue;
    expect(`${url}\n${request.postData() ?? ""}`, url).not.toContain(SECRET_PART);
  }
}

function watchRequests(page: Page): Request[] {
  const requests: Request[] = [];
  page.on("request", (request) => requests.push(request));
  return requests;
}

test.describe("Telegram webhook checker", () => {
  test("checks the webhook with GET requests and explains the last error", async ({ page }) => {
    const requests = watchRequests(page);
    const { sent, preflights } = await stubTelegram(page, {
      getMe: { body: BOT },
      getWebhookInfo: {
        body: {
          ok: true,
          result: {
            // A webhook URL may carry the token as a secret path.
            url: `https://bot.example.com/hook/${TOKEN}`,
            has_custom_certificate: false,
            pending_update_count: 12,
            last_error_date: Math.floor(Date.now() / 1000) - 120,
            last_error_message: "Wrong response from the webhook: 502 Bad Gateway",
            max_connections: 40,
            ip_address: "203.0.113.7",
          },
        },
      },
    });

    await page.goto("/tools/telegram-webhook-checker");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Telegram webhook checker");
    await page.getByRole("textbox", { name: "Bot token" }).fill(TOKEN);
    await page.getByRole("button", { name: "Check webhook", exact: true }).click();

    const verdict = page.getByRole("status").filter({ hasText: "Webhook set" });
    await expect(verdict).toContainText("@deploy_bot");
    await expect(verdict).toContainText("12 updates are waiting");
    await expect(verdict).toContainText("2 minutes ago");

    const sheet = page.getByTestId("tool-webhook-info");
    await expect(sheet).toContainText("https://bot.example.com/hook/[bot token]");
    await expect(sheet).toContainText("Wrong response from the webhook: 502 Bad Gateway");
    await expect(sheet).toContainText("failed while handling the update");
    await expect(sheet).not.toContainText(SECRET_PART);

    // A check that worked gets the next step.
    const next = page.getByTestId("tool-next-step");
    await expect(next).toContainText("See every update Telegram sends");
    await expect(next.getByRole("link", { name: "Sign up free" })).toHaveAttribute(
      "href",
      "/login?mode=sign-up&from=tool%3Atelegram-webhook-checker"
    );
    await expect(
      next.getByRole("link", { name: "Forward to localhost with whk tunnel" })
    ).toHaveAttribute("href", "/docs/cli/tunnel");

    // The token is hidden in what is shown until the person asks for it.
    const answer = page.getByTestId("tool-answer");
    await expect(answer).toContainText("[bot token]");
    await expect(answer).not.toContainText(SECRET_PART);
    const curl = page.getByTestId("tool-curl");
    await expect(curl).toContainText("$TELEGRAM_BOT_TOKEN/getWebhookInfo");
    await expect(curl).not.toContainText(SECRET_PART);
    await page.getByLabel("Show the token in the command and answers").check();
    await expect(curl).toContainText(`'${API}/getWebhookInfo'`);
    await expect(answer).toContainText(SECRET_PART);

    expect(sent.map((request) => `${request.method()} ${request.url()}`)).toEqual([
      `GET ${API}/getMe`,
      `GET ${API}/getWebhookInfo`,
    ]);
    // A simple GET: no preflight, no custom headers.
    expect(preflights).toHaveLength(0);
    expect(new URL(page.url()).search).toBe("");
    expectNothingLeaked(requests);
  });

  test("says when the bot has no webhook, and when the token is refused", async ({ page }) => {
    let refuse = false;
    await page.route("https://api.telegram.org/**", async (route) => {
      const method = new URL(route.request().url()).pathname.split("/").pop();
      const body = refuse
        ? { ok: false, error_code: 401, description: "Unauthorized" }
        : method === "getMe"
          ? BOT
          : {
              ok: true,
              result: { url: "", has_custom_certificate: false, pending_update_count: 1 },
            };
      await route.fulfill({
        status: refuse ? 401 : 200,
        contentType: "application/json",
        headers: CORS,
        body: JSON.stringify(body),
      });
    });
    await page.goto("/tools/telegram-webhook-checker");
    await page.getByRole("textbox", { name: "Bot token" }).fill(`bot${TOKEN}`);
    const check = page.getByRole("button", { name: "Check webhook", exact: true });

    await check.click();
    const verdict = page.locator("[data-outcome]");
    await expect(verdict).toContainText("No webhook set");
    await expect(verdict).toContainText("getUpdates");
    await expect(page.getByTestId("tool-webhook-info")).toContainText("Empty: no webhook");

    refuse = true;
    await check.click();
    await expect(verdict).toContainText("Unauthorized (401)");
    await expect(verdict).toContainText("@BotFather");
    await expect(page.getByTestId("tool-next-step")).toHaveCount(0);
  });

  test("sets the webhook with a generated secret, only after confirming", async ({ page }) => {
    const { sent, preflights } = await stubTelegram(page, {
      setWebhook: { body: { ok: true, result: true, description: "Webhook was set" } },
    });
    await page.goto("/tools/telegram-webhook-checker");
    await page.getByRole("textbox", { name: "Bot token" }).fill(TOKEN);
    await page.getByRole("tab", { name: "Set webhook" }).click();
    await page.getByRole("textbox", { name: "Webhook URL" }).fill("https://go.example.com/w/abc");
    await page.getByRole("button", { name: "Generate a secret token", exact: true }).click();
    const secret = await page.getByRole("textbox", { name: "Secret token" }).inputValue();
    expect(secret).toMatch(/^[A-Za-z0-9_-]{64}$/);
    await page.getByRole("textbox", { name: "Allowed updates" }).fill("message, callback_query");
    await page.getByLabel("Drop pending updates").check();

    // Keeping it as it is sends nothing.
    await page.getByRole("button", { name: "Set webhook", exact: true }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("https://go.example.com/w/abc");
    await dialog.getByRole("button", { name: "Keep it as it is" }).click();
    await expect(dialog).toHaveCount(0);
    expect(sent).toHaveLength(0);

    await page.getByRole("button", { name: "Set webhook", exact: true }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Set webhook", exact: true })
      .click();
    const verdict = page.locator("[data-outcome]");
    await expect(verdict).toContainText("Webhook set");
    await expect(verdict).toContainText("https://go.example.com/w/abc");

    expect(sent).toHaveLength(1);
    expect(sent[0].method()).toBe("GET");
    const url = new URL(sent[0].url());
    expect(url.pathname).toBe(`/bot${TOKEN}/setWebhook`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      url: "https://go.example.com/w/abc",
      secret_token: secret,
      allowed_updates: '["message","callback_query"]',
      drop_pending_updates: "true",
    });
    expect(preflights).toHaveLength(0);

    // The command names the secret by a variable until revealed.
    const curl = page.getByTestId("tool-curl");
    await expect(curl).toContainText('--data-urlencode "secret_token=$TELEGRAM_SECRET_TOKEN"');
    await expect(curl).not.toContainText(secret);
  });

  test("deletes the webhook, and holds the button when Telegram asks to wait", async ({ page }) => {
    let limited = false;
    const sent: Request[] = [];
    await page.route("https://api.telegram.org/**", async (route) => {
      sent.push(route.request());
      await route.fulfill({
        status: limited ? 429 : 200,
        contentType: "application/json",
        headers: CORS,
        body: JSON.stringify(
          limited
            ? {
                ok: false,
                error_code: 429,
                description: "Too Many Requests: retry after 30",
                parameters: { retry_after: 30 },
              }
            : { ok: true, result: true, description: "Webhook was deleted" }
        ),
      });
    });
    await page.goto("/tools/telegram-webhook-checker");
    await page.getByRole("textbox", { name: "Bot token" }).fill(TOKEN);
    await page.getByRole("tab", { name: "Delete webhook" }).click();
    await page.getByLabel("Drop pending updates").check();
    const remove = page.getByRole("button", { name: "Delete webhook", exact: true });

    await remove.click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete webhook", exact: true })
      .click();
    const verdict = page.locator("[data-outcome]");
    await expect(verdict).toContainText("Webhook deleted");
    expect(sent[0].url()).toBe(`${API}/deleteWebhook?drop_pending_updates=true`);

    limited = true;
    await remove.click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete webhook", exact: true })
      .click();
    await expect(verdict).toContainText("Too many requests (429)");
    await expect(verdict).toContainText("Wait 30 seconds");
    await expect(remove).toBeDisabled();
    await expect(page.getByText(/before changing the webhook again/)).toBeVisible();
    expect(sent).toHaveLength(2);
  });

  test("refuses a bad token or URL before sending anything", async ({ page }) => {
    const { sent } = await stubTelegram(page, {});
    await page.goto("/tools/telegram-webhook-checker");
    const token = page.getByRole("textbox", { name: "Bot token" });
    const check = page.getByRole("button", { name: "Check webhook", exact: true });

    await check.click();
    await expect(page.getByText("Paste the bot token from @BotFather.")).toBeVisible();
    await token.fill(SECRET_PART);
    await check.click();
    await expect(page.getByText(/has a colon after the bot's id/)).toBeVisible();

    await token.fill(TOKEN);
    await page.getByRole("tab", { name: "Set webhook" }).click();
    const url = page.getByRole("textbox", { name: "Webhook URL" });
    await url.fill("http://example.com/hook");
    await page.getByRole("button", { name: "Set webhook", exact: true }).click();
    await expect(page.getByText("Telegram sends webhooks only to an https:// URL.")).toBeVisible();
    await url.fill("https://example.com:3000/hook");
    await page.getByRole("button", { name: "Set webhook", exact: true }).click();
    await expect(page.getByText(/only to ports 443, 80, 88 and 8443, not 3000/)).toBeVisible();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    expect(sent).toHaveLength(0);
  });
});
