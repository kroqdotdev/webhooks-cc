import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";

/*
 * Reports about capture endpoints in the operations center (/api/ops/reports,
 * migration 00114): recording one from an email, the queue, turning off,
 * suspending, undoing, evidence and resolving, with the owner's statement of
 * reasons and the reporter's decision by email; and the public form
 * (/api/report) taking endpoints, which needs no sharing. Staff sign-in (a session that
 * passed two-factor) is stood in for: the routes admit the user id in
 * x-test-staff, and everything after that is real. Sharing is off here, as
 * endpoint reports must work without it.
 */

delete process.env.EDGE_SECRET;
delete process.env.SHARE_PREVIEW_ORIGIN;
// The browser check is unit-tested (lib/turnstile.test.ts); here it is off.
delete process.env.TURNSTILE_SITE_KEY;
delete process.env.TURNSTILE_SECRET_KEY;

vi.mock("@/lib/staff", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/staff")>();
  return {
    ...real,
    authenticateStaffRequest: async (request: Request) => {
      const id = request.headers.get("x-test-staff");
      return id
        ? { success: true, userId: id }
        : { success: false, response: Response.json({ error: "Not found" }, { status: 404 }) };
    },
  };
});

if (!process.env.SUPABASE_URL) throw new Error("SUPABASE_URL env var required");
const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { autoRefreshToken: false, persistSession: false },
});

type Handler = (r: Request, c: { params: Promise<Record<string, string>> }) => Promise<Response>;
type Route = { POST?: Handler; GET?: Handler };

let routes: Record<string, Route>;
let lastMessage: (email: string) => { subject: string; text: string } | null;
let captureOrigin: string;

const ts = Date.now();
let counter = 0;
const userIds: string[] = [];
const endpointIds: string[] = [];
let staffId: string;

async function createUser() {
  counter += 1;
  const email = `test-abuse-reports-${counter}-${ts}@webhooks-test.local`;
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: "TestPassword123!",
    email_confirm: true,
  });
  if (error) throw error;
  userIds.push(data.user!.id);
  return { id: data.user!.id, email };
}

async function createEndpoint(userId: string) {
  counter += 1;
  const { data, error } = await admin
    .from("endpoints")
    .insert({ slug: `abuse-rep-${counter}-${ts}`, user_id: userId, name: "Collector" })
    .select("id, slug")
    .single();
  if (error) throw error;
  endpointIds.push(data.id);
  return data as { id: string; slug: string };
}

