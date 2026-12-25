import { authenticateRequestRequireUser } from "@/lib/api-auth";
import {
  clearRequestsForEndpointByUser,
  listRequestChangesForEndpointByUser,
  listRequestsForEndpointByUser,
  parseBodiesParam,
  parseExtractsParam,
  withEmailExtracts,
} from "@/lib/supabase/requests";
import { isRequestKind } from "@/lib/supabase/search";
import { decodeHeld } from "@/lib/recent-requests";
import { reportError } from "@/lib/observability";
import { answerWait, parseWaitParam } from "@/lib/waits/respond";
import { holdingSwitch } from "@/lib/waits/switch";

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;

  const { slug } = await params;
  const url = new URL(request.url);

  // Read before anything answers, so that every way this route lists requests
  // (the plain list, `have` and whatever comes next) can honour it: each one
  // must pass `bodies` on, and route.test.ts checks that they do.
  const bodies = parseBodiesParam(url.searchParams.get("bodies"));
  if (bodies === null) {
    return Response.json({ error: "invalid_bodies" }, { status: 400 });
  }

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
  const waitMs = parseWaitParam(url.searchParams.get("wait"));
  if (Number.isNaN(waitMs)) {
    return Response.json({ error: "invalid_wait" }, { status: 400 });
  }

  // The dashboard's live refresh: it names the requests it holds and gets the
  // rest of the newest page, with what changed on the held ones.
  const have = url.searchParams.get("have");
  const held = have === null ? null : decodeHeld(have);
  if (have !== null && held === null) {
    return Response.json({ error: "invalid_have" }, { status: 400 });
  }
  // That refresh answers at once, whatever it asks to wait.
  if (waitMs !== null && held === null && (await holdingSwitch()) === "on") {
    return answerWait({
      request,
      userId: auth.userId,
      slug,
      since: parsedSince,
      limit: parsedLimit,
      kind: kind ?? undefined,
      view: { bodies, extracts },
      waitMs,
      cursor: url.searchParams.get("cursor"),
    });
  }

  try {
    const input = {
      userId: auth.userId,
      slug,
      limit: parsedLimit,
      since: parsedSince,
      kind: kind ?? undefined,
      bodies,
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

    const data = await listRequestsForEndpointByUser(input);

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
