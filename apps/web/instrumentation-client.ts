// Keeps machine-translated pages from crashing React; must run before hydration.
import { startTranslationGuard } from "./lib/translated-page";
// Browser errors to PostHog when NEXT_PUBLIC_POSTHOG_KEY was set at build time.
import { startBrowserErrorCapture } from "./lib/observability-browser-posthog";

startTranslationGuard();
startBrowserErrorCapture();

// The dashboard's first reads, before React starts. Imported there only, so no
// other page carries the code; if it fails, the page reads for itself.
if (window.location.pathname === "/dashboard") {
  import("./lib/dashboard-early-reads").then((early) => early.startEarlyReads()).catch(() => {});
}
