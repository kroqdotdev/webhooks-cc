import { test, expect, type Page, type Request, type Route } from "@playwright/test";

/**
 * The Microsoft Teams webhook tester. The workflow hosts are always stubbed:
 * no test ever runs a real workflow. The stubs also prove the page's own
 * Content-Security-Policy lets the request out, since a blocked request never
 * reaches a route.
 */

// Made up, in the real shapes: no workflow has these ids or signatures.
const SIG = "abcDEF123-secretSIGNATURE";
const QUERY = `api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=${SIG}`;
const TEAMS_URL = `https://default00000000000000000000000000.00.environment.api.powerplatform.com/powerautomate/automations/direct/workflows/0123456789abcdef0123456789abcdef/triggers/manual/paths/invoke?${QUERY}`;
const LOGIC_URL = `https://prod-27.westeurope.logic.azure.com:443/workflows/0123456789abcdef0123456789abcdef/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=${SIG}`;
const RETIRED_URL =
  "https://contoso.webhook.office.com/webhookb2/00000000-0000-0000-0000-000000000000@00000000-0000-0000-0000-000000000000/IncomingWebhook/0000/0000";

const CORS = { "access-control-allow-origin": "*" };

// The backstop: any request to a workflow host that no test stubbed is
// aborted, so a test written later cannot run a workflow for real.
const WORKFLOW_HOSTS =
  /^https:\/\/([a-z0-9-]+\.)+(environment\.api\.powerplatform\.com|logic\.azure\.com|webhook\.office\.com)(:443)?\//;
test.beforeEach(async ({ context }) => {
  await context.route(WORKFLOW_HOSTS, (route) => route.abort());
});

function watchRequests(page: Page): Request[] {
  const requests: Request[] = [];
  page.on("request", (request) => requests.push(request));
  return requests;
}

/** Nothing typed reached anywhere but the workflow's host: no other request carries the signature. */
function expectNothingLeaked(requests: Request[], workflowHost: string) {
  for (const request of requests) {
    const url = request.url();
    if (new URL(url).hostname === workflowHost) continue;
    expect(`${url}\n${request.postData() ?? ""}`, `${request.method()} ${url}`).not.toContain(SIG);
  }
}

