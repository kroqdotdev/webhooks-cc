import { authenticateRequestRequireUser } from "@/lib/api-auth";
import {
  clearRequestsForEndpointByUser,
  listRequestChangesForEndpointByUser,
  listRequestsForEndpointByUser,
  parseExtractsParam,
  withEmailExtracts,
} from "@/lib/supabase/requests";
import { isRequestKind } from "@/lib/supabase/search";
import { decodeHeld } from "@/lib/recent-requests";
import { reportError } from "@/lib/observability";

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;

  const { slug } = await params;
  const url = new URL(request.url);

  const limit = url.searchParams.get("limit");
  const since = url.searchParams.get("since");
  const parsedLimit = limit ? Number(limit) : undefined;
  const parsedSince = since ? Number(since) : undefined;

  if (parsedLimit !== undefined && (!Number.isFinite(parsedLimit) || parsedLimit < 1)) {
    return Response.json({ error: "invalid_limit" }, { status: 400 });
  }
  if (parsedSince !== undefined && (!Number.isFinite(parsedSince) || parsedSince < 0)) {
    return Response.json({ error: "invalid_since" }, { status: 400 });
  }
  const kind = url.searchParams.get("kind");
  if (kind !== null && !isRequestKind(kind)) {
    return Response.json({ error: "invalid_kind" }, { status: 400 });
  }
  const extracts = parseExtractsParam(url.searchParams.get("extracts"));
  if (extracts === null) {
    return Response.json({ error: "invalid_extracts" }, { status: 400 });
  }

  // `bodies=false` leaves out what was sent, for a list that only names requests.
  const bodies = url.searchParams.get("bodies");
  if (bodies !== null && bodies !== "true" && bodies !== "false") {
    return Response.json({ error: "invalid_bodies" }, { status: 400 });
  }

  // The dashboard's live refresh: it names the requests it holds and gets the
  // rest of the newest page, with what changed on the held ones.
  const have = url.searchParams.get("have");
  const held = have === null ? null : decodeHeld(have);
  if (have !== null && held === null) {
    return Response.json({ error: "invalid_have" }, { status: 400 });
  }

  try {
    const input = {
      userId: auth.userId,
      slug,
      limit: parsedLimit,
      since: parsedSince,
      kind: kind ?? undefined,
    };
    if (held) {
      const changes = await listRequestChangesForEndpointByUser({ ...input, held });
      if (!changes) {
        return Response.json(
          { error: "not_found", message: "Endpoint not found" },
          { status: 404 }
        );
      }
      return Response.json(
        extracts ? { ...changes, requests: await withEmailExtracts(changes.requests) } : changes
      );
    }

    const data = await listRequestsForEndpointByUser({ ...input, bodies: bodies !== "false" });

    if (!data) {
      return Response.json({ error: "not_found", message: "Endpoint not found" }, { status: 404 });
    }

    return Response.json(extracts ? await withEmailExtracts(data) : data);
  } catch (error) {
    reportError("Failed to list requests", error);
    return Response.json({ error: "Failed to list requests" }, { status: 500 });
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;

  const { slug } = await params;
  const url = new URL(request.url);
  const beforeRaw = url.searchParams.get("before");
  let before: number | undefined;

  if (beforeRaw !== null) {
    before = Number(beforeRaw);
    if (!Number.isFinite(before) || before < 0) {
      return Response.json({ error: "Invalid before timestamp" }, { status: 400 });
    }
  }

  try {
    const data = await clearRequestsForEndpointByUser({
      slug,
      userId: auth.userId,
      before,
    });

    if (!data) {
      return Response.json({ error: "not_found", message: "Endpoint not found" }, { status: 404 });
    }

    return new Response(null, { status: 204 });
  } catch (error) {
    reportError("Failed to clear requests", error);
    return Response.json({ error: "Failed to clear requests" }, { status: 500 });
  }
}
