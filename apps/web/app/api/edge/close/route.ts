import { fromEdge, notEdge } from "@/lib/tunnels/edge-auth";
import { closeShare } from "@/lib/tunnels/shares";
import { readBodyFields } from "@/lib/request-validation";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The edge says a run has closed, and why. */
export async function POST(request: Request) {
  if (!fromEdge(request)) return notEdge();
  // A body that cannot be read counts as an empty one.
  const body = await readBodyFields(request);
  if (typeof body.shareId !== "string" || !UUID.test(body.shareId))
    return Response.json({ error: "Missing shareId." }, { status: 400 });
  await closeShare(body.shareId, typeof body.reason === "string" ? body.reason : "closed");
  return Response.json({ ok: true });
}