async function stub(
  page: Page,
  host: RegExp,
  answer: (route: Route, request: Request) => Promise<void>
): Promise<Request[]> {
  const seen: Request[] = [];
  await page.route(host, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") {
      // What both hosts answer to the preflight (checked with curl).
      await route.fulfill({
        status: 200,
        headers: {
          ...CORS,
          "access-control-allow-methods": "GET,POST,PUT,DELETE,PATCH,OPTIONS,HEAD",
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

const POWERPLATFORM = /^https:\/\/[a-z0-9.-]+\.environment\.api\.powerplatform\.com\//;
const LOGIC = /^https:\/\/[a-z0-9.-]+\.logic\.azure\.com(:443)?\//;

test.describe("Microsoft Teams webhook tester", () => {
  test("posts an Adaptive Card in the envelope and explains the 202", async ({ page }) => {
    const requests = watchRequests(page);
    const sent = await stub(page, POWERPLATFORM, (route) =>
      route.fulfill({ status: 202, headers: CORS, body: "" })
    );

    await page.goto("/tools/microsoft-teams-webhook-tester");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Microsoft Teams webhook tester"
    );
    await page.getByRole("textbox", { name: "Workflow webhook URL" }).fill(TEAMS_URL);
    await page.getByRole("textbox", { name: "Title" }).fill("Deploy finished");
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("main is **live**.");
    await page.getByRole("button", { name: "Send message" }).click();

    const verdict = page.getByRole("status");
    await expect(verdict).toContainText("Accepted (202)");
    await expect(verdict).toContainText("not that a message was posted");
    await expect(page.getByTestId("tool-answer")).toHaveText("(no content)");

    // An accepted send gets the next step, with the tool as the sign-up's source.
    const next = page.getByTestId("tool-next-step");
    await expect(next).toContainText("See what your app sends before it reaches Teams");
    await expect(next.getByRole("link", { name: "Sign up free" })).toHaveAttribute(
      "href",
      "/login?mode=sign-up&from=tool%3Amicrosoft-teams-webhook-tester"
    );
    await expect(
      next.getByRole("link", { name: "Forward requests with whk tunnel" })
    ).toHaveAttribute("href", "/docs/cli/tunnel");

    // The curl command hides the signature until asked.
    const curl = page.getByTestId("tool-curl");
    await expect(curl).toContainText("-H 'Content-Type: application/json'");
    await expect(curl).toContainText("sig=[hidden]");
    await expect(curl).not.toContainText(SIG);
    await page.getByRole("button", { name: "Show the signature" }).click();
    await expect(curl).toContainText(`sig=${SIG}`);

    expect(sent).toHaveLength(1);
    expect(sent[0].method()).toBe("POST");
    expect(sent[0].url()).toBe(TEAMS_URL);
    expect(sent[0].headers()["content-type"]).toBe("application/json");
    expect(sent[0].postDataJSON()).toEqual({
      type: "message",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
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
              { type: "TextBlock", text: "main is **live**.", wrap: true },
            ],
          },
        },
      ],
    });

    expect(new URL(page.url()).search).toBe("");
    expectNothingLeaked(requests, new URL(TEAMS_URL).hostname);
  });

  test("explains a refused request and gives no next step", async ({ page }) => {
    let answer = {
      status: 401,
      body: {
        error: {
          code: "WorkflowNotFound",
          message: "The workflow '0123456789abcdef0123456789abcdef' could not be found.",
        },
      } as object,
    };
    await stub(page, POWERPLATFORM, (route) =>
      route.fulfill({
        status: answer.status,
        contentType: "application/json; charset=utf-8",
        headers: CORS,
        body: JSON.stringify(answer.body),
      })
    );
    await page.goto("/tools/microsoft-teams-webhook-tester");
    await page.getByRole("textbox", { name: "Workflow webhook URL" }).fill(TEAMS_URL);
    const send = page.getByRole("button", { name: "Send message" });
    const verdict = page.getByRole("status");

    await send.click();
    await expect(verdict).toContainText("Workflow not found (401)");
    await expect(page.getByTestId("tool-answer")).toContainText('"code": "WorkflowNotFound"');
    await expect(page.getByTestId("tool-next-step")).toHaveCount(0);

    answer = {
      status: 400,
      body: { error: { code: "TriggerInputSchemaMismatch", message: "x" } },
    };
    await send.click();
    await expect(verdict).toContainText("TriggerInputSchemaMismatch (400)");
    await expect(verdict).toContainText("envelope");
  });

  test("holds the send button after a 429", async ({ page }) => {
    await stub(page, POWERPLATFORM, (route) =>
      route.fulfill({ status: 429, headers: CORS, body: "" })
    );
    await page.goto("/tools/microsoft-teams-webhook-tester");
    await page.getByRole("textbox", { name: "Workflow webhook URL" }).fill(TEAMS_URL);
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByRole("status")).toContainText("Throttled (429)");
    await expect(page.getByRole("button", { name: "Send message" })).toBeDisabled();
    await expect(page.getByTestId("tool-send-wait")).toContainText(/send again in \d+ seconds/);
  });

  test("sends pasted JSON as written, and flags a bare card", async ({ page }) => {
    const sent = await stub(page, LOGIC, (route) =>
      route.fulfill({ status: 202, headers: CORS, body: "" })
    );
    await page.goto("/tools/microsoft-teams-webhook-tester");
    // An older logic.azure.com URL is sent, with a note that such URLs moved.
    await page.getByRole("textbox", { name: "Workflow webhook URL" }).fill(LOGIC_URL);
    await expect(page.locator("#teams-url-notes")).toContainText(
      "stopped working on November 30, 2025"
    );

    await page.getByRole("tab", { name: "JSON" }).click();
    const json = page.getByRole("textbox", { name: "JSON body" });
    const card = { type: "AdaptiveCard", version: "1.4", body: [{ type: "TextBlock", text: "a" }] };
    await json.fill(JSON.stringify(card));
    await expect(page.getByText(/This is a bare Adaptive Card/)).toBeVisible();
    await page.getByRole("button", { name: "Wrap in the envelope" }).click();
    await expect(page.getByText(/This is a bare Adaptive Card/)).toHaveCount(0);

    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByRole("status")).toContainText("Accepted (202)");
    expect(sent).toHaveLength(1);
    expect(sent[0].url()).toBe(LOGIC_URL.replace(":443", ""));
    expect(sent[0].postDataJSON()).toEqual({
      type: "message",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          contentUrl: null,
          content: card,
        },
      ],
    });

    await json.fill("{not json");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText(/This is not valid JSON/)).toBeVisible();
    expect(sent).toHaveLength(1);
  });

  test("explains a retired connector URL instead of sending", async ({ page }) => {
    const requests = watchRequests(page);
    await page.goto("/tools/microsoft-teams-webhook-tester");
    const url = page.getByRole("textbox", { name: "Workflow webhook URL" });
    const send = page.getByRole("button", { name: "Send message" });

    await send.click();
    await expect(page.getByText("Paste a Teams Workflows webhook URL.")).toBeVisible();

    await url.fill(RETIRED_URL);
    await send.click();
    await expect(page.getByText(/retired connector-based incoming webhooks/)).toBeVisible();
    await expect(page.getByRole("status")).toHaveCount(0);

    await url.fill("https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXX");
    await send.click();
    await expect(page.getByText(/Use the Slack webhook tester/)).toBeVisible();

    expect(requests.filter((request) => WORKFLOW_HOSTS.test(request.url()))).toHaveLength(0);
  });

  test("says so when no answer can be read, with the curl command", async ({ page }) => {
    await stub(page, POWERPLATFORM, (route) => route.abort());
    await page.goto("/tools/microsoft-teams-webhook-tester");
    await page.getByRole("textbox", { name: "Workflow webhook URL" }).fill(TEAMS_URL);
    await page.getByRole("button", { name: "Send message" }).click();
    const verdict = page.getByRole("status");
    await expect(verdict).toContainText("could not read the workflow's answer");
    await expect(verdict).toContainText("may still have run");
    await expect(page.getByTestId("tool-answer")).toHaveCount(0);
    await expect(page.getByTestId("tool-next-step")).toHaveCount(0);
    await expect(page.getByTestId("tool-curl")).toContainText("environment.api.powerplatform.com");
  });
});
