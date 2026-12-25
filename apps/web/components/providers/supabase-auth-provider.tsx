"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { createClient } from "@/lib/supabase/client";
import { clearPendingUser, reportAuthenticatedUser } from "@/lib/analytics";
import { endAccountConsentSession } from "@/lib/analytics-account-consent";
import { rememberDefaultEndpoint } from "@/lib/default-endpoint";
import { loadSession, startSessionChecks } from "@/lib/session-check";
import type { User, Session } from "@supabase/supabase-js";

interface AuthContextValue {
  user: User | null;
  session: Session | null;
  isLoading: boolean;
  isAuthenticated: boolean;
}

// Module-level auth store shared by every useAuth() consumer. Pages mount
// several auth-aware CTAs at once; a single getSession() call and a single
// onAuthStateChange subscription serve all of them for the app's lifetime.
const INITIAL_STATE: AuthContextValue = {
  user: null,
  session: null,
  isLoading: true,
  isAuthenticated: false,
};

let authState: AuthContextValue = INITIAL_STATE;
const storeListeners = new Set<() => void>();
let authListenerStarted = false;
// The page load's check with GoTrue has settled (useSessionChecked). Kept out
// of the snapshot above so its one change re-renders only RequireAuth.
let sessionChecked = false;

function setAuthSession(session: Session | null) {
  // A signed-in session that ended, or became another account's: the
  // analytics choice synced or given in this tab was the former account's.
  const previousUserId = authState.user?.id;
  if (previousUserId && previousUserId !== session?.user?.id) endAccountConsentSession();
  // Whoever signs in here next opens an endpoint of their own.
  if (!session || (previousUserId && previousUserId !== session.user?.id)) {
    rememberDefaultEndpoint(undefined);
  }
  authState = {
    session,
    user: session?.user ?? null,
    isLoading: false,
    isAuthenticated: !!session?.user,
  };
  storeListeners.forEach((listener) => listener());
  if (authState.user) reportAuthenticatedUser(authState.user);
  // A session that ends without a sign-out click must not be identified on a later accept.
  else clearPendingUser();
}

function startAuthListener() {
  if (authListenerStarted || typeof window === "undefined") return;
  authListenerStarted = true;

  const supabase = createClient();
  // A session ended elsewhere signs the page out once GoTrue says so: checked
  // when the page loads with one, and when our API refuses a request
  // (lib/session-check.ts; the proxy only refreshes an expired session).
  const checkSession = startSessionChecks(supabase.auth, window, () => !!authState.session);

  // Get initial session, then check it.
  void loadSession({
    getSession: async () => (await supabase.auth.getSession()).data.session,
    setSession: setAuthSession,
    check: checkSession,
    markChecked: () => {
      sessionChecked = true;
      storeListeners.forEach((listener) => listener());
    },
  });

  // Listen for auth state changes (login, logout, token refresh).
  // Intentionally never unsubscribed: the store outlives any one component.
  supabase.auth.onAuthStateChange((_event, session) => {
    setAuthSession(session);
  });
}

function subscribe(listener: () => void) {
  startAuthListener();
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

function getSnapshot(): AuthContextValue {
  return authState;
}

function getServerSnapshot(): AuthContextValue {
  return INITIAL_STATE;
}

/**
 * Kept for API compatibility — auth state now lives in a module-level store,
 * so this wrapper no longer provides anything. useAuth() works anywhere.
 */
export function SupabaseAuthProvider({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

export function useAuth(): AuthContextValue {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/**
 * Boolean-only selector for consumers that just need isAuthenticated — e.g. the
 * marketing CTAs mounted several-per-page. The snapshot is a primitive, so
 * useSyncExternalStore skips re-rendering on auth events that don't flip the
 * boolean (token refresh, focus-triggered revalidation).
 */
export function useIsAuthenticated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => authState.isAuthenticated,
    () => false
  );
}

/**
 * Whether the page load's check with GoTrue has settled (or there was no
 * session to check): until then a session from the cookie may be one that
 * ended elsewhere, which RequireAuth treats as never signed in on this page.
 */
export function useSessionChecked(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => sessionChecked,
    () => false
  );
}
