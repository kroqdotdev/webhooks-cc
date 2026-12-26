import { createHmac } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { cnamePointsAt, isReservedDomain, normalizeDomain } from "@/lib/supabase/inbound-domains";
import { tunnelConfig } from "./config";
import { addHostname, removeHostname } from "./custom-hostnames";
import { nameManageRefusal, nameStanding, NAME_NOT_FOUND, type NameRefusal } from "./names";
import type { TunnelPlan } from "./plan";

/*
 * A customer's own domain on a kept name. Its CNAME is the proof: it points
 * at an address under the preview domain that is different for every account
 * (or team), so a record left behind when a domain is removed here never lets
 * another account take it. Nothing is stored until the record is there.
 */

export interface NameDomain {
  domain: string;
  /** What the domain's CNAME record must point at. */
  cname: string;
  /** `dns`: the record is not there yet. `pending`: its certificate is on its way. */
  status: "dns" | "pending" | "active";
}

/** Where the account's (or team's) domains point: any name under the preview domain resolves. */
export function cnameTarget(owner: string): string {
  const config = tunnelConfig()!;
  const id = createHmac("sha256", config.edgeSecret).update(`share-domain|${owner}`).digest("hex");
  return `${id.slice(0, 32)}.${config.previewOrigin.hostname}`;
}

/** The name's row when the account may change it, whatever its plan covers (as for releasing it). */
async function manageableName(userId: string, teamIds: string[], name: string) {
  const { data: row, error } = await createAdminClient()
    .from("tunnel_names")
    .select("user_id, team_id, domain")
    .eq("name", name)
    .maybeSingle();
  if (error) throw error;
  if (!row) return { error: NAME_NOT_FOUND, status: 404 };
  return (await nameManageRefusal(userId, row, teamIds, null)) ?? row;
}

/** False when the name changed hands, team or domain since `row` was read. */
async function store(
  name: string,
  row: { user_id: string; team_id: string | null; domain: string | null },
  domain: string | null
): Promise<boolean> {
  let update = createAdminClient()
    .from("tunnel_names")
    .update({ domain })
    .eq("name", name)
    .eq("user_id", row.user_id);
  update = row.team_id ? update.eq("team_id", row.team_id) : update.is("team_id", null);
  const { data, error } = await (
    row.domain ? update.eq("domain", row.domain) : update.is("domain", null)
  ).select("name");
  if (error) throw error;
  return data.length > 0;
}

/**
 * Puts a domain on a kept name in place of the one it has. Asked again it
 * says how far the domain is, so the same call sets it up and follows it.
 * The plan must cover the name, as for sharing under it.
 */
export async function setNameDomain(
  userId: string,
  plan: TunnelPlan,
  name: string,
  raw: string
): Promise<NameDomain | NameRefusal> {
  const row = await manageableName(userId, plan.teamIds, name);
  if ("error" in row) return row;
  const standing = await nameStanding(userId, plan, name);
  if ("error" in standing) return standing;
  const domain = normalizeDomain(raw);
  const ours = tunnelConfig()!.previewOrigin.hostname;
  // A bare domain such as example.com cannot have a CNAME.
  const bare = domain?.split(".").length === 2;
  // Cloudflare's certificates take 64 characters.
  const long = domain && domain.length > 64;
  if (
    !domain ||
    bare ||
    long ||
    isReservedDomain(domain) ||
    domain === ours ||
    domain.endsWith(`.${ours}`)
  )
    return {
      error: "Give a subdomain of your own of at most 64 characters, such as preview.example.com.",
      status: 400,
    };

  const cname = cnameTarget(row.team_id ?? row.user_id);
  if (!(await cnamePointsAt(domain, cname))) return { domain, cname, status: "dns" };

  const { active } = await addHostname(domain);
  if (row.domain !== domain) {
    // Another name has it: the record now names this account, so it moves,
    // unless that name is a team's and not this member's to change.
    const { data: holder, error } = await createAdminClient()
      .from("tunnel_names")
      .select("name, user_id, team_id, domain")
      .eq("domain", domain)
      .maybeSingle();
    if (error) throw error;
    if (holder) {
      const refusal = await nameManageRefusal(userId, holder, plan.teamIds, null);
      if (refusal?.status === 403) return refusal;
      await store(holder.name, holder, null);
    }
    if (!(await store(name, row, domain)))
      return { error: "That name changed in the meantime. Try again.", status: 409 };
    if (row.domain) await removeHostname(row.domain);
  }
  return { domain, cname, status: active ? "active" : "pending" };
}

/** Takes the domain off a kept name, also one the plan no longer covers. */
export async function clearNameDomain(
  userId: string,
  teamIds: string[],
  name: string
): Promise<{ ok: true } | NameRefusal> {
  const row = await manageableName(userId, teamIds, name);
  if ("error" in row) return row;
  // Not when it moved to another name meanwhile, which needs it there.
  if (row.domain && (await store(name, row, null))) await removeHostname(row.domain);
  return { ok: true };
}

/** The domain a kept name has, if any. */
export async function domainOfName(name: string): Promise<string | null> {
  const { data, error } = await createAdminClient()
    .from("tunnel_names")
    .select("domain")
    .eq("name", name)
    .maybeSingle();
  if (error) throw error;
  return data?.domain ?? null;
}

/** The name a customer's domain shows, or null when no name has it. */
export async function nameAtDomain(domain: string): Promise<string | null> {
  const { data, error } = await createAdminClient()
    .from("tunnel_names")
    .select("name")
    .eq("domain", domain)
    .maybeSingle();
  if (error) throw error;
  return data?.name ?? null;
}
