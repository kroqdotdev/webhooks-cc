import { createClient } from "@supabase/supabase-js";

function client<Db>(url: string | undefined, key: string | undefined) {
  if (!url || !key) {
    throw new Error(
      "The integration suites need SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and NEXT_PUBLIC_SUPABASE_ANON_KEY"
    );
  }
  return createClient<Db>(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}

/**
 * A service-role client. Untyped unless told otherwise, because the web app's
 * `Database` type leaves out functions and tables only other services use.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what supabase-js itself defaults to
export function adminClient<Db = any>() {
  return client<Db>(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
}

/** A client with the browser's key, new each time so no session carries over. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
export function anonClient<Db = any>() {
  return client<Db>(
    process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.SUPABASE_ANON_KEY
  );
}
