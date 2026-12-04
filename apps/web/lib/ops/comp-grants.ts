import { createAdminClient } from "@/lib/supabase/admin";
import type { CompGrantEndReason, CompGrantKind, CompPlan } from "@/lib/supabase/database";

/*
 * Comp grants (migration 00117): one-time request blocks, parsed-page
 * credits or a complimentary plan that staff give an account or a team
 * without Polar. The database does the work and keeps the record; this
 * reads it for the ops pages and turns the functions' answers into errors
 * written for staff.
 */

/** Requests in one block and pages in one page block, as Polar sells them. */
export const REQUEST_BLOCK = 25_000;
export const PAGE_BLOCK = 1_000;
/** The most blocks one grant gives. */
export const MAX_GRANT_UNITS = 1000;
/** How far ahead a complimentary plan may end. */
export const MAX_COMP_DAYS = 3 * 365;

export interface CompGrant {
  id: string;
  kind: CompGrantKind;
  units: number | null;
  amount: number | null;
  plan: CompPlan | null;
  seats: number | null;
  endsAt: string | null;
  reason: string;
  grantedBy: string | null;
  createdAt: string;
  endedAt: string | null;
  endReason: CompGrantEndReason | null;
  endedBy: string | null;
  takenBack: number | null;
}

export class CompGrantError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
    this.name = "CompGrantError";
  }
}

const COLUMNS =
  "id, kind, units, amount, plan, seats, ends_at, reason, granted_by, created_at, ended_at, end_reason, ended_by, taken_back";

/** How many grants the ops pages list. */
export const GRANT_HISTORY_LIMIT = 100;

/**
 * The grants of an account or a team, newest first, with staff named by
 * email: the latest GRANT_HISTORY_LIMIT, plus the live plan when it is older
 * than those, so the page can always end it.
 */
export async function listCompGrants(owner: {
  userId?: string;
  teamId?: string;
}): Promise<CompGrant[]> {
  const admin = createAdminClient();
  const byOwner = () => {
    const query = admin.from("comp_grants").select(COLUMNS);
    return owner.userId ? query.eq("user_id", owner.userId) : query.eq("team_id", owner.teamId!);
  };
  const [history, live] = await Promise.all([
    byOwner().order("created_at", { ascending: false }).limit(GRANT_HISTORY_LIMIT),
    // At most one (a unique index per owner).
    byOwner().eq("kind", "plan").is("ended_at", null).maybeSingle(),
  ]);
  if (history.error) throw history.error;
  if (live.error) throw live.error;
  const rows = history.data ?? [];
  const livePlan = live.data;
  if (livePlan && !rows.some((row) => row.id === livePlan.id)) rows.push(livePlan);
  const staffIds = [
    ...new Set(
      rows.flatMap((row) => [row.granted_by, row.ended_by]).filter((id): id is string => !!id)
    ),
  ];
  const names = new Map<string, string>();
  if (staffIds.length > 0) {
    const { data: staff, error: staffError } = await admin
      .from("users")
      .select("id, email")
      .in("id", staffIds);
    if (staffError) throw staffError;
    for (const row of staff ?? []) names.set(row.id, row.email);
  }
  const name = (id: string | null) => (id ? (names.get(id) ?? "a former staff member") : null);
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    units: row.units,
    amount: row.amount,
    plan: row.plan,
    seats: row.seats,
    endsAt: row.ends_at,
    reason: row.reason,
    grantedBy: name(row.granted_by),
    createdAt: row.created_at,
    endedAt: row.ended_at,
    endReason: row.end_reason,
    endedBy: name(row.ended_by),
    takenBack: row.taken_back,
  }));
}

export type GrantInput =
  | { kind: "requests" | "pages"; units: number; reason: string }
  | { kind: "plan"; plan: CompPlan; seats?: number; until: string; reason: string };

