import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { boughtMatches } from "@/lib/billing/checkout-links";

/*
 * Migration 00118: billing exceptions (/api/ops/billing, marking handled and
 * reopening), system health (/api/ops/health and the SECURITY DEFINER
 * functions behind it), the staff audit log (/api/ops/audit) and the
 * overview's attention strip (/api/ops/attention). Staff sign-in (a session
 * that passed two-factor) is stood in for: the routes admit the user id in
 * x-test-staff, and everything after that is real.
 */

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
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.SUPABASE_ANON_KEY!;
const anon = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL,
  anonKey,
  {
    auth: { autoRefreshToken: false, persistSession: false },
  }
);

type Handler = (r: Request) => Promise<Response>;
type Route = { GET?: Handler; POST?: Handler; DELETE?: Handler };
let routes: Record<"billing" | "handled" | "health" | "audit" | "attention", Route>;

const ts = Date.now();
const userIds: string[] = [];
let staffId: string;
let customerId: string;
let customerEmail: string;
const subscription = `sub_itest_${ts}`;
const orderId = `ord_itest_${ts}`;
const addonSubscription = `sub_addon_itest_${ts}`;
let approvalId: string | null = null;
let checkoutId: string | null = null;
let spendId: string | null = null;
let quietApprovalId: string | null = null;
let settledCheckoutId: string | null = null;
let domainId: string | null = null;
let mismatchCheckoutId: string | null = null;
const dupKey = () => `dup:${customerId}:${subscription}:not_a_twin`;
/** A mismatched link's case: the link and the session that paid it. */
const mismatchKey = (link: string | null, paidBy = "unknown") =>
  `checkout:mismatch:${link}:${paidBy}`;

async function createUser(label: string) {
  const email = `test-ops-health-${label}-${ts}@webhooks-test.local`;
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: "TestPassword123!",
    email_confirm: true,
  });
  if (error) throw error;
  userIds.push(data.user!.id);
  return { id: data.user!.id, email };
}

/** When an item last happened as the list answers it (its `at`), or null when it is not listed. */
async function seenOf(key: string): Promise<string | null> {
  const { data, error } = await admin.rpc(
    "ops_billing_exception_cases" as never,
    { p_handled: null, p_limit: 1, p_key: key } as never
  );
  if (error) throw error;
  return ((data ?? []) as { last_at: string }[])[0]?.last_at ?? null;
}

