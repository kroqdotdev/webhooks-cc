import { test, expect, type Page, type Request, type Route } from "@playwright/test";

/**
 * The Google Chat webhook tester. chat.googleapis.com is always stubbed: no
 * test ever posts to a real space. The stubs also prove the page's own
 * Content-Security-Policy lets the request out, since a blocked request never
 * reaches a route.
 */

// Made up, in the real shape: no webhook has these values.
const SPACE = "AAAAtestSpace";
const KEY = "AIzaFakeKeyForE2eTests_0123456789abcd";
const TOKEN = "fakeE2eTokenXyZ-0123%3D";
const WEBHOOK_URL = `https://chat.googleapis.com/v1/spaces/${SPACE}/messages?key=${KEY}&token=${TOKEN}`;
const SECRETS = ["fakeE2eTokenXyZ"];

const CORS = { "access-control-allow-origin": "*" };

// The backstop: any Google Chat request no test stubbed is aborted, so a test
// written later cannot post for real. A page's own routes come first.
test.beforeEach(async ({ context }) => {
  await context.route(/^https:\/\/chat\.googleapis\.com\//, (route) => route.abort());
});

function watchRequests(page: Page): Request[] {
  const requests: Request[] = [];
  page.on("request", (request) => requests.push(request));
  return requests;
}

/** Nothing typed into the tool may reach anywhere but Google: no other request carries the token. */
function expectNothingLeaked(requests: Request[]) {
  for (const request of requests) {
    const url = request.url();
    if (url.startsWith("https://chat.googleapis.com/")) continue;
    const sent = `${url}\n${request.postData() ?? ""}`;
    for (const secret of SECRETS) {
      expect(sent, `${request.method()} ${url}`).not.toContain(secret);
    }
  }
}

async function stub(
  page: Page,
  answer: (route: Route, request: Request) => Promise<void>
): Promise<Request[]> {
  const seen: Request[] = [];
  await page.route("https://chat.googleapis.com/**", async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") {
      await route.fulfill({
        status: 200,
        headers: {
          ...CORS,
          "access-control-allow-methods": "POST",
          "access-control-allow-headers": "content-type",
        },
      });
      return;
    }
    seen.push(request);
    await answer(route, request);
  });
  return seen;
}

/** The tool's verdict; scoped, since the dev server's build indicator is a status too. */
function verdictOf(page: Page) {
  return page.getByRole("region", { name: "Google Chat webhook tester" }).getByRole("status");
}

function googleError(code: number, status: string, message: string, details: object[] = []) {
  return JSON.stringify({ error: { code, message, status, details } });
}

const CREATED = JSON.stringify({
  name: `spaces/${SPACE}/messages/BBBB.BBBB`,
  thread: { name: `spaces/${SPACE}/threads/CCCC` },
});

