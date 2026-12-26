import { createAdminClient } from "./admin";
import { inChunks } from "./in-chunks";

/** Accounts' emails by id. Nulls are skipped, and an account that is gone has no entry. */
export async function userEmails(
  ids: readonly (string | null | undefined)[]
): Promise<Map<string, string>> {
  const admin = createAdminClient();
  const users = await inChunks(
    ids.filter((id): id is string => !!id),
    (chunk) => admin.from("users").select("id, email").in("id", chunk)
  );
  return new Map(users.map((user) => [user.id, user.email]));
}
