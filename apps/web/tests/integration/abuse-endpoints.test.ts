import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { randomBytes } from "node:crypto";
import { hashApiKey, validateApiKeyWithMetadata } from "@/lib/supabase/api-keys";
import { AbuseActionError, setAccountSuspended } from "@/lib/abuse/actions";
import {
  endpointReportForOps,
  evidenceDetail,
  keepEvidence,
  recordEmailReport,
  setEvidenceHold,
} from "@/lib/abuse/reports";
import { startReportReview, startViewSession, viewRequest, viewRequests } from "@/lib/ops/view";
import { createRequestShare, getSharedRequest } from "@/lib/supabase/request-shares";
import { getEndpointBySlugForUser, listEndpointsForUser } from "@/lib/supabase/endpoints";

/**
 * Migration 00114: turned-off endpoints refuse captures and settle what they
 * had queued, suspended accounts lose their endpoints and keys (never a staff
 * account) and are banned in GoTrue, a report's review is logged for staff
 * only, and evidence is copied only from the reported account and starts its
 * year at the decision. Needs the receiver running (make dev-receiver).
 */

if (!process.env.SUPABASE_URL) throw new Error("SUPABASE_URL env var required");
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
if (!SERVICE_ROLE_KEY) throw new Error("SUPABASE_SERVICE_ROLE_KEY env var required");

const RECEIVER_URL = process.env.NEXT_PUBLIC_WEBHOOK_URL ?? "http://localhost:3001";

