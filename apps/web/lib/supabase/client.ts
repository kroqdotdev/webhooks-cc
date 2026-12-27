import { createBrowserClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./database";
import { sessionCookieName } from "./session-cookie";

/**
 * The browser's client. The library keeps one per page and answers every call
 * with it (on the server each call makes its own): two on one page would race
 * to refresh the session.
 */
export function createClient(): SupabaseClient<Database> {
  return createBrowserClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    // Named, not derived, so the server's clients (session-cookie.ts) always agree.
    { cookieOptions: { name: sessionCookieName() } }
  );
}
