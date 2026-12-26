import { createAdminClient } from "./admin";

/** The team's role for this user, or null when not a member. */
export async function teamRole(teamId: string, userId: string): Promise<"owner" | "member" | null> {
  const { data, error } = await createAdminClient()
    .from("team_members")
    .select("role")
    .eq("team_id", teamId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return (data?.role as "owner" | "member" | undefined) ?? null;
}
