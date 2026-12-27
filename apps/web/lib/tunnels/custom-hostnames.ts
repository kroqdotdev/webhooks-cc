import { serverEnv } from "@/lib/env";
import { reportError } from "@/lib/observability";

/*
 * Custom hostnames on the preview zone (Cloudflare for SaaS): Cloudflare
 * accepts visitors for a customer's domain, gets and renews its certificate,
 * and sends them to the edge like any preview's, so the zone's cache rule and
 * its CSAM scan cover them too. Off unless the token and the zone are set.
 */

interface Hostname {
  id: string;
  hostname: string;
  status: string;
  ssl: { status: string } | null;
}

export function customHostnamesOn(): boolean {
  const env = serverEnv();
  return Boolean(env.SHARE_CLOUDFLARE_TOKEN && env.SHARE_CLOUDFLARE_ZONE_ID);
}

async function cloudflare<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const env = serverEnv();
  const answer = await fetch(
    `https://api.cloudflare.com/client/v4/zones/${env.SHARE_CLOUDFLARE_ZONE_ID}/custom_hostnames${path}`,
    {
      method,
      headers: {
        authorization: `Bearer ${env.SHARE_CLOUDFLARE_TOKEN}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    }
  );
  const read = (await answer.json().catch(() => null)) as {
    result?: T;
    errors?: { code: number }[];
  } | null;
  if (!answer.ok || !read)
    throw new Error(
      `Cloudflare answered ${answer.status} (${read?.errors?.map((e) => e.code).join(", ")})`
    );
  return read.result as T;
}

async function find(domain: string): Promise<Hostname | undefined> {
  const found = await cloudflare<Hostname[]>(`?hostname=${encodeURIComponent(domain)}`);
  return found.find((h) => h.hostname === domain);
}

const SSL = { method: "http", type: "dv", settings: { min_tls_version: "1.2" } };

/** Has Cloudflare serve the domain, once; whether it does yet (its certificate takes a minute or so). */
export async function addHostname(domain: string): Promise<{ active: boolean }> {
  let host = await find(domain);
  if (!host) host = await cloudflare<Hostname>("", "POST", { hostname: domain, ssl: SSL });
  // Cloudflare gave up on it, its record away or its certificate refused: this has it look again.
  else if (["moved", "deleted"].includes(host.status) || host.ssl?.status.endsWith("_timed_out"))
    host = await cloudflare<Hostname>(`/${host.id}`, "PATCH", { ssl: SSL });
  return { active: host.status === "active" && host.ssl?.status === "active" };
}

/**
 * Stops Cloudflare serving the domain. Never throws: a name lets go of its
 * domain whatever Cloudflare answers. One left there shows no preview, and
 * setting the domain again takes it up.
 */
export async function removeHostname(domain: string): Promise<void> {
  if (!customHostnamesOn()) return;
  try {
    const host = await find(domain);
    if (host) await cloudflare(`/${host.id}`, "DELETE");
  } catch (error) {
    reportError("Failed to remove a custom hostname from Cloudflare", error);
  }
}
