import { createAdminClient } from "@/lib/supabase/admin";
import { fromEdge, notEdge } from "@/lib/tunnels/edge-auth";
import { verifyPassword } from "@/lib/tunnels/password-hash";
import { gateOf } from "@/lib/tunnels/passwords";
import { readBodyFields } from "@/lib/request-validation";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A visitor typed a password on a preview's password page. The answer says
 * whether it is right and, if so, the version the edge binds its cookie to.
 * The edge limits how often a visitor may try.
 */
export async function POST(request: Request) {
  if (!fromEdge(request)) return notEdge();
  // A body that cannot be read counts as an empty one.
  const body = await readBodyFields(request);
  if (
    typeof body.password !== "string" ||
    typeof body.shareId !== "string" ||
    !UUID.test(body.shareId)
  )
    return Response.json({ ok: false });
  const { data: share, error } = await createAdminClient()
    .from("tunnel_shares")
    .select("id, name, user_id, password_hash, password_version")
    .eq("id", body.shareId)
    .eq("kind", "share")
    .is("ended_at", null)
    .maybeSingle();
  if (error) throw error;
  const gate = share ? await gateOf(share) : null;
  if (!gate || !(await verifyPassword(gate.hash, body.password)))
    return Response.json({ ok: false });
  return Response.json({ ok: true, version: gate.version });
}
