import { authenticateRequestRequireUser } from "@/lib/api-auth";
import {
  listPaginatedRequestsForEndpointByUser,
  parseBodiesParam,
  parseExtractsParam,
  withEmailExtracts,
} from "@/lib/supabase/requests";
import { isRequestKind } from "@/lib/supabase/search";
import { reportError } from "@/lib/observability";

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;

  const { slug } = await params;
  const url = new URL(request.url);

  const limit = url.searchParams.get("limit");
  const cursor = url.searchParams.get("cursor");
  const parsedLimit = limit ? Number(limit) : undefined;

  if (parsedLimit !== undefined && (!Number.isFinite(parsedLimit) || parsedLimit < 1)) {
    return Response.json({ error: "invalid_limit" }, { status: 400 });
  }
  const kind = url.searchParams.get("kind");
  if (kind !== null && !isRequestKind(kind)) {
    return Response.json({ error: "invalid_kind" }, { status: 400 });
  }
  const extracts = parseExtractsParam(url.searchParams.get("extracts"));
  if (extracts === null) {
    return Response.json({ error: "invalid_extracts" }, { status: 400 });
  }
  const bodies = parseBodiesParam(url.searchParams.get("bodies"));
  if (bodies === null) {
    return Response.json({ error: "invalid_bodies" }, { status: 400 });
  }

  try {
    const page = await listPaginatedRequestsForEndpointByUser({
      userId: auth.userId,
      slug,
      limit: parsedLimit,
      cursor: cursor ?? undefined,
      kind: kind ?? undefined,
      bodies,
    });

    if (!page) {
      return Response.json({ error: "not_found", message: "Endpoint not found" }, { status: 404 });
    }

    return Response.json(extracts ? { ...page, items: await withEmailExtracts(page.items) } : page);
  } catch (error) {
    if (error instanceof Error && error.message === "invalid_cursor") {
      return Response.json({ error: "invalid_cursor" }, { status: 400 });
    }

    reportError("Failed to list paginated requests", error);
    return Response.json({ error: "Failed to list paginated requests" }, { status: 500 });
  }
}
