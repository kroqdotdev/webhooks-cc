import { test, expect, type Page } from "@playwright/test";

/**
 * Sending from a tool must not move the page when the answer arrives
 * (ResultArea in components/tools/tool-parts.tsx). Measured the way Core Web
 * Vitals does, on a phone, where a result fills most of the screen. Every
 * provider and our own sender are stubbed: nothing is ever sent.
 */

const CORS = { "access-control-allow-origin": "*" };
/** Longer than the 500 ms after a press in which a shift is not counted. */
const ANSWER_AFTER_MS = 800;

const SENDER_ANSWER = {
  sent: true,
  status: 200,
  durationMs: 120,
  headers: [["content-type", "application/json"]],
  body: '{"status":"success"}',
  truncated: false,
  location: null,
  dropped: [],
};

interface Case {
  slug: string;
  field: string;
  value: string;
  button: string;
  stub: string | RegExp;
  body: (url: string) => unknown;
}

// Made up, in the real shapes: none of these exist.
const CASES: Case[] = [
  {
    slug: "discord-webhook-tester",
    field: "Webhook URL",
    value: "https://discord.com/api/webhooks/123456789012345678/abcDEF123_-xyzTOKEN",
    button: "Send message",
    stub: "https://discord.com/**",
    body: () => ({ id: "111", channel_id: "222", content: "Deploy finished" }),
  },
  {
    slug: "slack-webhook-tester",
    field: "Webhook URL",
    value: "https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX",
    button: "Send message",
    stub: "https://hooks.slack.com/**",
    body: () => "ok",
  },
  {
    slug: "microsoft-teams-webhook-tester",
    field: "Workflow webhook URL",
    value:
      "https://prod-27.westeurope.logic.azure.com:443/workflows/0123456789abcdef0123456789abcdef/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=abcDEF123-secretSIGNATURE",
    button: "Send message",
    stub: /^https:\/\/[a-z0-9.-]+\.logic\.azure\.com(:443)?\//,
    body: () => "",
  },
  {
    slug: "google-chat-webhook-tester",
    field: "Webhook URL",
    value:
      "https://chat.googleapis.com/v1/spaces/AAAAtestSpace/messages?key=AIzaFakeKeyForE2eTests_0123456789abcd&token=fakeE2eTokenXyZ-0123%3D",
    button: "Send message",
    stub: "https://chat.googleapis.com/**",
    body: () => ({ name: "spaces/AAAAtestSpace/messages/BBBB.BBBB" }),
  },
  {
    slug: "telegram-webhook-checker",
    field: "Bot token",
    value: "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw",
    button: "Check webhook",
    stub: "https://api.telegram.org/**",
    body: (url) => ({
      ok: true,
      result: url.endsWith("/getMe")
        ? { id: 110201543, is_bot: true, first_name: "Deploy", username: "deploy_bot" }
        : { url: "", has_custom_certificate: false, pending_update_count: 0 },
    }),
  },
  {
    slug: "webhook-sender",
    field: "URL",
    value: "https://example.com/webhook",
    button: "Send webhook",
    stub: "**/api/tools/send",
    body: () => SENDER_ANSWER,
  },
  {
    slug: "zapier-webhook-tester",
    field: "Catch hook URL",
    value: "https://hooks.zapier.com/hooks/catch/1234567/abcd123/",
    button: "Send to Zapier",
    stub: "**/api/tools/send",
    body: () => SENDER_ANSWER,
  },
];

type ShiftWindow = Window & { __shift: number };

async function watchShifts(page: Page) {
  await page.addInitScript(() => {
    const target = window as unknown as ShiftWindow;
    target.__shift = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as (PerformanceEntry & {
        value: number;
        hadRecentInput: boolean;
      })[]) {
        if (!entry.hadRecentInput) target.__shift += entry.value;
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
}

test.use({ viewport: { width: 383, height: 675 }, hasTouch: true, isMobile: true });

test.describe("a tool's page stays still when the answer arrives", () => {
  for (const tool of CASES) {
    test(tool.slug, async ({ page, context }) => {
      // The backstop: whatever the case's stub does not answer goes nowhere.
      await context.route(
        /^https:\/\/([a-z0-9-]+\.)*(discord|slack|telegram|zapier|googleapis|azure)\.(com|org)(:443)?\//,
        (route) => route.abort()
      );
      await page.route(tool.stub, async (route) => {
        const request = route.request();
        // The sender's GET only asks whether it is paused.
        if (tool.stub === "**/api/tools/send" && request.method() === "GET") {
          await route.fulfill({ json: { paused: false } });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, ANSWER_AFTER_MS));
        const body = tool.body(new URL(request.url()).pathname);
        await route.fulfill({
          status: 200,
          contentType: typeof body === "string" ? "text/plain" : "application/json",
          headers: CORS,
          body: typeof body === "string" ? body : JSON.stringify(body),
        });
      });
      await watchShifts(page);

      await page.goto(`/tools/${tool.slug}`);
      await page.getByRole("textbox", { name: tool.field, exact: true }).fill(tool.value);
      const button = page.getByRole("button", { name: tool.button });

      // The first send opens the panel, the second replaces what it shows.
      for (const send of ["first", "second"]) {
        await button.evaluate((element) => element.scrollIntoView({ block: "center" }));
        // Let the scroll and anything before it settle, then count from zero.
        await page.waitForTimeout(600);
        await page.evaluate(() => {
          (window as unknown as ShiftWindow).__shift = 0;
        });
        await button.tap();
        // The room is made at once, before there is anything to show.
        await expect(page.getByTestId("tool-curl")).toHaveCount(0);
        await expect(page.getByTestId("tool-curl")).toBeVisible();
        await page.waitForTimeout(200);
        const shift = await page.evaluate(() => (window as unknown as ShiftWindow).__shift);
        expect(shift, `the ${send} send`).toBeLessThan(0.1);
      }
    });
  }
});