/** Checks a grant's fields; the database checks them again. */
export function parseGrant(
  body: Record<string, unknown>,
  owner: "account" | "team",
  now = Date.now()
): GrantInput {
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  // Characters as Postgres counts them (code points), not UTF-16 units.
  const length = [...reason].length;
  if (length < 3 || length > 1000) {
    throw new CompGrantError("Say why, in 3 to 1,000 characters. Staff read it later.");
  }
  if (body.kind === "requests" || body.kind === "pages") {
    const units = body.units;
    if (
      typeof units !== "number" ||
      !Number.isInteger(units) ||
      units < 1 ||
      units > MAX_GRANT_UNITS
    ) {
      throw new CompGrantError(`Give 1 to ${MAX_GRANT_UNITS} blocks.`);
    }
    return { kind: body.kind, units, reason };
  }
  if (body.kind !== "plan") throw new CompGrantError("Unknown grant.");
  const plans: CompPlan[] = owner === "account" ? ["pro", "business"] : ["team", "team_business"];
  if (!plans.includes(body.plan as CompPlan)) {
    throw new CompGrantError(
      owner === "account" ? "Pick Pro or Business." : "Pick Teams or Team Business."
    );
  }
  const until = typeof body.until === "string" ? Date.parse(body.until) : NaN;
  if (!Number.isFinite(until) || until <= now + 3_600_000) {
    throw new CompGrantError("Pick an end date at least an hour from now.");
  }
  if (until > now + MAX_COMP_DAYS * 86_400_000) {
    throw new CompGrantError("A complimentary plan lasts three years at most.");
  }
  if (owner === "team") {
    const seats = body.seats;
    if (typeof seats !== "number" || !Number.isInteger(seats) || seats < 1 || seats > 1000) {
      throw new CompGrantError("Give 1 to 1,000 seats.");
    }
    return {
      kind: "plan",
      plan: body.plan as CompPlan,
      seats,
      until: new Date(until).toISOString(),
      reason,
    };
  }
  return {
    kind: "plan",
    plan: body.plan as CompPlan,
    until: new Date(until).toISOString(),
    reason,
  };
}

/** Gives the grant; its id. */
export async function giveCompGrant(
  owner: { userId: string } | { teamId: string },
  input: GrantInput,
  staffId: string
): Promise<{ id: string; amount: number | null }> {
  const admin = createAdminClient();
  const userId = "userId" in owner ? owner.userId : null;
  const teamId = "teamId" in owner ? owner.teamId : null;
  if (input.kind !== "plan") {
    const { data, error } = await admin.rpc("ops_grant_comp_credits", {
      p_user_id: userId,
      p_team_id: teamId,
      p_kind: input.kind,
      p_units: input.units,
      p_reason: input.reason,
      p_staff: staffId,
    });
    if (error) throw error;
    if (data.status === "not_found") throw new CompGrantError("That account or team is gone.", 404);
    if (data.status !== "ok" || !data.id) throw new CompGrantError("The grant was refused.");
    return { id: data.id, amount: data.amount ?? null };
  }
  const { data, error } = await admin.rpc("ops_grant_comp_plan", {
    p_user_id: userId,
    p_team_id: teamId,
    p_plan: input.plan,
    p_seats: input.seats ?? null,
    p_until: input.until,
    p_reason: input.reason,
    p_staff: staffId,
  });
  if (error) throw error;
  switch (data.status) {
    case "ok":
      return { id: data.id!, amount: null };
    case "not_found":
      throw new CompGrantError("That account or team is gone.", 404);
    case "staff":
      throw new CompGrantError(
        userId
          ? "Staff accounts are on Business already."
          : "Staff own this team, so it is complimentary already.",
        409
      );
    case "subscribed":
      throw new CompGrantError(
        userId
          ? "The account pays through Polar, and a subscription always wins over a complimentary plan. Change it in Polar instead, or grant once it has ended."
          : "The team pays through Polar, and a subscription always wins over a complimentary plan. Change it in Polar instead, or grant once it has ended.",
        409
      );
    case "seats":
      throw new CompGrantError(
        `The team has ${data.members} members. Give at least that many seats.`,
        409
      );
    default:
      throw new CompGrantError("Check the plan, the seats and the end date.");
  }
}

/** Ends a grant now: a plan ends, credits are taken back as far as they are left. */
export async function revokeCompGrant(
  grantId: string,
  staffId: string
): Promise<{
  kind: CompGrantKind;
  userId: string | null;
  teamId: string | null;
  takenBack: number | null;
}> {
  const admin = createAdminClient();
  const { data: grant, error } = await admin
    .from("comp_grants")
    .select("id, kind, user_id, team_id")
    .eq("id", grantId)
    .maybeSingle();
  if (error) throw error;
  if (!grant) throw new CompGrantError("That grant does not exist.", 404);

  if (grant.kind === "plan") {
    const { data, error: endError } = await admin.rpc("ops_end_comp_plan", {
      p_grant_id: grantId,
      p_reason: "revoked",
      p_staff: staffId,
    });
    if (endError) throw endError;
    if (data.status === "ended") throw new CompGrantError("It has ended already.", 409);
    if (data.status !== "ok") throw new CompGrantError("That grant does not exist.", 404);
    return { kind: grant.kind, userId: grant.user_id, teamId: grant.team_id, takenBack: null };
  }
  const { data, error: revokeError } = await admin.rpc("ops_revoke_comp_credits", {
    p_grant_id: grantId,
    p_staff: staffId,
  });
  if (revokeError) throw revokeError;
  if (data.status === "ended") throw new CompGrantError("It was taken back already.", 409);
  if (data.status !== "ok") throw new CompGrantError("That grant does not exist.", 404);
  return {
    kind: grant.kind,
    userId: grant.user_id,
    teamId: grant.team_id,
    takenBack: data.taken_back ?? 0,
  };
}
