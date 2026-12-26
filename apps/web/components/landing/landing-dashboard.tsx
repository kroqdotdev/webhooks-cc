"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { useCopyWithFeedback } from "@/hooks/use-copy-with-feedback";
import { getWebhookUrl } from "@/lib/constants";
import { TurnedOffNotice } from "@/components/dashboard/turned-off-notice";
import { ErrorBoundary } from "@/components/error-boundary";
import { OAuthSignInButtons } from "@/components/auth/oauth-signin-buttons";
import { SupabaseAuthProvider, useAuth } from "@/components/providers/supabase-auth-provider";
import {
  createGuestDashboardEndpoint,
  fetchGuestDashboardEndpoint,
  fetchGuestDashboardRequests,
  GuestApiError,
  type GuestEndpointRecord,
} from "@/lib/go-dashboard";
import { parseStoredDemoEndpoint } from "@/lib/go-demo-storage";
import { useHumanSignal } from "@/lib/use-human-signal";
import { buildTemplateRequest } from "@/lib/template-send";
import type { Request, RequestSummary } from "@/types/request";
import { trackCTAClick, trackGuestEndpointCreated } from "@/lib/analytics";
import { signUpHref } from "@/lib/signup-source";
import { ArrowRight, Check, Circle, Copy, Mail, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CodeBox } from "@/components/ui/code";

const REQUEST_LIMIT = 25;
const DEMO_ENDPOINT_STORAGE_KEY = "demo_endpoint";
const INTERNAL_TEST_SEND_HEADER = "X-Webhooks-CC-Test-Send";
const DEMO_PROVIDER_SECRET = "mock_webhook_secret";
// Local fallback so refreshes immediately after create still restore the slug.
const EXPIRY_MS = 12 * 60 * 60 * 1000;
const COPY_FEEDBACK_MS = 2000;
const SEND_FEEDBACK_MS = 3000;
const BACKGROUND_SYNC_INTERVAL_MS = 2000;
const REQUEST_SYNC_INTERVAL_MS = 250;
const WATCHDOG_WAITING_MS = 2000;
const WATCHDOG_IDLE_MS = 5000;

const RequestList = dynamic(
  () => import("@/components/dashboard/request-list").then((module) => module.RequestList),
  { ssr: false, loading: () => <PaneLoading label="Loading requests..." /> }
);
const RequestDetail = dynamic(
  () => import("@/components/dashboard/request-detail").then((module) => module.RequestDetail),
  { ssr: false, loading: () => <PaneLoading label="Loading request..." /> }
);
const RequestDetailEmpty = dynamic(
  () => import("@/components/dashboard/request-detail").then((module) => module.RequestDetailEmpty),
  { ssr: false, loading: () => <PaneLoading label="Loading request..." /> }
);

function PaneLoading({ label }: { label: string }) {
  return (
    <div className="h-full flex items-center justify-center text-xs font-bold text-muted-foreground">
      {label}
    </div>
  );
}

function formatRemainingTime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
  }
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

export function LandingDashboard() {
  return (
    <SupabaseAuthProvider>
      <LandingDashboardInner />
    </SupabaseAuthProvider>
  );
}

