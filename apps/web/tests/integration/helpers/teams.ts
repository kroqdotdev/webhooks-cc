import { adminClient } from "./clients";

/** Makes a team without a subscription and returns its id. */
export async function createTestTeam(
  ownerId: string,
  options: {
    name?: string;
    members?: string[];
    /** The suite's cleanup list; the id is on it before members are added. */
    track?: string[];
  } = {}
): Promise<string> {
  const admin = adminClient();
  const { data, error } = await admin.rpc("create_team_with_owner", {
    p_user_id: ownerId,
    p_name: options.name ?? "Acme team",
  });
  if (error) throw error;
  if (!data.id) throw new Error(`create_team_with_owner failed: ${data.error}`);
  const teamId: string = data.id;
  options.track?.push(teamId);
  if (options.members?.length) {
    const { error: memberError } = await admin
      .from("team_members")
      .insert(
        options.members.map((userId) => ({ team_id: teamId, user_id: userId, role: "member" }))
      );
    if (memberError) throw memberError;
  }
  return teamId;
}

/**
 * Puts the team on an active subscription whose period starts now, unless
 * `fields` say otherwise. Assigning a seat asks Polar about a team that has a
 * subscription id, so pass `polar_subscription_id: null` where members join.
 */
export async function activateTeam(
  teamId: string,
  seats: number,
  fields: Record<string, unknown> = {}
): Promise<void> {
  const { error } = await adminClient()
    .from("teams")
    .update({
      subscription_status: "active",
      seats,
      request_limit: seats * 100_000,
      requests_used: 0,
      period_start: new Date().toISOString(),
      period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      polar_subscription_id: `sub_test_${teamId}`,
      ...fields,
    })
    .eq("id", teamId);
  if (error) throw error;
}

/** Shares the endpoint with the team, on behalf of its owner `sharedBy`. */
export async function shareEndpoint(
  teamId: string,
  endpointId: string,
  sharedBy: string,
  sharedAt = new Date()
): Promise<void> {
  const { error } = await adminClient().from("team_endpoints").insert({
    team_id: teamId,
    endpoint_id: endpointId,
    shared_by: sharedBy,
    shared_at: sharedAt.toISOString(),
  });
  if (error) throw error;
}
