import { authenticateRequestRequireUser } from "@/lib/api-auth";
import { sendTestDelivery } from "@/lib/forwarding/destination-delivery";
import { jsonObject, ownedEndpoint } from "@/lib/forwarding/destination-routes";
import { applyRateLimitHeaders, checkRateLimitWithInfo, rateLimitedJson } from "@/lib/rate-limit";
import { getDestination, dropForDestination, trustDropHostKey } from "@/lib/supabase/destinations";
import { reportError } from "@/lib/observability";
import { isOptionalUuid, isUuid } from "@/lib/uuid";
import { isTurnedOff, TURNED_OFF_ERROR } from "@/lib/supabase/teams-endpoints";
import { storedFileDropConfig } from "@/lib/drops/config";
import { DropError, dropsOffered } from "@/lib/drops/connect";
import { testDropTarget } from "@/lib/drops/target";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Destination } from "@/lib/supabase/destinations";

type Params = { params: Promise<{ slug: string; id: string }> };

/**
 * Sends one delivery to a saved destination now, exactly as a real one would
 * go out, and reports what came back: `requestId`, or the newest request of
 * `kind` (by default the kind the destination takes), or a sample. The
 * filter is reported, not applied, so a test always sends. Nothing is queued.
 */
export async function POST(request: Request, { params }: Params) {
  const auth = await authenticateRequestRequireUser(request);
  if (!auth.success) return auth.response;
  const { slug, id } = await params;

  const rateLimit = await checkRateLimitWithInfo(request, "forwarding-test", 10);
  if (rateLimit.response) return rateLimit.response;
  const reply = rateLimitedJson(rateLimit);

  const body = await jsonObject(request);
  if (body instanceof Response) return applyRateLimitHeaders(body, rateLimit);
  if (body.kind !== undefined && body.kind !== "http" && body.kind !== "email") {
    return reply({ error: 'kind must be "http" or "email".' }, 400);
  }
  if (!isOptionalUuid(body.requestId)) {
    return reply({ error: "requestId must be a request id." }, 400);
  }
  if (!isUuid(id)) return reply({ error: "Destination not found" }, 404);

  try {
    const endpoint = await ownedEndpoint(auth.userId, slug);
    const destination = endpoint ? await getDestination(endpoint.id, id) : null;
    if (!endpoint || !destination) return reply({ error: "Destination not found" }, 404);
    if (await isTurnedOff(endpoint.id)) return reply({ error: TURNED_OFF_ERROR }, 409);
    if (destination.format === "sheets") {
      // A test would post to the spreadsheet's web address; rows come from captures.
      return reply(
        {
          error:
            "Google Sheets destinations are not tested this way. Send a request to the endpoint.",
        },
        400
      );
    }
    if (destination.format === "file_drop") {
      // The shape of every destination's test, plus the file written.
      const started = performance.now();
      const result = await testFileDrop(endpoint.id, destination);
      return reply({
        ...result,
        status: null,
        durationMs: Math.round(performance.now() - started),
        excerpt: result.ok ? `Wrote ${result.file}` : null,
        error: result.error ?? null,
        delivered: result.ok,
        sample: false,
        format: "file_drop",
        filterPasses: true,
      });
    }
    const test = await sendTestDelivery(auth.userId, endpoint, destination, {
      requestId: body.requestId as string | undefined,
      kind: body.kind as "http" | "email" | undefined,
    });
    if ("error" in test) return reply({ error: test.error }, test.status);
    return reply({
      ...test.answer,
      filterPasses: test.passes,
      request: { id: test.requestId, ...test.answer.request },
    });
  } catch (error) {
    reportError("Test delivery failed", error);
    return reply({ error: "Internal server error" }, 500);
  }
}

/**
 * A file drop's test: connect, log in and write a small test file to the
 * folder (written again on each test). The first SFTP connection pins the
 * server's host key on the drop before the file is written, and the test
 * fails if another key was pinned meanwhile.
 */
async function testFileDrop(
  endpointId: string,
  destination: Destination
): Promise<{ ok: boolean; error?: string; file?: string; hostKey?: string | null }> {
  if (!dropsOffered()) return { ok: false, error: "File drops are not set up on this server." };
  const { data: allowed, error: planError } = await createAdminClient().rpc("file_drops_allowed", {
    p_endpoint_id: endpointId,
  });
  if (planError) throw planError;
  if (allowed !== true) return { ok: false, error: "File drops are part of Business." };
  // The config and the secret from one read: the secret goes only where it was saved for.
  const row = await dropForDestination(destination.id);
  const config = row?.format === "file_drop" ? storedFileDropConfig(row.config) : null;
  if (!config || !row?.secret) {
    return { ok: false, error: "Save the drop's settings and secret first." };
  }
  try {
    const result = await testDropTarget(config, row.secret, async (hostKey) => {
      if (config.protocol !== "sftp" || config.hostKey || !hostKey) return;
      const trusted = await trustDropHostKey(
        destination.id,
        { host: config.host!, port: config.port!, username: config.username! },
        hostKey
      );
      if (!trusted) {
        throw new DropError(
          "The drop's server or host key changed while it connected. Nothing was written; test it again."
        );
      }
    });
    return { ok: true, file: result.file, hostKey: result.hostKey };
  } catch (error) {
    if (error instanceof DropError) return { ok: false, error: error.message };
    throw error;
  }
}
