// Keeps machine-translated pages from crashing React; must run before hydration.
import { startTranslationGuard } from "./lib/translated-page";
// Browser errors to PostHog when NEXT_PUBLIC_POSTHOG_KEY was set at build time.
import { startBrowserErrorCapture } from "./lib/observability-browser-posthog";

startTranslationGuard();
startBrowserErrorCapture();