async function capture(slug: string) {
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

async function call(
  route: string,
  method: "GET" | "POST",
  opts: {
    body?: unknown;
    params?: Record<string, string>;
    query?: string;
    staff?: string | null;
  } = {}
) {
  const staff = opts.staff === undefined ? staffId : opts.staff;
  const res = await routes[route][method]!(
    new Request(`http://localhost/api/ops/reports${opts.query ?? ""}`, {
      method,
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.40",
        ...(staff ? { "x-test-staff": staff } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    { params: Promise.resolve(opts.params ?? {}) }
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const act = (id: string, body: Record<string, unknown>) =>
  call("report", "POST", { params: { id }, body });

async function recordReport(slug: string, reporterEmail: string | null) {
  const res = await call("reports", "POST", {
    body: {
      address: `${captureOrigin}/w/${slug}/collect`,
      kind: "stolen_data",
      details: "A userscript on a game forum posts players' logins to this address.",
      reporterName: reporterEmail ? "Ada Reporter" : "",
      reporterEmail: reporterEmail ?? "",
    },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return String(res.body.id);
}

const FACTS =
  "The endpoint receives logins that a userscript copies from a game's sign-in page without the players knowing.";

beforeAll(async () => {
  ({ getLastMessageForEmail: lastMessage } = await import("@/lib/email/dev-transport"));
  const { publicEnv } = await import("@/lib/env");
  captureOrigin = new URL(publicEnv().NEXT_PUBLIC_WEBHOOK_URL).origin;
  routes = {
    reports: await import("@/app/api/ops/reports/route"),
    report: await import("@/app/api/ops/reports/[id]/route"),
    evidence: await import("@/app/api/ops/reports/[id]/evidence/[evidenceId]/route"),
    views: await import("@/app/api/ops/view-sessions/route"),
    form: await import("@/app/api/report/route"),
  } as unknown as Record<string, Route>;
  staffId = (await createUser()).id;
  const { error } = await admin.from("staff").insert({ user_id: staffId });
  if (error) throw error;
});

afterAll(async () => {
  await admin.from("staff").delete().eq("user_id", staffId);
  await admin.from("abuse_evidence").delete().in("user_id", userIds);
  await admin.from("abuse_reports").delete().in("user_id", userIds);
  await admin.from("abuse_reports").delete().like("url", `%-${ts}%`);
  if (endpointIds.length > 0) {
    await admin.from("requests").delete().in("endpoint_id", endpointIds);
    await admin.from("endpoint_daily_stats").delete().in("endpoint_id", endpointIds);
    await admin.from("endpoints").delete().in("id", endpointIds);
  }
  for (const id of userIds) await admin.auth.admin.deleteUser(id);
});

describe("the operations center's endpoint reports", () => {
  it("are for staff only", async () => {
    expect((await call("reports", "GET", { staff: null })).status).toBe(404);
  });

  it("refuse addresses that are not an endpoint of ours", async () => {
    const res = await call("reports", "POST", {
      body: {
        address: "https://example.com/w/acme",
        kind: "spam",
        details: "Someone wrote in about this.",
      },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not an address webhooks.cc serves/);
    const gone = await call("reports", "POST", {
      body: {
        address: `${captureOrigin}/w/nobody-has-this-${ts}`,
        kind: "spam",
        details: "Someone wrote in about this.",
      },
    });
    expect(gone.body.error).toMatch(/No endpoint has that address/);
  });

  it("turn an endpoint off with a statement of reasons, and undo it", async () => {
    const owner = await createUser();
    const endpoint = await createEndpoint(owner.id);
    const captured = await capture(endpoint.slug);
    const reporter = `reporter-${counter}-${ts}@webhooks-test.local`;
    const id = await recordReport(endpoint.slug, reporter);

    const list = await call("reports", "GET", { query: "?view=open" });
    const listed = (list.body.reports as { id: string; endpoint: { id: string } | null }[]).find(
      (r) => r.id === id
    );
    expect(listed?.endpoint?.id).toBe(endpoint.id);

    expect((await act(id, { action: "turn_off", facts: FACTS })).status).toBe(400);
    expect((await act(id, { action: "turn_off", confirm: true, facts: "short" })).status).toBe(400);
    const off = await act(id, { action: "turn_off", confirm: true, facts: FACTS });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body.message).toMatch(/statement of reasons/);
    expect((await capture(endpoint.slug)).status).toBe("disabled");
    expect((await act(id, { action: "turn_off", confirm: true, facts: FACTS })).status).toBe(409);

    const statement = lastMessage(owner.email);
    expect(statement?.subject).toBe("We turned off one of your endpoints");
    expect(statement?.text).toContain(FACTS);
    expect(statement?.text).toContain(`${captureOrigin}/w/${endpoint.slug}`);
    expect(statement?.text).toContain("Danish courts");
    // Staff's words only: nothing the endpoint captured.
    expect(statement?.text).not.toContain("hunter2");
    const row = await admin.from("abuse_reports").select("statement_sent_at").eq("id", id).single();
    expect(row.data?.statement_sent_at).not.toBeNull();

    const { data: audit } = await admin
      .from("audit_events")
      .select("action, actor_user_id, target_user_id")
      .eq("target_id", endpoint.id)
      .eq("action", "ops.endpoint_turned_off");
    expect(audit).toEqual([
      { action: "ops.endpoint_turned_off", actor_user_id: staffId, target_user_id: owner.id },
    ]);

    // Evidence is kept from the review and read back, both logged.
    const kept = await act(id, { action: "keep_evidence", requestIds: [captured.request_id] });
    expect(kept.body.message).toBe("Kept 1 request as evidence.");
    const detail = (await call("report", "GET", { params: { id } })).body.report as {
      evidence: { id: string }[];
    };
    const evidence = await call("evidence", "GET", {
      params: { id, evidenceId: detail.evidence[0].id },
    });
    expect(evidence.body.evidence).toMatchObject({
      body: '{"user":"someone","password":"hunter2"}',
    });

    const on = await act(id, { action: "turn_on", confirm: true });
    expect(on.status).toBe(200);
    expect((await capture(endpoint.slug)).status).toBe("ok");

    const resolved = await act(id, { action: "resolve", outcome: "removed", note: "Turned off" });
    expect(resolved.status).toBe(200);
    const decision = lastMessage(reporter);
    expect(decision?.subject).toBe("About your report");
    expect(decision?.text).toContain("took it down");
    expect(decision?.text).not.toContain("userscript");
    // A resolved report takes no new action.
    expect((await act(id, { action: "suspend", confirm: true, facts: FACTS })).status).toBe(409);
  });

  it("suspend an account, keep a report's turning off past the suspension, and lift it", async () => {
    const owner = await createUser();
    const endpoint = await createEndpoint(owner.id);
    const other = await createEndpoint(owner.id);
    const id = await recordReport(endpoint.slug, null);

    const suspended = await act(id, { action: "suspend", confirm: true, facts: FACTS });
    expect(suspended.status, JSON.stringify(suspended.body)).toBe(200);
    expect(suspended.body.message).toMatch(/2 endpoints turned off/);
    expect(lastMessage(owner.email)?.subject).toBe("We suspended your webhooks.cc account");
    const { data: banned } = await admin.auth.admin.getUserById(owner.id);
    expect(banned.user?.banned_until).toBeTruthy();

    // Turned off after the report as well, so lifting the suspension leaves it off.
    expect((await act(id, { action: "turn_off", confirm: true, facts: FACTS })).status).toBe(200);
    // Turning it back on while the account is suspended leaves it off for the suspension.
    const on = await act(id, { action: "turn_on", confirm: true });
    expect(on.body.message).toMatch(/stays off until the suspension is lifted/);
    expect((await capture(endpoint.slug)).status).toBe("disabled");
    expect((await act(id, { action: "turn_off", confirm: true, facts: FACTS })).status).toBe(200);
    const lifted = await act(id, { action: "lift_suspension", confirm: true });
    expect(lifted.status).toBe(200);
    expect((await capture(endpoint.slug)).status).toBe("disabled");
    expect((await capture(other.slug)).status).toBe("ok");
    expect((await act(id, { action: "lift_suspension", confirm: true })).status).toBe(409);
  });

  it("delete an endpoint, and never suspend staff", async () => {
    const owner = await createUser();
    const endpoint = await createEndpoint(owner.id);
    const id = await recordReport(endpoint.slug, null);
    const deleted = await act(id, { action: "delete_endpoint", confirm: true, facts: FACTS });
    expect(deleted.status).toBe(200);
    const { data: gone } = await admin.from("endpoints").select("id").eq("id", endpoint.id);
    expect(gone).toEqual([]);
    expect(lastMessage(owner.email)?.subject).toBe("We deleted one of your endpoints");
    const report = (await call("report", "GET", { params: { id } })).body.report as {
      endpoint: unknown;
      slug: string;
    };
    expect(report).toMatchObject({ endpoint: null, slug: endpoint.slug });

    const staffEndpoint = await createEndpoint(staffId);
    const staffReport = await recordReport(staffEndpoint.slug, null);
    const refused = await act(staffReport, { action: "suspend", confirm: true, facts: FACTS });
    expect(refused.status).toBe(400);
  });

  it("keep an endpoint's latest requests without anyone reading them", async () => {
    const owner = await createUser();
    const endpoint = await createEndpoint(owner.id);
    await capture(endpoint.slug);
    await capture(endpoint.slug);
    const id = await recordReport(endpoint.slug, null);
    expect((await act(id, { action: "keep_endpoint_evidence" })).status).toBe(400);
    const kept = await act(id, { action: "keep_endpoint_evidence", confirm: true });
    expect(kept.body.message).toBe("Kept the latest 2 requests as evidence, unread.");
    const { data: log } = await admin
      .from("abuse_review_log")
      .select("action, target_id")
      .eq("report_id", id);
    expect(log).toEqual([{ action: "evidence_kept", target_id: "2 latest, unread" }]);
  });

  it("open a review from a report, without consent", async () => {
    const owner = await createUser();
    const endpoint = await createEndpoint(owner.id);
    const id = await recordReport(endpoint.slug, null);
    const res = await call("views", "POST", { body: { reportId: id } });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ reportId: id, ticketNumber: null, userId: owner.id });
  });

  it("open a child sexual abuse report's review and evidence only when staff confirm", async () => {
    const owner = await createUser();
    const endpoint = await createEndpoint(owner.id);
    await capture(endpoint.slug);
    const id = await recordReport(endpoint.slug, null);
    await admin.from("abuse_reports").update({ kind: "csam" }).eq("id", id);

    const refused = await call("views", "POST", { body: { reportId: id } });
    expect(refused.status).toBe(409);
    const opened = await call("views", "POST", { body: { reportId: id, confirm: true } });
    expect(opened.status).toBe(201);

    await act(id, { action: "keep_endpoint_evidence", confirm: true });
    const { data: kept } = await admin
      .from("abuse_evidence")
      .select("id")
      .eq("report_id", id)
      .single();
    const params = { id, evidenceId: kept!.id };
    expect((await call("evidence", "GET", { params })).status).toBe(409);
    const read = await call("evidence", "GET", { params, query: "?confirm=1" });
    expect(read.status).toBe(200);
  });

  it("refuse to resolve as left up while what was done stands", async () => {
    const owner = await createUser();
    const endpoint = await createEndpoint(owner.id);
    await capture(endpoint.slug);
    const id = await recordReport(endpoint.slug, null);
    await act(id, { action: "keep_endpoint_evidence", confirm: true });
    expect((await act(id, { action: "turn_off", confirm: true, facts: FACTS })).status).toBe(200);
    const refused = await act(id, { action: "resolve", outcome: "kept", note: "Misclick" });
    expect(refused.status).toBe(409);
    expect((await act(id, { action: "turn_on", confirm: true })).status).toBe(200);
    // Undone: it may be left up now, and keeps its evidence, since it was acted on.
    const resolved = await act(id, { action: "resolve", outcome: "kept", note: "Contested" });
    expect(resolved.status).toBe(200);
    expect((resolved.body.report as { evidence: unknown[] }).evidence).toHaveLength(1);
  });

  it("keep nothing for a report resolved without action", async () => {
    const owner = await createUser();
    const endpoint = await createEndpoint(owner.id);
    await capture(endpoint.slug);
    const id = await recordReport(endpoint.slug, null);
    await act(id, { action: "keep_endpoint_evidence", confirm: true });
    const resolved = await act(id, { action: "resolve", outcome: "kept", note: "Nothing wrong" });
    expect(resolved.status).toBe(200);
    expect((resolved.body.report as { evidence: unknown[] }).evidence).toEqual([]);
    const again = await act(id, { action: "keep_endpoint_evidence", confirm: true });
    expect(again.status).toBe(409);
  });

  it("delete held evidence of a report left up when the hold is released", async () => {
    const owner = await createUser();
    const endpoint = await createEndpoint(owner.id);
    await capture(endpoint.slug);
    const id = await recordReport(endpoint.slug, null);
    await act(id, { action: "keep_endpoint_evidence", confirm: true });
    await act(id, { action: "hold_evidence", hold: true });
    await act(id, { action: "resolve", outcome: "kept", note: "Nothing wrong" });
    const released = await act(id, { action: "hold_evidence", hold: false });
    expect(released.body.message).toContain("evidence deleted");
    expect((released.body.report as { evidence: unknown[] }).evidence).toEqual([]);
  });
});

let formIp = 0;
async function formReport(body: Record<string, unknown>) {
  formIp += 1;
  const res = await routes.form.POST!(
    new Request("http://localhost/api/report", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": `198.51.100.${100 + formIp}`,
      },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) }
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("the public report form, about endpoints", () => {
  const form = (url: string, email: string) => ({
    url,
    kind: "stolen_data",
    details: "A userscript posts players' logins here.",
    name: "Ada Reporter",
    email,
    agree: true,
  });

  it("takes an endpoint's URL and tells the reporter only the checked address", async () => {
    const owner = await createUser();
    const endpoint = await createEndpoint(owner.id);
    const reporter = `form-${counter}-${ts}@webhooks-test.local`;
    const url = `${captureOrigin}/w/${endpoint.slug}/collect?game=acme`;
    const sent = await formReport(form(url, reporter));
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body).toEqual({ ok: true, receiptTo: reporter });

    const { data: row } = await admin
      .from("abuse_reports")
      .select("*")
      .eq("endpoint_id", endpoint.id)
      .single();
    expect(row).toMatchObject({
      source: "form",
      kind: "stolen_data",
      target: "endpoint",
      slug: endpoint.slug,
      user_id: owner.id,
      name: null,
      url,
      reporter_email: reporter,
    });
    const receipt = lastMessage(reporter);
    expect(receipt?.subject).toBe("We got your report");
    expect(receipt?.text).toContain(`${captureOrigin}/w/${endpoint.slug}.`);
    expect(receipt?.text).not.toContain("/collect");
    expect(receipt?.text).toContain("the service the endpoint runs on");

    const { serverEnv } = await import("@/lib/env");
    const alert = lastMessage(serverEnv().SUPPORT_ALERT_EMAIL);
    expect(alert?.text).toContain(`/ops/reports?report=${row!.id}`);
    expect(alert?.text).not.toContain("userscript");
  });

  it("takes an address the endpoint receives mail at", async () => {
    const owner = await createUser();
    const endpoint = await createEndpoint(owner.id);
    const { serverEnv } = await import("@/lib/env");
    const sent = await formReport(
      form(`${endpoint.slug}+inbox@${serverEnv().EMAIL_CAPTURE_DOMAIN}`, "")
    );
    // Name and email are required for everything but child sexual abuse.
    expect(sent.status).toBe(400);
    const named = await formReport(
      form(
        `${endpoint.slug}+inbox@${serverEnv().EMAIL_CAPTURE_DOMAIN}`,
        `mail-${ts}@webhooks-test.local`
      )
    );
    expect(named.status, JSON.stringify(named.body)).toBe(200);
    const { data: row } = await admin
      .from("abuse_reports")
      .select("target, endpoint_id")
      .eq("endpoint_id", endpoint.id)
      .single();
    expect(row).toEqual({ target: "endpoint", endpoint_id: endpoint.id });
  });

  it("refuses what is not ours and endpoints that do not exist", async () => {
    const outside = await formReport(form("https://example.com/w/acme", "a@webhooks-test.local"));
    expect(outside.status).toBe(400);
    expect(outside.body.error).toMatch(/isn't an address webhooks.cc serves/);
    // Without sharing, previews are not offered as something to report.
    expect(outside.body.error).not.toMatch(/preview/);
    const missing = await formReport(
      form(`${captureOrigin}/w/nobody-has-this-${ts}`, "a@webhooks-test.local")
    );
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatch(/No endpoint has that address/);
  });
});

describe("reports nobody decides (migration 00115)", () => {
  const backdate = (id: string, days: number) =>
    admin
      .from("abuse_reports")
      .update({ created_at: new Date(Date.now() - days * 86_400_000).toISOString() })
      .eq("id", id);

  it("close after 90 days as left up, deleting unheld evidence and telling the reporter", async () => {
    const { closeStaleReports } = await import("@/lib/abuse/stale");
    const owner = await createUser();
    const endpoint = await createEndpoint(owner.id);
    await capture(endpoint.slug);
    const reporter = `reporter-stale-${ts}@webhooks-test.local`;
    const id = await recordReport(endpoint.slug, reporter);
    await act(id, { action: "keep_endpoint_evidence", confirm: true });
    const held = await recordReport(endpoint.slug, null);
    await act(held, { action: "keep_endpoint_evidence", confirm: true });
    await act(held, { action: "hold_evidence", hold: true });
    const young = await recordReport(endpoint.slug, null);
    await backdate(id, 91);
    await backdate(held, 91);
    await backdate(young, 89);

    expect(await closeStaleReports()).toBeGreaterThanOrEqual(2);

    const { data: rows } = await admin
      .from("abuse_reports")
      .select("id, status, outcome, resolved_by, resolved_at")
      .in("id", [id, held, young]);
    const byId = new Map((rows ?? []).map((r) => [r.id, r]));
    expect(byId.get(id)).toMatchObject({
      status: "resolved",
      outcome: "kept: closed after 90 days without a decision",
      resolved_by: null,
    });
    expect(byId.get(held)?.status).toBe("resolved");
    expect(byId.get(young)?.status).toBe("open");

    const { data: evidence } = await admin
      .from("abuse_evidence")
      .select("report_id, legal_hold")
      .in("report_id", [id, held]);
    expect(evidence).toEqual([{ report_id: held, legal_hold: true }]);

    const mail = lastMessage(reporter);
    expect(mail?.text).toContain("We closed your report of");
    expect(mail?.text).toContain("without a decision");
  });

  it("close a report acted on as taken down while the action stands", async () => {
    const { closeStaleReports } = await import("@/lib/abuse/stale");
    const owner = await createUser();
    const endpoint = await createEndpoint(owner.id);
    await capture(endpoint.slug);
    const reporter = `reporter-acted-${ts}@webhooks-test.local`;
    const id = await recordReport(endpoint.slug, reporter);
    await act(id, { action: "keep_endpoint_evidence", confirm: true });
    expect((await act(id, { action: "turn_off", confirm: true, facts: FACTS })).status).toBe(200);
    await backdate(id, 91);

    await closeStaleReports();

    const { data: row } = await admin
      .from("abuse_reports")
      .select("status, outcome, resolved_at")
      .eq("id", id)
      .single();
    expect(row).toMatchObject({
      status: "resolved",
      outcome: "removed: closed after 90 days without a decision",
    });
    const { data: evidence } = await admin
      .from("abuse_evidence")
      .select("expires_at")
      .eq("report_id", id);
    expect(evidence).toHaveLength(1);
    expect(evidence![0].expires_at).not.toBeNull();
    expect(lastMessage(reporter)?.text).toContain("took it down");
  });

  it("send staff one digest a day of reports open longer than 7 days", async () => {
    const { sendStaleDigest } = await import("@/lib/abuse/stale");
    const { serverEnv } = await import("@/lib/env");
    const { utcDay } = await import("@/lib/ops/metrics");
    const owner = await createUser();
    const endpoint = await createEndpoint(owner.id);
    const id = await recordReport(endpoint.slug, null);
    // Older than what other suites leave open, so it is among the listed.
    await backdate(id, 85);
    const now = new Date();
    now.setUTCHours(12);
    await admin
      .from("ops_daily_runs")
      .delete()
      .eq("job", "abuse-reports-digest")
      .eq("day", utcDay(now));

    expect(await sendStaleDigest(now)).toBe(true);
    const mail = lastMessage(serverEnv().SUPPORT_ALERT_EMAIL);
    expect(mail?.subject).toMatch(/waited more than 7 days/);
    expect(mail?.text).toContain(`/ops/reports?report=${id}`);
    expect(await sendStaleDigest(now)).toBe(false);

    const early = new Date(now);
    early.setUTCHours(5);
    expect(await sendStaleDigest(early)).toBe(false);
  });
});