const admin = createClient(process.env.SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const ts = Date.now();
const userIds: string[] = [];
const endpointIds: string[] = [];
const reportIds: string[] = [];

async function createUser(label: string): Promise<string> {
  const { data, error } = await admin.auth.admin.createUser({
    email: `test-abuse-${label}-${ts}@webhooks-test.local`,
    password: "TestPassword123!",
    email_confirm: true,
  });
  if (error) throw error;
  userIds.push(data.user!.id);
  return data.user!.id;
}

async function createEndpoint(userId: string, label: string) {
  const slug = `abuse-${label}-${ts}`.slice(0, 40);
  const { data, error } = await admin
    .from("endpoints")
    .insert({ slug, user_id: userId, name: label })
    .select("id, slug")
    .single();
  if (error) throw error;
  endpointIds.push(data.id);
  return data as { id: string; slug: string };
}

async function captureHttp(slug: string) {
  const { data, error } = await admin.rpc("capture_webhook", {
    p_slug: slug,
    p_method: "POST",
    p_path: "/collect",
    p_headers: { "content-type": "application/json" },
    p_body: '{"user":"someone","password":"hunter2"}',
    p_query_params: {},
    p_content_type: "application/json",
    p_ip: "192.0.2.7",
    p_received_at: new Date().toISOString(),
    p_body_raw: null,
  });
  if (error) throw error;
  return data as { status: string; request_id?: string };
}

async function endpointState(id: string) {
  const { data, error } = await admin
    .from("endpoints")
    .select("disabled_at, disabled_reason, request_count")
    .eq("id", id)
    .single();
  if (error) throw error;
  return data;
}

async function apiKey(userId: string): Promise<string> {
  const key = `whcc_${randomBytes(24).toString("hex")}`;
  const { error } = await admin.from("api_keys").insert({
    user_id: userId,
    name: "abuse test",
    key_hash: hashApiKey(key),
    key_prefix: key.slice(0, 12),
  });
  if (error) throw error;
  return key;
}

let ownerId: string;
let bystanderId: string;
let staffId: string;

beforeAll(async () => {
  ownerId = await createUser("owner");
  bystanderId = await createUser("bystander");
  staffId = await createUser("staff");
  const { error } = await admin.from("staff").insert({ user_id: staffId });
  if (error) throw error;
});

afterAll(async () => {
  await admin.from("staff").delete().eq("user_id", staffId);
  if (reportIds.length > 0) {
    await admin.from("abuse_evidence").delete().in("report_id", reportIds);
    await admin.from("abuse_reports").delete().in("id", reportIds);
  }
  if (endpointIds.length > 0) {
    await admin.from("requests").delete().in("endpoint_id", endpointIds);
    await admin.from("endpoint_daily_stats").delete().in("endpoint_id", endpointIds);
    await admin.from("endpoints").delete().in("id", endpointIds);
  }
  for (const id of userIds) await admin.auth.admin.deleteUser(id);
});

describe("a turned-off endpoint", () => {
  it("refuses captures and mail without counting them, and settles its queue", async () => {
    const endpoint = await createEndpoint(ownerId, "off");
    const first = await captureHttp(endpoint.slug);
    expect(first.status).toBe("ok");
    const { error: queueError } = await admin.from("email_deliveries").insert({
      request_id: first.request_id!,
      endpoint_id: endpoint.id,
      kind: "http",
    });
    if (queueError) throw queueError;

    const { data: changed, error } = await admin.rpc("ops_set_endpoint_disabled", {
      p_endpoint_id: endpoint.id,
      p_disabled: true,
      p_reason: "abuse",
    });
    if (error) throw error;
    expect(changed).toBe(true);

    const { data: deliveries } = await admin
      .from("email_deliveries")
      .select("status, last_error")
      .eq("endpoint_id", endpoint.id);
    expect(deliveries).toEqual([{ status: "skipped", last_error: "The endpoint was turned off." }]);

    expect((await captureHttp(endpoint.slug)).status).toBe("disabled");
    // The receiver (make dev-receiver) says so with a 410.
    const sent = await fetch(`${RECEIVER_URL}/w/${endpoint.slug}/collect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(sent.status).toBe(410);
    expect(await sent.json()).toMatchObject({ error: "disabled" });
    const { data: check } = await admin.rpc("check_email_recipient", { p_slug: endpoint.slug });
    expect(check).toMatchObject({ status: "disabled", endpoint_id: endpoint.id });
    expect((await endpointState(endpoint.id)).request_count).toBe(1);

    // Turning it on again needs the same reason: a suspension's undo leaves it off.
    const { data: wrong } = await admin.rpc("ops_set_endpoint_disabled", {
      p_endpoint_id: endpoint.id,
      p_disabled: false,
      p_reason: "suspended",
    });
    expect(wrong).toBe(false);
    const { data: back } = await admin.rpc("ops_set_endpoint_disabled", {
      p_endpoint_id: endpoint.id,
      p_disabled: false,
      p_reason: "abuse",
    });
    expect(back).toBe(true);
    expect((await captureHttp(endpoint.slug)).status).toBe("ok");
  });
});

describe("an endpoint's turned-off state", () => {
  it("is read with the endpoint, with when it was turned off", async () => {
    const endpoint = await createEndpoint(ownerId, "state");
    const before = await getEndpointBySlugForUser(ownerId, endpoint.slug);
    expect(before).toMatchObject({ turnedOff: false, turnedOffAt: null });

    const { error } = await admin.rpc("ops_set_endpoint_disabled", {
      p_endpoint_id: endpoint.id,
      p_disabled: true,
    });
    if (error) throw error;
    const { disabled_at } = await endpointState(endpoint.id);
    const off = await getEndpointBySlugForUser(ownerId, endpoint.slug);
    expect(off).toMatchObject({ turnedOff: true, turnedOffAt: Date.parse(disabled_at!) });
    const listed = (await listEndpointsForUser(ownerId)).find((item) => item.id === endpoint.id);
    expect(listed).toMatchObject({ turnedOff: true });

    const { error: onError } = await admin.rpc("ops_set_endpoint_disabled", {
      p_endpoint_id: endpoint.id,
      p_disabled: false,
    });
    expect(onError).toBeNull();
    expect(await getEndpointBySlugForUser(ownerId, endpoint.slug)).toMatchObject({
      turnedOff: false,
      turnedOffAt: null,
    });
  });
});

describe("share links of a turned-off endpoint", () => {
  it("show nothing and are not made while it is off, and show again when it is on", async () => {
    const endpoint = await createEndpoint(ownerId, "shared");
    const captured = await captureHttp(endpoint.slug);
    const made = await createRequestShare({
      userId: ownerId,
      requestId: captured.request_id!,
      expiresInDays: 7,
      hideSensitive: true,
    });
    if (!made.ok) throw new Error(`share not made: ${made.error}`);
    expect(await getSharedRequest(made.share.token)).not.toBeNull();

    const { error } = await admin.rpc("ops_set_endpoint_disabled", {
      p_endpoint_id: endpoint.id,
      p_disabled: true,
    });
    if (error) throw error;
    expect(await getSharedRequest(made.share.token)).toBeNull();
    expect(
      await createRequestShare({
        userId: ownerId,
        requestId: captured.request_id!,
        expiresInDays: 7,
        hideSensitive: true,
      })
    ).toEqual({ ok: false, error: "turned_off" });

    await admin.rpc("ops_set_endpoint_disabled", {
      p_endpoint_id: endpoint.id,
      p_disabled: false,
    });
    expect(await getSharedRequest(made.share.token)).not.toBeNull();
    await admin.from("request_shares").delete().eq("endpoint_id", endpoint.id);
  });
});

describe("a suspended account", () => {
  it("loses its endpoints and keys until the suspension ends", async () => {
    const one = await createEndpoint(ownerId, "one");
    const two = await createEndpoint(ownerId, "two");
    await admin.rpc("ops_set_endpoint_disabled", {
      p_endpoint_id: two.id,
      p_disabled: true,
      p_reason: "abuse",
    });
    const key = await apiKey(ownerId);
    expect((await validateApiKeyWithMetadata(key))?.userId).toBe(ownerId);

    const { data: suspended, error } = await admin.rpc("ops_set_account_suspended", {
      p_user_id: ownerId,
      p_suspended: true,
    });
    if (error) throw error;
    expect(suspended).toMatchObject({ status: "ok" });
    expect(await endpointState(one.id)).toMatchObject({ disabled_reason: "suspended" });
    expect(await endpointState(two.id)).toMatchObject({ disabled_reason: "abuse" });
    expect((await captureHttp(one.slug)).status).toBe("disabled");
    expect(await validateApiKeyWithMetadata(key)).toBeNull();

    const { data: again } = await admin.rpc("ops_set_account_suspended", {
      p_user_id: ownerId,
      p_suspended: true,
    });
    expect(again).toMatchObject({ status: "unchanged" });

    const { data: lifted } = await admin.rpc("ops_set_account_suspended", {
      p_user_id: ownerId,
      p_suspended: false,
    });
    expect(lifted).toMatchObject({ status: "ok" });
    expect(await endpointState(one.id)).toMatchObject({ disabled_at: null });
    // Turned off after the report, so it stays off.
    expect(await endpointState(two.id)).toMatchObject({ disabled_reason: "abuse" });
    expect((await validateApiKeyWithMetadata(key))?.userId).toBe(ownerId);
  });

  it("keeps an endpoint off while its account is suspended, whatever is turned on", async () => {
    const endpoint = await createEndpoint(ownerId, "held");
    await admin.rpc("ops_set_endpoint_disabled", {
      p_endpoint_id: endpoint.id,
      p_disabled: true,
      p_reason: "abuse",
    });
    await admin.rpc("ops_set_account_suspended", { p_user_id: ownerId, p_suspended: true });
    // Turned back on after the report, it stays off for the suspension.
    const { data: changed } = await admin.rpc("ops_set_endpoint_disabled", {
      p_endpoint_id: endpoint.id,
      p_disabled: false,
      p_reason: "abuse",
    });
    expect(changed).toBe(true);
    expect(await endpointState(endpoint.id)).toMatchObject({ disabled_reason: "suspended" });
    expect((await captureHttp(endpoint.slug)).status).toBe("disabled");
    await admin.rpc("ops_set_account_suspended", { p_user_id: ownerId, p_suspended: false });
    expect(await endpointState(endpoint.id)).toMatchObject({ disabled_at: null });
  });

  it("is never a staff account", async () => {
    const { data } = await admin.rpc("ops_set_account_suspended", {
      p_user_id: staffId,
      p_suspended: true,
    });
    expect(data).toMatchObject({ status: "staff" });
    const { data: row } = await admin
      .from("users")
      .select("suspended_at")
      .eq("id", staffId)
      .single();
    expect(row?.suspended_at).toBeNull();
  });
});

describe("acting on and resolving a report", () => {
  it("records the action with it, and refuses left up while the action stands", async () => {
    const endpoint = await createEndpoint(ownerId, "acted");
    await captureHttp(endpoint.slug);
    const { data: report, error } = await admin
      .from("abuse_reports")
      .insert({
        source: "email",
        kind: "stolen_data",
        target: "endpoint",
        url: `https://go.example/w/${endpoint.slug}`,
        slug: endpoint.slug,
        endpoint_id: endpoint.id,
        user_id: ownerId,
        details: "Collects logins, says the reporter.",
      })
      .select("id")
      .single();
    if (error) throw error;
    reportIds.push(report.id);
    await admin.rpc("ops_keep_endpoint_evidence", { p_report_id: report.id, p_staff_id: staffId });

    const off = await admin.rpc("ops_act_on_report", {
      p_report_id: report.id,
      p_action: "turn_off",
    });
    expect(off.data).toMatchObject({ status: "ok" });
    expect((await endpointState(endpoint.id)).disabled_reason).toBe("abuse");
    const resolve = (outcome: "kept" | "removed") =>
      admin.rpc("ops_resolve_endpoint_report", {
        p_report_id: report.id,
        p_staff_id: staffId,
        p_outcome: outcome,
        p_note: "test",
      });
    expect((await resolve("kept")).data).toBe("action_stands");

    await admin.rpc("ops_set_endpoint_disabled", { p_endpoint_id: endpoint.id, p_disabled: false });
    expect((await resolve("kept")).data).toBe("ok");
    // Acted on, so its evidence stays for the year.
    const { count } = await admin
      .from("abuse_evidence")
      .select("id", { count: "exact", head: true })
      .eq("report_id", report.id);
    expect(count).toBe(1);
    expect((await resolve("removed")).data).toBe("not_open");
    const late = await admin.rpc("ops_act_on_report", {
      p_report_id: report.id,
      p_action: "turn_off",
    });
    expect(late.data).toEqual({ status: "not_open" });
    expect((await endpointState(endpoint.id)).disabled_at).toBeNull();
  });
});