async function call(
  route: keyof typeof routes,
  method: keyof Route,
  opts: { query?: string; body?: unknown; staff?: string | null; autoSeen?: boolean } = {}
) {
  const staff = opts.staff === undefined ? staffId : opts.staff;
  // A note is sent with the time the page showed, as the page sends it.
  if (
    route === "handled" &&
    method === "POST" &&
    opts.autoSeen !== false &&
    opts.body &&
    typeof opts.body === "object" &&
    !("seen" in opts.body) &&
    typeof (opts.body as { key?: unknown }).key === "string"
  ) {
    const seen = await seenOf((opts.body as { key: string }).key);
    opts = { ...opts, body: { ...opts.body, seen: seen ?? new Date().toISOString() } };
  }
  const res = await routes[route][method]!(
    new Request(`http://localhost/api/ops/x${opts.query ?? ""}`, {
      method,
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.41",
        ...(staff ? { "x-test-staff": staff } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    })
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function seedDuplicate(at: string) {
  const { error } = await admin.from("audit_events").insert({
    actor_type: "polar",
    action: "billing.duplicate_plan_reported",
    outcome: "error",
    occurred_at: at,
    target_user_id: customerId,
    target_id: subscription,
    metadata: { reason: "not_a_twin", stored_subscription_id: `sub_held_${ts}` },
  });
  if (error) throw error;
}

type Item = {
  key: string;
  occurrences: number;
  handled: { note: string } | null;
  earlier: { note: string } | null;
  account: { label: string; href: string } | null;
};
const items = (body: Record<string, unknown>) => body.items as Item[];

beforeAll(async () => {
  routes = {
    billing: await import("@/app/api/ops/billing/route"),
    handled: await import("@/app/api/ops/billing/handled/route"),
    health: await import("@/app/api/ops/health/route"),
    audit: await import("@/app/api/ops/audit/route"),
    attention: await import("@/app/api/ops/attention/route"),
  } as unknown as typeof routes;
  staffId = (await createUser("staff")).id;
  const customer = await createUser("customer");
  customerId = customer.id;
  customerEmail = customer.email;
  const { error } = await admin.from("staff").insert({ user_id: staffId });
  if (error) throw error;
  await seedDuplicate(new Date(Date.now() - 60 * 60_000).toISOString());
  await seedDuplicate(new Date(Date.now() - 30 * 60_000).toISOString());
});

afterAll(async () => {
  await admin.from("ops_exceptions_handled").delete().like("item_key", `%${subscription}%`);
  await admin.from("ops_exceptions_handled").delete().like("item_key", `%${orderId}%`);
  if (domainId) {
    await admin.from("ops_exceptions_handled").delete().like("item_key", `domain:${domainId}:%`);
    await admin.from("inbound_domains").delete().eq("id", domainId);
  }
  await admin.from("audit_events").delete().eq("target_id", orderId);
  await admin.from("audit_events").delete().eq("target_id", addonSubscription);
  if (checkoutId) {
    await admin.from("billing_checkouts").delete().eq("id", checkoutId);
    await admin.from("audit_events").delete().eq("target_id", checkoutId);
  }
  if (spendId) await admin.from("agent_budget_spends").delete().eq("id", spendId);
  if (mismatchCheckoutId) {
    await admin.from("billing_checkouts").delete().eq("id", mismatchCheckoutId);
  }
  if (settledCheckoutId) {
    await admin.from("billing_checkouts").delete().eq("id", settledCheckoutId);
    await admin.from("audit_events").delete().eq("target_id", settledCheckoutId);
  }
  if (quietApprovalId) {
    await admin.from("approvals").delete().eq("id", quietApprovalId);
    await admin.from("audit_events").delete().eq("target_id", quietApprovalId);
  }
  if (approvalId) {
    await admin.from("approvals").delete().eq("id", approvalId);
    await admin.from("audit_events").delete().eq("target_id", approvalId);
  }
  await admin.from("audit_events").delete().eq("target_id", subscription);
  await admin.from("audit_events").delete().eq("actor_user_id", staffId);
  await admin.from("ops_exceptions_handled").delete().like("item_key", `%${customerId}%`);
  for (const id of [approvalId, quietApprovalId, checkoutId, settledCheckoutId, mismatchCheckoutId])
    if (id) await admin.from("ops_exceptions_handled").delete().like("item_key", `%${id}%`);
  await admin.from("billing_exceptions").delete().eq("user_id", customerId);
  await admin.from("staff").delete().eq("user_id", staffId);
  for (const id of userIds) await admin.auth.admin.deleteUser(id);
});

describe("the health functions", () => {
  it("are for the service role only, refused to a signed-in account too", async () => {
    const signedIn = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL!,
      anonKey,
      { auth: { autoRefreshToken: false, persistSession: false } }
    );
    const { error: signInError } = await signedIn.auth.signInWithPassword({
      email: customerEmail,
      password: "TestPassword123!",
    });
    if (signInError) throw signInError;
    const calls: [string, Record<string, unknown>][] = [
      ["ops_health_queues", {}],
      ["ops_failed_deliveries_by_hour", {}],
      ["ops_cron_jobs", {}],
      ["prune_cron_run_details", {}],
      ["ops_billing_exception_cases", { p_handled: false }],
      ["ops_billing_exception_open_count", {}],
      ["prune_billing_exceptions", {}],
      [
        "set_aside_overage_report",
        {
          p_resource: "requests",
          p_account_kind: "user",
          p_account_id: customerId,
          p_to_total: 1,
          p_amount: 1,
          p_event_id: "x",
          p_lease: new Date().toISOString(),
        },
      ],
      [
        "ops_mark_billing_exception_handled",
        { p_key: "x:y", p_note: "x", p_staff: customerId, p_seen: new Date().toISOString() },
      ],
      [
        "record_billing_exception",
        {
          p_key: "x:y",
          p_source: "x",
          p_kind: "x",
          p_user_id: null,
          p_team_id: null,
          p_target_id: null,
          p_details: {},
          p_at: new Date().toISOString(),
          p_reopen_after: null,
        },
      ],
    ];
    for (const client of [anon, signedIn]) {
      for (const [fn, args] of calls) {
        const { error } = await client.rpc(fn, args);
        // Permission denied, which only a function that exists answers (a
        // missing one is PGRST202), with these exact arguments.
        expect(error?.code, fn).toBe("42501");
      }
      for (const table of ["ops_exceptions_handled", "billing_exceptions"]) {
        const { data } = await client.from(table).select("item_key").limit(1);
        expect(data ?? [], table).toEqual([]);
      }
    }
    // The service role reaches them.
    const { error } = await admin.rpc("ops_billing_exception_open_count" as never);
    expect(error).toBeNull();
  });

  it("count each queue with a cap and an oldest due time", async () => {
    const { data, error } = await admin.rpc("ops_health_queues");
    expect(error).toBeNull();
    const queues = data as Record<string, Record<string, unknown>>;
    for (const key of ["forwarding", "fileDrops", "parses", "storageDeletions"]) {
      expect(queues[key], key).toMatchObject({
        waiting: expect.any(Number),
        due: expect.any(Number),
        retrying: expect.any(Number),
        capped: expect.any(Boolean),
      });
      expect(queues[key].waiting as number).toBeLessThanOrEqual(10_000);
    }
    expect(queues.overage).toMatchObject({
      waiting: expect.any(Number),
      stuck: expect.any(Number),
      idle: expect.any(Number),
      noCustomer: expect.any(Number),
    });
    expect(queues.failedLastHour).toMatchObject({
      count: expect.any(Number),
      capped: expect.any(Boolean),
    });
  });

  it("give failed deliveries for each hour of the last day", async () => {
    const { data, error } = await admin.rpc("ops_failed_deliveries_by_hour");
    expect(error).toBeNull();
    const rows = data as { hour: string; failed: number }[];
    // Every hour, zero where nothing failed, the current one last.
    expect(rows).toHaveLength(24);
    expect(Date.parse(rows[23].hour)).toBeLessThanOrEqual(Date.now());
    expect(Date.now() - Date.parse(rows[23].hour)).toBeLessThan(3_600_000);
    const hours = rows.map((r) => Date.parse(r.hour));
    expect([...hours].sort((a, b) => a - b)).toEqual(hours);
  });

  it("list the pg_cron jobs with their runs, the pruning job among them", async () => {
    const { data, error } = await admin.rpc("ops_cron_jobs");
    expect(error).toBeNull();
    const jobs = data as { jobname: string; schedule: string; runs_24h: number }[];
    const prune = jobs.find((job) => job.jobname === "prune-cron-run-details");
    expect(prune?.schedule).toBe("53 * * * *");
    for (const job of jobs as ((typeof jobs)[number] & { counts_partial: unknown })[]) {
      expect(Number.isInteger(Number(job.runs_24h)), job.jobname).toBe(true);
      expect(Number(job.runs_24h), job.jobname).toBeGreaterThanOrEqual(0);
      expect(typeof job.counts_partial, job.jobname).toBe("boolean");
    }
  });

  it("count an overage range failing a minute after its first claim, until confirmed", async () => {
    // The claim itself is tested with its own accounts in supabase-capacity
    // and business-billing; claiming here would take theirs too.
    const { data: before, error } = await admin
      .from("users")
      .select("overage_total, overage_reported")
      .eq("id", customerId)
      .single();
    if (error) throw error;
    const total = Number(before.overage_total);
    const reported = Number(before.overage_reported);
    try {
      // Taken again just now (a fresh lease) after failing for 5 minutes;
      // no Polar customer, so no reporter claims it meanwhile.
      await admin
        .from("users")
        .update({
          overage_total: reported + 5,
          overage_reporting_to: reported + 5,
          overage_report_lease: new Date(Date.now() + 90_000).toISOString(),
          overage_reporting_since: new Date(Date.now() - 5 * 60_000).toISOString(),
        } as never)
        .eq("id", customerId)
        .throwOnError();
      const { data: health } = await admin.rpc("ops_health_queues" as never).throwOnError();
      const overage = (health as unknown as { overage: Record<string, unknown> }).overage;
      expect(overage.stuck as number).toBeGreaterThanOrEqual(1);
      expect(overage.requestsWaiting as number).toBeGreaterThanOrEqual(1);
      expect(Date.parse(overage.oldestClaimedAt as string)).toBeLessThanOrEqual(
        Date.now() - 4 * 60_000
      );

      await admin
        .rpc(
          "complete_overage_report" as never,
          { p_account_kind: "user", p_account_id: customerId, p_to_total: reported + 5 } as never
        )
        .throwOnError();
      const { data: after } = await admin
        .from("users")
        .select("overage_reporting_to, overage_reporting_since")
        .eq("id", customerId)
        .single()
        .throwOnError();
      expect(after).toEqual({ overage_reporting_to: null, overage_reporting_since: null });
    } finally {
      await admin
        .from("users")
        .update({
          overage_total: total,
          overage_reported: reported,
          overage_reporting_to: null,
          overage_report_lease: null,
          overage_reporting_since: null,
        } as never)
        .eq("id", customerId);
    }
  });

  it("set a refused overage range aside only with its case, and only once", async () => {
    const { data: before } = await admin
      .from("users")
      .select("overage_total, overage_reported")
      .eq("id", customerId)
      .single()
      .throwOnError();
    const total = Number((before as { overage_total: number }).overage_total);
    const reported = Number((before as { overage_reported: number }).overage_reported);
    const eventId = `overage:user:${customerId}:${reported}-${reported + 7}`;
    // The lease a claim answers names it: microseconds included.
    const lease = "2099-01-01T00:00:00.123456+00:00";
    const args = {
      p_resource: "requests",
      p_account_kind: "user",
      p_account_id: customerId,
      p_to_total: reported + 7,
      p_amount: 7,
      p_event_id: eventId,
      p_lease: lease,
    };
    try {
      await admin
        .from("users")
        .update({
          overage_total: reported + 7,
          overage_reporting_to: reported + 7,
          overage_report_lease: lease,
        } as never)
        .eq("id", customerId)
        .throwOnError();
      // Another claim holds the range now (this one's lease ran out and the
      // same range was claimed again): its refusal sets nothing aside.
      const stale = await admin.rpc(
        "set_aside_overage_report" as never,
        { ...args, p_lease: "2099-01-01T00:00:00.123455+00:00" } as never
      );
      expect(stale).toMatchObject({ data: false, error: null });
      const first = await admin.rpc("set_aside_overage_report" as never, args as never);
      expect(first).toMatchObject({ data: true, error: null });
      const { data: after } = await admin
        .from("users")
        .select("overage_reported, overage_reporting_to")
        .eq("id", customerId)
        .single()
        .throwOnError();
      expect(after).toMatchObject({ overage_reported: reported + 7, overage_reporting_to: null });
      const key = `attention:overage_refused:${customerId}:${eventId}`;
      const { data: stored } = await admin
        .from("billing_exceptions")
        .select("kind, details")
        .eq("item_key", key)
        .single()
        .throwOnError();
      expect(stored).toMatchObject({
        kind: "overage_refused",
        details: { resource: "requests", amount: 7 },
      });
      // Already set aside (another reporter got there): nothing more.
      const again = await admin.rpc("set_aside_overage_report" as never, args as never);
      expect(again).toMatchObject({ data: false, error: null });
      const { count } = await admin
        .from("audit_events")
        .select("id", { count: "exact", head: true })
        .eq("target_id", eventId);
      expect(count).toBe(1);
    } finally {
      await admin.from("audit_events").delete().eq("target_id", eventId);
      await admin.from("billing_exceptions").delete().like("item_key", `%${eventId}`);
      await admin
        .from("users")
        .update({
          overage_total: total,
          overage_reported: reported,
          overage_reporting_to: null,
          overage_report_lease: null,
          overage_reporting_since: null,
        } as never)
        .eq("id", customerId);
    }
  });

  it("prune old run history without failing", async () => {
    const { error } = await admin.rpc("prune_cron_run_details");
    expect(error).toBeNull();
  });
});

describe("/api/ops/health", () => {
  it("is missing for anyone but staff", async () => {
    expect((await call("health", "GET", { staff: null })).status).toBe(404);
  });
  it("answers queues, failures, jobs and checks, never a check's address", async () => {
    const { status, body } = await call("health", "GET");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      queues: expect.any(Array),
      failed: expect.any(Array),
      cron: expect.any(Array),
      checks: expect.any(Array),
      counts: { bad: expect.any(Number), warn: expect.any(Number) },
    });
    const checks = JSON.stringify(body.checks);
    expect(checks).not.toMatch(/https?:/);
  });
});

