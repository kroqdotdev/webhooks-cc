import { AbuseActionError } from "@/lib/abuse/actions";
import { auditUserAction } from "@/lib/audit";
import { reportError } from "@/lib/observability";
import { isModerationCategory, reasonOf } from "@/lib/moderation/categories";
import {
  endpointModeration,
  moderateEndpoint,
  StaffEndpointDeleteError,
} from "@/lib/moderation/endpoints";
import { authenticateStaffRequest, opsJson } from "@/lib/staff";
import { opsBody } from "@/lib/tunnels/ops-request";

type Params = { params: Promise<{ slug: string }> };

/** Slugs are short and plain; anything else is not one. */
function slugOf(value: string): string | null {
  // Next hands the segment over decoded already.
  const slug = value.trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(slug) ? slug : null;
}

/** An endpoint for staff, with or without an account behind it. Never its contents. */
export async function GET(request: Request, { params }: Params) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const slug = slugOf((await params).slug);
  if (!slug) return opsJson({ error: "Not found" }, { status: 404 });
  try {
    const endpoint = await endpointModeration(slug);
    return endpoint ? opsJson({ endpoint }) : opsJson({ error: "Not found" }, { status: 404 });
  } catch (error) {
    reportError("[ops] reading an endpoint failed", error);
    return opsJson({ error: "The endpoint could not be loaded." }, { status: 500 });
  }
}

/**
 * Staff act on the endpoint without a report, each with `confirm: true`,
 * `category` and `reason`:
 * - `turn_off`: captures refused (410, mail 550), destinations stopped,
 *   share links blank. `email` sends the owner a statement of reasons.
 * - `turn_on`: undoes staff's turning off (a suspended account keeps it off).
 * - `delete`: deletes it and what it captured; `keepEvidence` keeps its
 *   latest 200 requests under a report first. `email` as for turning off.
 */
export async function POST(request: Request, { params }: Params) {
  const auth = await authenticateStaffRequest(request);
  if (!auth.success) return auth.response;
  const slug = slugOf((await params).slug);
  if (!slug) return opsJson({ error: "Not found" }, { status: 404 });
  const body = await opsBody(request);
  if (body instanceof Response) return body;
  if (body.confirm !== true) return opsJson({ error: "Confirm the action." }, { status: 400 });
  const action =
    body.action === "turn_off" || body.action === "turn_on" || body.action === "delete"
      ? body.action
      : null;
  if (!action) return opsJson({ error: "Unknown action." }, { status: 400 });
  const reason = reasonOf(body.reason);
  if (!reason)
    return opsJson(
      { error: "Write the reason, 10 to 2,000 characters, in your own words." },
      { status: 400 }
    );
  const category = isModerationCategory(body.category) ? body.category : null;
  if (!category && action !== "turn_on")
    return opsJson({ error: "Pick what the endpoint was used for." }, { status: 400 });

  const audit = {
    turn_off: "ops.endpoint_turned_off",
    turn_on: "ops.endpoint_turned_on",
    delete: "ops.endpoint_deleted",
  } as const;
  try {
    const result = await moderateEndpoint({
      slug,
      action,
      category: category ?? "other",
      reason,
      staffId: auth.userId,
      email: body.email === true,
      keepEvidence: body.keepEvidence === true,
    });
    await auditUserAction(request, auth.userId, {
      action: audit[action],
      status: 200,
      targetId: result.endpointId,
      targetUserId: result.ownerId,
      metadata: {
        slug,
        category,
        emailed: result.emailed,
        ...(result.reportId ? { reportId: result.reportId, evidence: result.evidenceKept } : {}),
      },
    });
    let message = result.message;
    if (body.email === true && action !== "turn_on") {
      message += result.emailed
        ? " The owner was sent a statement of reasons."
        : !result.ownerId
          ? " No account is behind it, so nobody was emailed."
          : category === "csam" || result.withheld
            ? " The owner was not emailed: the person is never told of a restriction for child sexual abuse."
            : " No statement went to the owner (no address, or the send failed); write to them yourself.";
    }
    message += result.warnings.map((warning) => ` ${warning}`).join("");
    let endpoint = null;
    if (action !== "delete") {
      try {
        endpoint = await endpointModeration(slug);
      } catch (error) {
        reportError("[ops] rereading an endpoint failed", error);
      }
    }
    return opsJson({
      ok: true,
      message,
      endpoint,
      deleted: action === "delete",
      reportId: result.reportId,
    });
  } catch (error) {
    if (error instanceof AbuseActionError)
      return opsJson({ error: error.message }, { status: error.status });
    if (error instanceof StaffEndpointDeleteError) {
      reportError("[ops] deleting an endpoint failed", error.cause);
      // It stays off as staff's takedown: that change is audited too.
      if (error.turnedOff) {
        await auditUserAction(request, auth.userId, {
          action: "ops.endpoint_turned_off",
          status: 200,
          targetId: error.endpointId,
          targetUserId: error.userId,
          metadata: { slug, category, emailed: false, partOfDelete: true },
        });
      }
      await auditUserAction(request, auth.userId, {
        action: "ops.endpoint_deleted",
        status: 502,
        targetId: error.endpointId,
        targetUserId: error.userId,
        metadata: { slug, requestsDeleted: error.requestsDeleted, reportId: error.reportId },
      });
      return opsJson(
        {
          error:
            "Deleting failed partway. The endpoint is off and captures nothing; delete it again. The owner was not told yet." +
            (error.reportId
              ? " The evidence kept so far is under its report, which a new try keeps using."
              : ""),
          reportId: error.reportId,
        },
        { status: 502 }
      );
    }
    reportError("[ops] moderating an endpoint failed", error);
    return opsJson({ error: "The action failed. Reload to see what changed." }, { status: 500 });
  }
}
