import { publicEnv, serverEnv } from "@/lib/env";
import { createAdminClient } from "@/lib/supabase/admin";
import { tunnelConfig } from "@/lib/tunnels/config";
import { nameAtDomain } from "@/lib/tunnels/domains";
import { previewNameOf } from "@/lib/tunnels/name-rules";

/*
 * What a report of abuse is about, from the address the reporter pasted:
 * a shared preview (at sharehooks.cc or its customer's own domain), a
 * capture endpoint by its URL (go.webhooks.cc/w/<slug> and anything under it), an address it receives
 * mail at (<slug>@mailhooks.cc, with or without a +tag), or an address at a
 * customer's verified inbound domain, resolved the way the receiver routes
 * mail to it.
 */

const SLUG = /^[a-z0-9_-]{1,50}$/;

export type ParsedAddress =
  | { kind: "preview"; name: string }
  /** Some other site: a preview at its customer's domain, or none of ours. */
  | { kind: "other_site"; host: string }
  | { kind: "capture_url"; slug: string }
  | { kind: "capture_email"; slug: string }
  | { kind: "domain_email"; domain: string; local: string };

export interface AddressHosts {
  /** The receiver's origin, NEXT_PUBLIC_WEBHOOK_URL (https://go.webhooks.cc). */
  captureOrigin: string;
  /** The capture mail domain (mailhooks.cc). */
  captureDomain: string;
  /** The preview domain, or null when sharing is not configured. */
  previewHost: string | null;
}

const EMAIL = /^([^\s@/<>]+)@([^\s@/<>]+)$/;

/** The domain without trailing dots, in one pass (a regex anchored at the end is quadratic on a run of dots). */
function trimTrailingDots(domain: string): string {
  let end = domain.length;
  while (end > 0 && domain[end - 1] === ".") end--;
  return domain.slice(0, end);
}

/** Reads an address without looking anything up; null when it is none of ours. */
export function parseReportedAddress(input: string, hosts: AddressHosts): ParsedAddress | null {
  let value = input.trim();
  if (!value || value.length > 2000) return null;
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1).trim();
  value = value.replace(/^mailto:/i, "");

  const email = EMAIL.exec(value);
  if (email) {
    const at = trimTrailingDots(email[2].toLowerCase());
    // The local part without its tag, lowercase, as the receiver reads it.
    const local = email[1].split("+")[0].toLowerCase();
    if (!local || !at.includes(".")) return null;
    if (at === hosts.captureDomain.toLowerCase()) {
      return SLUG.test(local) ? { kind: "capture_email", slug: local } : null;
    }
    return { kind: "domain_email", domain: at, local };
  }

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (hosts.previewHost) {
    const name = previewNameOf(url.href, hosts.previewHost);
    if (name) return { kind: "preview", name };
  }
  if (url.host.toLowerCase() !== new URL(hosts.captureOrigin).host.toLowerCase())
    return hosts.previewHost ? { kind: "other_site", host: trimTrailingDots(url.hostname) } : null;
  const path = /^\/w\/([^/?#]+)(?:\/|$)/.exec(url.pathname);
  if (!path) return null;
  let slug: string;
  try {
    slug = decodeURIComponent(path[1]).toLowerCase();
  } catch {
    return null;
  }
  return SLUG.test(slug) ? { kind: "capture_url", slug } : null;
}

export function addressHosts(): AddressHosts {
  return {
    captureOrigin: new URL(publicEnv().NEXT_PUBLIC_WEBHOOK_URL).origin,
    captureDomain: serverEnv().EMAIL_CAPTURE_DOMAIN,
    previewHost: tunnelConfig()?.previewOrigin.host ?? null,
  };
}

export type ReportTarget =
  | { target: "preview"; name: string }
  | {
      target: "endpoint";
      slug: string;
      endpointId: string;
      /** The owner, or null for a guest or agent sandbox endpoint. */
      userId: string | null;
    };

export type TargetProblem = "not_ours" | "unknown_endpoint";

/**
 * The preview or endpoint an address points at, or why it points at none:
 * `not_ours` (no address webhooks.cc serves) or `unknown_endpoint` (ours,
 * but no endpoint has it now).
 */
export async function resolveReportTarget(
  input: string,
  hosts: AddressHosts = addressHosts()
): Promise<ReportTarget | { problem: TargetProblem }> {
  const parsed = parseReportedAddress(input, hosts);
  if (!parsed) return { problem: "not_ours" };
  if (parsed.kind === "preview") return { target: "preview", name: parsed.name };
  if (parsed.kind === "other_site") {
    const name = await nameAtDomain(parsed.host);
    return name ? { target: "preview", name } : { problem: "not_ours" };
  }

  const admin = createAdminClient();
  let slug: string;
  if (parsed.kind === "domain_email") {
    const { data, error } = await admin.rpc("resolve_inbound_recipient", {
      p_domain: parsed.domain,
      p_local: parsed.local,
    });
    if (error) throw error;
    const answer = (data ?? {}) as { status?: string; slug?: string };
    if (answer.status === "relay_denied") return { problem: "not_ours" };
    if (answer.status !== "ok" || !answer.slug) return { problem: "unknown_endpoint" };
    slug = answer.slug;
  } else {
    slug = parsed.slug;
  }

  const { data: endpoint, error } = await admin
    .from("endpoints")
    .select("id, slug, user_id")
    .eq("slug", slug)
    .maybeSingle();
  if (error) throw error;
  if (!endpoint) return { problem: "unknown_endpoint" };
  return {
    target: "endpoint",
    slug: endpoint.slug,
    endpointId: endpoint.id,
    userId: endpoint.user_id,
  };
}

/**
 * The reported thing as a reporter is told about it: rebuilt from the
 * checked slug or name, never from what they typed, so a report cannot carry
 * a stranger's text to an inbox in our name. An address at a customer's own
 * domain is not rebuilt, since its endpoint's slug is not the reporter's to
 * learn.
 */
export function reportedAddress(
  report: { target: string; url: string; name: string | null; slug: string | null },
  hosts: AddressHosts,
  previewUrl: (name: string) => string | null
): string {
  const fallback = "the address you reported";
  if (report.target === "preview") return (report.name && previewUrl(report.name)) || fallback;
  if (!report.slug) return fallback;
  const parsed = parseReportedAddress(report.url, hosts);
  if (parsed?.kind === "capture_url") {
    return `${hosts.captureOrigin}/w/${report.slug}`;
  }
  if (parsed?.kind === "capture_email") return `${report.slug}@${hosts.captureDomain}`;
  return fallback;
}
