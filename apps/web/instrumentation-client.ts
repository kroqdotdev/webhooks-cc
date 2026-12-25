// Keeps machine-translated pages from crashing React; must run before hydration.
import { startTranslationGuard } from "./lib/translated-page";
// Browser errors to StatOSS when NEXT_PUBLIC_STATOSS_DSN was set at build time.
import { startBrowserObservability } from "./lib/observability-browser";
// Browser errors to PostHog when NEXT_PUBLIC_POSTHOG_KEY was set at build time.
import { startBrowserErrorCapture } from "./lib/observability-browser-posthog";

startTranslationGuard();
startBrowserObservability();
startBrowserErrorCapture();
