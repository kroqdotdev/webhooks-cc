import { countSearchRequests, searchRequestPage } from "@/lib/supabase/search";

/** The first page's requests. */
export const searchRequests = async (input: Parameters<typeof searchRequestPage>[0]) =>
  (await searchRequestPage(input)).requests;

/** The count alone. */
export const countRequests = async (input: Parameters<typeof countSearchRequests>[0]) =>
  (await countSearchRequests(input)).count;
