import type { Instrumentation } from "next";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("source-map-support/register");

    // Errors and log lines to PostHog when POSTHOG_KEY is set, and to StatOSS with STATOSS_DSN.
    const { startObservability } = await import("./lib/observability-start");
    startObservability();

    // Pre-connect Redis so the first rate-limited request doesn't fall back to in-memory
    const { waitForRedis } = await import("./lib/redis");
    await waitForRedis();

    // Email free users whose quota ran out; opt-in, see QUOTA_EMAILS_ENABLED.
    const { serverEnv } = await import("./lib/env");
    if (serverEnv().QUOTA_EMAILS_ENABLED) {
      const { startQuotaEmailPoller } = await import("./lib/quota-emails");
      startQuotaEmailPoller();
    }

    // One getting-started email per new account; opt-in, see WELCOME_EMAILS_ENABLED.
    if (serverEnv().WELCOME_EMAILS_ENABLED) {
      const { startWelcomeEmailPoller } = await import("./lib/welcome-emails");
      startWelcomeEmailPoller();
    }

    // Send forwarded email (lib/forwarding/worker.ts); see EMAIL_FORWARDING_WORKER.
    if (serverEnv().EMAIL_FORWARDING_WORKER) {
      const { startForwardingWorker } = await import("./lib/forwarding/worker");
      startForwardingWorker();
    }

    // Parse emails for endpoints with layouts (lib/parsing/worker.ts); off with
    // PARSE_WORKER=false. Deliveries of those emails wait for their parse.
    if (process.env.PARSE_WORKER !== "false" && process.env.PARSE_WORKER !== "0") {
      const { startParseWorker } = await import("./lib/parsing/worker");
      startParseWorker();
    }

    // Open and resolve endpoint alerts and send their notices (lib/alerts);
    // off with ALERTS_WORKER=false, like the forwarding worker.
    if (process.env.ALERTS_WORKER !== "false" && process.env.ALERTS_WORKER !== "0") {
      const { startAlertChecker } = await import("./lib/alerts/checker");
      startAlertChecker();
    }

    // End-to-end checks for the status page (lib/status/canary.ts); starts
    // only with STATUS_CANARY_SLUG and a heartbeat URL.
    const { startStatusCanary } = await import("./lib/status/canary");
    startStatusCanary();

    // Delete the stored objects of deleted requests (lib/storage/deleter.ts);
    // starts only when object storage is configured.
    const { startStorageDeleter } = await import("./lib/storage/deleter");
    startStorageDeleter();

    // Look customers' inbound domains up again once a day, lapsing those
    // whose records are gone (lib/supabase/inbound-domains.ts); off with
    // DOMAIN_CHECKER=false.
    if (process.env.DOMAIN_CHECKER !== "false" && process.env.DOMAIN_CHECKER !== "0") {
      const { startDomainChecker } = await import("./lib/supabase/inbound-domains");
      startDomainChecker();
    }

    // Send counted overage to Polar's meter (lib/billing/overage-reporter.ts);
    // starts only when the extra-request products are configured.
    const { startOverageReporter } = await import("./lib/billing/overage-reporter");
    startOverageReporter();

    // Refunds for charges that bought nothing (lib/billing/refunds.ts):
    // prepares held ones for review and refunds pending ones; starts only
    // when Polar is configured.
    const { startRefundWorker } = await import("./lib/billing/refunds");
    startRefundWorker();

    // Agent budget emails that failed or were never sent (a spend a webhook
    // settled, a run that died): lib/billing/agent-budget.ts.
    const { startAgentBudgetEmailPoller } = await import("./lib/billing/agent-budget");
    startAgentBudgetEmailPoller();

    // The preview domain's reputation with Google Web Risk, once a day
    // (lib/tunnels/reputation.ts); starts only with WEB_RISK_API_KEY.
    const { startReputationChecker } = await import("./lib/tunnels/reputation");
    startReputationChecker();

    // Reports of abuse nobody decides: closed after 90 days, a daily digest
    // to staff of those open longer than 7 (lib/abuse/stale.ts).
    const { startStaleReports } = await import("./lib/abuse/stale");
    startStaleReports();

    // Timeouts that ended: GoTrue's ban lifted and the owner told
    // (lib/moderation/timeouts.ts); the database lifts them itself.
    const { startTimeoutNotifier } = await import("./lib/moderation/timeouts");
    startTimeoutNotifier();

    // Support ticket emails (lib/support/notifications.ts) and the ops
    // overview's daily rollups (lib/ops/metrics.ts).
    const { startSupportNotifier } = await import("./lib/support/notifications");
    startSupportNotifier();
    const { startOpsRollups } = await import("./lib/ops/metrics");
    startOpsRollups();

    // Signups and a daily usage snapshot per account to PostHog
    // (lib/analytics-reporter.ts); on in production builds, see ANALYTICS_SERVER.
    const { startAnalyticsReporter } = await import("./lib/analytics-reporter");
    startAnalyticsReporter();
  }
}

export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { reportRequestError } = await import("./lib/observability");
    reportRequestError(error, request, context);
  }
};