describe("evidence", () => {
  it("copies only the reported account's requests and expires a year after the decision", async () => {
    const endpoint = await createEndpoint(ownerId, "evidence");
    const other = await createEndpoint(bystanderId, "elsewhere");
    const kept = await captureHttp(endpoint.slug);
    const stranger = await captureHttp(other.slug);
    const { data: report, error } = await admin
      .from("abuse_reports")
      .insert({
        source: "email",
        kind: "stolen_data",
        target: "endpoint",
        url: `https://go.example/w/${endpoint.slug}`,
        slug: endpoint.slug,
        endpoint_id: endpoint.id,
        user_id: ownerId,
        details: "A userscript sends logins here.",
      })
      .select("id")
      .single();
    if (error) throw error;
    reportIds.push(report.id);

    const { data: copied, error: keepError } = await admin.rpc("ops_keep_evidence", {
      p_report_id: report.id,
      p_request_ids: [kept.request_id!, stranger.request_id!],
      p_staff_id: staffId,
    });
    if (keepError) throw keepError;
    expect(copied).toBe(1);
    const { data: twice } = await admin.rpc("ops_keep_evidence", {
      p_report_id: report.id,
      p_request_ids: [kept.request_id!],
      p_staff_id: staffId,
    });
    expect(twice).toBe(0);

    const { data: rows } = await admin
      .from("abuse_evidence")
      .select("request_id, endpoint_slug, body, expires_at")
      .eq("report_id", report.id);
    expect(rows).toEqual([
      {
        request_id: kept.request_id,
        endpoint_slug: endpoint.slug,
        body: '{"user":"someone","password":"hunter2"}',
        expires_at: null,
      },
    ]);

    // The original goes on its usual schedule; the copy stays.
    await admin.from("requests").delete().eq("id", kept.request_id!);
    const resolvedAt = new Date().toISOString();
    await admin
      .from("abuse_reports")
      .update({ status: "resolved", outcome: "removed: test", resolved_at: resolvedAt })
      .eq("id", report.id);
    const { data: after } = await admin
      .from("abuse_evidence")
      .select("expires_at")
      .eq("report_id", report.id)
      .single();
    const year = Date.parse(after!.expires_at!) - Date.parse(resolvedAt);
    expect(Math.round(year / 86_400_000)).toBe(365);
  });

  it("keeps an endpoint's latest requests unread, and a hold covers what comes later", async () => {
    const endpoint = await createEndpoint(ownerId, "unread");
    const first = await captureHttp(endpoint.slug);
    const { data: report, error } = await admin
      .from("abuse_reports")
      .insert({
        source: "form",
        kind: "csam",
        target: "endpoint",
        url: `https://go.example/w/${endpoint.slug}`,
        slug: endpoint.slug,
        endpoint_id: endpoint.id,
        user_id: null,
        details: "",
      })
      .select("id")
      .single();
    if (error) throw error;
    reportIds.push(report.id);

    const { data: kept } = await admin.rpc("ops_keep_endpoint_evidence", {
      p_report_id: report.id,
      p_staff_id: staffId,
    });
    expect(kept).toBe(1);
    await admin.from("abuse_evidence").update({ legal_hold: true }).eq("report_id", report.id);
    const second = await captureHttp(endpoint.slug);
    const { data: again } = await admin.rpc("ops_keep_endpoint_evidence", {
      p_report_id: report.id,
      p_staff_id: staffId,
    });
    expect(again).toBe(1);
    const { data: rows } = await admin
      .from("abuse_evidence")
      .select("request_id, legal_hold")
      .eq("report_id", report.id)
      .order("received_at");
    expect(rows).toEqual([
      { request_id: first.request_id, legal_hold: true },
      { request_id: second.request_id, legal_hold: true },
    ]);
  });

  it("is deleted when the report is resolved without action, unless held or acted on", async () => {
    const endpoint = await createEndpoint(ownerId, "leftup");
    const first = await captureHttp(endpoint.slug);
    const reportFor = async () => {
      const { data, error } = await admin
        .from("abuse_reports")
        .insert({
          source: "email",
          kind: "spam",
          target: "endpoint",
          url: `https://go.example/w/${endpoint.slug}`,
          slug: endpoint.slug,
          endpoint_id: endpoint.id,
          user_id: ownerId,
          details: "Sends spam, says the reporter.",
        })
        .select("id")
        .single();
      if (error) throw error;
      reportIds.push(data.id);
      return data.id as string;
    };
    const keep = (reportId: string) =>
      admin.rpc("ops_keep_evidence", {
        p_report_id: reportId,
        p_request_ids: [first.request_id!],
        p_staff_id: staffId,
      });
    const resolveKept = (reportId: string) =>
      admin
        .from("abuse_reports")
        .update({
          status: "resolved",
          outcome: "kept: nothing wrong",
          resolved_at: new Date().toISOString(),
        })
        .eq("id", reportId);
    const count = async (reportId: string) => {
      const { count } = await admin
        .from("abuse_evidence")
        .select("id", { count: "exact", head: true })
        .eq("report_id", reportId);
      return count;
    };

    const plain = await reportFor();
    expect((await keep(plain)).data).toBe(1);
    await resolveKept(plain);
    expect(await count(plain)).toBe(0);
    // Nothing more is kept for it either.
    expect((await keep(plain)).data).toBe(0);

    const held = await reportFor();
    expect((await keep(held)).data).toBe(1);
    await admin.from("abuse_evidence").update({ legal_hold: true }).eq("report_id", held);
    await resolveKept(held);
    expect(await count(held)).toBe(1);

    // A report staff acted on keeps its evidence, whatever it is resolved as.
    const acted = await reportFor();
    expect((await keep(acted)).data).toBe(1);
    await admin
      .from("abuse_reports")
      .update({ acted_at: new Date().toISOString() })
      .eq("id", acted);
    await resolveKept(acted);
    expect(await count(acted)).toBe(1);
  });
});

