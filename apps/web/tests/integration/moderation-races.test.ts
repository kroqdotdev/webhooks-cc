import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { createHmac } from "node:crypto";
import type { EmailMessage } from "@/lib/email/mailer";

/**
 * Migration 00116: what two staff actions (or a staff action and the
 * timeout job) do when they run at the same time. Each race is replayed in a
 * fixed order: hooks on the web app's own admin client run a second action
 * at the exact moment the first one calls GoTrue or the database, so the
 * interleaving that used to go wrong is what the test runs.
 */

const sent: EmailMessage[] = [];
vi.mock("@/lib/email/mailer", () => ({
  sendEmail: vi.fn(async (message: EmailMessage) => {
    sent.push(message);
  }),
}));

if (!process.env.SUPABASE_URL) throw new Error("SUPABASE_URL env var required");
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
if (!SERVICE_ROLE_KEY || !ANON_KEY) throw new Error("Supabase keys required");

/** The test's own client: never hooked. */
const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const ts = Date.now();
const PASSWORD = "TestPassword123!";
const REASON = "Collected sign-in details from a copied login page, seen in the report.";
const userIds: string[] = [];
const endpointIds: string[] = [];
const reportIds: string[] = [];

function totp(secret: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of secret.replace(/=+$/, "").toUpperCase()) {
    bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  }
  const key: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) key.push(parseInt(bits.slice(i, i + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const hmac = createHmac("sha1", Buffer.from(key)).update(counter).digest();
  const offset = hmac[19] & 15;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

// How many accounts each label has had: a test that runs again needs a new one.
const made = new Map<string, number>();

/** The address of the label's newest account. */
function address(label: string): string {
  return `test-modrace-${label}-${made.get(label)}-${ts}@webhooks-test.local`;
}

async function createUser(label: string): Promise<string> {
  made.set(label, (made.get(label) ?? 0) + 1);
  const { data, error } = await admin.auth.admin.createUser({
    email: address(label),
    password: PASSWORD,
    email_confirm: true,
  });
  if (error) throw error;
  userIds.push(data.user!.id);
  return data.user!.id;
}

async function staffToken(label: string): Promise<{ id: string; token: string }> {
  const id = await createUser(label);
  const { error } = await admin.from("staff").insert({ user_id: id });
  if (error) throw error;
  const client = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  await client.auth.signInWithPassword({ email: address(label), password: PASSWORD });
  const { data: factor, error: enrollError } = await client.auth.mfa.enroll({
    factorType: "totp",
  });
  if (enrollError) throw enrollError;
  const { error: verifyError } = await client.auth.mfa.challengeAndVerify({
    factorId: factor!.id,
    code: totp(factor!.totp.secret),
  });
  if (verifyError) throw verifyError;
  const { data } = await client.auth.getSession();
  return { id, token: data.session!.access_token };
}

async function createEndpoint(userId: string | null, label: string) {
  const { data, error } = await admin
    .from("endpoints")
    .insert({
      slug: `modrace-${label}-${endpointIds.length}-${ts}`.slice(0, 40),
      user_id: userId,
      name: label,
      ...(userId ? {} : { expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
    })
    .select("id, slug")
    .single();
  if (error) throw error;
  endpointIds.push(data.id);
  return data as { id: string; slug: string };
}

async function createReport(endpoint: { id: string; slug: string }, userId: string | null) {
  const { data, error } = await admin
    .from("abuse_reports")
    .insert({
      source: "staff",
      kind: "phishing",
      target: "endpoint",
      url: `http://localhost:3001/w/${endpoint.slug}`,
      slug: endpoint.slug,
      endpoint_id: endpoint.id,
      user_id: userId,
      details: "Recorded for a test.",
      good_faith: true,
    })
    .select("id")
    .single();
  if (error) throw error;
  reportIds.push(data.id);
  return data.id as string;
}

async function bannedUntil(id: string): Promise<string | null> {
  const { data, error } = await admin.rpc("ops_auth_banned_until", { p_user_id: id });
  if (error) throw error;
  const until = (data as string | null) ?? null;
  return until && Date.parse(until) > Date.now() ? until : null;
}

async function suspendedAt(id: string): Promise<string | null> {
  const { data, error } = await admin.from("users").select("suspended_at").eq("id", id).single();
  if (error) throw error;
  return data.suspended_at;
}

function call(
  handler: (request: Request, context: { params: Promise<never> }) => Promise<Response>,
  token: string,
  params: Record<string, string>,
  json: unknown
) {
  const request = new Request("http://localhost:3000/api/ops/x", {
    method: "POST",
    headers: {
      "user-agent": "moderation-race-test",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(json),
  });
  return handler(request, { params: Promise.resolve(params) as Promise<never> });
}

/** Ends a timeout now, as if its day went by, and runs the job. */
async function endTimeout(owner: string) {
  const { error } = await admin
    .from("users")
    .update({ suspended_until: new Date(Date.now() - 1000).toISOString() })
    .eq("id", owner);
  if (error) throw error;
  // The cron job or a sibling suite may end it first, or hold its row
  // locked so this call skips it: a few tries, then what the database holds.
  for (let attempt = 0; attempt < 20; attempt++) {
    const ended = await admin.rpc("ops_end_timeouts", { p_limit: 200 });
    if (ended.error) throw ended.error;
    if ((await suspendedAt(owner)) === null) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  expect(await suspendedAt(owner)).toBeNull();
  const { count } = await admin
    .from("moderation_actions")
    .select("id", { count: "exact", head: true })
    .eq("user_id", owner)
    .eq("action", "timeout_ended");
  expect(count).toBe(1);
}

// Hooks on the web app's admin client (a singleton): each runs before the
// real call, once per matching call, in order. A hook's failed expectation
// would be caught by the code under test, so failures are collected and
// checked after each test, as is that every hook ran.
type BanHook = (userId: string, banDuration: string) => Promise<void | "fail">;
type RpcHook = (name: string, args: Record<string, unknown>) => Promise<void>;
// A ban hook runs only on a call for its own account, so another account's
// row handled first by the notifier never sets it off.
let banHooks: { user: string; run: BanHook }[] = [];
let rpcHooks: { name: string; when: (args: Record<string, unknown>) => boolean; run: RpcHook }[] =
  [];
let hookErrors: unknown[] = [];
async function runHook<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    hookErrors.push(error);
    throw error;
  }
}
function forOwner(user: string, runs: BanHook[]) {
  return runs.map((run) => ({ user, run }));
}
let failEndpointDelete = false;
let realUpdateUserById: (id: string, attributes: { ban_duration?: string }) => Promise<unknown>;

let staff: { id: string; token: string };
let routes: {
  report: typeof import("@/app/api/ops/reports/[id]/route");
  endpoint: typeof import("@/app/api/ops/endpoints/[slug]/route");
};

beforeAll(async () => {
  staff = await staffToken("staff");
  routes = {
    report: await import("@/app/api/ops/reports/[id]/route"),
    endpoint: await import("@/app/api/ops/endpoints/[slug]/route"),
  };
  const { createAdminClient } = await import("@/lib/supabase/admin");
  const app = createAdminClient();
  const auth = app.auth.admin;
  realUpdateUserById = auth.updateUserById.bind(auth) as typeof realUpdateUserById;
  auth.updateUserById = (async (id: string, attributes: { ban_duration?: string }) => {
    const index = banHooks.findIndex((hook) => hook.user === id);
    const hook = index < 0 ? undefined : banHooks.splice(index, 1)[0];
    if (hook && (await runHook(() => hook.run(id, attributes.ban_duration ?? ""))) === "fail") {
      return { data: { user: null }, error: new Error("GoTrue is down (test)") };
    }
    return realUpdateUserById(id, attributes);
  }) as typeof auth.updateUserById;
  const realRpc = app.rpc.bind(app);
  app.rpc = ((name: string, args: Record<string, unknown>, options?: never) => {
    // This suite's notifier passes claim only its own accounts' notices
    // (p_user_ids, migration 00121), leaving the moderation suite's alone.
    if (name === "ops_claim_timeout_notices") args = { ...args, p_user_ids: userIds };
    // The next delete of an endpoint row fails, as a lost connection would.
    if (name === "ops_finish_endpoint_delete" && failEndpointDelete) {
      failEndpointDelete = false;
      return {
        then: (resolve: (value: unknown) => void) =>
          resolve({ data: null, error: new Error("connection lost (test)") }),
      };
    }
    const index = rpcHooks.findIndex((hook) => hook.name === name && hook.when(args ?? {}));
    if (index < 0) return realRpc(name as never, args as never, options);
    const [hook] = rpcHooks.splice(index, 1);
    // A thenable like PostgREST's builder: the hook runs first.
    return {
      then(resolve: (value: unknown) => void, reject: (reason: unknown) => void) {
        return runHook(() => hook.run(name, args ?? {}))
          .then(() => realRpc(name as never, args as never, options))
          .then(resolve, reject);
      },
    };
  }) as unknown as typeof app.rpc;
}, 60_000);

afterEach(() => {
  const left = { banHooks: banHooks.length, rpcHooks: rpcHooks.length, hookErrors };
  banHooks = [];
  rpcHooks = [];
  hookErrors = [];
  failEndpointDelete = false;
  expect(left).toEqual({ banHooks: 0, rpcHooks: 0, hookErrors: [] });
});

afterAll(async () => {
  await admin
    .from("staff")
    .delete()
    .eq("user_id", staff?.id ?? "");
  if (reportIds.length > 0) {
    await admin.from("abuse_evidence").delete().in("report_id", reportIds);
    await admin.from("abuse_reports").delete().in("id", reportIds);
  }
  if (endpointIds.length > 0) {
    await admin.from("requests").delete().in("endpoint_id", endpointIds);
    await admin.from("endpoints").delete().in("id", endpointIds);
  }
  if (userIds.length > 0) await admin.from("banned_emails").delete().in("user_id", userIds);
  for (const id of userIds) await admin.auth.admin.deleteUser(id);
});

describe("a report's turn on", () => {
  it("never turns on an endpoint staff turned off from its page", async () => {
    const owner = await createUser("staff-off");
    const endpoint = await createEndpoint(owner, "staff-off");
    const report = await createReport(endpoint, owner);
    const off = await call(
      routes.endpoint.POST,
      staff.token,
      { slug: endpoint.slug },
      { action: "turn_off", reason: REASON, category: "phishing", confirm: true }
    );
    expect(off.status).toBe(200);

    const on = await call(
      routes.report.POST,
      staff.token,
      { id: report },
      {
        action: "turn_on",
        confirm: true,
      }
    );
    expect(on.status).toBe(409);
    const { data } = await admin
      .from("endpoints")
      .select("disabled_at")
      .eq("id", endpoint.id)
      .single();
    expect(data!.disabled_at).not.toBeNull();
  });
});

describe("a report's turn on, logged", () => {
  // The route's answers and what it records, through ops_turn_on_for_report
  // (the hook below must run, so a route that went back to turning on and
  // logging in two steps fails here). That the turn-on and its row are one
  // transaction (a row that cannot be written leaves the endpoint off) is
  // shown in moderation.test.ts, where the log row is made to fail.
  it("writes its log row with the turn-on and clears a failed delete's mark", async () => {
    const owner = await createUser("report-on");
    const endpoint = await createEndpoint(owner, "report-on");
    const report = await createReport(endpoint, owner);
    const off = await call(
      routes.report.POST,
      staff.token,
      { id: report },
      { action: "turn_off", facts: REASON, confirm: true }
    );
    expect(off.status).toBe(200);
    const { error: markError } = await admin
      .from("abuse_reports")
      .update({ endpoint_deleted_at: new Date().toISOString() })
      .eq("id", report);
    if (markError) throw markError;

    rpcHooks.push({
      name: "ops_turn_on_for_report",
      when: (args) => args.p_report_id === report && args.p_staff_id === staff.id,
      run: async () => {},
    });
    const on = await call(
      routes.report.POST,
      staff.token,
      { id: report },
      { action: "turn_on", confirm: true }
    );
    expect(on.status).toBe(200);
    const { data: row } = await admin
      .from("endpoints")
      .select("disabled_at")
      .eq("id", endpoint.id)
      .single();
    expect(row!.disabled_at).toBeNull();
    const { data: logged, error } = await admin
      .from("moderation_actions")
      .select("action, staff_id, slug")
      .eq("report_id", report)
      .eq("action", "turn_on");
    if (error) throw error;
    expect(logged).toEqual([{ action: "turn_on", staff_id: staff.id, slug: endpoint.slug }]);
    const { data: reportRow } = await admin
      .from("abuse_reports")
      .select("endpoint_deleted_at")
      .eq("id", report)
      .single();
    expect(reportRow!.endpoint_deleted_at).toBeNull();

    // Nothing left to turn on: refused, and nothing more is logged.
    const again = await call(
      routes.report.POST,
      staff.token,
      { id: report },
      { action: "turn_on", confirm: true }
    );
    expect(again.status).toBe(409);
    const { count } = await admin
      .from("moderation_actions")
      .select("id", { count: "exact", head: true })
      .eq("report_id", report)
      .eq("action", "turn_on");
    expect(count).toBe(1);
  });
});

describe("a staff delete that fails partway", () => {
  it("leaves the endpoint off as staff's, logged, and turned back on from its page", async () => {
    const owner = await createUser("delete-fails");
    const endpoint = await createEndpoint(owner, "delete-fails");
    failEndpointDelete = true;
    const remove = await call(
      routes.endpoint.POST,
      staff.token,
      { slug: endpoint.slug },
      { action: "delete", reason: REASON, category: "phishing", confirm: true }
    );
    expect(failEndpointDelete).toBe(false);
    expect(remove.status).toBe(502);
    const { data } = await admin
      .from("endpoints")
      .select("disabled_at, disabled_reason")
      .eq("id", endpoint.id)
      .single();
    expect(data).toMatchObject({ disabled_reason: "staff" });
    const { endpointModeration } = await import("@/lib/moderation/endpoints");
    const page = await endpointModeration(endpoint.slug);
    expect(page?.current).toMatchObject({ action: "turn_off", reason: REASON, reportId: null });
    const on = await call(
      routes.endpoint.POST,
      staff.token,
      { slug: endpoint.slug },
      { action: "turn_on", reason: "Deleted later instead, by hand.", confirm: true }
    );
    expect(on.status).toBe(200);
  });
});

describe("staff's turn on", () => {
  it("never turns on an endpoint a report turned off", async () => {
    const owner = await createUser("report-off");
    const endpoint = await createEndpoint(owner, "report-off");
    const report = await createReport(endpoint, owner);
    const off = await admin.rpc("ops_act_on_report", { p_report_id: report, p_action: "turn_off" });
    expect(off.data).toMatchObject({ status: "ok" });
    const on = await call(
      routes.endpoint.POST,
      staff.token,
      { slug: endpoint.slug },
      { action: "turn_on", reason: "Checked again, a test page.", confirm: true }
    );
    expect(on.status).toBe(409);
    expect((await on.json()).error).toContain("from that report");
    const back = await call(
      routes.report.POST,
      staff.token,
      { id: report },
      { action: "turn_on", confirm: true }
    );
    expect(back.status).toBe(200);
  });
});

describe("a report's lift", () => {
  it("never removes a ban made after the route looked for one", async () => {
    const owner = await createUser("report-lift");
    const endpoint = await createEndpoint(owner, "report-lift");
    const report = await createReport(endpoint, owner);
    // Suspended by the report, so the report may lift it.
    const suspend = await admin.rpc("ops_act_on_report", {
      p_report_id: report,
      p_action: "suspend",
    });
    expect(suspend.data).toMatchObject({ status: "ok" });

    // Another staff member bans the account the moment the report's lift
    // reaches the database, after the route found no ban.
    const ban = async () => {
      const { data } = await admin.rpc("ops_moderate_account", {
        p_user_id: owner,
        p_action: "ban",
        p_until: null,
        p_category: "phishing",
        p_reason: REASON,
        p_staff_id: staff.id,
      });
      expect(data).toMatchObject({ status: "ok", logged: "ban" });
    };
    rpcHooks.push({
      name: "ops_moderate_account",
      when: (args) => args.p_user_id === owner && args.p_action === "lift",
      run: ban,
    });
    const lift = await call(
      routes.report.POST,
      staff.token,
      { id: report },
      {
        action: "lift_suspension",
        confirm: true,
      }
    );
    expect(lift.status).toBe(409);
    expect((await lift.json()).error).toContain("banned");
    const { data: bans } = await admin.from("banned_emails").select("id").eq("user_id", owner);
    expect(bans).toHaveLength(1);
    expect(await suspendedAt(owner)).not.toBeNull();
  });

  it("never lifts a suspension staff made from the account's page meanwhile", async () => {
    const owner = await createUser("report-lift-staff");
    const endpoint = await createEndpoint(owner, "report-lift-staff");
    const report = await createReport(endpoint, owner);
    const suspend = await admin.rpc("ops_act_on_report", {
      p_report_id: report,
      p_action: "suspend",
    });
    expect(suspend.data).toMatchObject({ status: "ok" });
    // Staff turn it into a timeout of their own from the account's page.
    const change = await admin.rpc("ops_moderate_account", {
      p_user_id: owner,
      p_action: "timeout",
      p_until: new Date(Date.now() + 86_400_000).toISOString(),
      p_category: "limits",
      p_reason: REASON,
      p_staff_id: staff.id,
    });
    expect(change.data).toMatchObject({ status: "ok", logged: "change" });
    const lift = await call(
      routes.report.POST,
      staff.token,
      { id: report },
      { action: "lift_suspension", confirm: true }
    );
    expect(lift.status).toBe(409);
    expect((await lift.json()).error).toContain("not from this report");
    expect(await suspendedAt(owner)).not.toBeNull();
  });
});

// A web server running beside the tests ends timeouts once a minute too, and
// may take a test's row in the moment before the test's own pass. Its hooks then
// never run, which fails the test, so it gets another turn with a new account.
describe("a timeout that ends", { retry: 2 }, () => {
  it("leaves GoTrue as the database says when staff suspend and lift during its unban", async () => {
    const owner = await createUser("late-reban");
    const { moderateAccount } = await import("@/lib/moderation/accounts");
    await moderateAccount({
      userId: owner,
      action: "timeout",
      until: new Date(Date.now() + 86_400_000),
      category: "limits",
      reason: REASON,
      staffId: staff.id,
      email: false,
    });
    await endTimeout(owner);

    // The job's unban: a staff suspension commits just before it lands.
    banHooks.push(
      ...forOwner(owner, [
        async (_id, duration) => {
          expect(duration).toBe("none");
          const { data } = await admin.rpc("ops_moderate_account", {
            p_user_id: owner,
            p_action: "suspend",
            p_until: null,
            p_category: "limits",
            p_reason: REASON,
            p_staff_id: staff.id,
          });
          expect(data).toMatchObject({ status: "ok" });
        },
        // Its ban back for that suspension: staff lift it, GoTrue included,
        // before this ban lands.
        async (_id, duration) => {
          expect(duration).not.toBe("none");
          const { data } = await admin.rpc("ops_moderate_account", {
            p_user_id: owner,
            p_action: "lift",
            p_until: null,
            p_category: null,
            p_reason: "Lifted again, a mistake.",
            p_staff_id: staff.id,
          });
          expect(data).toMatchObject({ status: "ok" });
          await realUpdateUserById(owner, { ban_duration: "none" });
        },
      ])
    );
    const { notifyEndedTimeouts } = await import("@/lib/moderation/timeouts");
    await notifyEndedTimeouts();
    expect(await suspendedAt(owner)).toBeNull();
    expect(await bannedUntil(owner)).toBeNull();
  });

  it("bans again on a later pass when GoTrue failed to take a suspension made during its unban", async () => {
    const owner = await createUser("failed-reban");
    const { moderateAccount } = await import("@/lib/moderation/accounts");
    await moderateAccount({
      userId: owner,
      action: "timeout",
      until: new Date(Date.now() + 86_400_000),
      category: "limits",
      reason: REASON,
      staffId: staff.id,
      email: false,
    });
    await endTimeout(owner);

    banHooks.push(
      ...forOwner(owner, [
        // Staff suspend (GoTrue included) just before the job's unban lands.
        async (_id, duration) => {
          expect(duration).toBe("none");
          const { data } = await admin.rpc("ops_moderate_account", {
            p_user_id: owner,
            p_action: "suspend",
            p_until: null,
            p_category: "limits",
            p_reason: REASON,
            p_staff_id: staff.id,
          });
          expect(data).toMatchObject({ status: "ok" });
          await realUpdateUserById(owner, { ban_duration: "876000h" });
        },
        // The job's ban back fails.
        async (_id, duration) => {
          expect(duration).not.toBe("none");
          return "fail" as const;
        },
      ])
    );
    const { notifyEndedTimeouts } = await import("@/lib/moderation/timeouts");
    sent.length = 0;
    await notifyEndedTimeouts();
    // A later pass, with GoTrue back, once the failed row's wait is over.
    await admin
      .from("moderation_actions")
      .update({ notice_claimed_until: new Date(Date.now() - 1000).toISOString() })
      .eq("user_id", owner)
      .eq("action", "timeout_ended")
      .is("owner_emailed", null);
    await notifyEndedTimeouts();
    expect(await suspendedAt(owner)).not.toBeNull();
    expect(await bannedUntil(owner)).not.toBeNull();
    // Suspended again: the old timeout's notice never goes.
    expect(sent.filter((message) => message.to === address("failed-reban"))).toEqual([]);
  });

  it("lets a pass whose claim ran out change nothing of the pass that took the row over", async () => {
    const owner = await createUser("stale-claim");
    const { moderateAccount } = await import("@/lib/moderation/accounts");
    await moderateAccount({
      userId: owner,
      action: "timeout",
      until: new Date(Date.now() + 86_400_000),
      category: "limits",
      reason: REASON,
      staffId: staff.id,
      email: false,
    });
    await endTimeout(owner);
    const { data: row, error } = await admin
      .from("moderation_actions")
      .select("id")
      .eq("user_id", owner)
      .eq("action", "timeout_ended")
      .single();
    if (error) throw error;

    // This pass stalls in GoTrue past its claim; another pass takes the row
    // over and starts its email; then this pass's GoTrue call fails, and it
    // gives the row back.
    const takeover = new Date(Date.now() + 300_000).toISOString();
    banHooks.push({
      user: owner,
      run: async () => {
        const { error: takeError } = await admin
          .from("moderation_actions")
          .update({ notice_claimed_until: takeover, notice_sending_at: new Date().toISOString() })
          .eq("id", row.id);
        expect(takeError).toBeNull();
        return "fail";
      },
    });
    const { notifyEndedTimeouts } = await import("@/lib/moderation/timeouts");
    sent.length = 0;
    await notifyEndedTimeouts();
    const { data: after } = await admin
      .from("moderation_actions")
      .select("notice_claimed_until, notice_sending_at, owner_emailed")
      .eq("id", row.id)
      .single();
    // The other pass still holds it, its email marked as started, so the
    // owner is never emailed twice.
    expect(after!.notice_sending_at).not.toBeNull();
    expect(Date.parse(after!.notice_claimed_until!)).toBe(Date.parse(takeover));
    expect(after!.owner_emailed).toBeNull();
    expect(sent.filter((message) => message.to === address("stale-claim"))).toEqual([]);
    await admin.from("moderation_actions").update({ owner_emailed: false }).eq("id", row.id);
  });

  it("is announced by its own category, not by a history row written late", async () => {
    const owner = await createUser("late-row");
    const endpoint = await createEndpoint(owner, "late-row");
    const report = await createReport(endpoint, owner);
    // A report suspends for phishing; its history row is written later.
    const acted = await admin.rpc("ops_act_on_report", {
      p_report_id: report,
      p_action: "suspend",
    });
    expect(acted.data).toMatchObject({ status: "ok" });
    // Meanwhile staff make it a timeout for child sexual abuse.
    const change = await admin.rpc("ops_moderate_account", {
      p_user_id: owner,
      p_action: "timeout",
      p_until: new Date(Date.now() + 86_400_000).toISOString(),
      p_category: "csam",
      p_reason: REASON,
      p_staff_id: staff.id,
    });
    expect(change.data).toMatchObject({ status: "ok", logged: "change" });
    // The report's late row.
    const { error } = await admin.from("moderation_actions").insert({
      user_id: owner,
      action: "suspend",
      category: "phishing",
      reason: REASON,
      report_id: report,
      staff_id: staff.id,
    });
    expect(error).toBeNull();
    await endTimeout(owner);

    // The pass reaches this account: its GoTrue unban is the proof.
    banHooks.push(...forOwner(owner, [async (_id, duration) => expect(duration).toBe("none")]));
    const { notifyEndedTimeouts } = await import("@/lib/moderation/timeouts");
    sent.length = 0;
    await notifyEndedTimeouts();
    expect(sent.filter((message) => message.to === address("late-row"))).toEqual([]);
    expect(await bannedUntil(owner)).toBeNull();
    const { data: ended } = await admin
      .from("moderation_actions")
      .select("category, owner_emailed")
      .eq("user_id", owner)
      .eq("action", "timeout_ended")
      .single();
    expect(ended).toEqual({ category: "csam", owner_emailed: false });
  });
});