describe("billing exceptions", () => {
  it("list a second plan subscription once, counting its repeats", async () => {
    const { status, body } = await call("billing", "GET");
    expect(status).toBe(200);
    const item = items(body).find((i) => i.key === dupKey());
    expect(item).toMatchObject({ occurrences: 2, handled: null });
    expect(item?.account).toMatchObject({
      label: customerEmail,
      href: `/ops/accounts/${customerId}`,
    });
    expect(body.open as number).toBeGreaterThanOrEqual(1);
  });

  it("refuse a note that is missing, too long, or for an unknown item", async () => {
    expect((await call("handled", "POST", { body: { key: dupKey(), note: " " } })).status).toBe(
      400
    );
    expect(
      (await call("handled", "POST", { body: { key: dupKey(), note: "x".repeat(1001) } })).status
    ).toBe(400);
    expect((await call("handled", "POST", { body: { key: "not a key", note: "x" } })).status).toBe(
      400
    );
    expect(
      (await call("handled", "POST", { body: { key: `dup:${customerId}:sub_none:x`, note: "x" } }))
        .status
    ).toBe(404);
    expect(
      (await call("handled", "POST", { staff: null, body: { key: dupKey(), note: "x" } })).status
    ).toBe(404);
    // Without when the page showed it, or with something that is not a time:
    // a save could cover a repeat nobody read.
    for (const seen of [undefined, "invalid", "2026-12-05"]) {
      const refused = await call("handled", "POST", {
        autoSeen: false,
        body: { key: dupKey(), note: "x", ...(seen === undefined ? {} : { seen }) },
      });
      expect(refused.status, String(seen)).toBe(400);
    }
    const { count } = await admin
      .from("ops_exceptions_handled")
      .select("item_key", { count: "exact", head: true })
      .eq("item_key", dupKey());
    expect(count).toBe(0);
  });

  it("move to handled with the note, audited without it", async () => {
    const marked = await call("handled", "POST", {
      body: { key: dupKey(), note: "Revoked the later one in Polar." },
    });
    expect(marked.status).toBe(200);
    const open = await call("billing", "GET");
    expect(items(open.body).some((i) => i.key === dupKey())).toBe(false);
    const handled = await call("billing", "GET", { query: "?view=handled" });
    expect(items(handled.body).find((i) => i.key === dupKey())?.handled?.note).toBe(
      "Revoked the later one in Polar."
    );
    const { data } = await admin
      .from("audit_events")
      .select("action, target_id, metadata")
      .eq("actor_user_id", staffId)
      .eq("action", "ops.exception_handled")
      .eq("outcome", "ok");
    expect(data).toHaveLength(1);
    expect(data![0].target_id).toBe(dupKey());
    expect(JSON.stringify(data![0].metadata)).not.toContain("Revoked");
  });

  it("open again when the case happens again after the note", async () => {
    // Just after the note (dated by its row, not this clock).
    const { data: mark } = await admin
      .from("ops_exceptions_handled")
      .select("handled_at")
      .eq("item_key", dupKey())
      .single()
      .throwOnError();
    await seedDuplicate(
      new Date(Date.parse((mark as { handled_at: string }).handled_at) + 1).toISOString()
    );
    const open = await call("billing", "GET");
    const item = items(open.body).find((i) => i.key === dupKey());
    expect(item?.occurrences).toBe(3);
    expect(item?.handled).toBeNull();
    expect(item?.earlier?.note).toBe("Revoked the later one in Polar.");
  });

  it("mark a failing domain handled, its key holding the verification time and the streak", async () => {
    const { data, error } = await admin
      .from("inbound_domains")
      .insert({
        user_id: customerId,
        domain: `ops-health-${ts}.example.com`,
        status: "verified",
        verified_at: new Date(Date.now() - 86_400_000).toISOString(),
        last_checked_at: new Date().toISOString(),
        failed_checks: 1,
        failing_since: new Date(Date.now() - 3_600_000).toISOString(),
      })
      .select("id")
      .single();
    if (error) throw error;
    domainId = data.id as string;
    const open = await call("billing", "GET");
    const item = items(open.body).find((i) => i.key.startsWith(`domain:${domainId}:`));
    expect(item?.key).toMatch(/^domain:[0-9a-f-]+:verified:\d+:\d+$/);
    const marked = await call("handled", "POST", { body: { key: item!.key, note: "Owner told." } });
    expect(marked.status).toBe(200);
    const after = await call("billing", "GET");
    expect(items(after.body).some((i) => i.key === item!.key)).toBe(false);

    // It recovers, then fails again: a new streak is a new case, not covered
    // by the note on the first.
    const { error: againError } = await admin
      .from("inbound_domains")
      .update({ failed_checks: 1, failing_since: new Date().toISOString() })
      .eq("id", domainId);
    if (againError) throw againError;
    const again = await call("billing", "GET");
    const reopened = items(again.body).find((i) => i.key.startsWith(`domain:${domainId}:`));
    expect(reopened).toBeDefined();
    expect(reopened!.key).not.toBe(item!.key);
    expect(reopened!.handled).toBeNull();

    // Released (another account proved the domain): that account's doing,
    // not a case. Verified again later and then lapsed: a case again.
    const released = new Date(Date.now() - 3_600_000).toISOString();
    await admin
      .from("inbound_domains")
      .update({ status: "lapsed", failed_checks: 3, released_at: released } as never)
      .eq("id", domainId)
      .throwOnError();
    expect(
      items((await call("billing", "GET")).body).some((i) =>
        i.key.startsWith(`domain:${domainId}:lapsed:`)
      )
    ).toBe(false);
    await admin
      .from("inbound_domains")
      .update({ verified_at: new Date().toISOString() } as never)
      .eq("id", domainId)
      .throwOnError();
    expect(
      items((await call("billing", "GET")).body).some((i) =>
        i.key.startsWith(`domain:${domainId}:lapsed:`)
      )
    ).toBe(true);
  });

  it("count a redelivered attention event once and keep it handled", async () => {
    const seed = () =>
      admin.from("audit_events").insert({
        actor_type: "polar",
        action: "billing.attention_needed",
        outcome: "error",
        target_user_id: customerId,
        target_id: orderId,
        metadata: { kind: "order_without_units", resource: "requests" },
      });
    await seed();
    await seed();
    const key = `attention:order_without_units:${customerId}:${orderId}`;
    const open = await call("billing", "GET");
    expect(items(open.body).find((i) => i.key === key)?.occurrences).toBe(1);
    expect((await call("handled", "POST", { body: { key, note: "Refunded." } })).status).toBe(200);
    await seed();
    const after = await call("billing", "GET");
    expect(items(after.body).some((i) => i.key === key)).toBe(false);
  });

  it("read recurring failures apart and count each time they happen", async () => {
    const rows = Array.from({ length: 2 }, () => ({
      actor_type: "polar",
      action: "billing.attention_needed",
      outcome: "error",
      target_user_id: customerId,
      target_id: addonSubscription,
      metadata: { kind: "addon_account_mismatch" },
    }));
    const { error } = await admin.from("audit_events").insert(rows);
    if (error) throw error;
    const open = await call("billing", "GET");
    const key = `attention:addon_account_mismatch:${customerId}:${addonSubscription}`;
    expect(items(open.body).find((i) => i.key === key)?.occurrences).toBe(2);
    // An older open case stays listed and counted.
    expect(items(open.body).some((i) => i.key === dupKey())).toBe(true);
  });

  it("fold a burst of events into its case, so it never hides an older open one", async () => {
    const cases = async () =>
      (
        await admin
          .from("billing_exceptions")
          .select("item_key", { count: "exact", head: true })
          .eq("user_id", customerId)
      ).count;
    const before = await cases();
    const burst = Array.from({ length: 1200 }, (_, i) => ({
      actor_type: "polar",
      action: "billing.attention_needed",
      outcome: "error",
      occurred_at: new Date(Date.now() - i * 1000).toISOString(),
      target_user_id: customerId,
      target_id: addonSubscription,
      metadata: { kind: "addon_account_mismatch" },
    }));
    const { error } = await admin.from("audit_events").insert(burst);
    if (error) throw error;
    const after = await call("billing", "GET");
    const key = `attention:addon_account_mismatch:${customerId}:${addonSubscription}`;
    expect(items(after.body).find((i) => i.key === key)?.occurrences).toBe(1202);
    expect(items(after.body).some((i) => i.key === dupKey())).toBe(true);
    // Twelve hundred events, no new case.
    expect(await cases()).toBe(before);
  });

  it("reopen a recurring case that comes back exactly an hour after the note", async () => {
    const key = `attention:addon_account_mismatch:${customerId}:${addonSubscription}`;
    expect(
      (await call("handled", "POST", { body: { key, note: "Fixed the metadata." } })).status
    ).toBe(200);
    const { data: mark } = await admin
      .from("ops_exceptions_handled")
      .select("handled_at")
      .eq("item_key", key)
      .single()
      .throwOnError();
    // The note's time to the microsecond, as the database keeps it.
    const handledAt = (mark as { handled_at: string }).handled_at;
    const micros = (/\.\d{3}(\d{0,3})/.exec(handledAt)?.[1] ?? "").padEnd(3, "0");
    const at = (offset: number) =>
      new Date(Date.parse(handledAt) + offset).toISOString().replace("Z", `${micros}Z`);
    const seed = (offset: number) =>
      admin
        .from("audit_events")
        .insert({
          actor_type: "polar",
          action: "billing.attention_needed",
          outcome: "error",
          occurred_at: at(offset),
          target_user_id: customerId,
          target_id: addonSubscription,
          metadata: { kind: "addon_account_mismatch" },
        })
        .throwOnError();
    // Within the hour: the same burst of deliveries.
    await seed(59 * 60_000);
    expect(items((await call("billing", "GET")).body).some((i) => i.key === key)).toBe(false);
    await seed(60 * 60_000);
    const open = items((await call("billing", "GET")).body).find((i) => i.key === key);
    expect(open?.handled).toBeNull();
    expect(open?.earlier?.note).toBe("Fixed the metadata.");
  });

  it("keep an approved change that recorded no result after its approval is gone", async () => {
    const { data, error } = await admin
      .from("approvals")
      .insert({
        user_id: customerId,
        action: "billing.change",
        params: { quote: { change: "Pro monthly to Business monthly" } },
        summary: "Change the plan",
        user_code: String(ts).slice(-9).padStart(9, "7"),
        status: "completed",
        requester: "API key itest",
        expires_at: new Date(Date.now() - 30 * 60_000).toISOString(),
        completed_at: new Date(Date.now() - 20 * 60_000).toISOString(),
      } as never)
      .select("id")
      .single();
    if (error) throw error;
    approvalId = (data as { id: string }).id;
    const key = `change:${approvalId}`;
    const first = items((await call("billing", "GET")).body).find((i) => i.key === key);
    expect(first).toMatchObject({ occurrences: 1 });

    // The approvals cleanup deletes the row a day after it expires.
    await admin.from("approvals").delete().eq("id", approvalId).throwOnError();
    const kept = items((await call("billing", "GET")).body).find((i) => i.key === key);
    expect(kept).toMatchObject({
      occurrences: 1,
      what: expect.stringContaining("recorded no result"),
    });
    // Kept by the delete itself, in its transaction.
    const { data: stored } = await admin
      .from("billing_exceptions")
      .select("source, details")
      .eq("item_key", key)
      .single()
      .throwOnError();
    expect(stored).toMatchObject({ source: "approvals", details: { unrecorded: true } });
  });

  it("record a change of unknown outcome as its result is stored, and keep it past cleanup", async () => {
    const { data, error } = await admin
      .from("approvals")
      .insert({
        user_id: customerId,
        action: "billing.change",
        params: { quote: { change: "Add 2 seats" } },
        summary: "Change the seats",
        user_code: String(ts + 1)
          .slice(-9)
          .padStart(9, "8"),
        status: "completed",
        requester: "API key itest",
        expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        completed_at: new Date().toISOString(),
      } as never)
      .select("id")
      .single();
    if (error) throw error;
    quietApprovalId = (data as { id: string }).id;
    const key = `change:${quietApprovalId}`;
    // In flight: no result yet, and not ten minutes old, so not a case.
    expect(items((await call("billing", "GET")).body).some((i) => i.key === key)).toBe(false);
    await admin
      .from("approvals")
      .update({ result: { code: "outcome_unknown", change: "Add 2 seats" } } as never)
      .eq("id", quietApprovalId)
      .throwOnError();
    // No audit event at all (the web app's write could have failed): the
    // row's own update recorded it.
    await admin.from("approvals").delete().eq("id", quietApprovalId).throwOnError();
    const kept = (items((await call("billing", "GET")).body) as (Item & { what: string })[]).find(
      (i) => i.key === key
    );
    expect(kept).toMatchObject({ occurrences: 1 });
    expect(kept?.what).toMatch(/failed after Polar was asked/);
  });

  it("keep a checkout link that expired unsettled after its row is deleted", async () => {
    const expiresAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    const { data, error } = await admin
      .from("billing_checkouts")
      .insert({
        created_by: customerId,
        user_id: customerId,
        kind: "plan",
        item: { kind: "plan", plan: "pro", interval: "month" },
        url: "https://checkout.example.test/itest",
        status: "expired",
        expired_reason: "unsettled",
        expires_at: expiresAt,
      } as never)
      .select("id")
      .single();
    if (error) throw error;
    checkoutId = (data as { id: string }).id;
    const key = `checkout:unsettled:${checkoutId}`;
    type Kept = Item & { at: string; facts: { label: string; value: string }[] };
    const find = async () =>
      (items((await call("billing", "GET")).body) as Kept[]).find((i) => i.key === key);
    const first = await find();
    expect(first?.facts).toContainEqual({
      label: "Link asked for",
      value: "The Pro plan, billed monthly.",
    });

    // cleanup_billing_checkouts() deletes rows 30 days past expiry.
    await admin.from("billing_checkouts").delete().eq("id", checkoutId).throwOnError();
    const kept = await find();
    expect(kept).toMatchObject({ occurrences: 1 });
    expect(Date.parse(kept!.at)).toBe(Date.parse(expiresAt));
    expect(kept!.facts).toEqual(
      expect.arrayContaining([
        { label: "Link", value: checkoutId },
        { label: "Link asked for", value: "The Pro plan, billed monthly." },
      ])
    );
  });

  it("drop a kept unsettled link once a late payment marks it paid", async () => {
    const { data, error } = await admin
      .from("billing_checkouts")
      .insert({
        created_by: customerId,
        user_id: customerId,
        kind: "plan",
        item: { kind: "plan", plan: "pro", interval: "month" },
        url: "https://checkout.example.test/itest-late",
        status: "expired",
        expired_reason: "unsettled",
        expires_at: new Date(Date.now() - 60 * 60_000).toISOString(),
      } as never)
      .select("id")
      .single();
    if (error) throw error;
    settledCheckoutId = (data as { id: string }).id;
    const key = `checkout:unsettled:${settledCheckoutId}`;
    expect(items((await call("billing", "GET")).body).some((i) => i.key === key)).toBe(true);
    await admin
      .from("billing_checkouts")
      .update({ status: "paid", paid_at: new Date().toISOString() } as never)
      .eq("id", settledCheckoutId)
      .throwOnError();
    expect(items((await call("billing", "GET")).body).some((i) => i.key === key)).toBe(false);
    // Settled for good: the cleanup deleting the paid row brings nothing back.
    await admin.from("billing_checkouts").delete().eq("id", settledCheckoutId).throwOnError();
    expect(items((await call("billing", "GET")).body).some((i) => i.key === key)).toBe(false);
  });

  it("keep a link paid with something else listed after its row is deleted", async () => {
    const { data, error } = await admin
      .from("billing_checkouts")
      .insert({
        created_by: customerId,
        user_id: customerId,
        kind: "plan",
        item: { kind: "plan", plan: "pro", interval: "month" },
        url: "https://checkout.example.test/itest-replaced",
        status: "expired",
        expired_reason: "unsettled",
        expires_at: new Date(Date.now() - 60 * 60_000).toISOString(),
      } as never)
      .select("id")
      .single();
    if (error) throw error;
    mismatchCheckoutId = (data as { id: string }).id;
    // A late payment of a replaced session: settles the unsettled case, and
    // is a mismatch of its own.
    await admin
      .from("billing_checkouts")
      .update({
        status: "paid",
        paid_at: new Date().toISOString(),
        mismatch: "replaced",
        paid_checkout_id: "cs_itest_a",
        bought: { product: "prod_itest", seats: null, units: null, amount: 900, currency: "usd" },
      } as never)
      .eq("id", mismatchCheckoutId)
      .throwOnError();
    type Kept = Item & { facts: { label: string; value: string }[] };
    const read = async () => items((await call("billing", "GET")).body) as Kept[];
    const paid = await read();
    expect(paid.some((i) => i.key === `checkout:unsettled:${mismatchCheckoutId}`)).toBe(false);
    expect(paid.some((i) => i.key === mismatchKey(mismatchCheckoutId, "cs_itest_a"))).toBe(true);
    await admin.from("billing_checkouts").delete().eq("id", mismatchCheckoutId).throwOnError();
    const kept = (await read()).find(
      (i) => i.key === mismatchKey(mismatchCheckoutId, "cs_itest_a")
    );
    expect(kept?.facts).toEqual([
      { label: "Link asked for", value: "The Pro plan, billed monthly." },
      { label: "Product bought", value: "prod_itest" },
      { label: "Bought", value: "$9.00 before tax" },
      { label: "Link", value: mismatchCheckoutId },
    ]);
  });

  it("open a new case when an undone link is paid again through another session", async () => {
    const { data, error } = await admin
      .from("billing_checkouts")
      .insert({
        created_by: customerId,
        user_id: customerId,
        kind: "plan",
        item: { kind: "plan", plan: "pro", interval: "month" },
        url: "https://checkout.example.test/itest-repaid",
        status: "paid",
        paid_at: new Date().toISOString(),
        mismatch: "replaced",
        paid_checkout_id: "cs_itest_first",
        expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
        bought: { product: "prod_itest", seats: null, units: null, amount: 900, currency: "usd" },
      } as never)
      .select("id")
      .single();
    if (error) throw error;
    const link = (data as { id: string }).id;
    try {
      const first = mismatchKey(link, "cs_itest_first");
      const second = mismatchKey(link, "cs_itest_second");
      expect(
        (await call("handled", "POST", { body: { key: first, note: "Checked with them." } })).status
      ).toBe(200);
      // The first purchase undone as a duplicate: its case settles.
      await admin
        .from("billing_checkouts")
        .update({ status: "superseded" } as never)
        .eq("id", link)
        .throwOnError();
      expect(await seenOf(first)).toBeNull();
      // Paid again through another of its sessions, also replaced: a new
      // payment, open whatever was noted on the first.
      await admin
        .from("billing_checkouts")
        .update({
          status: "paid",
          paid_at: new Date().toISOString(),
          paid_checkout_id: "cs_itest_second",
          polar_checkout_id: "cs_itest_second",
        } as never)
        .eq("id", link)
        .throwOnError();
      const open = items((await call("billing", "GET")).body);
      expect(open.some((i) => i.key === second)).toBe(true);
      expect(open.some((i) => i.key === first)).toBe(false);
      // The same payment recorded again (what it bought filled in) keeps
      // its case and a note on it.
      expect(
        (await call("handled", "POST", { body: { key: second, note: "Refunded the gap." } })).status
      ).toBe(200);
      await admin
        .from("billing_checkouts")
        .update({
          bought: { product: "prod_itest", seats: null, units: 1, amount: 900, currency: "usd" },
        } as never)
        .eq("id", link)
        .throwOnError();
      const handled = items((await call("billing", "GET", { query: "?view=handled" })).body);
      expect(handled.find((i) => i.key === second)?.handled?.note).toBe("Refunded the gap.");
    } finally {
      await admin.from("billing_checkouts").delete().eq("id", link);
      await admin.from("ops_exceptions_handled").delete().like("item_key", `%${link}%`);
      await admin.from("billing_exceptions").delete().eq("target_id", link);
    }
  });

  it("flag a paid link as bought differently exactly when boughtMatches() says false", async () => {
    const cases: { expected: unknown; bought: unknown }[] = [
      { expected: { product: "p_a" }, bought: { product: "p_a", seats: null } },
      { expected: { product: "p_a", seats: 3 }, bought: { product: "p_a", seats: 2 } },
      { expected: { product: "p_a", seats: 3 }, bought: { product: "p_a" } },
      { expected: { product: "p_a", seats: 3 }, bought: { product: "p_a", seats: "2" } },
      { expected: { product: "p_a", units: 2 }, bought: { product: "p_a", units: 2 } },
      { expected: { product: "p_a", units: 2 }, bought: { product: "p_a", units: 5 } },
      { expected: { product: "p_a" }, bought: { product: "p_b" } },
      { expected: { product: "p_a" }, bought: { product: "" } },
      { expected: null, bought: { product: "p_b" } },
      { expected: { product: "p_a", seats: "3" }, bought: { product: "p_a", seats: 2 } },
    ];
    const ids: string[] = [];
    try {
      for (const [i, c] of cases.entries()) {
        const { data, error } = await admin
          .from("billing_checkouts")
          .insert({
            created_by: customerId,
            user_id: customerId,
            kind: "plan",
            item: { kind: "plan", plan: "pro", interval: "month" },
            url: `https://checkout.example.test/itest-parity-${i}`,
            status: "paid",
            paid_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
            expected: c.expected,
            bought: c.bought,
          } as never)
          .select("id")
          .single();
        if (error) throw error;
        ids.push((data as { id: string }).id);
      }
      const { data: rows } = await admin
        .from("billing_exceptions")
        .select("item_key, settled_at")
        .in(
          "item_key",
          ids.map((id) => mismatchKey(id))
        )
        .throwOnError();
      const flagged = new Set((rows as { item_key: string }[]).map((r) => r.item_key));
      for (const [i, c] of cases.entries()) {
        const expected = c.expected as Parameters<typeof boughtMatches>[0];
        const bought = (
          c.bought && typeof c.bought === "object"
            ? {
                product: (c.bought as { product?: string }).product || null,
                seats:
                  typeof (c.bought as { seats?: unknown }).seats === "number"
                    ? (c.bought as { seats: number }).seats
                    : null,
                units:
                  typeof (c.bought as { units?: unknown }).units === "number"
                    ? (c.bought as { units: number }).units
                    : null,
                amount: null,
                currency: null,
              }
            : null
        ) as Parameters<typeof boughtMatches>[1];
        const want =
          !!expected &&
          typeof (expected as { product?: unknown }).product === "string" &&
          boughtMatches(
            {
              product: expected.product,
              ...(typeof expected.seats === "number" ? { seats: expected.seats } : {}),
              ...(typeof expected.units === "number" ? { units: expected.units } : {}),
            },
            bought
          ) === false;
        expect([i, flagged.has(mismatchKey(ids[i]))]).toEqual([i, want]);
      }

      // A link superseded later (its purchase undone as a duplicate) is no
      // longer a case for a person.
      await admin
        .from("billing_checkouts")
        .update({ status: "superseded" } as never)
        .eq("id", ids[1])
        .throwOnError();
      const { data: settled } = await admin
        .from("billing_exceptions")
        .select("settled_at")
        .eq("item_key", mismatchKey(ids[1]))
        .single()
        .throwOnError();
      expect((settled as { settled_at: string | null }).settled_at).not.toBeNull();
    } finally {
      if (ids.length) {
        await admin.from("billing_checkouts").delete().in("id", ids);
        await admin
          .from("billing_exceptions")
          .delete()
          .in(
            "item_key",
            ids.map((id) => mismatchKey(id))
          );
      }
    }
  });

  it("list a budget spend whose process ended while it ran", async () => {
    const { data, error } = await admin
      .from("agent_budget_spends")
      .insert({
        user_id: customerId,
        idempotency_key: `itest-running-${ts}`,
        change: {},
        description: "Add 2 seats",
        quoted_cents: 1200,
        amount_cents: 1200,
        status: "running",
        updated_at: new Date(Date.now() - 20 * 60_000).toISOString(),
      } as never)
      .select("id")
      .single();
    if (error) throw error;
    spendId = (data as { id: string }).id;
    const item = (items((await call("billing", "GET")).body) as (Item & { what: string })[]).find(
      (i) => i.key === `spend:${spendId}`
    );
    expect(item?.what).toMatch(/never finished/);
  });

  it("refuse a mark made after a repeat the page never showed", async () => {
    type Seen = Item & { at: string };
    const shown = (items((await call("billing", "GET")).body) as Seen[]).find(
      (i) => i.key === dupKey()
    );
    expect(shown?.handled).toBeNull();
    const stale = new Date(Date.parse(shown!.at) - 60_000).toISOString();
    const refused = await call("handled", "POST", {
      body: { key: dupKey(), note: "Seen an older copy.", seen: stale },
    });
    expect(refused.status).toBe(409);
    const still = (items((await call("billing", "GET")).body) as Seen[]).find(
      (i) => i.key === dupKey()
    );
    expect(still?.handled).toBeNull();
    // Older by one microsecond, inside the same millisecond: compared as the
    // database keeps it, so still refused.
    const micro = shown!.at.replace(/\.(\d+)/, (_, digits: string) => {
      const us = Number(digits.padEnd(6, "0").slice(0, 6));
      return `.${String(us - 1).padStart(6, "0")}`;
    });
    expect(micro).not.toBe(shown!.at);
    const refusedMicro = await call("handled", "POST", {
      body: { key: dupKey(), note: "Seen an older copy.", seen: micro },
    });
    expect(refusedMicro.status).toBe(409);
    const saved = await call("handled", "POST", {
      body: { key: dupKey(), note: "Seen the latest.", seen: shown!.at },
    });
    expect(saved.status).toBe(200);
    expect(
      (await call("handled", "DELETE", { query: `?key=${encodeURIComponent(dupKey())}` })).status
    ).toBe(200);
  });

  it("open again for a repeat that began before the note but was folded in after it", async () => {
    const saved = await call("handled", "POST", {
      body: { key: dupKey(), note: "Revoked it." },
    });
    expect(saved.status).toBe(200);
    const { data: mark } = await admin
      .from("ops_exceptions_handled")
      .select("handled_at")
      .eq("item_key", dupKey())
      .single()
      .throwOnError();
    // An event whose transaction started before the note was saved, and
    // that waited for the note's lock: it is dated when it is folded in.
    await seedDuplicate(
      new Date(Date.parse((mark as { handled_at: string }).handled_at) - 10_000).toISOString()
    );
    const open = items((await call("billing", "GET")).body).find((i) => i.key === dupKey());
    expect(open?.handled).toBeNull();
    expect(open?.earlier?.note).toBe("Revoked it.");
    expect(
      (await call("handled", "DELETE", { query: `?key=${encodeURIComponent(dupKey())}` })).status
    ).toBe(200);
  });

  it("reopen by hand, and say so when nothing was marked", async () => {
    const saved = await call("handled", "POST", {
      body: { key: dupKey(), note: "Checked again." },
    });
    expect(saved.status).toBe(200);
    const handled = await call("billing", "GET", { query: "?view=handled" });
    expect(items(handled.body).find((i) => i.key === dupKey())?.handled?.note).toBe(
      "Checked again."
    );
    const reopened = await call("handled", "DELETE", {
      query: `?key=${encodeURIComponent(dupKey())}`,
    });
    expect(reopened.status).toBe(200);
    const again = await call("handled", "DELETE", {
      query: `?key=${encodeURIComponent(dupKey())}`,
    });
    expect(again.status).toBe(404);
    const open = await call("billing", "GET");
    expect(items(open.body).find((i) => i.key === dupKey())?.handled).toBeNull();
  });
});