async function endpointReport(endpoint: { id: string; slug: string }, userId: string) {
  const { data, error } = await admin
    .from("abuse_reports")
    .insert({
      source: "form",
      kind: "stolen_data",
      target: "endpoint",
      url: `https://go.example/w/${endpoint.slug}`,
      slug: endpoint.slug,
      endpoint_id: endpoint.id,
      user_id: userId,
      details: "A userscript sends logins here.",
    })
    .select("*")
    .single();
  if (error) throw error;
  reportIds.push(data.id);
  return data;
}

describe("a report's review", () => {
  it("is logged for staff only, never in the owner's support access list", async () => {
    const endpoint = await createEndpoint(ownerId, "review");
    const captured = await captureHttp(endpoint.slug);
    const report = await endpointReport(endpoint, ownerId);

    const session = await startReportReview(staffId, report.id);
    expect(session).toMatchObject({ reportId: report.id, ticketId: null, userId: ownerId });
    const rows = await viewRequests(staffId, session, endpoint.id);
    expect(rows.map((row) => row.id)).toContain(captured.request_id);
    await viewRequest(staffId, session, captured.request_id!);

    const { data: log } = await admin
      .from("abuse_review_log")
      .select("action, target_id, staff_id")
      .eq("report_id", report.id)
      .order("id");
    expect(log).toEqual([
      { action: "view_started", target_id: null, staff_id: staffId },
      { action: "view_endpoint", target_id: endpoint.slug, staff_id: staffId },
      { action: "view_request", target_id: captured.request_id, staff_id: staffId },
    ]);
    const { count } = await admin
      .from("support_access_log")
      .select("id", { count: "exact", head: true })
      .eq("user_id", ownerId);
    expect(count).toBe(0);

    // A review needs a report about an endpoint, and a ticket view a ticket.
    await expect(startViewSession(staffId, report.id)).rejects.toThrow("No such ticket");
  });

  it("closes 30 days after the decision", async () => {
    const endpoint = await createEndpoint(ownerId, "closed");
    const report = await endpointReport(endpoint, ownerId);
    await admin
      .from("abuse_reports")
      .update({
        status: "resolved",
        outcome: "kept: test",
        resolved_at: new Date(Date.now() - 31 * 86_400_000).toISOString(),
      })
      .eq("id", report.id);
    await expect(startReportReview(staffId, report.id)).rejects.toThrow("30 days");
    expect((await endpointReportForOps(report.id))?.reviewOpen).toBe(false);
  });

  it("keeps, reads and releases evidence, each logged", async () => {
    const endpoint = await createEndpoint(ownerId, "kept");
    const captured = await captureHttp(endpoint.slug);
    const report = await endpointReport(endpoint, ownerId);

    expect(await keepEvidence(report, staffId, [captured.request_id!])).toBe(1);
    const detail = await endpointReportForOps(report.id);
    expect(detail?.evidenceCount).toBe(1);
    const evidenceId = detail!.evidence[0].id;
    const read = await evidenceDetail(report, staffId, evidenceId);
    expect(read).toMatchObject({
      requestId: captured.request_id,
      method: "POST",
      path: "/collect",
    });
    expect(await setEvidenceHold(report, staffId, true)).toBe(1);
    expect(await setEvidenceHold(report, staffId, false)).toBe(1);

    const { data: log } = await admin
      .from("abuse_review_log")
      .select("action, target_id")
      .eq("report_id", report.id)
      .order("id");
    expect(log).toEqual([
      { action: "evidence_kept", target_id: captured.request_id },
      { action: "evidence_viewed", target_id: evidenceId },
      { action: "evidence_released", target_id: null },
    ]);
  });
});

