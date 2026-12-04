import { TEMPLATE_PROVIDERS, VERIFY_PROVIDERS } from "@webhooks-cc/sdk";

/**
 * How many providers the SDK signs test webhooks for, and how many of them it
 * verifies. Pages say these numbers rather than writing their own, so a new
 * provider in the SDK catalog updates every page at once. Server code only:
 * the SDK stays out of client bundles.
 */
export const TEMPLATE_PROVIDER_COUNT = TEMPLATE_PROVIDERS.length;
export const VERIFY_PROVIDER_COUNT = VERIFY_PROVIDERS.length;