test.describe("Google Chat webhook tester", () => {
  test("posts a message with a card straight to Google and explains the answer", async ({
    page,
  }) => {
    const requests = watchRequests(page);
    const sent = await stub(page, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json; charset=UTF-8",
        headers: CORS,
        body: CREATED,
      })
    );

    await page.goto("/tools/google-chat-webhook-tester");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Google Chat webhook tester");
    await page.getByRole("textbox", { name: "Webhook URL" }).fill(WEBHOOK_URL);
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("*Deploy* finished");
    await page.getByLabel("Add a card").check();
    await page.getByRole("textbox", { name: "Card title" }).fill("Build 42");
    await page.getByRole("textbox", { name: "Card text" }).fill("<b>Passed</b>");
    await page.getByRole("textbox", { name: "Button label" }).fill("Open");
    await page.getByRole("textbox", { name: "Button link" }).fill("https://example.com/42");
    await page.getByRole("button", { name: "Send message" }).click();

    const verdict = verdictOf(page);
    await expect(verdict).toContainText("Message posted");
    await expect(verdict).toContainText(`spaces/${SPACE}/messages/BBBB.BBBB in spaces/${SPACE}`);
    await expect(page.getByTestId("tool-answer")).toContainText(
      `"name": "spaces/${SPACE}/threads/CCCC"`
    );

    // The next step: capture what an app sends, never a promise to post to Chat.
    const next = page.getByTestId("tool-next-step");
    await expect(next).toContainText("See what your app sends before it reaches Google Chat");
    await expect(next.getByRole("link", { name: "Sign up free" })).toHaveAttribute(
      "href",
      /^\/login\?mode=sign-up/
    );
    await expect(next.getByRole("link", { name: "How to test webhooks locally" })).toHaveAttribute(
      "href",
      "/docs/guides/test-webhooks-locally"
    );

    expect(sent).toHaveLength(1);
    expect(sent[0].method()).toBe("POST");
    expect(sent[0].url()).toBe(WEBHOOK_URL);
    expect(sent[0].headers()["content-type"]).toBe("application/json; charset=UTF-8");
    expect(sent[0].postDataJSON()).toEqual({
      text: "*Deploy* finished",
      cardsV2: [
        {
          cardId: "test-card",
          card: {
            header: { title: "Build 42" },
            sections: [
              {
                widgets: [
                  { textParagraph: { text: "<b>Passed</b>" } },
                  {
                    buttonList: {
                      buttons: [
                        { text: "Open", onClick: { openLink: { url: "https://example.com/42" } } },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    });

    // The curl command hides the token until asked.
    const curl = page.getByTestId("tool-curl");
    await expect(curl).toContainText("token=HIDDEN");
    await expect(curl).not.toContainText("fakeE2eTokenXyZ");
    await page.getByRole("button", { name: "Show token" }).click();
    await expect(curl).toContainText(`token=${TOKEN}`);
    await expect(curl).toContainText("Content-Type: application/json; charset=UTF-8");

    expect(new URL(page.url()).search).toBe("");
    expectNothingLeaked(requests);
  });

  test("replies in a thread with a key and the reply option", async ({ page }) => {
    const sent = await stub(page, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", headers: CORS, body: CREATED })
    );
    await page.goto("/tools/google-chat-webhook-tester");
    await page.getByRole("textbox", { name: "Webhook URL" }).fill(WEBHOOK_URL);
    await page.getByRole("radio", { name: /Reply, or start the thread/ }).click();
    const send = page.getByRole("button", { name: "Send message" });
    await send.click();
    await expect(page.getByText("Write a thread key, or pick New thread.")).toBeVisible();
    expect(sent).toHaveLength(0);

    await page.getByRole("textbox", { name: "Thread key" }).fill("deploy-42");
    await send.click();
    await expect(verdictOf(page)).toContainText("same thread key");
    expect(sent[0].url()).toBe(
      `${WEBHOOK_URL}&messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`
    );
    expect(sent[0].postDataJSON()).toEqual({
      text: "This is a test message.",
      thread: { threadKey: "deploy-42" },
    });

    // Pasted JSON goes as written, with the key added.
    await page.getByRole("radio", { name: /Reply only/ }).click();
    await page.getByRole("tab", { name: "JSON" }).click();
    await page.getByRole("textbox", { name: "JSON body" }).fill('{"text": "From JSON"}');
    await send.click();
    await expect(verdictOf(page)).toContainText("Message posted");
    expect(sent).toHaveLength(2);
    expect(sent[1].url()).toBe(`${WEBHOOK_URL}&messageReplyOption=REPLY_MESSAGE_OR_FAIL`);
    expect(sent[1].postDataJSON()).toEqual({
      text: "From JSON",
      thread: { threadKey: "deploy-42" },
    });
  });

  test("says what 400, 403, 404 and 429 mean, and holds after a 429", async ({ page }) => {
    let answer = {
      status: 403,
      body: googleError(
        403,
        "PERMISSION_DENIED",
        "Permission denied to perform the requested action on the specified resource, or the resource doesn't exist."
      ),
    };
    await stub(page, (route) =>
      route.fulfill({
        status: answer.status,
        contentType: "application/json; charset=UTF-8",
        headers: CORS,
        body: answer.body,
      })
    );
    await page.goto("/tools/google-chat-webhook-tester");
    await page.getByRole("textbox", { name: "Webhook URL" }).fill(WEBHOOK_URL);
    const send = page.getByRole("button", { name: "Send message" });
    const verdict = verdictOf(page);

    await send.click();
    await expect(verdict).toContainText("Permission denied (403)");
    await expect(page.getByTestId("tool-answer")).toContainText("PERMISSION_DENIED");
    // A refused message gets no next step.
    await expect(page.getByTestId("tool-next-step")).toHaveCount(0);

    answer = {
      status: 400,
      body: googleError(
        400,
        "INVALID_ARGUMENT",
        "API key not valid. Please pass a valid API key.",
        [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }]
      ),
    };
    await send.click();
    await expect(verdict).toContainText("Invalid key (400)");

    answer = {
      status: 404,
      body: googleError(404, "NOT_FOUND", "Requested entity was not found."),
    };
    await page.getByRole("radio", { name: /Reply only/ }).click();
    await page.getByRole("textbox", { name: "Thread key" }).fill("no-such-thread");
    await send.click();
    await expect(verdict).toContainText("No thread to reply to (404)");

    answer = {
      status: 429,
      body: googleError(429, "RESOURCE_EXHAUSTED", "Quota exceeded", [
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "2s" },
      ]),
    };
    await send.click();
    await expect(verdict).toContainText("Too many requests (429)");
    await expect(send).toBeDisabled();
    await expect(page.getByTestId("tool-send-wait")).toContainText("Slow down");
    await expect(send).toBeEnabled({ timeout: 5_000 });
    await expect(page.getByTestId("tool-send-wait")).toHaveCount(0);
  });

  test("refuses anything that is not a Google Chat webhook URL before sending", async ({
    page,
  }) => {
    const sent = await stub(page, (route) => route.abort());
    await page.goto("/tools/google-chat-webhook-tester");
    const url = page.getByRole("textbox", { name: "Webhook URL" });
    const send = page.getByRole("button", { name: "Send message" });

    await send.click();
    await expect(page.getByText("Paste a Google Chat webhook URL.")).toBeVisible();

    await url.fill(`https://chat.google.com/room/${SPACE}`);
    await send.click();
    await expect(page.getByText(/link to a space in Chat/)).toBeVisible();

    await url.fill("https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXX");
    await send.click();
    await expect(page.getByText(/Use the Slack webhook tester/)).toBeVisible();

    await url.fill(WEBHOOK_URL.replace(`&token=${TOKEN}`, ""));
    await send.click();
    await expect(page.getByText(/no token= part/)).toBeVisible();

    await url.fill(WEBHOOK_URL);
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("");
    await send.click();
    await expect(page.getByText(/Google refuses an empty message/)).toBeVisible();
    expect(sent).toHaveLength(0);
  });

  test("says so when no answer comes back", async ({ page }) => {
    await stub(page, (route) => route.abort());
    await page.goto("/tools/google-chat-webhook-tester");
    await page.getByRole("textbox", { name: "Webhook URL" }).fill(WEBHOOK_URL);
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(verdictOf(page)).toContainText("No answer from Google");
    await expect(page.getByTestId("tool-curl")).toContainText("token=HIDDEN");
  });
});
