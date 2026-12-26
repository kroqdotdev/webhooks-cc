import { searchRequestPage } from "@/lib/supabase/search";
import { searchRoute } from "@/lib/search-route";

/** A non-negative number, undefined when absent, null when it is neither. */
function optionalNumber(raw: string | null): number | null | undefined {
  if (raw === null) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export async function GET(request: Request) {
  return searchRoute(request, "list", (params) => {
    // Search always answers with bodies; refused rather than ignored, so a
    // caller that counts on a small answer finds out.
    const bodies = params.get("bodies");
    if (bodies !== null && bodies !== "true") {
      return Response.json(
        {
          error: "invalid_bodies",
          message: "Search always returns bodies: leave out the bodies parameter.",
        },
        { status: 400 }
      );
    }
    const limit = optionalNumber(params.get("limit"));
    if (limit === null) return Response.json({ error: "invalid_limit" }, { status: 400 });
    const offset = optionalNumber(params.get("offset"));
    if (offset === null) return Response.json({ error: "invalid_offset" }, { status: 400 });
    const order = params.get("order") === "asc" ? "asc" : "desc";

    // The body stays the array older clients read.
    return async (scope) => {
      const page = await searchRequestPage({ ...scope, limit, offset, order });
      return {
        body: page.requests,
        progress: page,
        slices: page.slices,
        results: page.requests.length,
      };
    };
  });
}