describe("suspending from the operations center", () => {
  it("bans the account in GoTrue until the suspension is lifted", async () => {
    const userId = await createUser("banned");
    const result = await setAccountSuspended(userId, true);
    expect(result.endpoints).toBe(0);
    const { data: banned } = await admin.auth.admin.getUserById(userId);
    expect(Date.parse(banned.user!.banned_until!)).toBeGreaterThan(Date.now() + 365 * 86_400_000);
    await expect(setAccountSuspended(userId, true)).rejects.toMatchObject({ status: 409 });

    await setAccountSuspended(userId, false);
    const { data: lifted } = await admin.auth.admin.getUserById(userId);
    const until = lifted.user!.banned_until;
    expect(!until || Date.parse(until) <= Date.now()).toBe(true);
  });

  it("refuses a staff account", async () => {
    await expect(setAccountSuspended(staffId, true)).rejects.toBeInstanceOf(AbuseActionError);
  });
});

describe("a report recorded from an email", () => {
  it("resolves a capture address to its endpoint and refuses what is not ours", async () => {
    const endpoint = await createEndpoint(ownerId, "mailed");
    const domain = process.env.EMAIL_CAPTURE_DOMAIN ?? "mailhooks.cc";
    const report = await recordEmailReport({
      address: `${endpoint.slug.toUpperCase()}+tag@${domain}`,
      kind: "stolen_data",
      details: "An email to abuse@ said this address collects logins.",
      reporterName: null,
      reporterEmail: null,
    });
    if ("problem" in report) throw new Error(report.problem);
    reportIds.push(report.id);
    expect(report).toMatchObject({
      source: "email",
      target: "endpoint",
      endpoint_id: endpoint.id,
      user_id: ownerId,
      slug: endpoint.slug,
    });
    expect(
      await recordEmailReport({
        address: "https://example.com/w/whatever",
        kind: "spam",
        details: "Not ours.",
        reporterName: null,
        reporterEmail: null,
      })
    ).toEqual({ problem: "not_ours" });
  });
});