function LandingDashboardInner() {
  const { isAuthenticated, isLoading } = useAuth();
  const humanSignal = useHumanSignal();

  const [endpointSlug, setEndpointSlug] = useState<string | null>(null);
  const [endpoint, setEndpoint] = useState<GuestEndpointRecord | null>(null);
  const [requests, setRequests] = useState<Request[]>([]);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [timeRemaining, setTimeRemaining] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [storageReady, setStorageReady] = useState(false);
  const [upgradeDismissed, setUpgradeDismissed] = useState(false);

  // Dashboard pane state: mirrors the /go inspector
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [liveMode, setLiveMode] = useState(true);
  const [sortNewest, setSortNewest] = useState(true);
  const [mobileDetail, setMobileDetail] = useState(false);
  const [newCount, setNewCount] = useState(0);
  const [methodFilter, setMethodFilter] = useState<string>("ALL");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const prevRequestCount = useRef(0);
  // Guest request polling state (see refreshRequests below).
  const activeSlugRef = useRef<string | null>(null);
  const requestsInFlightSlug = useRef<string | null>(null);
  const requestsRetryAt = useRef(0);
  const requestsFailures = useRef(0);

  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (searchInput === "") {
      setDebouncedSearch("");
      return;
    }
    searchDebounceRef.current = setTimeout(() => setDebouncedSearch(searchInput), 300);
    return () => clearTimeout(searchDebounceRef.current);
  }, [searchInput]);

  // Gates auto-create to one attempt per arming; clearDemoEndpoint re-arms it so a
  // vanished endpoint self-heals with a fresh one on the next human signal.
  const autoCreateAttempted = useRef(false);
  // Allow only one silent self-heal per mount: a persistent create/read mismatch
  // must surface the error state instead of looping through the create API.
  const selfHealAttempted = useRef(false);

  const clearDemoEndpoint = useCallback((nextError: string | null = null) => {
    setEndpointSlug(null);
    setEndpoint(null);
    setRequests([]);
    setExpiresAt(null);
    setTimeRemaining(null);
    setSelectedId(null);
    setMobileDetail(false);
    setNewCount(0);
    setMethodFilter("ALL");
    setSearchInput("");
    setDebouncedSearch("");
    setCreateError(nextError);
    prevRequestCount.current = 0;
    // Drop any in-flight/stale request poll state so a replacement endpoint
    // starts clean (no inherited backoff, no old-slug response applied).
    activeSlugRef.current = null;
    requestsRetryAt.current = 0;
    requestsFailures.current = 0;
    // Re-arm auto-create only on the silent path: when an error is being
    // surfaced, an immediate re-create would clobber it (and could loop).
    if (nextError === null) {
      autoCreateAttempted.current = false;
    }
    if (typeof window !== "undefined") {
      localStorage.removeItem(DEMO_ENDPOINT_STORAGE_KEY);
    }
  }, []);

  const refreshEndpoint = useCallback(
    async (slug: string) => {
      try {
        const next = await fetchGuestDashboardEndpoint(slug);
        if (!next) {
          // The endpoint vanished server-side (expired or cleaned up).
          if (selfHealAttempted.current) {
            clearDemoEndpoint("Your test endpoint expired. Create a new one.");
          } else {
            selfHealAttempted.current = true;
            clearDemoEndpoint();
          }
          return;
        }
        setEndpoint(next);
        if (next.expiresAt) {
          setExpiresAt(next.expiresAt);
          localStorage.setItem(
            DEMO_ENDPOINT_STORAGE_KEY,
            JSON.stringify({ slug: next.slug, expiresAt: next.expiresAt })
          );
        }
      } catch (error) {
        console.error("Failed to load guest endpoint:", error);
      }
    },
    [clearDemoEndpoint]
  );

  // The catch-up poll ticks every 250 ms; never let ticks for the same endpoint
  // overlap, and back off (500 ms, 1 s, 2 s, ... capped at 5 s) while requests
  // keep failing instead of hammering the guest API at full rate. Responses for
  // an endpoint that was cleared or replaced while the fetch was pending are
  // dropped, so an old slug can never populate the new endpoint's list.
  useEffect(() => {
    activeSlugRef.current = endpointSlug;
  }, [endpointSlug]);
  const refreshRequests = useCallback(async (slug: string) => {
    if (requestsInFlightSlug.current === slug || Date.now() < requestsRetryAt.current) return;
    requestsInFlightSlug.current = slug;
    try {
      const next = await fetchGuestDashboardRequests(slug, REQUEST_LIMIT);
      if (activeSlugRef.current !== slug) return; // stale: endpoint changed meanwhile
      setRequests(next);
      requestsFailures.current = 0;
      requestsRetryAt.current = 0;
    } catch (error) {
      if (activeSlugRef.current !== slug) return; // stale failure: do not penalise the new endpoint
      console.error("Failed to load guest requests:", error);
      requestsFailures.current += 1;
      const delay = Math.min(5000, 250 * 2 ** requestsFailures.current);
      requestsRetryAt.current = Date.now() + delay;
    } finally {
      if (requestsInFlightSlug.current === slug) requestsInFlightSlug.current = null;
    }
  }, []);

  const handleCreateEndpoint = useCallback(async () => {
    // Mark the attempt for every caller (auto-create effect, manual CTA, retry)
    // so the click's own trusted pointer event can't trigger a second create.
    autoCreateAttempted.current = true;
    setIsCreating(true);
    setCreateError(null);
    try {
      const result = await createGuestDashboardEndpoint();
      const expiry = result.expiresAt ?? Date.now() + EXPIRY_MS;
      trackGuestEndpointCreated();
      setEndpointSlug(result.slug);
      setEndpoint(result);
      setRequests([]);
      setExpiresAt(expiry);
      setSelectedId(null);
      localStorage.setItem(
        DEMO_ENDPOINT_STORAGE_KEY,
        JSON.stringify({ slug: result.slug, expiresAt: expiry })
      );
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : "";
      // Refusals that say what to do instead (a bot gate, a network block) are shown as sent.
      const explained =
        error instanceof GuestApiError &&
        (error.code === "automated_client" || error.code === "network_blocked");
      if (
        explained ||
        rawMessage.includes("Too many requests") ||
        rawMessage.includes("Too many active demo endpoints")
      ) {
        setCreateError(rawMessage);
      } else {
        setCreateError("Something went wrong. Please try again.");
      }
    } finally {
      setIsCreating(false);
    }
  }, []);

  // Restore a stored endpoint on mount so refreshes share the same URL.
  useEffect(() => {
    try {
      const stored = parseStoredDemoEndpoint(localStorage.getItem(DEMO_ENDPOINT_STORAGE_KEY));
      if (stored) {
        setEndpointSlug(stored.slug);
        setExpiresAt(stored.expiresAt);
      }
    } catch {
      // localStorage can throw in locked-down browsing modes: start fresh.
    } finally {
      setStorageReady(true);
    }
  }, []);

  // Auto-create a guest endpoint for signed-out visitors, but only after a human
  // input signal, so crawlers rendering the page never consume the ephemeral pool.
  useEffect(() => {
    if (!storageReady || isLoading || endpointSlug || autoCreateAttempted.current) return;
    if (isAuthenticated || humanSignal !== "human") return;
    autoCreateAttempted.current = true;
    void handleCreateEndpoint();
  }, [storageReady, isLoading, endpointSlug, isAuthenticated, humanSignal, handleCreateEndpoint]);

  useEffect(() => {
    if (!endpointSlug) return;
    void refreshEndpoint(endpointSlug);
    void refreshRequests(endpointSlug);
  }, [endpointSlug, refreshEndpoint, refreshRequests]);

  // Countdown until the guest endpoint expires.
  useEffect(() => {
    if (!expiresAt) {
      setTimeRemaining(null);
      return;
    }
    const updateTimer = () => {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) {
        clearDemoEndpoint("Your test endpoint expired. Create a new one.");
        return;
      }
      setTimeRemaining(formatRemainingTime(remaining));
    };
    updateTimer();
    const interval = setInterval(updateTimer, 1000);
    return () => clearInterval(interval);
  }, [clearDemoEndpoint, expiresAt]);

  // Sync model: guest endpoints have no owner, and Realtime endpoint topics are
  // only joinable by the owner or a team member (`can_join_realtime_topic()`),
  // and their captures are not broadcast at all, so an anonymous client never
  // receives an event. The landing page therefore syncs by polling the guest API: a cheap
  // endpoint-row read (watchdog) notices the request counter moving, which arms
  // the catch-up poll below to fetch the new requests.

  // Catch-up poll: only while the endpoint counter says requests exist that we
  // haven't loaded yet.
  useEffect(() => {
    if (!endpoint?.id || !endpointSlug) return;
    // refreshRequests fetches at most REQUEST_LIMIT rows, so compare against the
    // fetchable maximum or the poll would never stop once the counter passes it.
    const fetchable = Math.min(endpoint.requestCount, REQUEST_LIMIT);
    if (fetchable === 0 || requests.length >= fetchable) return;

    void refreshRequests(endpointSlug);
    const interval = window.setInterval(() => {
      void refreshRequests(endpointSlug);
    }, REQUEST_SYNC_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [endpoint?.id, endpoint?.requestCount, endpointSlug, requests.length, refreshRequests]);

  // Refresh when the tab regains focus or visibility.
  useEffect(() => {
    if (!endpoint?.id || !endpointSlug) return;

    const onFocus = () => {
      void refreshEndpoint(endpointSlug);
      void refreshRequests(endpointSlug);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") onFocus();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [endpoint?.id, endpointSlug, refreshEndpoint, refreshRequests]);

  // Slow sync while blurred: background tabs throttle timers anyway, and a
  // blurred tab only needs to be roughly current when it comes back.
  useEffect(() => {
    if (!endpoint?.id || !endpointSlug) return;

    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible" && document.hasFocus()) return;
      void refreshEndpoint(endpointSlug);
      void refreshRequests(endpointSlug);
    }, BACKGROUND_SYNC_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [endpoint?.id, endpointSlug, refreshEndpoint, refreshRequests]);

  // Focused watchdog: the primary sync channel for guests (see above). A single
  // cheap endpoint-row read updates the request counter, which arms the catch-up
  // poll above. Fast while waiting for the first request, slower once requests exist.
  const hasLoadedRequests = requests.length > 0;
  useEffect(() => {
    if (!endpoint?.id || !endpointSlug) return;

    const interval = window.setInterval(
      () => {
        if (document.visibilityState !== "visible" || !document.hasFocus()) return;
        void refreshEndpoint(endpointSlug);
      },
      hasLoadedRequests ? WATCHDOG_IDLE_MS : WATCHDOG_WAITING_MS
    );
    return () => window.clearInterval(interval);
  }, [endpoint?.id, endpointSlug, hasLoadedRequests, refreshEndpoint]);

  // Live mode: select newly arrived requests automatically, or count them.
  useEffect(() => {
    if (requests.length === 0) {
      prevRequestCount.current = 0;
      return;
    }
    const diff = requests.length - prevRequestCount.current;
    if (prevRequestCount.current > 0 && diff > 0) {
      if (liveMode) {
        setSelectedId(requests[0]?._id ?? null);
      } else {
        setNewCount((prev) => prev + diff);
      }
    }
    prevRequestCount.current = requests.length;
  }, [requests, liveMode]);

  useEffect(() => {
    if (requests.length > 0 && !selectedId) {
      setSelectedId(requests[0]!._id);
    }
  }, [requests, selectedId]);

  useEffect(() => {
    if (selectedId && !requests.some((request) => request._id === selectedId)) {
      setSelectedId(null);
    }
  }, [requests, selectedId]);

  const filteredSummaries = useMemo(() => {
    const matchesFilters = (r: Request) => {
      if (methodFilter !== "ALL" && r.method !== methodFilter) return false;
      if (!debouncedSearch) return true;
      const q = debouncedSearch.toLowerCase();
      return (
        r.path.toLowerCase().includes(q) ||
        (r.body?.toLowerCase().includes(q) ?? false) ||
        r._id.toLowerCase().includes(q)
      );
    };
    return requests.filter(matchesFilters).map((r): RequestSummary => ({
      _id: r._id,
      _creationTime: r._creationTime,
      method: r.method,
      path: r.path,
      contentType: r.contentType,
      size: r.size,
      receivedAt: r.receivedAt,
      detectedProvider: r.detectedProvider,
      detectedEvent: r.detectedEvent,
    }));
  }, [requests, methodFilter, debouncedSearch]);

  const displayDetail = useMemo(
    () => requests.find((request) => request._id === selectedId),
    [requests, selectedId]
  );

  const handleSelect = useCallback((id: string) => {
    setSelectedId(id);
    setMobileDetail(true);
  }, []);
  const handleToggleLiveMode = useCallback(() => {
    setLiveMode((prev) => !prev);
    setNewCount(0);
  }, []);
  const handleToggleSort = useCallback(() => setSortNewest((prev) => !prev), []);
  const handleJumpToNew = useCallback(() => {
    if (requests.length === 0) return;
    setSelectedId(requests[0]!._id);
    setNewCount(0);
  }, [requests]);

  const endpointUrl = endpointSlug ? getWebhookUrl(endpointSlug) : null;
  const requestCount = Math.max(endpoint?.requestCount ?? 0, requests.length);
  const remainingRequests = Math.max(0, REQUEST_LIMIT - requestCount);
  const hasRequests = requests.length > 0;

  // Signed-in visitors already have persistent endpoints: send them there. A compact
  // band rather than the tall app frame, which would leave a small card in empty space.
  // data-landing-signed-in lets the hero wrapper drop its viewport height (:has()).
  if (isAuthenticated) {
    return (
      <div data-landing-signed-in className="border-b bg-background px-4 py-10">
        <div className="max-w-3xl mx-auto flex flex-col items-center gap-4 text-center md:flex-row md:justify-between md:text-left">
          <div className="space-y-1">
            <p className="text-lg font-bold">You&apos;re signed in</p>
            <p className="text-sm text-muted-foreground max-w-md">
              Your persistent endpoints live in the dashboard; guest URLs are for first-time
              visitors.
            </p>
          </div>
          <Button
            variant="primary"
            className="inline-block shrink-0"
            render={<Link href="/dashboard" />}
          >
            Go to Dashboard
            <ArrowRight className="inline-block ml-2 h-4 w-4" />
          </Button>
        </div>
      </div>
    );
  }

  if (createError) {
    return (
      <DashboardFrame>
        <div className="flex-1 flex flex-col items-center justify-center gap-4 p-8 text-center">
          <p className="text-lg font-bold">Couldn&apos;t create your webhook URL</p>
          <p className="text-sm text-muted-foreground max-w-sm">{createError}</p>
          <div className="flex items-center gap-3">
            <Button
              variant="primary"
              onClick={() => void handleCreateEndpoint()}
              disabled={isCreating}
            >
              {isCreating ? "Creating..." : "Try again"}
            </Button>
            <Button variant="soft" render={<Link href={signUpHref("page:/")} />}>
              Sign up free instead
            </Button>
          </div>
        </div>
      </DashboardFrame>
    );
  }

  if (!endpointUrl) {
    // No create in flight and no human signal yet (reader who hasn't interacted,
    // or an automated browser): show an honest manual CTA instead of a fake
    // spinner. Any real gesture still auto-creates for regular visitors.
    if (!isCreating && humanSignal !== "human") {
      return (
        <DashboardFrame>
          <div className="relative flex-1 flex">
            {/* A faint picture of the dashboard this button opens, so the first screen
                is not an empty frame. Decorative only. */}
            <div
              aria-hidden
              className="absolute inset-0 flex opacity-40 pointer-events-none select-none"
            >
              <div className="w-full md:w-96 shrink-0 md:border-r md:border-border p-3 space-y-2">
                {/* One readable example row says what the frame will hold. */}
                <div className="flex items-center gap-2 font-mono text-xs">
                  <span className="px-1.5 py-0.5 font-bold rounded-sm bg-method-post/15 text-method-post">
                    POST
                  </span>
                  <span className="flex-1 truncate">/webhooks/stripe</span>
                  <span className="text-muted-foreground">JSON · 1.2 KB</span>
                </div>
                {[0, 1, 2, 3].map((row) => (
                  <div key={row} className="flex items-center gap-2">
                    <div className="bg-muted rounded-sm h-5 w-12" />
                    <div className="bg-muted rounded-sm h-4 flex-1" />
                    <div className="bg-muted rounded-sm h-4 w-14" />
                  </div>
                ))}
              </div>
              <div className="hidden md:block flex-1 p-4 space-y-3">
                <div className="bg-muted rounded-sm h-5 w-1/2" />
                <div className="bg-muted rounded-sm h-4 w-1/3" />
                <div className="bg-muted rounded-sm h-40 w-full" />
              </div>
            </div>
            <Card className="relative my-auto mx-4 sm:mx-auto max-w-sm p-6! text-center space-y-4">
              <p className="text-sm text-muted-foreground">
                {humanSignal === "automated"
                  ? "Your guest URL is one click away: no account, 12 hours of captures."
                  : "Your free guest URL is created the moment you interact with the page, or right now:"}
              </p>
              <Button variant="primary" onClick={() => void handleCreateEndpoint()}>
                Get your webhook URL
              </Button>
            </Card>
          </div>
        </DashboardFrame>
      );
    }

    return (
      <DashboardFrame>
        <div className="flex-1 flex flex-col items-center justify-center gap-3 p-8 text-center">
          <span
            className="h-3 w-3 bg-primary border animate-pulse motion-reduce:animate-none"
            aria-hidden
          />
          <p className="text-sm font-bold text-muted-foreground">Creating your webhook URL...</p>
        </div>
      </DashboardFrame>
    );
  }

  return (
    <DashboardFrame>
      <ErrorBoundary resetKey={endpoint?.id}>
        {/* URL bar: same layout as the real dashboard */}
        <div className="shrink-0 border-b bg-card px-4 py-2.5 flex flex-wrap md:flex-nowrap items-center gap-x-3 gap-y-1.5">
          <span className="font-bold text-sm shrink-0 hidden sm:inline">Your endpoint</span>
          <UrlCopy url={endpointUrl} />
          {/* Email capture needs an account: guest captures are readable by anyone with the slug. */}
          <Link
            href={signUpHref("page:/")}
            onClick={() => trackCTAClick("register")}
            className="hidden lg:inline-flex items-center gap-2 h-8 px-2.5 text-xs text-muted-foreground border border-border border-dashed rounded-md hover:text-foreground hover:bg-muted transition-colors shrink-0"
          >
            <Mail className="h-3 w-3" />
            Sign up to get an email address too
          </Link>
          <div className="flex items-center gap-4 shrink-0 text-xs text-muted-foreground md:ml-auto max-md:w-full">
            <span className="flex items-center gap-1.5">
              <Circle className="h-2 w-2 fill-primary text-primary" />
              <span className="max-sm:hidden">Expires in</span>
              <span className="sm:hidden">Expires</span>{" "}
              <span className="font-mono font-bold text-foreground">{timeRemaining ?? "..."}</span>
            </span>
            <span>
              <span
                className={cn(
                  "font-mono font-bold",
                  remainingRequests <= 10 ? "text-destructive-ink" : "text-foreground"
                )}
              >
                {remainingRequests}
              </span>{" "}
              requests left
            </span>
          </div>
        </div>

        {endpoint?.turnedOff && <TurnedOffNotice />}

        {/* Registration push: appears once the first webhook lands */}
        {hasRequests && !upgradeDismissed ? (
          <div className="shrink-0 border-b bg-primary/10 px-4 py-2.5 flex flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <p className="text-sm font-medium">
              <span className="sm:hidden">Webhook received! Keep this endpoint free:</span>
              <span className="max-sm:hidden">
                Webhook received! One click keeps this endpoint, free: 50 requests/day, unlimited
                endpoints, and full CLI, SDK &amp; MCP access. No credit card.
              </span>
            </p>
            <div className="flex items-center gap-2 shrink-0">
              <OAuthSignInButtons
                redirectTo="/dashboard"
                buttonClassName="h-8 text-xs px-3 w-auto"
                layout="horizontal"
              />
              <button
                onClick={() => setUpgradeDismissed(true)}
                className="p-1 hover:bg-muted transition-colors text-muted-foreground hover:text-foreground"
                aria-label="Dismiss sign-up banner"
              >
                <span className="text-lg leading-none">&times;</span>
              </button>
            </div>
          </div>
        ) : null}

        {/* Dashboard body: split pane like /dashboard */}
        <div className="flex-1 min-h-0">
          {hasRequests ? (
            <>
              <div className="hidden md:flex h-full overflow-hidden">
                <div className="w-80 shrink-0 border-r overflow-hidden">
                  <RequestList
                    requests={filteredSummaries}
                    selectedId={selectedId}
                    onSelect={handleSelect}
                    liveMode={liveMode}
                    onToggleLiveMode={handleToggleLiveMode}
                    sortNewest={sortNewest}
                    onToggleSort={handleToggleSort}
                    newCount={newCount}
                    onJumpToNew={handleJumpToNew}
                    totalCount={requestCount}
                    methodFilter={methodFilter}
                    onMethodFilterChange={setMethodFilter}
                    searchQuery={searchInput}
                    onSearchQueryChange={setSearchInput}
                  />
                </div>
                <div className="flex-1 overflow-hidden">
                  <ErrorBoundary resetKey={selectedId ?? undefined}>
                    {displayDetail ? (
                      <RequestDetail request={displayDetail} />
                    ) : (
                      <RequestDetailEmpty />
                    )}
                  </ErrorBoundary>
                </div>
              </div>

              <div className="md:hidden h-full overflow-hidden flex flex-col">
                {mobileDetail && displayDetail ? (
                  <div className="flex-1 flex flex-col overflow-hidden">
                    <button
                      onClick={() => setMobileDetail(false)}
                      className="border-b px-4 py-2 text-sm font-bold hover:bg-muted cursor-pointer transition-colors shrink-0"
                    >
                      &larr; Back to list
                    </button>
                    <div className="flex-1 overflow-hidden">
                      <ErrorBoundary resetKey={selectedId ?? undefined}>
                        <RequestDetail request={displayDetail} />
                      </ErrorBoundary>
                    </div>
                  </div>
                ) : (
                  <RequestList
                    requests={filteredSummaries}
                    selectedId={selectedId}
                    onSelect={handleSelect}
                    liveMode={liveMode}
                    onToggleLiveMode={handleToggleLiveMode}
                    sortNewest={sortNewest}
                    onToggleSort={handleToggleSort}
                    newCount={newCount}
                    onJumpToNew={handleJumpToNew}
                    totalCount={requestCount}
                    methodFilter={methodFilter}
                    onMethodFilterChange={setMethodFilter}
                    searchQuery={searchInput}
                    onSearchQueryChange={setSearchInput}
                  />
                )}
              </div>
            </>
          ) : endpoint?.turnedOff ? (
            // The notice above says why; nothing to wait for or send.
            <div className="flex-1 flex items-center justify-center p-6 text-sm text-muted-foreground">
              Nothing arrives while this endpoint is turned off.
            </div>
          ) : (
            <WaitingState
              url={endpointUrl}
              onSent={() => {
                if (endpointSlug) void refreshRequests(endpointSlug);
              }}
            />
          )}
        </div>

        {/* Frame footer */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2 bg-muted">
          <p className="text-xs text-muted-foreground font-bold">
            Guest endpoint &middot; no account needed &middot; {REQUEST_LIMIT} requests, 12 hours
          </p>
          <Link
            href="/webhooks"
            className="text-xs sm:text-sm font-bold hover:text-primary transition-colors whitespace-nowrap"
          >
            Works with <span className="max-sm:hidden">Stripe, GitHub, Shopify &amp; </span>30+
            providers
            <ArrowRight className="inline-block ml-1 h-4 w-4" />
          </Link>
        </div>
      </ErrorBoundary>
    </DashboardFrame>
  );
}

function UrlCopy({ url }: { url: string }) {
  const { copy, isCopied } = useCopyWithFeedback(COPY_FEEDBACK_MS);
  const copied = isCopied();

  const handleCopy = () => void copy(url);

  return (
    <div className="flex items-center gap-1.5 min-w-0">
      <code
        // The one string this page hands over: full colour, not muted. Kept out
        // of session recordings, since the URL names the endpoint.
        className="ph-no-capture font-mono text-sm md:text-base font-medium text-foreground truncate cursor-pointer hover:text-primary transition-colors"
        onClick={handleCopy}
        title="Click to copy"
        data-testid="instant-url"
      >
        {url}
      </code>
      <button
        onClick={handleCopy}
        className="p-1.5 hover:bg-muted transition-colors cursor-pointer border rounded-md shrink-0"
        title="Copy URL"
        aria-label="Copy webhook URL"
      >
        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}

/** The receiver's message when it refused a capture from a blocked network, else null. */
async function networkRefusal(response: Response): Promise<string | null> {
  if (response.status !== 403) return null;
  try {
    const body = (await response.json()) as { error?: unknown; message?: unknown };
    if (body.error !== "network_blocked") return null;
    return typeof body.message === "string" && body.message
      ? body.message
      : "Requests from your network can't be captured by guest endpoints.";
  } catch {
    return null;
  }
}

function WaitingState({ url, onSent }: { url: string; onSent?: () => void }) {
  const { copy, isCopied } = useCopyWithFeedback(COPY_FEEDBACK_MS);
  const copied = isCopied();
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  // What the receiver said when it refused the send (a network block).
  const [refusal, setRefusal] = useState<string | null>(null);
  const sentTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (sentTimeoutRef.current) clearTimeout(sentTimeoutRef.current);
    };
  }, []);

  const curlCmd = `curl -X POST ${url} \\\n  -H "Content-Type: application/json" \\\n  -d '{"hello": "world"}'`;

  const handleCopy = () => void copy(curlCmd);

  const finishSend = useCallback(
    async (response: Response | null) => {
      // A network block answers 403 with a message the visitor should read;
      // the receiver allows any origin, so the answer is readable here.
      // Anything else counts as sent (an opaque failure may still have arrived).
      const refused = response ? await networkRefusal(response) : null;
      setRefusal(refused);
      if (refused) {
        setSending(false);
        return;
      }
      setSent(true);
      if (sentTimeoutRef.current) clearTimeout(sentTimeoutRef.current);
      sentTimeoutRef.current = setTimeout(() => setSent(false), SEND_FEEDBACK_MS);
      setSending(false);
      // Eagerly poll for the new request: don't wait for realtime
      setTimeout(() => onSent?.(), 150);
      setTimeout(() => onSent?.(), 500);
    },
    [onSent]
  );

  const handleSendTest = useCallback(async () => {
    setSending(true);
    let response: Response | null = null;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [INTERNAL_TEST_SEND_HEADER]: "1",
        },
        body: JSON.stringify({
          message: "Hello from the browser!",
          timestamp: new Date().toISOString(),
        }),
      });
    } catch {
      // CORS may block the response but the request still reaches the receiver
    } finally {
      await finishSend(response);
    }
  }, [url, finishSend]);

  const handleSendProvider = useCallback(
    async (provider: "stripe" | "github" | "shopify") => {
      setSending(true);
      let response: Response | null = null;
      try {
        const template = await buildTemplateRequest({
          provider,
          secret: DEMO_PROVIDER_SECRET,
          targetUrl: url,
        });
        response = await fetch(url, {
          method: template.method,
          headers: {
            ...template.headers,
            [INTERNAL_TEST_SEND_HEADER]: "1",
          },
          body: template.body,
        });
      } catch {
        // CORS may block the response but the request still reaches the receiver
      } finally {
        await finishSend(response);
      }
    },
    [url, finishSend]
  );

  return (
    <div className="h-full overflow-y-auto">
      <div className="min-h-full px-4 py-8 flex items-center justify-center">
        <div className="max-w-lg w-full text-center space-y-6">
          <div className="flex items-center justify-center gap-3">
            <span className="relative flex h-3 w-3">
              <span className="animate-ping motion-reduce:animate-none absolute inline-flex h-full w-full rounded-full bg-primary opacity-75" />
              <span className="relative inline-flex rounded-full h-3 w-3 bg-primary" />
            </span>
            <p className="font-bold">Waiting for the first request</p>
          </div>

          <Button
            variant="primary"
            className="w-full py-4 text-lg flex items-center justify-center gap-2"
            onClick={() => void handleSendTest()}
            disabled={sending}
          >
            <Send className="h-5 w-5" />
            {sending ? "Sending..." : sent ? "Sent!" : "Send your first webhook"}
          </Button>
          {refusal && (
            <p role="alert" className="text-sm text-destructive-ink">
              {refusal}
            </p>
          )}

          <div className="space-y-2">
            <p className="text-xs font-bold text-muted-foreground">
              Or try a signed provider payload
            </p>
            <div className="flex items-center justify-center gap-2">
              {(["Stripe", "GitHub", "Shopify"] as const).map((provider) => (
                <Button
                  variant="surface"
                  key={provider}
                  className="text-sm py-2 px-4 cursor-pointer"
                  onClick={() =>
                    void handleSendProvider(
                      provider.toLowerCase() as "stripe" | "github" | "shopify"
                    )
                  }
                  disabled={sending}
                >
                  {provider}
                </Button>
              ))}
            </div>
          </div>

          <div className="text-left">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-bold text-muted-foreground">Or use curl</span>
              <button
                onClick={() => void handleCopy()}
                className="text-xs text-muted-foreground hover:text-foreground cursor-pointer flex items-center gap-1 transition-colors"
              >
                {copied ? (
                  <>
                    <Check className="h-3 w-3" /> Copied!
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" /> Copy
                  </>
                )}
              </button>
            </div>
            {/* Focusable, so the keyboard can scroll a line that does not fit. */}
            <CodeBox
              className="ph-no-capture text-sm whitespace-pre overflow-x-auto text-left"
              render={<pre tabIndex={0} aria-label="curl command" />}
            >
              {curlCmd}
            </CodeBox>
          </div>

          <p className="text-xs text-muted-foreground">
            Guest URLs expire after 12 hours. One click with GitHub or Google keeps yours and
            unlocks the full free plan (email and password sign-up works too).
          </p>
        </div>
      </div>
    </div>
  );
}

/** Full-bleed dashboard shell: fills the hero viewport like a real app screen.
 *  Top edge is provided by the title strip above it. */
function DashboardFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="h-full border-b bg-background flex flex-col overflow-hidden">{children}</div>
  );
}
