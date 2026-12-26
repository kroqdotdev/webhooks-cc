import { countSearchRequests } from "@/lib/supabase/search";
import { searchRoute } from "@/lib/search-route";

export async function GET(request: Request) {
  // A count without a term or method is exact. Any other covers what the
  // time budget reached: `exact` says whether that was everything, and
  // `cursor` counts on from there (the counts add up).
  return searchRoute(request, "count", () => async (scope) => {
    const { slices, ...body } = await countSearchRequests(scope);
    const { exact, searchedUntil, cursor } = body;
    return {
      body,
      progress: { complete: exact, searchedUntil, cursor },
      slices,
      results: body.count,
    };
  });
}
