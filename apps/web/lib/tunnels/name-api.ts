import { createAdminClient } from "@/lib/supabase/admin";
import { inChunks } from "@/lib/supabase/in-chunks";
import { previewUrl } from "./config";
import type { UsableName } from "./names";

/** A kept name as the API shows it (GET /api/tunnel-names). */
export interface ApiName {
  name: string;
  url: string | null;
  team: { id: string; name: string } | null;
  reservedBy: { id: string; email: string } | null;
  mine: boolean;
  password: boolean;
  /** Its own domain (PUT /api/tunnel-names/{name}/domain), if it has one. */
  domain: string | null;
  live: boolean;
  /**
   * Whether it can be shared under now: false for one's own names past the
   * plan's count and for names of a team whose subscription ended.
   */
  usable: boolean;
  createdAt: string;
}

export async function apiNames(names: UsableName[]): Promise<ApiName[]> {
  if (names.length === 0) return [];
  const admin = createAdminClient();
  const [teams, live] = await Promise.all([
    inChunks(
      names.map((n) => n.teamId).filter((x): x is string => !!x),
      (ids) => admin.from("teams").select("id, name").in("id", ids)
    ),
    admin
      .from("tunnel_shares")
      .select("name")
      .in(
        "name",
        names.map((n) => n.name)
      )
      .eq("kind", "share")
      .is("ended_at", null),
  ]);
  if (live.error) throw live.error;
  const teamName = new Map(teams.map((t) => [t.id, t.name]));
  const running = new Set((live.data ?? []).map((s) => s.name));
  return names.map((n) => ({
    name: n.name,
    url: previewUrl(n.name),
    team: n.teamId ? { id: n.teamId, name: teamName.get(n.teamId) ?? "" } : null,
    reservedBy: n.reservedBy,
    mine: n.mine,
    password: n.password,
    domain: n.domain,
    live: running.has(n.name),
    usable: n.usable,
    createdAt: n.createdAt,
  }));
}
