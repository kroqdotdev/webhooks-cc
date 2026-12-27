import { reportError } from "@/lib/observability";
import { parseSite, siteOrigin, type SiteKey } from "@/lib/site";
import { createAdminClient } from "./admin";

/**
 * Records the site a person signed in on (users.home_site), so emails sent
 * outside a request link where their session is. Best effort: a sign-in
 * never fails over it.
 */
export async function rememberHomeSite(userId: string, site: SiteKey): Promise<void> {
  try {
    const { error } = await createAdminClient()
      .from("users")
      .update({ home_site: site })
      .eq("id", userId)
      .neq("home_site", site);
    if (error) throw error;
  } catch (error) {
    reportError("[site] could not record the account's site", error);
  }
}

/** The origin an account's emails link to. */
export function homeOrigin(homeSite: string | null | undefined): string {
  return siteOrigin(parseSite(homeSite));
}

/**
 * An account's address and the site its emails link to (homeOrigin()), or
 * null when it has none. A failed read throws: a notice whose owner could
 * not be read is tried again, never dropped as having nobody to go to.
 */
export async function accountContact(
  userId: string
): Promise<{ email: string; homeSite: string | null } | null> {
  const { data, error } = await createAdminClient()
    .from("users")
    .select("email, home_site")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  return data?.email ? { email: data.email, homeSite: data.home_site ?? null } : null;
}

/**
 * The origin of the site an account last signed in on (users.home_site), for
 * a browser sent back outside a request of theirs, such as the page Polar
 * returns a checkout link's payer to. A missing account reads as webhooks.cc.
 */
export async function accountHomeOrigin(userId: string): Promise<string> {
  const { data, error } = await createAdminClient()
    .from("users")
    .select("home_site")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  return homeOrigin(data?.home_site);
}
