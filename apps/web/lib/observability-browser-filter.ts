/**
 * Which browser errors are worth reporting, shared by the PostHog and StatOSS
 * reports. Errors that are not ours (browser extensions, cross-origin
 * scripts, a link scanner's browser, a dropped connection, a stale tab after
 * a deploy) are noise.
 */

/** Messages that say the network, the browser or a stale tab failed, not our code. */
const NOISE = [
  /^Script error\.?$/,
  /ResizeObserver loop/,
  /^Failed to fetch$/,
  /^NetworkError when attempting to fetch resource\.?$/,
  /^Load failed$/,
  /^The operation was aborted\.?$/,
  /^Loading (CSS )?chunk [\w-]+ failed/,
  /the module factory is not available/,
  // Microsoft's link scanners (Outlook Safe Links, Bing) open pages in a
  // CefSharp browser whose own .NET bridge rejects with this string.
  /Object Not Found Matching Id:\d+, MethodName:\w+, ParamCount:\d+/,
];
const NOISE_TYPES = new Set(["AbortError", "ChunkLoadError"]);
const EXTENSION = /^(chrome|moz|safari|safari-web|ms-browser)-extension:\/\//;

/** An exception as StatOSS and PostHog both send it; only the parts read here. */
export interface ReportedException {
  type?: string;
  value?: string;
  stacktrace?: { frames?: { abs_path?: string; filename?: string }[] } | null;
}

/** True for an error about something other than our code. */
export function isNoise(exceptions: ReportedException[]): boolean {
  for (const exception of exceptions) {
    if (NOISE_TYPES.has(exception.type ?? "")) return true;
    if (NOISE.some((pattern) => pattern.test(exception.value ?? ""))) return true;
    const files = (exception.stacktrace?.frames ?? [])
      .map((frame) => frame.abs_path ?? frame.filename ?? "")
      .filter(Boolean);
    // Frames, and none from our own bundles: an extension or a third-party script.
    if (files.length > 0 && !files.some((file) => file.includes("/_next/"))) return true;
    if (files.some((file) => EXTENSION.test(file))) return true;
  }
  return false;
}

const HYDRATION_MISMATCH = /Minified React error #418\b|^Hydration failed\b/;

/** True for React's report that the server HTML did not match the first client render. */
export function isHydrationMismatch(exceptions: ReportedException[]): boolean {
  return exceptions.some((exception) => HYDRATION_MISMATCH.test(exception.value ?? ""));
}