describe("/api/ops/audit", () => {
  beforeAll(async () => {
    const rows = Array.from({ length: 52 }, (_, i) => ({
      actor_type: "user",
      actor_user_id: staffId,
      action: "ops.note_added",
      outcome: "ok",
      occurred_at: new Date(Date.now() - (i + 10) * 60_000).toISOString(),
      target_user_id: customerId,
      target_id: null,
      metadata: {},
    }));
    const { error } = await admin.from("audit_events").insert(rows);
    if (error) throw error;
  });

  it("pages a staff member's actions newest first by cursor", async () => {
    const first = await call("audit", "GET", { query: `?staff=${staffId}&action=ops.note_added` });
    expect(first.status).toBe(200);
    const rows = first.body.rows as { at: string; label: string; staff: { id: string } }[];
    expect(rows).toHaveLength(50);
    expect(rows.every((row) => row.staff.id === staffId)).toBe(true);
    expect(first.body.staff).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: staffId })])
    );
    expect(first.body.actions).toEqual(expect.any(Array));
    const times = rows.map((row) => Date.parse(row.at));
    expect([...times].sort((a, b) => b - a)).toEqual(times);

    const second = await call("audit", "GET", {
      query: `?staff=${staffId}&action=ops.note_added&cursor=${first.body.next as string}`,
    });
    expect(second.status).toBe(200);
    expect(second.body.rows as unknown[]).toHaveLength(2);
    expect(second.body.next).toBeNull();
    expect(second.body.staff).toBeUndefined();
  });

  it("filters by the account acted on, by email, and by days", async () => {
    const byEmail = await call("audit", "GET", {
      query: `?staff=${staffId}&account=${encodeURIComponent(customerEmail)}`,
    });
    const rows = byEmail.body.rows as { account: { id: string } | null; action: string }[];
    expect(rows.length).toBe(50);
    expect(rows.every((row) => row.account?.id === customerId)).toBe(true);

    const unknown = await call("audit", "GET", { query: "?account=nobody%40webhooks-test.local" });
    expect(unknown.body).toMatchObject({ rows: [], unknownAccount: true });

    // In any case, but never as a pattern: a `*` widens only the candidates.
    const upper = await call("audit", "GET", {
      query: `?staff=${staffId}&account=${encodeURIComponent(customerEmail.toUpperCase())}`,
    });
    expect((upper.body.rows as unknown[]).length).toBe(50);
    const star = await call("audit", "GET", {
      query: `?account=${encodeURIComponent(`*${customerEmail.slice(customerEmail.indexOf("@"))}`)}`,
    });
    expect(star.status).toBe(200);
    expect(star.body.rows).toEqual([]);
    // Unknown, or (on a database with a thousand such addresses) too broad to search.
    expect(star.body.unknownAccount === true || star.body.accountsTooBroad === true).toBe(true);

    const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const future = await call("audit", "GET", { query: `?staff=${staffId}&from=${tomorrow}` });
    expect(future.body.rows).toEqual([]);
  });

  it("refuses malformed filters", async () => {
    expect((await call("audit", "GET", { query: "?staff=bob" })).status).toBe(400);
    expect((await call("audit", "GET", { query: "?action=billing.plan_adopted" })).status).toBe(
      400
    );
    expect((await call("audit", "GET", { query: "?cursor=garbage" })).status).toBe(400);
    expect((await call("audit", "GET", { staff: null })).status).toBe(404);
  });
});

describe("/api/ops/attention", () => {
  it("answers each part on its own", async () => {
    const { status, body } = await call("attention", "GET");
    expect(status).toBe(200);
    expect(body.billing).toEqual(expect.any(Number));
    expect(body.reports).toEqual(expect.any(Number));
    expect(body.health).toMatchObject({ bad: expect.any(Number), warn: expect.any(Number) });
  });
});
