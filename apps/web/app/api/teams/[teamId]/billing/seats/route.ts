import { checkRateLimit } from "@/lib/rate-limit";
import { auditUserAction } from "@/lib/audit";
import { authenticateRequestRequireUser } from "@/lib/api-auth";
import { askForBillingChange } from "@/lib/billing/ask";
import { polarFailure } from "@/lib/billing/polar-failure";
import {
  quoteTeamSeatChange,
  TeamBillingError,
  updateTeamSeats,
} from "@/lib/supabase/team-billing";
import { ERROR_STATUS } from "../shared";
import { readBodyFields } from "@/lib/request-validation";

export async function POST(request: Request, { params }: { params: Promise<{ teamId: string }> }) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;

  const { teamId } = await params;

  // A missing or non-numeric seat count becomes NaN, which updateTeamSeats
  // rejects as invalid_seats — one place owns the seat range.
  // A body that cannot be read counts as an empty one.
  const { seats: sent } = await readBodyFields(request);
  const seats = typeof sent === "number" ? sent : NaN;
  // An API key or agent token of the owner: a quoted approval (202).
  if (auth.keyId) {
    if (!Number.isInteger(seats)) {
      return Response.json({ error: "Give seats as a whole number" }, { status: 400 });
    }
    const asked = await askForBillingChange(request, auth, teamId, { kind: "seats", seats });
    if (asked) return asked;
  }

  try {
    await updateTeamSeats(auth.userId, teamId, seats);
    await auditUserAction(request, auth.userId, {
      action: "team.seats_changed",
      status: 204,
      teamId,
      metadata: { seats },
    });
    return new Response(null, { status: 204 });
  } catch (error) {
    if (error instanceof TeamBillingError) {
      const status = ERROR_STATUS[error.code] ?? 400;
      await auditUserAction(request, auth.userId, {
        action: "team.seats_changed",
        status,
        reason: error.message,
        teamId,
        metadata: { code: error.code, seats },
      });
      return Response.json({ error: error.message }, { status });
    }

    await auditUserAction(request, auth.userId, {
      action: "team.seats_changed",
      status: 500,
      teamId,
      metadata: { seats },
    });

    return polarFailure("Team seat update", error, "Failed to update seats");
  }
}

/** Quotes a seat change for the confirmation dialog: `GET ...?seats=5`. */
// A read: any key of the account, or a session.
export async function GET(request: Request, { params }: { params: Promise<{ teamId: string }> }) {
  // Each quote asks Polar, so keys get a limit of their own.
  const rateLimited = await checkRateLimit(request, "team-billing-quote", 20);
  if (rateLimited) return rateLimited;
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;

  const { teamId } = await params;
  const raw = new URL(request.url).searchParams.get("seats");
  // A missing or non-numeric count becomes NaN, which the quote rejects as
  // invalid_seats, like the POST handler.
  const seats = raw === null || raw.trim() === "" ? NaN : Number(raw);

  try {
    const quote = await quoteTeamSeatChange(auth.userId, teamId, seats);
    return Response.json(quote);
  } catch (error) {
    if (error instanceof TeamBillingError) {
      return Response.json({ error: error.message }, { status: ERROR_STATUS[error.code] ?? 400 });
    }

    return polarFailure("Team seat quote", error, "Could not price the seat change");
  }
}
