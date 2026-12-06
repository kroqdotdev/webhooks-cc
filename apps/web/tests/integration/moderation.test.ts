import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import type { EmailMessage } from "@/lib/email/mailer";

/**
 * Migration 00116: account moderation from the operations center (suspend,
 * timeout, ban, lift, staff deletion), the ban list and sign-up block list
 * in GoTrue's hook, the email-change trigger and the agent paths, timeouts
 * ended by the cron job and announced by the web app, GoTrue mismatches,
 * staff notes, and endpoint actions without a report. Routes are called in
 * process with a staff session that passed two-factor sign-in.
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

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const anon = () =>
  createClient(SUPABASE_URL, ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

const ts = Date.now();
const PASSWORD = "TestPassword123!";
const userIds: string[] = [];
const endpointIds: string[] = [];
const reportIds: string[] = [];
const domains: string[] = [];
/** Bans that outlive their account, removed by id. */
const banIds: string[] = [];
/** What each timeout notice this process started was answered. */
const noticeStarts: Array<{ id: unknown; answer: unknown }> = [];
/** Runs once, just before the next delete this process finishes. */
let beforeFinish: (() => Promise<void>) | null = null;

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

function address(label: string): string {
  return `test-mod-${label}-${ts}@webhooks-test.local`;
}

async function createUser(label: string, email = address(label)): Promise<string> {
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
  });
  if (error) throw error;
  userIds.push(data.user!.id);
  return data.user!.id;
}

/** A staff member's access token, past two-factor sign-in (aal2). */
async function staffToken(label: string): Promise<{ id: string; token: string }> {
  const email = address(label);
  const id = await createUser(label, email);
  const { error } = await admin.from("staff").insert({ user_id: id });
  if (error) throw error;
  const client = anon();
  await client.auth.signInWithPassword({ email, password: PASSWORD });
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
  const slug = `mod-${label}-${ts}`.slice(0, 40);
  const { data, error } = await admin
    .from("endpoints")
    .insert({
      slug,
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

async function capture(slug: string) {
  const { data, error } = await admin.rpc("capture_webhook", {
    p_slug: slug,
    p_method: "POST",
    p_path: "/collect",
    p_headers: { "content-type": "application/json" },
    p_body: '{"hello":"world"}',
    p_query_params: {},
    p_content_type: "application/json",
    p_ip: "192.0.2.7",
    p_received_at: new Date().toISOString(),
    p_body_raw: null,
  });
  if (error) throw error;
  return data as { status: string; request_id?: string };
}

async function userRow(id: string) {
  const { data, error } = await admin
    .from("users")
    .select("suspended_at, suspended_until")
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  return data as { suspended_at: string | null; suspended_until: string | null } | null;
}

/**
 * Ends an account's timeout as the job does. The job, or a sibling suite's
 * call, may end it first, so this checks what the database holds afterwards
 * rather than which call ended it.
 */
async function endTimeout(id: string): Promise<void> {
  const { error } = await admin
    .from("users")
    .update({ suspended_until: new Date(Date.now() - 1000).toISOString() })
    .eq("id", id);
  if (error) throw error;
  // The job skips a row another caller holds locked, so a few tries.
  for (let attempt = 0; attempt < 20; attempt++) {
    const ended = await admin.rpc("ops_end_timeouts", { p_limit: 1000 });
    if (ended.error) throw ended.error;
    if ((await userRow(id))?.suspended_at === null) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  expect(await userRow(id)).toEqual({ suspended_at: null, suspended_until: null });
  const { count } = await admin
    .from("moderation_actions")
    .select("id", { count: "exact", head: true })
    .eq("user_id", id)
    .eq("action", "timeout_ended");
  expect(count).toBe(1);
}

/**
 * The notice of a timeout's end, once some process settled it: the races
 * suite's notifier, running alongside, may claim the row before this
 * suite's does, and then lifts the ban and settles it there.
 */
async function settledNotice(id: string): Promise<boolean | null> {
  let emailed: boolean | null = null;
  for (let attempt = 0; attempt < 40 && emailed === null; attempt++) {
    const { data: row, error } = await admin
      .from("moderation_actions")
      .select("owner_emailed")
      .eq("user_id", id)
      .eq("action", "timeout_ended")
      .single();
    if (error) throw error;
    emailed = row.owner_emailed;
    if (emailed === null) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return emailed;
}

/** A child sexual abuse report about an endpoint, recorded by staff and left open. */
async function csamReport(owner: string, endpoint: { id: string; slug: string }): Promise<string> {
  const { data: report, error } = await admin
    .from("abuse_reports")
    .insert({
      source: "staff",
      kind: "csam",
      target: "endpoint",
      url: `http://localhost:3001/w/${endpoint.slug}`,
      slug: endpoint.slug,
      endpoint_id: endpoint.id,
      user_id: owner,
      details: "Recorded for a test.",
      good_faith: true,
    })
    .select("id")
    .single();
  if (error) throw error;
  reportIds.push(report.id);
  return report.id;
}

/** The endpoint's latest delete try (migration 00121), or a try that never ran. */
async function deleteAttempt(endpointId: string): Promise<string> {
  const { data, error } = await admin
    .from("endpoint_deletions")
    .select("attempt")
    .eq("endpoint_id", endpointId)
    .maybeSingle();
  if (error) throw error;
  return data?.attempt ?? crypto.randomUUID();
}

/** Marks the endpoint's latest delete try failed, as its process would. */
async function failDelete(endpointId: string, attempt?: string) {
  return admin.rpc("ops_fail_endpoint_delete", {
    p_endpoint_id: endpointId,
    p_attempt: attempt ?? (await deleteAttempt(endpointId)),
  });
}

/** Finishes the endpoint's latest delete try, as its process would. */
async function finishDelete(endpointId: string, attempt?: string, reportId: string | null = null) {
  return admin.rpc("ops_finish_endpoint_delete", {
    p_endpoint_id: endpointId,
    p_attempt: attempt ?? (await deleteAttempt(endpointId)),
    p_report_id: reportId,
  });
}

/**
 * Runs SQL in its own psql session, resolving `marked` once the output shows
 * `marker`. Needs SUPABASE_DB_URL and psql on PATH, as the other
 * held-transaction tests do.
 */
function psqlSession(sql: string, marker = "started") {
  if (!process.env.SUPABASE_DB_URL) throw new Error("SUPABASE_DB_URL env var required");
  const psql = spawn("psql", [process.env.SUPABASE_DB_URL, "-At", "-v", "ON_ERROR_STOP=1"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  let errors = "";
  psql.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()));
  const done = new Promise<{ code: number | null; output: string; errors: string }>((resolve) =>
    psql.on("close", (code) => resolve({ code, output, errors }))
  );
  const marked = new Promise<void>((resolve, reject) => {
    psql.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(marker)) resolve();
    });
    void done.then(({ code }) => {
      if (!output.includes(marker)) reject(new Error(`psql ended (${code}): ${errors}`));
    });
  });
  psql.stdin.end(sql);
  return { marked, done };
}

async function bannedUntil(id: string): Promise<string | null> {
  const { data, error } = await admin.rpc("ops_auth_banned_until", { p_user_id: id });
  if (error) throw error;
  return (data as string | null) ?? null;
}

function call(
  handler: (request: Request, context: { params: Promise<never> }) => Promise<Response>,
  token: string | null,
  params: Record<string, string>,
  init: { method?: string; json?: unknown } = {}
) {
  const headers: Record<string, string> = { "user-agent": "moderation-test" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (init.json !== undefined) headers["content-type"] = "application/json";
  const request = new Request("http://localhost:3000/api/ops/x", {
    method: init.method ?? (init.json === undefined ? "GET" : "POST"),
    headers,
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  return handler(request, { params: Promise.resolve(params) as Promise<never> });
}

const REASON = "Collected sign-in details from a copied login page, seen in the report.";

let staff: { id: string; token: string };
let otherStaff: { id: string; token: string };
let routes: {
  account: typeof import("@/app/api/ops/accounts/[id]/moderation/route");
  notes: typeof import("@/app/api/ops/accounts/[id]/notes/route");
  note: typeof import("@/app/api/ops/accounts/[id]/notes/[noteId]/route");
  endpoint: typeof import("@/app/api/ops/endpoints/[slug]/route");
  moderation: typeof import("@/app/api/ops/moderation/route");
};

beforeAll(async () => {
  // This suite's notifier passes claim only the notices of its own
  // accounts (p_user_ids, migration 00121): the races suite, run alongside,
  // drives its own notifier with GoTrue hooks that only run in its process,
  // so a notice of its claimed here would never meet them.
  const { createAdminClient } = await import("@/lib/supabase/admin");
  const app = createAdminClient();
  const realRpc = app.rpc.bind(app) as unknown as (
    name: string,
    args?: Record<string, unknown>,
    options?: unknown
  ) => unknown;
  (app as unknown as { rpc: typeof realRpc }).rpc = (name, args, options) => {
    if (name === "ops_start_timeout_notice") {
      return Promise.resolve(realRpc(name, args, options) as PromiseLike<{ data: unknown }>).then(
        (result) => {
          noticeStarts.push({ id: args?.p_id, answer: result.data });
          return result;
        }
      );
    }
    if (name === "ops_finish_endpoint_delete" && beforeFinish) {
      const hook = beforeFinish;
      beforeFinish = null;
      return hook().then(() => realRpc(name, args, options));
    }
    return realRpc(
      name,
      name === "ops_claim_timeout_notices" ? { ...args, p_user_ids: userIds } : args,
      options
    );
  };
  staff = await staffToken("staff");
  otherStaff = await staffToken("staff2");
  routes = {
    account: await import("@/app/api/ops/accounts/[id]/moderation/route"),
    notes: await import("@/app/api/ops/accounts/[id]/notes/route"),
    note: await import("@/app/api/ops/accounts/[id]/notes/[noteId]/route"),
    endpoint: await import("@/app/api/ops/endpoints/[slug]/route"),
    moderation: await import("@/app/api/ops/moderation/route"),
  };
}, 60_000);

afterAll(async () => {
  await admin.from("staff").delete().in("user_id", [staff?.id, otherStaff?.id].filter(Boolean));
  if (reportIds.length > 0) {
    await admin.from("abuse_evidence").delete().in("report_id", reportIds);
    await admin.from("abuse_reports").delete().in("id", reportIds);
  }
  if (endpointIds.length > 0) {
    await admin.from("requests").delete().in("endpoint_id", endpointIds);
    await admin.from("endpoint_daily_stats").delete().in("endpoint_id", endpointIds);
    await admin.from("endpoints").delete().in("id", endpointIds);
  }
  if (userIds.length > 0) {
    // The moderation log is append-only for the service role; its rows lose their
    // account and endpoint here and moderation_log_cleanup() removes them later.
    await admin.from("banned_emails").delete().in("user_id", userIds);
  }
  if (banIds.length > 0) await admin.from("banned_emails").delete().in("id", banIds);
  if (domains.length > 0) await admin.from("signup_blocked_domains").delete().in("domain", domains);
  for (const id of userIds) await admin.auth.admin.deleteUser(id);
});

describe("ops_moderate_account()", () => {
  it("suspends, changes the end, refuses staff and bad ends, and lifts", async () => {
    const owner = await createUser("owner1");
    const endpoint = await createEndpoint(owner, "owner1");
    const moderate = (action: string, until: string | null = null) =>
      admin.rpc("ops_moderate_account", {
        p_user_id: owner,
        p_action: action,
        p_until: until,
        p_category: "phishing",
        p_reason: REASON,
        p_staff_id: staff.id,
      });

    const first = await moderate("suspend");
    expect(first.error).toBeNull();
    expect(first.data).toMatchObject({ status: "ok", suspended: true, endpoints: 1 });
    expect((await capture(endpoint.slug)).status).toBe("disabled");
    expect((await moderate("suspend")).data).toMatchObject({ status: "unchanged" });

    const until = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const changed = await moderate("timeout", until);
    expect(changed.data).toMatchObject({ status: "ok", suspended: false, logged: "change" });
    expect(Date.parse((await userRow(owner))!.suspended_until!)).toBe(Date.parse(until));

    const tooSoon = await moderate("timeout", new Date(Date.now() + 10_000).toISOString());
    expect(tooSoon.data).toMatchObject({ status: "invalid_until" });
    const tooLate = await moderate(
      "timeout",
      new Date(Date.now() + 400 * 86_400_000).toISOString()
    );
    expect(tooLate.data).toMatchObject({ status: "invalid_until" });

    const staffRefused = await admin.rpc("ops_moderate_account", {
      p_user_id: otherStaff.id,
      p_action: "suspend",
      p_until: null,
      p_category: "other",
      p_reason: REASON,
      p_staff_id: staff.id,
    });
    expect(staffRefused.data).toMatchObject({ status: "staff" });

    const lifted = await moderate("lift");
    expect(lifted.data).toMatchObject({ status: "ok", logged: "lift", endpoints: 1 });
    expect(await userRow(owner)).toEqual({ suspended_at: null, suspended_until: null });
    expect((await capture(endpoint.slug)).status).toBe("ok");
    expect((await moderate("lift")).data).toMatchObject({ status: "not_suspended" });

    const { data: log } = await admin
      .from("moderation_actions")
      .select("action, category, reason, staff_id")
      .eq("user_id", owner)
      .order("id");
    expect(log!.map((row) => row.action)).toEqual(["suspend", "change", "lift"]);
    expect(log![0]).toMatchObject({ category: "phishing", reason: REASON, staff_id: staff.id });
  });

  it("bans the normalised address, refuses it everywhere, and lifting the ban frees it", async () => {
    const email = `test.mod.ban.${ts}@gmail.com`;
    const owner = await createUser("ban", email);
    const ban = await admin.rpc("ops_moderate_account", {
      p_user_id: owner,
      p_action: "ban",
      p_until: null,
      p_category: "spam",
      p_reason: REASON,
      p_staff_id: staff.id,
    });
    expect(ban.data).toMatchObject({ status: "ok", logged: "ban" });
    // Only lifting is allowed on a banned account.
    const timeout = await admin.rpc("ops_moderate_account", {
      p_user_id: owner,
      p_action: "timeout",
      p_until: new Date(Date.now() + 86_400_000).toISOString(),
      p_category: "spam",
      p_reason: REASON,
      p_staff_id: staff.id,
    });
    expect(timeout.data).toMatchObject({ status: "banned" });

    // Dots, a tag, googlemail and case all reach the same hash.
    const variant = `TestModBan${ts}+again@GoogleMail.com`;
    const refusal = await admin.rpc("signup_email_refusal", { p_email: variant });
    expect(refusal.data).toBe("banned");

    // GoTrue's hook refuses the address for a new account.
    const signup = await anon().auth.signUp({ email: variant, password: PASSWORD });
    expect(signup.data.user).toBeNull();
    expect(signup.error?.message).toContain("cannot be used for a new account");

    // The email-change trigger refuses moving another account onto it.
    const someone = await createUser("mover");
    const moved = await admin.auth.admin.updateUserById(someone, { email: variant });
    expect(moved.error).toBeTruthy();

    // The agent paths read the same answer.
    const { isBannedAddress } = await import("@/lib/moderation/signup");
    expect(await isBannedAddress(variant)).toBe(true);
    const { checkLoginHint } = await import("@/lib/agent/claims");
    await expect(checkLoginHint(variant)).rejects.toMatchObject({
      code: "invalid_login_hint",
      description: "This address cannot own an account.",
    });

    // Nobody but the definer functions can read the key or hash an address.
    const hashed = await admin.rpc("moderation_email_hash", { p_email: variant });
    expect(hashed.error).toBeTruthy();
    const key = await admin.from("moderation_secret").select("*");
    expect(key.error).toBeTruthy();

    const lifted = await admin.rpc("ops_moderate_account", {
      p_user_id: owner,
      p_action: "lift",
      p_until: null,
      p_category: null,
      p_reason: "The owner explained and we agree it was a mistake.",
      p_staff_id: staff.id,
    });
    expect(lifted.data).toMatchObject({ status: "ok" });
    expect((await admin.rpc("signup_email_refusal", { p_email: variant })).data).toBeNull();
  });
});

describe("bans of addresses that normalise alike", () => {
  it("stay one per account, so lifting one leaves the other in force", async () => {
    const first = await createUser("twin-a", `test.mod.twin.${ts}@gmail.com`);
    const second = await createUser("twin-b", `testmodtwin${ts}+x@gmail.com`);
    for (const id of [first, second]) {
      const ban = await admin.rpc("ops_moderate_account", {
        p_user_id: id,
        p_action: "ban",
        p_until: null,
        p_category: "spam",
        p_reason: REASON,
        p_staff_id: staff.id,
      });
      expect(ban.data).toMatchObject({ status: "ok" });
    }
    const { data: rows } = await admin
      .from("banned_emails")
      .select("user_id")
      .in("user_id", [first, second]);
    expect(rows).toHaveLength(2);
    // The first stays banned: a timeout is refused.
    const timeout = await admin.rpc("ops_moderate_account", {
      p_user_id: first,
      p_action: "timeout",
      p_until: new Date(Date.now() + 86_400_000).toISOString(),
      p_category: "spam",
      p_reason: REASON,
      p_staff_id: staff.id,
    });
    expect(timeout.data).toMatchObject({ status: "banned" });

    const lift = await admin.rpc("ops_moderate_account", {
      p_user_id: second,
      p_action: "lift",
      p_until: null,
      p_category: null,
      p_reason: "Lifted the second account's ban only.",
      p_staff_id: staff.id,
    });
    expect(lift.data).toMatchObject({ status: "ok", logged: "unban" });
    const { data: left } = await admin
      .from("banned_emails")
      .select("user_id")
      .in("user_id", [first, second]);
    expect(left).toEqual([{ user_id: first }]);
    // The first account's ban still refuses the address both normalise to.
    expect(
      (await admin.rpc("signup_email_refusal", { p_email: `testmodtwin${ts}@gmail.com` })).data
    ).toBe("banned");
  });

  it("are not lifted from a report", async () => {
    const owner = await createUser("report-ban");
    const endpoint = await createEndpoint(owner, "report-ban");
    const { data: report, error } = await admin
      .from("abuse_reports")
      .insert({
        source: "staff",
        kind: "phishing",
        target: "endpoint",
        url: `http://localhost:3001/w/${endpoint.slug}`,
        slug: endpoint.slug,
        endpoint_id: endpoint.id,
        user_id: owner,
        details: "Recorded for a test.",
        good_faith: true,
      })
      .select("id")
      .single();
    if (error) throw error;
    reportIds.push(report.id);
    await admin.rpc("ops_moderate_account", {
      p_user_id: owner,
      p_action: "ban",
      p_until: null,
      p_category: "phishing",
      p_reason: REASON,
      p_staff_id: staff.id,
    });
    const refusal = () => admin.rpc("signup_email_refusal", { p_email: address("report-ban") });
    expect((await refusal()).data).toBe("banned");
    const { POST } = await import("@/app/api/ops/reports/[id]/route");
    const lift = await call(
      POST as never,
      staff.token,
      { id: report.id },
      {
        json: { action: "lift_suspension", confirm: true },
      }
    );
    expect(lift.status).toBe(409);
    expect((await userRow(owner))!.suspended_at).not.toBeNull();
    expect((await refusal()).data).toBe("banned");

    // A release from before 00116 lifts a report's suspension with the
    // two-argument call: it is refused while a ban stands, changing nothing.
    const legacy = await admin.rpc("ops_set_account_suspended", {
      p_user_id: owner,
      p_suspended: false,
    });
    expect(legacy.error?.message).toBe("account_banned");
    expect((await userRow(owner))!.suspended_at).not.toBeNull();
    expect((await refusal()).data).toBe("banned");
  });
});

describe("timeouts", () => {
  it("end through ops_end_timeouts(), and the web app lifts GoTrue's ban and tells the owner", async () => {
    const owner = await createUser("timeout");
    const endpoint = await createEndpoint(owner, "timeout");
    const { moderateAccount } = await import("@/lib/moderation/accounts");
    const result = await moderateAccount({
      userId: owner,
      action: "timeout",
      until: new Date(Date.now() + 86_400_000),
      category: "limits",
      reason: REASON,
      staffId: staff.id,
      email: true,
    });
    expect(result.started).toBe(true);
    expect(result.emailed).toBe(true);
    expect(await bannedUntil(owner)).not.toBeNull();
    const statement = sent.find(
      (message) =>
        message.to === address("timeout") &&
        /suspended your webhooks.cc account until/.test(message.text)
    );
    expect(statement?.text).toContain("getting around usage restrictions");

    // The end passes (as if a day went by).
    await endTimeout(owner);
    expect((await capture(endpoint.slug)).status).toBe("ok");

    const { notifyEndedTimeouts } = await import("@/lib/moderation/timeouts");
    sent.length = 0;
    // Two passes at once: the row is claimed by one of them.
    await Promise.all([notifyEndedTimeouts(), notifyEndedTimeouts()]);
    // The mail is read only when it went from this process (settledNotice()).
    expect(await settledNotice(owner)).toBe(true);
    expect(await bannedUntil(owner)).toBeNull();
    const notices = sent.filter((message) => message.to === address("timeout"));
    expect(notices.length).toBeLessThanOrEqual(1);
    if (notices.length === 1)
      expect(notices[0].subject).toBe("Your webhooks.cc account works again");
    // Announced once, whichever process sent it: one row, its send started
    // once and recorded, and a later pass starts nothing again.
    const noticeRow = async () => {
      const { data: rows, error } = await admin
        .from("moderation_actions")
        .select("owner_emailed, notice_sending_at")
        .eq("user_id", owner)
        .eq("action", "timeout_ended");
      if (error) throw error;
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    const first = await noticeRow();
    expect(first.owner_emailed).toBe(true);
    expect(first.notice_sending_at).not.toBeNull();
    await notifyEndedTimeouts();
    expect(await noticeRow()).toEqual(first);
    expect(sent.filter((message) => message.to === address("timeout"))).toHaveLength(
      notices.length
    );
  });

  it("are claimed by one of two claimers at once, and started once under that claim", async () => {
    type Claimed = { id: number; user_id: string | null; claimed_until: string };
    // Another process's notifier may claim the row first in the moment
    // before these claimers run: then it is a fresh timeout's turn.
    for (let attempt = 0; attempt < 3; attempt++) {
      const owner = await createUser(`timeout-claim-${attempt}`);
      const { moderateAccount } = await import("@/lib/moderation/accounts");
      const result = await moderateAccount({
        userId: owner,
        action: "timeout",
        until: new Date(Date.now() + 86_400_000),
        category: "limits",
        reason: REASON,
        staffId: staff.id,
        email: false,
      });
      expect(result.started).toBe(true);
      await endTimeout(owner);
      const { data: row, error: rowError } = await admin
        .from("moderation_actions")
        .select("id")
        .eq("user_id", owner)
        .eq("action", "timeout_ended")
        .single();
      if (rowError) throw rowError;

      // Two claimers on their own connections, at the same moment.
      const claims = await Promise.all(
        [0, 1].map(() =>
          createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
            auth: { autoRefreshToken: false, persistSession: false },
          }).rpc("ops_claim_timeout_notices", {
            p_limit: 1000,
            p_claim_seconds: 300,
            // Only this account's notice, so no other suite's is taken.
            p_user_ids: [owner],
          })
        )
      );
      for (const claim of claims) expect(claim.error).toBeNull();
      const ours = claims
        .map((claim) => (claim.data as Claimed[]).find((claimed) => claimed.id === row.id))
        .filter((claimed): claimed is Claimed => claimed !== undefined);
      expect(ours.length).toBeLessThanOrEqual(1);
      if (ours.length === 0) continue;

      // Two starts under the one claim: one sets notice_sending_at.
      const starts = await Promise.all(
        [0, 1].map(() =>
          admin.rpc("ops_start_timeout_notice", {
            p_id: row.id,
            p_claimed_until: ours[0].claimed_until,
          })
        )
      );
      expect(starts.map((start) => start.data).sort()).toEqual(["lost", "ok"]);
      const { data: started, error: startedError } = await admin
        .from("moderation_actions")
        .select("notice_sending_at, owner_emailed")
        .eq("id", row.id)
        .single();
      if (startedError) throw startedError;
      expect(started.notice_sending_at).not.toBeNull();
      expect(started.owner_emailed).toBeNull();
      // Nobody may claim it again while the claim holds.
      const later = await admin.rpc("ops_claim_timeout_notices", {
        p_limit: 1000,
        p_claim_seconds: 300,
        p_user_ids: [owner],
      });
      expect((later.data as Claimed[]).some((claimed) => claimed.id === row.id)).toBe(false);
      // Settled here, as a pass that sent nothing would, so no notifier
      // reports it later as possibly sent.
      const { error: settleError } = await admin
        .from("moderation_actions")
        .update({ owner_emailed: false })
        .eq("id", row.id);
      if (settleError) throw settleError;
      return;
    }
    throw new Error("Another notifier claimed every timeout first.");
  });
});

describe("a timeout for child sexual abuse", () => {
  it("ends without telling the person", async () => {
    const owner = await createUser("timeout-csam");
    const { moderateAccount } = await import("@/lib/moderation/accounts");
    const result = await moderateAccount({
      userId: owner,
      action: "timeout",
      until: new Date(Date.now() + 86_400_000),
      category: "csam",
      reason: REASON,
      staffId: staff.id,
      email: true,
    });
    expect(result).toMatchObject({ started: true, emailed: false });
    expect(await bannedUntil(owner)).not.toBeNull();
    await endTimeout(owner);
    const { data: endRow } = await admin
      .from("moderation_actions")
      .select("category")
      .eq("user_id", owner)
      .eq("action", "timeout_ended")
      .single();
    expect(endRow!.category).toBe("csam");
    const { notifyEndedTimeouts } = await import("@/lib/moderation/timeouts");
    sent.length = 0;
    await notifyEndedTimeouts();
    expect(await settledNotice(owner)).toBe(false);
    expect(sent.filter((message) => message.to === address("timeout-csam"))).toEqual([]);
    expect(await bannedUntil(owner)).toBeNull();
  });

  it("is not told of another timeout's end while a report of it stood, even once it is lifted", async () => {
    const owner = await createUser("timeout-held");
    const endpoint = await createEndpoint(owner, "timeout-held");
    const reportId = await csamReport(owner, endpoint);
    const acted = await admin.rpc("ops_act_on_report", {
      p_report_id: reportId,
      p_action: "turn_off",
      p_staff_id: staff.id,
      p_reason: REASON,
    });
    expect(acted.data).toMatchObject({ status: "ok" });
    const { moderateAccount } = await import("@/lib/moderation/accounts");
    const result = await moderateAccount({
      userId: owner,
      action: "timeout",
      until: new Date(Date.now() + 86_400_000),
      category: "spam",
      reason: REASON,
      staffId: staff.id,
      email: true,
    });
    expect(result).toMatchObject({ started: true, emailed: false });
    expect(await bannedUntil(owner)).not.toBeNull();
    await endTimeout(owner);
    const { data: endRow } = await admin
      .from("moderation_actions")
      .select("category, notice_withheld")
      .eq("user_id", owner)
      .eq("action", "timeout_ended")
      .single();
    // Withheld whatever the timeout's own category, decided as it ended.
    expect(endRow).toEqual({ category: "spam", notice_withheld: true });
    const { data: pending } = await admin
      .from("moderation_actions")
      .select("id, owner_emailed, notice_sending_at")
      .eq("user_id", owner)
      .eq("action", "timeout_ended")
      .single();
    // Not taken yet: this test's notifier, run once the hold is gone, is the
    // one that settles it (another notifier taking it first fails the test).
    expect(pending).toMatchObject({ owner_emailed: null, notice_sending_at: null });

    // The hold is gone before any notifier gets to the notice: the report's
    // takedown undone and the report resolved as kept.
    const on = await admin.rpc("ops_turn_on_for_report", {
      p_report_id: reportId,
      p_staff_id: staff.id,
    });
    expect(on.data).toMatchObject({ status: "ok" });
    const kept = await admin.rpc("ops_resolve_endpoint_report", {
      p_report_id: reportId,
      p_staff_id: staff.id,
      p_outcome: "kept",
      p_note: "Nothing of the kind was found.",
    });
    expect(kept.data).toBe("ok");
    expect((await admin.rpc("ops_child_abuse_hold", { p_user_id: owner })).data).toBe(false);

    const { notifyEndedTimeouts } = await import("@/lib/moderation/timeouts");
    sent.length = 0;
    noticeStarts.length = 0;
    await notifyEndedTimeouts();
    // Started by this pass after the hold cleared, and withheld by what was
    // decided as the timeout ended.
    expect(noticeStarts.filter((start) => start.id === pending!.id)).toEqual([
      { id: pending!.id, answer: "held" },
    ]);
    // Settled for good, never sent, while GoTrue's ban is still lifted.
    expect(await settledNotice(owner)).toBe(false);
    expect(sent.filter((message) => message.to === address("timeout-held"))).toEqual([]);
    expect(await bannedUntil(owner)).toBeNull();
    const { data: settled } = await admin
      .from("moderation_actions")
      .select("notice_sending_at")
      .eq("user_id", owner)
      .eq("action", "timeout_ended")
      .single();
    expect(settled!.notice_sending_at).toBeNull();
  });

  it("is not told of a timeout's end once a report of it was made since", async () => {
    const owner = await createUser("timeout-held-since");
    const endpoint = await createEndpoint(owner, "timeout-held-since");
    // A notice of a timeout that ended with no hold, held by a claim of this
    // test's (one in the future, so no notifier running alongside takes it).
    const claimedUntil = new Date(Date.now() + 10 * 60_000).toISOString();
    const { data: notice, error } = await admin
      .from("moderation_actions")
      .insert({
        user_id: owner,
        action: "timeout_ended",
        category: "spam",
        until: new Date().toISOString(),
        owner_emailed: null,
        notice_claimed_until: claimedUntil,
      })
      .select("id, notice_withheld")
      .single();
    if (error) throw error;
    expect(notice.notice_withheld).toBe(false);
    // A report of it opens before the send starts.
    await csamReport(owner, endpoint);
    const started = await admin.rpc("ops_start_timeout_notice", {
      p_id: notice.id,
      p_claimed_until: claimedUntil,
    });
    expect(started.error).toBeNull();
    expect(started.data).toBe("held");
    const { data: row } = await admin
      .from("moderation_actions")
      .select("owner_emailed, notice_sending_at")
      .eq("id", notice.id)
      .single();
    expect(row).toEqual({ owner_emailed: false, notice_sending_at: null });
    // Settled: a later start under the same claim finds nothing to send.
    const again = await admin.rpc("ops_start_timeout_notice", {
      p_id: notice.id,
      p_claimed_until: claimedUntil,
    });
    expect(again.data).toBe("lost");
  });
});

describe("mismatches with GoTrue", () => {
  it("are listed and repaired", async () => {
    const owner = await createUser("mismatch");
    const { error } = await admin.auth.admin.updateUserById(owner, { ban_duration: "876000h" });
    expect(error).toBeNull();
    const listed = await admin.rpc("ops_moderation_mismatches", { p_user_id: owner });
    expect(listed.data).toEqual([expect.objectContaining({ kind: "banned_not_suspended" })]);

    const repaired = await call(
      routes.account.POST,
      staff.token,
      { id: owner },
      {
        json: { action: "repair", how: "suspend", confirm: true },
      }
    );
    expect(repaired.status).toBe(200);
    expect((await userRow(owner))!.suspended_at).not.toBeNull();
    expect((await admin.rpc("ops_moderation_mismatches", { p_user_id: owner })).data).toEqual([]);

    // The reverse: suspended here, signing in allowed by GoTrue.
    await admin.auth.admin.updateUserById(owner, { ban_duration: "none" });
    const reverse = await admin.rpc("ops_moderation_mismatches", { p_user_id: owner });
    expect(reverse.data).toEqual([expect.objectContaining({ kind: "suspended_not_banned" })]);
    const body = await (await call(routes.account.GET, staff.token, { id: owner })).json();
    expect(body.moderation.mismatch).toBe("suspended_not_banned");
    await call(
      routes.account.POST,
      staff.token,
      { id: owner },
      {
        json: { action: "repair", how: "reban", confirm: true },
      }
    );
    expect(await bannedUntil(owner)).not.toBeNull();

    // Both restricted, but GoTrue's ban ends in an hour while the suspension
    // lasts until lifted: listed, and repaired to the suspension's end.
    await admin.auth.admin.updateUserById(owner, { ban_duration: "3600s" });
    const differs = await admin.rpc("ops_moderation_mismatches", { p_user_id: owner });
    expect(differs.data).toEqual([expect.objectContaining({ kind: "ban_end_differs" })]);
    const shown = await (await call(routes.account.GET, staff.token, { id: owner })).json();
    expect(shown.moderation.mismatch).toBe("ban_end_differs");
    const reset = await call(
      routes.account.POST,
      staff.token,
      { id: owner },
      { json: { action: "repair", how: "reban", confirm: true } }
    );
    expect(reset.status).toBe(200);
    expect(Date.parse((await bannedUntil(owner))!)).toBeGreaterThan(
      Date.now() + 50 * 365 * 86_400_000
    );
    expect((await admin.rpc("ops_moderation_mismatches", { p_user_id: owner })).data).toEqual([]);
  });
});

describe("the account moderation route", () => {
  it("is not there for anyone but staff, and wants a confirmation, a reason and a category", async () => {
    const owner = await createUser("route-guard");
    expect((await call(routes.account.GET, null, { id: owner })).status).toBe(404);
    const client = anon();
    await client.auth.signInWithPassword({ email: address("route-guard"), password: PASSWORD });
    const { data } = await client.auth.getSession();
    const asOwner = await call(routes.account.GET, data.session!.access_token, { id: owner });
    expect(asOwner.status).toBe(404);

    const post = (json: unknown) => call(routes.account.POST, staff.token, { id: owner }, { json });
    expect((await post({ action: "suspend", reason: REASON, category: "spam" })).status).toBe(400);
    expect(
      (await post({ action: "suspend", reason: "short", category: "spam", confirm: true })).status
    ).toBe(400);
    expect((await post({ action: "suspend", reason: REASON, confirm: true })).status).toBe(400);
    expect(
      (await post({ action: "timeout", reason: REASON, category: "spam", confirm: true })).status
    ).toBe(400);
  });

  it("suspends with a statement, never emails for child sexual abuse, and lifts with a notice", async () => {
    const owner = await createUser("route-suspend");
    await createEndpoint(owner, "route-suspend");
    sent.length = 0;
    const suspend = await call(
      routes.account.POST,
      staff.token,
      { id: owner },
      {
        json: {
          action: "suspend",
          reason: REASON,
          category: "phishing",
          email: true,
          confirm: true,
        },
      }
    );
    const suspended = await suspend.json();
    expect(suspend.status).toBe(200);
    expect(suspended.message).toMatch(/Account suspended\. 1 endpoint turned off/);
    expect(suspended.moderation.status).toBe("suspended");
    expect(suspended.moderation.current).toMatchObject({ reason: REASON, ownerEmailed: true });
    expect(await bannedUntil(owner)).not.toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain(REASON);
    expect(sent[0].text).toContain("A person at webhooks.cc");

    const lift = await call(
      routes.account.POST,
      staff.token,
      { id: owner },
      {
        json: {
          action: "lift",
          reason: "The owner showed it was their own test page.",
          email: true,
          confirm: true,
        },
      }
    );
    expect(lift.status).toBe(200);
    expect(await bannedUntil(owner)).toBeNull();
    expect(sent).toHaveLength(2);
    expect(sent[1].subject).toBe("Your webhooks.cc account works again");

    sent.length = 0;
    const csam = await call(
      routes.account.POST,
      staff.token,
      { id: owner },
      {
        json: { action: "suspend", reason: REASON, category: "csam", email: true, confirm: true },
      }
    );
    expect((await csam.json()).message).toContain(
      "never told of a restriction for child sexual abuse"
    );
    expect(sent).toHaveLength(0);

    const { data: audit } = await admin
      .from("audit_events")
      .select("action, metadata")
      .eq("target_user_id", owner)
      .like("action", "ops.%");
    expect(audit!.map((row) => row.action)).toEqual(
      expect.arrayContaining(["ops.account_suspended", "ops.account_suspension_lifted"])
    );
    expect(JSON.stringify(audit)).not.toContain(REASON);
  });

  it("bans and deletes the account, keeping the ban", async () => {
    const email = address("route-ban");
    const owner = await createUser("route-ban", email);
    // This run's own reason, so an orphan ban an earlier failed run left is never taken for it.
    const banReason = `${REASON} Fixture ${ts}.`;
    const wrong = await call(
      routes.account.POST,
      staff.token,
      { id: owner },
      {
        json: {
          action: "ban",
          reason: REASON,
          category: "malware",
          deleteAccount: true,
          confirmEmail: "someone@example.com",
          confirm: true,
        },
      }
    );
    expect(wrong.status).toBe(400);
    expect(await userRow(owner)).toMatchObject({ suspended_at: null });

    const ban = await call(
      routes.account.POST,
      staff.token,
      { id: owner },
      {
        json: {
          action: "ban",
          reason: banReason,
          category: "malware",
          deleteAccount: true,
          confirmEmail: email.toUpperCase(),
          confirm: true,
        },
      }
    );
    const { data: banRows } = await admin
      .from("banned_emails")
      .select("id")
      .eq("reason", banReason);
    banIds.push(...(banRows ?? []).map((row) => row.id));
    expect(banIds).toHaveLength(1);
    const body = await ban.json();
    expect(ban.status).toBe(200);
    expect(body.deleted).toBe(true);
    expect(await userRow(owner)).toBeNull();
    expect((await admin.rpc("signup_email_refusal", { p_email: email })).data).toBe("banned");

    // The ban outlives the account and shows on the Moderation page, where it can be lifted.
    const page = await (await call(routes.moderation.GET, staff.token, {})).json();
    const orphan = page.bans.find((entry: { id: string }) => entry.id === banIds[0]);
    expect(orphan).toMatchObject({ reason: banReason });
    // Staff answering an appeal find it by the address, in any case.
    const find = async (address: string) =>
      (
        await (
          await call(
            routes.moderation.POST,
            staff.token,
            {},
            { json: { action: "find_bans", email: address } }
          )
        ).json()
      ).bans.map((entry: { id: string }) => entry.id);
    expect(await find(email.toUpperCase())).toEqual([orphan.id]);
    expect(await find(`someone-else-${ts}@webhooks-test.local`)).toEqual([]);
    const lifted = await call(
      routes.moderation.POST,
      staff.token,
      {},
      {
        json: {
          action: "lift_ban",
          banId: orphan.id,
          reason: "Banned in error, the person wrote in.",
          confirm: true,
        },
      }
    );
    expect(lifted.status).toBe(200);
    expect((await admin.rpc("signup_email_refusal", { p_email: email })).data).toBeNull();
  });

  it("deletes an account for an erasure request, never a staff account", async () => {
    const email = address("route-delete");
    const owner = await createUser("route-delete", email);
    await createEndpoint(owner, "route-delete");
    sent.length = 0;
    const missing = await call(
      routes.account.POST,
      staff.token,
      { id: owner },
      {
        json: { action: "delete", confirm: true },
      }
    );
    expect(missing.status).toBe(400);
    const noReason = await call(
      routes.account.POST,
      staff.token,
      { id: owner },
      {
        json: { action: "delete", confirmEmail: email, confirm: true },
      }
    );
    expect(noReason.status).toBe(400);
    expect(await userRow(owner)).not.toBeNull();
    const done = await call(
      routes.account.POST,
      staff.token,
      { id: owner },
      {
        json: {
          action: "delete",
          confirmEmail: email,
          reason: "Erasure request from the account's own address.",
          email: true,
          confirm: true,
        },
      }
    );
    expect(done.status).toBe(200);
    expect(await userRow(owner)).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: email, subject: "We deleted your webhooks.cc account" });
    const { data: logged } = await admin
      .from("moderation_actions")
      .select("reason, owner_emailed, staff_id")
      .eq("action", "delete_account")
      .eq("staff_id", staff.id)
      .order("id", { ascending: false })
      .limit(1)
      .single();
    expect(logged).toMatchObject({
      reason: "Erasure request from the account's own address.",
      owner_emailed: true,
    });

    const staffDelete = await call(
      routes.account.POST,
      staff.token,
      { id: otherStaff.id },
      {
        json: {
          action: "delete",
          confirmEmail: address("staff2"),
          reason: "Erasure request from the account's own address.",
          confirm: true,
        },
      }
    );
    expect(staffDelete.status).toBe(400);
    expect((await staffDelete.json()).error).toContain("Staff accounts");
    expect(await userRow(otherStaff.id)).not.toBeNull();
  });
});

describe("the sign-up block list", () => {
  it("refuses new accounts at a domain and under it, and not after unblocking", async () => {
    const domain = `blocked-${ts}.example`;
    domains.push(domain);
    const block = await call(
      routes.moderation.POST,
      staff.token,
      {},
      {
        json: { action: "block_domain", domain: `@${domain.toUpperCase()}`, reason: "Disposable" },
      }
    );
    expect(block.status).toBe(200);
    const again = await call(
      routes.moderation.POST,
      staff.token,
      {},
      {
        json: { action: "block_domain", domain },
      }
    );
    expect(again.status).toBe(409);

    expect((await admin.rpc("signup_email_refusal", { p_email: `a@mail.${domain}` })).data).toBe(
      "blocked_domain"
    );
    // Not a suffix match on the name: notblocked-... is another domain.
    expect(
      (await admin.rpc("signup_email_refusal", { p_email: `a@not${domain}` })).data
    ).toBeNull();
    const signup = await anon().auth.signUp({ email: `new-${ts}@${domain}`, password: PASSWORD });
    expect(signup.data.user).toBeNull();
    expect(signup.error?.message).toContain(`Addresses at ${domain} cannot be used for an account`);

    const someone = await createUser("domain-mover");
    const moved = await admin.auth.admin.updateUserById(someone, { email: `x-${ts}@${domain}` });
    expect(moved.error).toBeTruthy();

    const unblock = await call(
      routes.moderation.POST,
      staff.token,
      {},
      {
        json: { action: "unblock_domain", domain },
      }
    );
    expect(unblock.status).toBe(200);
    expect((await admin.rpc("signup_email_refusal", { p_email: `a@${domain}` })).data).toBeNull();
  });
});

describe("staff notes", () => {
  it("are added by staff, changed or deleted only by their author, and audited without text", async () => {
    const owner = await createUser("notes");
    const add = await call(
      routes.notes.POST,
      staff.token,
      { id: owner },
      {
        json: { body: "Wrote asking for an invoice copy." },
      }
    );
    const added = await add.json();
    expect(add.status).toBe(200);
    expect(added.notes).toHaveLength(1);
    const noteId = added.notes[0].id as string;
    expect(added.notes[0].author).toBe(address("staff"));

    const byOther = await call(
      routes.note.PATCH,
      otherStaff.token,
      { id: owner, noteId },
      { method: "PATCH", json: { body: "Changed by someone else." } }
    );
    expect(byOther.status).toBe(403);
    const deleteByOther = await call(
      routes.note.DELETE,
      otherStaff.token,
      { id: owner, noteId },
      { method: "DELETE" }
    );
    expect(deleteByOther.status).toBe(403);

    const edit = await call(
      routes.note.PATCH,
      staff.token,
      { id: owner, noteId },
      { method: "PATCH", json: { body: "Wrote twice asking for an invoice copy." } }
    );
    expect((await edit.json()).notes[0].body).toBe("Wrote twice asking for an invoice copy.");

    // While the note exists: staff read it, the account's owner cannot.
    const asStaff = await (await call(routes.notes.GET, staff.token, { id: owner })).json();
    expect(asStaff.notes.map((note: { id: string }) => note.id)).toEqual([noteId]);
    const client = anon();
    const signedIn = await client.auth.signInWithPassword({
      email: address("notes"),
      password: PASSWORD,
    });
    expect(signedIn.error).toBeNull();
    const read = await client.from("account_notes").select("*").eq("id", noteId);
    expect(read.data ?? []).toEqual([]);

    const removed = await call(
      routes.note.DELETE,
      staff.token,
      { id: owner, noteId },
      { method: "DELETE" }
    );
    expect((await removed.json()).notes).toEqual([]);

    const { data: audit } = await admin
      .from("audit_events")
      .select("action, metadata")
      .eq("target_user_id", owner);
    expect(audit!.map((row) => row.action).sort()).toEqual(
      [
        "ops.account_note_added",
        "ops.account_note_changed",
        "ops.account_note_deleted",
        "ops.account_note_changed",
        "ops.account_note_deleted",
      ].sort()
    );
    expect(JSON.stringify(audit)).not.toContain("invoice");
  });
});

describe("the endpoint route", () => {
  it("turns a guest endpoint off and on without a report", async () => {
    const endpoint = await createEndpoint(null, "guest");
    const read = await (
      await call(routes.endpoint.GET, staff.token, { slug: endpoint.slug })
    ).json();
    expect(read.endpoint).toMatchObject({ slug: endpoint.slug, owner: null, disabledAt: null });

    const off = await call(
      routes.endpoint.POST,
      staff.token,
      { slug: endpoint.slug },
      {
        json: {
          action: "turn_off",
          reason: REASON,
          category: "phishing",
          email: true,
          confirm: true,
        },
      }
    );
    const body = await off.json();
    expect(off.status).toBe(200);
    expect(body.message).toContain("nobody was emailed");
    expect(body.endpoint.disabledReason).toBe("staff");
    expect(body.endpoint.current).toMatchObject({ reason: REASON, category: "phishing" });
    expect((await capture(endpoint.slug)).status).toBe("disabled");

    const page = await (await call(routes.moderation.GET, staff.token, {})).json();
    expect(page.endpoints.map((entry: { slug: string }) => entry.slug)).toContain(endpoint.slug);

    const on = await call(
      routes.endpoint.POST,
      staff.token,
      { slug: endpoint.slug },
      {
        json: { action: "turn_on", reason: "Checked again, a test page.", confirm: true },
      }
    );
    expect(on.status).toBe(200);
    expect((await capture(endpoint.slug)).status).toBe("ok");
  });

  it("keeps an owner's endpoint off when their suspension is lifted", async () => {
    const owner = await createUser("ep-owner");
    const endpoint = await createEndpoint(owner, "ep-owner");
    await call(
      routes.endpoint.POST,
      staff.token,
      { slug: endpoint.slug },
      {
        json: { action: "turn_off", reason: REASON, category: "spam", confirm: true },
      }
    );
    const { moderateAccount } = await import("@/lib/moderation/accounts");
    const base = {
      userId: owner,
      until: null,
      category: "spam" as const,
      reason: REASON,
      staffId: staff.id,
      email: false,
    };
    await moderateAccount({ ...base, action: "suspend" });
    expect((await userRow(owner))!.suspended_at).not.toBeNull();
    await moderateAccount({ ...base, action: "lift" });
    expect((await userRow(owner))!.suspended_at).toBeNull();
    expect((await capture(endpoint.slug)).status).toBe("disabled");
    const { data: row } = await admin
      .from("endpoints")
      .select("disabled_reason")
      .eq("id", endpoint.id)
      .single();
    expect(row!.disabled_reason).toBe("staff");
  });

  it("deletes with the latest requests kept as evidence under a staff report", async () => {
    const owner = await createUser("ep-delete");
    const endpoint = await createEndpoint(owner, "ep-delete");
    await capture(endpoint.slug);
    await capture(endpoint.slug);
    sent.length = 0;
    const del = await call(
      routes.endpoint.POST,
      staff.token,
      { slug: endpoint.slug },
      {
        json: {
          action: "delete",
          reason: REASON,
          category: "stolen_data",
          keepEvidence: true,
          email: true,
          confirm: true,
        },
      }
    );
    const body = await del.json();
    expect(del.status).toBe(200);
    expect(body.deleted).toBe(true);
    reportIds.push(body.reportId);
    const { data: report } = await admin
      .from("abuse_reports")
      .select("source, status, outcome")
      .eq("id", body.reportId)
      .single();
    expect(report).toMatchObject({ source: "staff", status: "resolved" });
    expect(report!.outcome).toMatch(/^removed/);
    const { count } = await admin
      .from("abuse_evidence")
      .select("id", { count: "exact", head: true })
      .eq("report_id", body.reportId);
    expect(count).toBe(2);
    const { data: gone } = await admin.from("endpoints").select("id").eq("id", endpoint.id);
    expect(gone).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(address("ep-delete"));
  });

  it("answers 404 for a slug that is not there", async () => {
    const missing = await call(routes.endpoint.GET, staff.token, { slug: `nope-${ts}` });
    expect(missing.status).toBe(404);
    const bad = await call(routes.endpoint.GET, staff.token, { slug: "../etc" });
    expect(bad.status).toBe(404);
  });
});

describe("staff deletion", () => {
  it("goes ahead only while the account has the address staff confirmed", async () => {
    const email = address("del-bind");
    const owner = await createUser("del-bind", email);
    // The owner changes the address after staff confirmed the old one.
    const { error } = await admin
      .from("users")
      .update({ email: address("del-bind-new") })
      .eq("id", owner);
    expect(error).toBeNull();
    const { deleteAccountByStaff, EMAIL_CHANGED } = await import("@/lib/moderation/deletion");
    await expect(deleteAccountByStaff(owner, email)).rejects.toMatchObject({
      status: 409,
      message: EMAIL_CHANGED,
    });
    expect(await userRow(owner)).not.toBeNull();
  });
});

describe("lifting a restriction for child sexual abuse", () => {
  it("never emails the owner, whatever staff ask", async () => {
    const owner = await createUser("csam-lift");
    const { moderateAccount } = await import("@/lib/moderation/accounts");
    await moderateAccount({
      userId: owner,
      action: "suspend",
      until: null,
      category: "csam",
      reason: REASON,
      staffId: staff.id,
      email: true,
    });
    const before = await (await call(routes.account.GET, staff.token, { id: owner })).json();
    expect(before.moderation.category).toBe("csam");
    sent.length = 0;
    const lift = await call(
      routes.account.POST,
      staff.token,
      { id: owner },
      {
        json: {
          action: "lift",
          reason: "Reviewed again by the team, lifted.",
          email: true,
          confirm: true,
        },
      }
    );
    const body = await lift.json();
    expect(lift.status).toBe(200);
    expect(body.message).toContain("never told");
    expect(sent.filter((message) => message.to === address("csam-lift"))).toEqual([]);
    expect((await userRow(owner))!.suspended_at).toBeNull();
  });

  it("keeps the category through a ban under another one, and emails nobody", async () => {
    const owner = await createUser("csam-ban");
    const { moderateAccount } = await import("@/lib/moderation/accounts");
    await moderateAccount({
      userId: owner,
      action: "suspend",
      until: null,
      category: "csam",
      reason: REASON,
      staffId: staff.id,
      email: true,
    });
    sent.length = 0;
    const ban = await moderateAccount({
      userId: owner,
      action: "ban",
      until: null,
      category: "illegal",
      reason: REASON,
      staffId: staff.id,
      email: true,
    });
    expect(ban).toMatchObject({ emailed: false, withheld: true });
    const { data: held } = await admin
      .from("account_suspensions")
      .select("category")
      .eq("user_id", owner)
      .single();
    expect(held!.category).toBe("csam");
    const { data: bans } = await admin
      .from("banned_emails")
      .select("category")
      .eq("user_id", owner);
    expect(bans).toEqual([{ category: "csam" }]);
    const lift = await moderateAccount({
      userId: owner,
      action: "lift",
      until: null,
      category: "illegal",
      reason: "Reviewed again by the team, lifted.",
      staffId: staff.id,
      email: true,
    });
    expect(lift.withheld).toBe(true);
    expect(sent.filter((message) => message.to === address("csam-ban"))).toEqual([]);
  });
});

describe("the current restriction", () => {
  it("is the change that made it, never a row an older action wrote late", async () => {
    const owner = await createUser("current");
    const endpoint = await createEndpoint(owner, "current");
    const { data: report, error } = await admin
      .from("abuse_reports")
      .insert({
        source: "staff",
        kind: "phishing",
        target: "endpoint",
        url: `http://localhost:3001/w/${endpoint.slug}`,
        slug: endpoint.slug,
        endpoint_id: endpoint.id,
        user_id: owner,
        details: "Recorded for a test.",
        good_faith: true,
      })
      .select("id")
      .single();
    if (error) throw error;
    reportIds.push(report.id);
    // A report's suspension writes its log row in its own transaction.
    const acted = await admin.rpc("ops_act_on_report", {
      p_report_id: report.id,
      p_action: "suspend",
      p_staff_id: staff.id,
      p_reason: REASON,
    });
    expect(acted.data).toMatchObject({ status: "ok" });
    const { data: held } = await admin
      .from("account_suspensions")
      .select("log_id, report_id")
      .eq("user_id", owner)
      .single();
    expect(held).toEqual({ log_id: acted.data.log_id, report_id: report.id });

    const { moderateAccount, accountModeration } = await import("@/lib/moderation/accounts");
    await moderateAccount({
      userId: owner,
      action: "timeout",
      until: new Date(Date.now() + 2 * 86_400_000),
      category: "csam",
      reason: "Changed to a timeout on the account page for this test.",
      staffId: staff.id,
      email: false,
    });
    // A row an older action writes after the change, newest in the log.
    await admin.from("moderation_actions").insert({
      user_id: owner,
      action: "suspend",
      category: "phishing",
      reason: "Written late by an older action.",
      report_id: report.id,
      staff_id: staff.id,
    });
    const state = await accountModeration(owner);
    expect(state!.current).toMatchObject({ action: "change", category: "csam" });
    expect(state!).toMatchObject({ category: "csam", reportId: null });
    const page = await (await call(routes.moderation.GET, staff.token, {})).json();
    const listed = page.accounts.find((entry: { id: string }) => entry.id === owner);
    expect(listed.current).toMatchObject({ action: "change", category: "csam" });
    expect(listed).toMatchObject({ category: "csam", reportId: null });
  });

  it("lists a ban whose account is not suspended", async () => {
    const owner = await createUser("ban-only");
    await admin.rpc("ops_moderate_account", {
      p_user_id: owner,
      p_action: "ban",
      p_until: null,
      p_category: "spam",
      p_reason: REASON,
      p_staff_id: staff.id,
    });
    // As a row written by hand would leave it.
    await admin.from("users").update({ suspended_at: null }).eq("id", owner);
    const page = await (await call(routes.moderation.GET, staff.token, {})).json();
    const listed = page.accounts.find((entry: { id: string }) => entry.id === owner);
    expect(listed).toMatchObject({ status: "banned", suspendedAt: null });
    const lifted = await admin.rpc("ops_moderate_account", {
      p_user_id: owner,
      p_action: "lift",
      p_until: null,
      p_category: null,
      p_reason: "Lifting a ban written by hand.",
      p_staff_id: staff.id,
    });
    expect(lifted.data).toMatchObject({ status: "ok", logged: "unban" });
  });
});

describe("a ban that deletes the account", () => {
  it("holds off lifts while the deletion runs, and frees them when it fails", async () => {
    const owner = await createUser("ban-del-hold");
    const ban = await admin.rpc("ops_moderate_account", {
      p_user_id: owner,
      p_action: "ban",
      p_until: null,
      p_category: "spam",
      p_reason: REASON,
      p_staff_id: staff.id,
      p_delete: true,
    });
    expect(ban.data).toMatchObject({ status: "ok", logged: "ban" });
    const lift = () =>
      admin.rpc("ops_moderate_account", {
        p_user_id: owner,
        p_action: "lift",
        p_until: null,
        p_category: null,
        p_reason: "Lifting while the deletion runs.",
        p_staff_id: otherStaff.id,
      });
    expect((await lift()).data).toMatchObject({ status: "deleting" });
    const { accountModeration } = await import("@/lib/moderation/accounts");
    expect((await accountModeration(owner))!.deleting).toBe(true);
    await admin.rpc("ops_end_account_deleting", { p_user_id: owner });
    expect((await lift()).data).toMatchObject({ status: "ok", logged: "unban" });
  });

  it("keeps the ban and frees lifts when the address changed since staff confirmed it", async () => {
    const email = address("ban-del-moved");
    const owner = await createUser("ban-del-moved", email);
    await admin
      .from("users")
      .update({ email: address("ban-del-moved2") })
      .eq("id", owner);
    const { moderateAccount, accountModeration } = await import("@/lib/moderation/accounts");
    const result = await moderateAccount({
      userId: owner,
      action: "ban",
      until: null,
      category: "spam",
      reason: REASON,
      staffId: staff.id,
      email: false,
      deleteAccount: true,
      confirmEmail: email,
    });
    expect(result.deleted).toBe(false);
    expect(result.warnings.join(" ")).toContain("changed since you confirmed");
    expect(await userRow(owner)).not.toBeNull();
    expect(await accountModeration(owner)).toMatchObject({ status: "banned", deleting: false });
  });
});

describe("an endpoint being deleted", () => {
  it("stays off until the delete stops, and a new try keeps the evidence under the same report", async () => {
    const owner = await createUser("ep-del-hold");
    const endpoint = await createEndpoint(owner, "ep-del-hold");
    await capture(endpoint.slug);
    const begun = await admin.rpc("ops_begin_endpoint_delete", {
      p_endpoint_id: endpoint.id,
      p_reason: "staff",
    });
    expect(begun.data).toMatchObject({ status: "ok", turned_off: true });
    const turnOn = () =>
      call(
        routes.endpoint.POST,
        staff.token,
        { slug: endpoint.slug },
        { json: { action: "turn_on", reason: "Checked again, a test page.", confirm: true } }
      );
    const refused = await turnOn();
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toContain("being deleted");
    expect((await capture(endpoint.slug)).status).toBe("disabled");

    // The try stopped after keeping evidence under a report of its own.
    const { data: report, error } = await admin
      .from("abuse_reports")
      .insert({
        source: "staff",
        kind: "phishing",
        target: "endpoint",
        url: `http://localhost:3001/w/${endpoint.slug}`,
        slug: endpoint.slug,
        endpoint_id: endpoint.id,
        user_id: owner,
        details: "Recorded for a test.",
        good_faith: true,
      })
      .select("id")
      .single();
    if (error) throw error;
    reportIds.push(report.id);
    await admin
      .from("endpoint_deletions")
      .update({ evidence_report_id: report.id })
      .eq("endpoint_id", endpoint.id);
    await admin.rpc("ops_keep_endpoint_evidence", {
      p_report_id: report.id,
      p_staff_id: staff.id,
    });
    await failDelete(endpoint.id);
    expect((await turnOn()).status).toBe(200);

    const del = await call(
      routes.endpoint.POST,
      staff.token,
      { slug: endpoint.slug },
      {
        json: {
          action: "delete",
          reason: REASON,
          category: "phishing",
          keepEvidence: true,
          confirm: true,
        },
      }
    );
    const body = await del.json();
    expect(del.status).toBe(200);
    expect(body.reportId).toBe(report.id);
    const { count } = await admin
      .from("abuse_evidence")
      .select("id", { count: "exact", head: true })
      .eq("report_id", report.id);
    expect(count).toBe(1);
    const { data: reports } = await admin
      .from("abuse_reports")
      .select("id")
      .eq("slug", endpoint.slug);
    expect(reports).toEqual([{ id: report.id }]);
  });

  it("lets one delete run at a time", async () => {
    const endpoint = await createEndpoint(null, "ep-del-busy");
    const begin = () =>
      admin.rpc("ops_begin_endpoint_delete", { p_endpoint_id: endpoint.id, p_reason: "staff" });
    expect((await begin()).data).toMatchObject({ status: "ok" });
    expect((await begin()).data).toEqual({ status: "busy" });
    const del = await call(
      routes.endpoint.POST,
      staff.token,
      { slug: endpoint.slug },
      { json: { action: "delete", reason: REASON, category: "phishing", confirm: true } }
    );
    expect(del.status).toBe(409);
    expect((await del.json()).error).toContain("being deleted");
    await failDelete(endpoint.id);
    expect((await begin()).data).toMatchObject({ status: "ok" });
    await failDelete(endpoint.id);
  });

  it("resolves the evidence an earlier try kept when a retry keeps none", async () => {
    const owner = await createUser("ep-del-retry");
    const endpoint = await createEndpoint(owner, "ep-del-retry");
    await capture(endpoint.slug);
    await admin.rpc("ops_begin_endpoint_delete", {
      p_endpoint_id: endpoint.id,
      p_reason: "staff",
    });
    const { data: report, error } = await admin
      .from("abuse_reports")
      .insert({
        source: "staff",
        kind: "phishing",
        target: "endpoint",
        url: `http://localhost:3001/w/${endpoint.slug}`,
        slug: endpoint.slug,
        endpoint_id: endpoint.id,
        user_id: owner,
        details: "Recorded for a test.",
        good_faith: true,
      })
      .select("id")
      .single();
    if (error) throw error;
    reportIds.push(report.id);
    await admin
      .from("endpoint_deletions")
      .update({ evidence_report_id: report.id })
      .eq("endpoint_id", endpoint.id);
    await admin.rpc("ops_keep_endpoint_evidence", {
      p_report_id: report.id,
      p_staff_id: staff.id,
    });
    await failDelete(endpoint.id);

    const del = await call(
      routes.endpoint.POST,
      staff.token,
      { slug: endpoint.slug },
      { json: { action: "delete", reason: REASON, category: "phishing", confirm: true } }
    );
    const body = await del.json();
    expect(del.status).toBe(200);
    expect(body.reportId).toBe(report.id);
    expect(body.message).toContain("Kept the latest 1 request as evidence");
    const { data: after } = await admin
      .from("abuse_reports")
      .select("status")
      .eq("id", report.id)
      .single();
    expect(after!.status).toBe("resolved");
  });

  it("never names an earlier takedown as the current one", async () => {
    const endpoint = await createEndpoint(null, "ep-current");
    const act = (json: Record<string, unknown>) =>
      call(routes.endpoint.POST, staff.token, { slug: endpoint.slug }, { json });
    await act({ action: "turn_off", reason: REASON, category: "phishing", confirm: true });
    await act({ action: "turn_on", reason: "Checked again, a test page.", confirm: true });
    // Off again with no log row of its own (yet).
    await admin.rpc("ops_set_endpoint_disabled", {
      p_endpoint_id: endpoint.id,
      p_disabled: true,
      p_reason: "staff",
    });
    const read = await (
      await call(routes.endpoint.GET, staff.token, { slug: endpoint.slug })
    ).json();
    expect(read.endpoint).toMatchObject({ disabledReason: "staff", current: null });
  });
});

describe("a delete's tries", () => {
  it("lets only the try under way finish or fail it", async () => {
    const owner = await createUser("ep-del-attempt");
    const endpoint = await createEndpoint(owner, "ep-del-attempt");
    const first = await admin.rpc("ops_begin_endpoint_delete", {
      p_endpoint_id: endpoint.id,
      p_reason: "staff",
      p_category: "spam",
      p_note: REASON,
      p_staff_id: staff.id,
    });
    expect(first.data).toMatchObject({ status: "ok" });
    const firstAttempt = (first.data as { attempt: string }).attempt;
    // The first try stalls past 30 minutes, and a second begins.
    const { error: staleError } = await admin
      .from("endpoint_deletions")
      .update({ started_at: new Date(Date.now() - 31 * 60_000).toISOString() })
      .eq("endpoint_id", endpoint.id);
    if (staleError) throw staleError;
    const second = await admin.rpc("ops_begin_endpoint_delete", {
      p_endpoint_id: endpoint.id,
      p_reason: "staff",
      p_category: "csam",
      p_note: REASON,
      p_staff_id: otherStaff.id,
    });
    expect(second.data).toMatchObject({ status: "ok" });
    const secondAttempt = (second.data as { attempt: string }).attempt;
    expect(secondAttempt).not.toBe(firstAttempt);

    // The first try's process comes back: its fail and its finish change nothing.
    expect((await failDelete(endpoint.id, firstAttempt)).error).toBeNull();
    const late = await finishDelete(endpoint.id, firstAttempt);
    expect(late.data).toEqual({ status: "stopped", log_id: null });
    const { data: deletion } = await admin
      .from("endpoint_deletions")
      .select("failed_at, attempt, category, staff_id")
      .eq("endpoint_id", endpoint.id)
      .single();
    expect(deletion).toEqual({
      failed_at: null,
      attempt: secondAttempt,
      category: "csam",
      staff_id: otherStaff.id,
    });
    const { count: logged } = await admin
      .from("moderation_actions")
      .select("id", { count: "exact", head: true })
      .eq("slug", endpoint.slug);
    expect(logged).toBe(0);
    const { data: still } = await admin
      .from("endpoints")
      .select("id")
      .eq("id", endpoint.id)
      .maybeSingle();
    expect(still).toEqual({ id: endpoint.id });
    expect((await admin.rpc("ops_child_abuse_hold", { p_user_id: owner })).data).toBe(true);

    // The second finishes its own, logged as its own.
    const finished = await finishDelete(endpoint.id, secondAttempt);
    expect(finished.data).toMatchObject({ status: "deleted" });
    const { data: row } = await admin
      .from("moderation_actions")
      .select("action, category, staff_id")
      .eq("id", (finished.data as { log_id: number }).log_id)
      .single();
    expect(row).toEqual({ action: "delete_endpoint", category: "csam", staff_id: otherStaff.id });
  });

  it("never deletes what an endpoint captured after its stalled try was turned back on", async () => {
    const owner = await createUser("ep-del-requests");
    const endpoint = await createEndpoint(owner, "ep-del-requests");
    const { beginEndpointDelete, finishEndpointDelete } = await import("@/lib/abuse/actions");
    const stalled = await beginEndpointDelete(endpoint.id, "staff", {
      category: "spam",
      reason: REASON,
      staffId: staff.id,
    });
    expect(stalled).not.toBeNull();
    const { error: staleError } = await admin
      .from("endpoint_deletions")
      .update({ started_at: new Date(Date.now() - 31 * 60_000).toISOString() })
      .eq("endpoint_id", endpoint.id);
    if (staleError) throw staleError;
    const on = await admin.rpc("ops_moderate_endpoint", {
      p_endpoint_id: endpoint.id,
      p_off: false,
      p_category: null,
      p_reason: "Checked again, a test page.",
      p_staff_id: otherStaff.id,
    });
    expect(on.data).not.toBeNull();
    expect((await capture(endpoint.slug)).status).toBe("ok");

    // The stalled process comes back: it deletes nothing, requests included.
    const late = await finishEndpointDelete(endpoint.id, stalled!);
    expect(late).toEqual({ deleted: false, stopped: true, logId: null });
    const { count } = await admin
      .from("requests")
      .select("id", { count: "exact", head: true })
      .eq("endpoint_id", endpoint.id);
    expect(count).toBe(1);

    // Nor, once another try has begun, before that try keeps its evidence.
    const next = await beginEndpointDelete(endpoint.id, "staff", {
      category: "phishing",
      reason: REASON,
      staffId: otherStaff.id,
    });
    const stale = await admin.rpc("ops_delete_endpoint_requests", {
      p_endpoint_id: endpoint.id,
      p_attempt: stalled!.attempt,
    });
    expect(stale.data).toBe(-1);
    const own = await admin.rpc("ops_delete_endpoint_requests", {
      p_endpoint_id: endpoint.id,
      p_attempt: next!.attempt,
    });
    expect(own.data).toBe(1);
    await failDelete(endpoint.id, next!.attempt);
  });

  it("reads a stalled try as gone, not stopped, when another process deleted the endpoint", async () => {
    const owner = await createUser("ep-del-gone");
    const endpoint = await createEndpoint(owner, "ep-del-gone");
    const { beginEndpointDelete, finishEndpointDelete } = await import("@/lib/abuse/actions");
    const stalled = await beginEndpointDelete(endpoint.id, "staff", {
      category: "spam",
      reason: REASON,
      staffId: staff.id,
    });
    expect(stalled).not.toBeNull();
    // Another process deletes the endpoint (its deletion row goes with it)
    // before the stalled try's first batch of requests.
    const { error: deleteError } = await admin.from("endpoints").delete().eq("id", endpoint.id);
    if (deleteError) throw deleteError;

    const late = await finishEndpointDelete(endpoint.id, stalled!);
    expect(late).toEqual({ deleted: false, stopped: false, logId: null });
  });

  it("leaves the evidence's report open when the delete stopped and the endpoint is still there", async () => {
    const owner = await createUser("ep-del-stopped");
    const endpoint = await createEndpoint(owner, "ep-del-stopped");
    await capture(endpoint.slug);
    // The delete stalls past 30 minutes after keeping its evidence, and
    // staff turn the endpoint back on before its process comes back.
    beforeFinish = async () => {
      const { error: staleError } = await admin
        .from("endpoint_deletions")
        .update({ started_at: new Date(Date.now() - 31 * 60_000).toISOString() })
        .eq("endpoint_id", endpoint.id);
      if (staleError) throw staleError;
      const on = await admin.rpc("ops_moderate_endpoint", {
        p_endpoint_id: endpoint.id,
        p_off: false,
        p_category: null,
        p_reason: "Checked again, a test page.",
        p_staff_id: otherStaff.id,
      });
      if (on.error || on.data === null) throw new Error("not turned back on");
    };
    const del = await call(
      routes.endpoint.POST,
      staff.token,
      { slug: endpoint.slug },
      {
        json: {
          action: "delete",
          reason: REASON,
          category: "phishing",
          keepEvidence: true,
          confirm: true,
        },
      }
    );
    expect(beforeFinish).toBeNull();
    expect(del.status).toBe(409);
    expect((await del.json()).error).toContain("still open");
    const { data: still } = await admin
      .from("endpoints")
      .select("id, disabled_at")
      .eq("id", endpoint.id)
      .single();
    expect(still).toEqual({ id: endpoint.id, disabled_at: null });
    const { data: reports } = await admin
      .from("abuse_reports")
      .select("id, status, outcome")
      .eq("slug", endpoint.slug);
    expect(reports).toHaveLength(1);
    reportIds.push(reports![0].id);
    expect(reports![0]).toMatchObject({ status: "open", outcome: null });
    const { count } = await admin
      .from("abuse_evidence")
      .select("id", { count: "exact", head: true })
      .eq("report_id", reports![0].id);
    expect(count).toBe(1);
    // Nor can it be resolved as removed while the endpoint is on.
    const removed = await admin.rpc("ops_resolve_endpoint_report", {
      p_report_id: reports![0].id,
      p_staff_id: staff.id,
      p_outcome: "removed",
      p_note: "Deleted, it said.",
    });
    expect(removed.data).toBe("endpoint_on");
  });
});

describe("a timeout's end notice", () => {
  it("does not start once the account is suspended again", async () => {
    const owner = await createUser("timeout-again");
    const { moderateAccount } = await import("@/lib/moderation/accounts");
    await moderateAccount({
      userId: owner,
      action: "timeout",
      until: new Date(Date.now() + 86_400_000),
      category: "spam",
      reason: REASON,
      staffId: staff.id,
      email: false,
    });
    await endTimeout(owner);
    // Claimed by hand, so no other suite's notices are held.
    const claim = new Date(Date.now() + 300_000).toISOString();
    const { data: row } = await admin
      .from("moderation_actions")
      .update({ notice_claimed_until: claim })
      .eq("user_id", owner)
      .eq("action", "timeout_ended")
      .is("owner_emailed", null)
      .select("id, notice_claimed_until")
      .single();
    expect(row).not.toBeNull();
    await moderateAccount({
      userId: owner,
      action: "suspend",
      until: null,
      category: "spam",
      reason: REASON,
      staffId: staff.id,
      email: false,
    });
    const start = (claimed = row!.notice_claimed_until) =>
      admin.rpc("ops_start_timeout_notice", { p_id: row!.id, p_claimed_until: claimed });
    expect((await start()).data).toBe("suspended");
    await moderateAccount({
      userId: owner,
      action: "lift",
      until: null,
      category: "spam",
      reason: "Lifted again for this test.",
      staffId: staff.id,
      email: false,
    });
    expect((await start(new Date().toISOString())).data).toBe("lost");
    expect((await start()).data).toBe("ok");
    await admin.from("moderation_actions").update({ owner_emailed: false }).eq("id", row!.id);
  });
  it("waits for a delete for child sexual abuse being begun, and is then withheld", async () => {
    const owner = await createUser("timeout-delete-begun");
    const endpoint = await createEndpoint(owner, "timeout-delete-begun");
    // A notice of a timeout that ended with no hold, held by a claim of this
    // test's (one in the future, so no notifier running alongside takes it).
    const claimedUntil = new Date(Date.now() + 10 * 60_000).toISOString();
    const { data: notice, error } = await admin
      .from("moderation_actions")
      .insert({
        user_id: owner,
        action: "timeout_ended",
        category: "spam",
        until: new Date().toISOString(),
        owner_emailed: null,
        notice_claimed_until: claimedUntil,
      })
      .select("id")
      .single();
    if (error) throw error;
    // A staff delete for child sexual abuse begins and has not committed.
    const begun = psqlSession(`begin;
select public.ops_begin_endpoint_delete('${endpoint.id}', 'staff', 'csam', 'Held for a test.', '${staff.id}') ->> 'status';
select 'started';
select pg_sleep(1.5);
commit;`);
    await begun.marked;
    const asked = Date.now();
    const started = await admin.rpc("ops_start_timeout_notice", {
      p_id: notice.id,
      p_claimed_until: claimedUntil,
    });
    const finished = await begun.done;
    expect(finished.code, finished.errors).toBe(0);
    expect(finished.output).toContain("ok");
    // It waited for the delete to commit, then read the hold it brings.
    expect(Date.now() - asked).toBeGreaterThan(500);
    expect(started.data).toBe("held");
  });
});

describe("statements about endpoints of an account restricted for child sexual abuse", () => {
  it("are never sent, whatever category staff pick", async () => {
    const owner = await createUser("csam-endpoint");
    const endpoint = await createEndpoint(owner, "csam-endpoint");
    const { moderateAccount } = await import("@/lib/moderation/accounts");
    await moderateAccount({
      userId: owner,
      action: "suspend",
      until: null,
      category: "csam",
      reason: REASON,
      staffId: staff.id,
      email: false,
    });
    sent.length = 0;
    const off = await call(
      routes.endpoint.POST,
      staff.token,
      { slug: endpoint.slug },
      {
        json: {
          action: "turn_off",
          reason: REASON,
          category: "illegal",
          email: true,
          confirm: true,
        },
      }
    );
    expect(off.status).toBe(200);
    expect((await off.json()).message).toContain("never told");
    expect(sent.filter((message) => message.to === address("csam-endpoint"))).toEqual([]);
  });

  it("are held while such a report is open, and not once it was resolved without action", async () => {
    const owner = await createUser("csam-report-open");
    const endpoint = await createEndpoint(owner, "csam-report-open");
    const { data: report, error } = await admin
      .from("abuse_reports")
      .insert({
        source: "staff",
        kind: "csam",
        target: "endpoint",
        url: `http://localhost:3001/w/${endpoint.slug}`,
        slug: endpoint.slug,
        endpoint_id: endpoint.id,
        user_id: owner,
        details: "Recorded for a test.",
        good_faith: true,
      })
      .select("id")
      .single();
    if (error) throw error;
    reportIds.push(report.id);
    const { moderateAccount } = await import("@/lib/moderation/accounts");
    const suspend = () =>
      moderateAccount({
        userId: owner,
        action: "suspend",
        until: null,
        category: "spam",
        reason: REASON,
        staffId: staff.id,
        email: true,
      });
    const lift = () =>
      moderateAccount({
        userId: owner,
        action: "lift",
        until: null,
        category: "spam",
        reason: "Lifted for this test.",
        staffId: staff.id,
        email: false,
      });
    sent.length = 0;
    expect(await suspend()).toMatchObject({ emailed: false, withheld: true });
    await lift();
    // An endpoint's statement is held the same way.
    const other = await createEndpoint(owner, "csam-report-other");
    const off = await call(
      routes.endpoint.POST,
      staff.token,
      { slug: other.slug },
      { json: { action: "turn_off", reason: REASON, category: "spam", email: true, confirm: true } }
    );
    expect((await off.json()).message).toContain("never told");
    const resolved = await admin.rpc("ops_resolve_endpoint_report", {
      p_report_id: report.id,
      p_staff_id: staff.id,
      p_outcome: "kept",
      p_note: "Nothing of the kind was found.",
    });
    expect(resolved.data).toBe("ok");
    expect(await suspend()).toMatchObject({ withheld: false });
    expect(sent.filter((message) => message.to === address("csam-report-open"))).toHaveLength(1);
    await lift();
  });

  it("are held for every endpoint of an account while one is off for it", async () => {
    const owner = await createUser("csam-sibling");
    const taken = await createEndpoint(owner, "csam-sibling-a");
    const other = await createEndpoint(owner, "csam-sibling-b");
    const act = (slug: string, json: Record<string, unknown>) =>
      call(routes.endpoint.POST, staff.token, { slug }, { json: { confirm: true, ...json } });
    await act(taken.slug, { action: "turn_off", reason: REASON, category: "csam" });
    sent.length = 0;
    const off = await act(other.slug, {
      action: "turn_off",
      reason: REASON,
      category: "spam",
      email: true,
    });
    expect((await off.json()).message).toContain("never told");
    expect(sent.filter((message) => message.to === address("csam-sibling"))).toEqual([]);
    // Once the takedown is undone, statements go again.
    await act(taken.slug, { action: "turn_on", reason: "Checked again, nothing found." });
    await act(other.slug, { action: "turn_on", reason: "Checked again, nothing found." });
    const again = await act(other.slug, {
      action: "turn_off",
      reason: REASON,
      category: "spam",
      email: true,
    });
    expect((await again.json()).message).toContain("statement of reasons");
  });

  it("go again once a report of it was acted on, undone and resolved as kept", async () => {
    const owner = await createUser("csam-undone");
    const endpoint = await createEndpoint(owner, "csam-undone");
    const report = { id: await csamReport(owner, endpoint) };
    const acted = await admin.rpc("ops_act_on_report", {
      p_report_id: report.id,
      p_action: "turn_off",
    });
    expect(acted.data).toMatchObject({ status: "ok" });
    const { data: actedRow } = await admin
      .from("abuse_reports")
      .select("acted_at")
      .eq("id", report.id)
      .single();
    expect(actedRow!.acted_at).not.toBeNull();
    const hold = async () =>
      (await admin.rpc("ops_child_abuse_hold", { p_user_id: owner })).data as boolean;
    expect(await hold()).toBe(true);
    const keep = () =>
      admin.rpc("ops_resolve_endpoint_report", {
        p_report_id: report.id,
        p_staff_id: staff.id,
        p_outcome: "kept",
        p_note: "Nothing of the kind was found.",
      });
    // While the report's takedown stands, it cannot be resolved as kept.
    const refused = await keep();
    expect(refused.error).toBeNull();
    expect(refused.data).toBe("action_stands");
    const { data: stillOpen } = await admin
      .from("abuse_reports")
      .select("status")
      .eq("id", report.id)
      .single();
    expect(stillOpen!.status).toBe("open");

    const turnOns = async () => {
      const { count, error: countError } = await admin
        .from("moderation_actions")
        .select("id", { count: "exact", head: true })
        .eq("report_id", report.id)
        .eq("action", "turn_on");
      if (countError) throw countError;
      return count;
    };
    const deleteMark = async () => {
      const { data: marked, error: markError } = await admin
        .from("abuse_reports")
        .select("endpoint_deleted_at")
        .eq("id", report.id)
        .single();
      if (markError) throw markError;
      return marked.endpoint_deleted_at as string | null;
    };
    // A delete that failed partway left its mark on the report.
    const { error: markError } = await admin
      .from("abuse_reports")
      .update({ endpoint_deleted_at: new Date().toISOString() })
      .eq("id", report.id);
    if (markError) throw markError;
    // The turn-on, the mark's clearing and the log row are one transaction
    // (migration 00121): a log row that cannot be written (a staff id that
    // names nobody) leaves the endpoint off and the mark where it was.
    const failed = await admin.rpc("ops_turn_on_for_report", {
      p_report_id: report.id,
      p_staff_id: crypto.randomUUID(),
    });
    expect(failed.error).not.toBeNull();
    const { data: stillOff } = await admin
      .from("endpoints")
      .select("disabled_reason")
      .eq("id", endpoint.id)
      .single();
    expect(stillOff!.disabled_reason).toBe("abuse");
    expect(await turnOns()).toBe(0);
    expect(await deleteMark()).not.toBeNull();

    const on = await admin.rpc("ops_turn_on_for_report", {
      p_report_id: report.id,
      p_staff_id: staff.id,
    });
    expect(on.error).toBeNull();
    expect(on.data).toMatchObject({ status: "ok", held_by_suspension: false });
    expect(await turnOns()).toBe(1);
    expect(await deleteMark()).toBeNull();
    // A turn-on whose transaction began before the takedown's, and took the
    // endpoint's lock after it, is logged with the earlier created_at (its
    // transaction's start). It still undid the takedown, which its later id
    // says: the hold goes by the order the endpoint changed in.
    const { data: takedown, error: takedownError } = await admin
      .from("moderation_actions")
      .select("id, created_at")
      .eq("report_id", report.id)
      .eq("action", "turn_off")
      .single();
    if (takedownError) throw takedownError;
    const { data: undo, error: undoError } = await admin
      .from("moderation_actions")
      .update({ created_at: new Date(Date.parse(takedown.created_at) - 1000).toISOString() })
      .eq("report_id", report.id)
      .eq("action", "turn_on")
      .select("id")
      .single();
    if (undoError) throw undoError;
    expect(undo.id).toBeGreaterThan(takedown.id);
    const resolved = await keep();
    expect(resolved.data).toBe("ok");
    expect(await hold()).toBe(false);
    // Deleted later, the endpoint's takedown is still read as undone.
    const { error: deleteError } = await admin.from("endpoints").delete().eq("id", endpoint.id);
    if (deleteError) throw deleteError;
    expect(await hold()).toBe(false);
  });

  it("stay held once an endpoint off for it is deleted under another category", async () => {
    const owner = await createUser("csam-grew");
    const taken = await createEndpoint(owner, "csam-grew");
    const act = (json: Record<string, unknown>) =>
      call(
        routes.endpoint.POST,
        staff.token,
        { slug: taken.slug },
        { json: { confirm: true, ...json } }
      );
    await act({ action: "turn_off", reason: REASON, category: "csam" });
    await act({ action: "delete", reason: REASON, category: "other" });
    expect((await admin.rpc("ops_child_abuse_hold", { p_user_id: owner })).data).toBe(true);
  });

  it("are never sent about an endpoint staff took down for it, from a later report either", async () => {
    const owner = await createUser("csam-takedown");
    const endpoint = await createEndpoint(owner, "csam-takedown");
    const off = await call(
      routes.endpoint.POST,
      staff.token,
      { slug: endpoint.slug },
      { json: { action: "turn_off", reason: REASON, category: "csam", confirm: true } }
    );
    expect(off.status).toBe(200);
    const { data: report, error } = await admin
      .from("abuse_reports")
      .insert({
        source: "staff",
        kind: "phishing",
        target: "endpoint",
        url: `http://localhost:3001/w/${endpoint.slug}`,
        slug: endpoint.slug,
        endpoint_id: endpoint.id,
        user_id: owner,
        details: "Recorded for a test.",
        good_faith: true,
      })
      .select("id")
      .single();
    if (error) throw error;
    reportIds.push(report.id);
    sent.length = 0;
    const reportRoute = await import("@/app/api/ops/reports/[id]/route");
    const del = await call(
      reportRoute.POST,
      staff.token,
      { id: report.id },
      { json: { action: "delete_endpoint", facts: REASON, confirm: true } }
    );
    expect(del.status).toBe(200);
    expect((await del.json()).message).toContain("never told");
    expect(sent.filter((message) => message.to === address("csam-takedown"))).toEqual([]);
  });

  it("go again once staff's takedown for it was undone and replaced, whatever began first", async () => {
    const owner = await createUser("csam-replaced");
    const endpoint = await createEndpoint(owner, "csam-replaced");
    const moderate = async (off: boolean, category: string | null) => {
      const { data, error } = await admin.rpc("ops_moderate_endpoint", {
        p_endpoint_id: endpoint.id,
        p_off: off,
        p_category: category,
        p_reason: REASON,
        p_staff_id: staff.id,
      });
      if (error) throw error;
      expect(data).not.toBeNull();
      return data as number;
    };
    const hold = async () =>
      (await admin.rpc("ops_child_abuse_hold", { p_user_id: owner })).data as boolean;
    const takedown = await moderate(true, "csam");
    expect(await hold()).toBe(true);
    await moderate(false, null);
    expect(await hold()).toBe(false);
    const replaced = await moderate(true, "spam");
    expect(replaced).toBeGreaterThan(takedown);
    // The second takedown's transaction began before the first one's and
    // waited for the endpoint's lock: its created_at, and the endpoint's
    // disabled_at it set, are both earlier than the first takedown's row.
    const { data: first, error: firstError } = await admin
      .from("moderation_actions")
      .select("created_at")
      .eq("id", takedown)
      .single();
    if (firstError) throw firstError;
    const began = new Date(Date.parse(first.created_at) - 1000).toISOString();
    const { error: logError } = await admin
      .from("moderation_actions")
      .update({ created_at: began })
      .eq("id", replaced);
    if (logError) throw logError;
    const { error: endpointError } = await admin
      .from("endpoints")
      .update({ disabled_at: began })
      .eq("id", endpoint.id);
    if (endpointError) throw endpointError;
    // The takedown in force is the one the endpoint changed to last.
    expect(await hold()).toBe(false);
    const { data: current, error: currentError } = await admin.rpc("ops_moderation_current", {
      p_user_ids: [],
      p_endpoint_ids: [endpoint.id],
    });
    if (currentError) throw currentError;
    expect(current).toEqual([
      expect.objectContaining({ endpoint_id: endpoint.id, log_id: replaced }),
    ]);
  });

  it("are held under staff's takedown for it that took over from a suspension, whatever began first", async () => {
    const owner = await createUser("csam-takeover");
    const endpoint = await createEndpoint(owner, "csam-takeover");
    const hold = async () =>
      (await admin.rpc("ops_child_abuse_hold", { p_user_id: owner })).data as boolean;
    // Suspended for something else: the endpoint goes off with the account.
    const suspended = await admin.rpc("ops_set_account_suspended", {
      p_user_id: owner,
      p_suspended: true,
    });
    expect(suspended.data).toMatchObject({ status: "ok", endpoints: 1 });
    expect(await hold()).toBe(false);
    // Staff's takedown for it takes the endpoint over, keeping the
    // suspension's disabled_at.
    const { data: takedown, error } = await admin.rpc("ops_moderate_endpoint", {
      p_endpoint_id: endpoint.id,
      p_off: true,
      p_category: "csam",
      p_reason: REASON,
      p_staff_id: staff.id,
    });
    if (error) throw error;
    expect(takedown).not.toBeNull();
    // Its transaction began before the suspension's and waited for the
    // endpoint's lock: its row's created_at is earlier than disabled_at.
    const { data: off, error: offError } = await admin
      .from("endpoints")
      .select("disabled_at, disabled_reason, disabled_log_id")
      .eq("id", endpoint.id)
      .single();
    if (offError) throw offError;
    expect(off).toMatchObject({ disabled_reason: "staff", disabled_log_id: takedown });
    const { error: logError } = await admin
      .from("moderation_actions")
      .update({ created_at: new Date(Date.parse(off.disabled_at) - 1000).toISOString() })
      .eq("id", takedown);
    if (logError) throw logError;
    expect(await hold()).toBe(true);
    const { data: current, error: currentError } = await admin.rpc("ops_moderation_current", {
      p_user_ids: [],
      p_endpoint_ids: [endpoint.id],
    });
    if (currentError) throw currentError;
    expect(current).toEqual([
      expect.objectContaining({ endpoint_id: endpoint.id, log_id: takedown }),
    ]);
    // Lifted, the suspension leaves the takedown, still held, in force.
    const lifted = await admin.rpc("ops_set_account_suspended", {
      p_user_id: owner,
      p_suspended: false,
    });
    expect(lifted.data).toMatchObject({ status: "ok" });
    expect(await hold()).toBe(true);
  });

  it("are held from the moment a staff delete for it begins, and logged under the lock when it fails", async () => {
    const owner = await createUser("csam-deleting");
    const endpoint = await createEndpoint(owner, "csam-deleting");
    const hold = async () =>
      (await admin.rpc("ops_child_abuse_hold", { p_user_id: owner })).data as boolean;
    const state = async () => {
      const { data, error } = await admin
        .from("endpoints")
        .select("disabled_reason, disabled_log_id")
        .eq("id", endpoint.id)
        .single();
      if (error) throw error;
      return data;
    };
    const begin = (category: string) =>
      admin.rpc("ops_begin_endpoint_delete", {
        p_endpoint_id: endpoint.id,
        p_reason: "staff",
        p_category: category,
        p_note: REASON,
        p_staff_id: staff.id,
      });
    const begun = await begin("csam");
    expect(begun.error).toBeNull();
    expect(begun.data).toMatchObject({ status: "ok", turned_off: true });
    // Under way, with no log row yet.
    expect(await state()).toEqual({ disabled_reason: "staff", disabled_log_id: null });
    expect(await hold()).toBe(true);

    // It fails: the takedown it leaves is logged by the database, under the
    // endpoint's lock, with the delete's category, reason and staff member.
    const failed = await failDelete(endpoint.id);
    expect(failed.error).toBeNull();
    const { data: rows, error: rowsError } = await admin
      .from("moderation_actions")
      .select("id, category, reason, staff_id, report_id")
      .eq("endpoint_id", endpoint.id)
      .eq("action", "turn_off");
    if (rowsError) throw rowsError;
    expect(rows).toEqual([
      expect.objectContaining({
        category: "csam",
        reason: REASON,
        staff_id: staff.id,
        report_id: null,
      }),
    ]);
    expect(await state()).toEqual({ disabled_reason: "staff", disabled_log_id: rows![0].id });
    expect(await hold()).toBe(true);
    // Marking it failed again logs nothing more.
    await failDelete(endpoint.id);
    const { count } = await admin
      .from("moderation_actions")
      .select("id", { count: "exact", head: true })
      .eq("endpoint_id", endpoint.id)
      .eq("action", "turn_off");
    expect(count).toBe(1);

    // Turned back on from its page, it holds nothing.
    const moderate = (off: boolean, category: string | null) =>
      admin.rpc("ops_moderate_endpoint", {
        p_endpoint_id: endpoint.id,
        p_off: off,
        p_category: category,
        p_reason: REASON,
        p_staff_id: staff.id,
      });
    expect((await moderate(false, null)).data).not.toBeNull();
    expect(await state()).toEqual({ disabled_reason: null, disabled_log_id: null });
    expect(await hold()).toBe(false);

    // A delete for something else holds nothing; one a stopped process left
    // behind is marked failed when the endpoint is turned back on.
    expect((await begin("spam")).data).toMatchObject({ status: "ok", turned_off: true });
    expect(await hold()).toBe(false);
    const { error: staleError } = await admin
      .from("endpoint_deletions")
      .update({ started_at: new Date(Date.now() - 31 * 60_000).toISOString() })
      .eq("endpoint_id", endpoint.id);
    if (staleError) throw staleError;
    expect((await moderate(false, null)).data).not.toBeNull();
    const { data: deletion } = await admin
      .from("endpoint_deletions")
      .select("failed_at")
      .eq("endpoint_id", endpoint.id)
      .single();
    expect(deletion!.failed_at).not.toBeNull();
    expect(await hold()).toBe(false);
  });

  it("stay held after a failed delete for it, whatever the endpoint was off for, until it is back on", async () => {
    const owner = await createUser("csam-delete-kept");
    const hold = async () =>
      (await admin.rpc("ops_child_abuse_hold", { p_user_id: owner })).data as boolean;
    const begin = (endpointId: string, category: string) =>
      admin.rpc("ops_begin_endpoint_delete", {
        p_endpoint_id: endpointId,
        p_reason: "staff",
        p_category: category,
        p_note: REASON,
        p_staff_id: staff.id,
      });
    const fail = (endpointId: string) => failDelete(endpointId);
    const staffMove = (endpointId: string, off: boolean, category: string | null) =>
      admin.rpc("ops_moderate_endpoint", {
        p_endpoint_id: endpointId,
        p_off: off,
        p_category: category,
        p_reason: REASON,
        p_staff_id: staff.id,
      });
    const inForce = async (endpointId: string) => {
      const { data, error } = await admin
        .from("endpoints")
        .select("disabled_reason, disabled_log_id")
        .eq("id", endpointId)
        .single();
      if (error) throw error;
      if (data.disabled_log_id === null) return { reason: data.disabled_reason, category: null };
      const { data: row } = await admin
        .from("moderation_actions")
        .select("category, report_id")
        .eq("id", data.disabled_log_id)
        .single();
      return { reason: data.disabled_reason, category: row!.category, reportId: row!.report_id };
    };

    // Off for spam, then a delete for it that fails: the newer decision is
    // logged and in force.
    const spam = await createEndpoint(owner, "csam-delete-kept-a");
    expect((await staffMove(spam.id, true, "spam")).data).not.toBeNull();
    expect((await begin(spam.id, "csam")).data).toMatchObject({ status: "ok", turned_off: false });
    expect(await hold()).toBe(true);
    expect((await fail(spam.id)).error).toBeNull();
    expect(await inForce(spam.id)).toMatchObject({ reason: "staff", category: "csam" });
    expect(await hold()).toBe(true);
    expect((await staffMove(spam.id, false, null)).data).not.toBeNull();
    expect(await hold()).toBe(false);

    // A delete for it a stopped process left behind, retried for something
    // else: the decision still stands, and the retry's failure logs it.
    const retried = await createEndpoint(owner, "csam-delete-kept-b");
    expect((await begin(retried.id, "csam")).data).toMatchObject({ turned_off: true });
    const { error: staleError } = await admin
      .from("endpoint_deletions")
      .update({ started_at: new Date(Date.now() - 31 * 60_000).toISOString() })
      .eq("endpoint_id", retried.id);
    if (staleError) throw staleError;
    expect((await begin(retried.id, "spam")).data).toMatchObject({
      status: "ok",
      turned_off: false,
    });
    expect(await hold()).toBe(true);
    expect((await fail(retried.id)).error).toBeNull();
    expect(await inForce(retried.id)).toMatchObject({ reason: "staff", category: "csam" });
    expect(await hold()).toBe(true);
    expect((await staffMove(retried.id, false, null)).data).not.toBeNull();
    expect(await hold()).toBe(false);

    // Off after a report of something else, then a staff delete for it that
    // fails: logged, the report's takedown stays the one in force, and the
    // hold stands until the report turns the endpoint back on.
    const reported = await createEndpoint(owner, "csam-delete-kept-c");
    const { data: report, error: reportError } = await admin
      .from("abuse_reports")
      .insert({
        source: "staff",
        kind: "phishing",
        target: "endpoint",
        url: `http://localhost:3001/w/${reported.slug}`,
        slug: reported.slug,
        endpoint_id: reported.id,
        user_id: owner,
        details: "Recorded for a test.",
        good_faith: true,
      })
      .select("id")
      .single();
    if (reportError) throw reportError;
    reportIds.push(report.id);
    const acted = await admin.rpc("ops_act_on_report", {
      p_report_id: report.id,
      p_action: "turn_off",
      p_staff_id: staff.id,
      p_reason: REASON,
    });
    expect(acted.data).toMatchObject({ status: "ok" });
    expect((await begin(reported.id, "csam")).data).toMatchObject({ turned_off: false });
    expect((await fail(reported.id)).error).toBeNull();
    const { count: staffRows } = await admin
      .from("moderation_actions")
      .select("id", { count: "exact", head: true })
      .eq("endpoint_id", reported.id)
      .eq("action", "turn_off")
      .eq("category", "csam")
      .is("report_id", null);
    expect(staffRows).toBe(1);
    expect(await inForce(reported.id)).toMatchObject({
      reason: "abuse",
      category: "phishing",
      reportId: report.id,
    });
    expect(await hold()).toBe(true);
    const on = await admin.rpc("ops_turn_on_for_report", {
      p_report_id: report.id,
      p_staff_id: staff.id,
    });
    expect(on.data).toMatchObject({ status: "ok" });
    expect(await hold()).toBe(false);
  });

  it("are never released by a failed delete for something else, nor logged again by a report's delete", async () => {
    const owner = await createUser("csam-delete-other");
    const endpoint = await createEndpoint(owner, "csam-delete-other");
    const hold = async () =>
      (await admin.rpc("ops_child_abuse_hold", { p_user_id: owner })).data as boolean;
    const turnOffs = async () => {
      const { count } = await admin
        .from("moderation_actions")
        .select("id", { count: "exact", head: true })
        .eq("endpoint_id", endpoint.id)
        .eq("action", "turn_off");
      return count;
    };
    // Staff's takedown for it, then a staff delete for spam that fails: the
    // takedown stays the one in force.
    const { data: takedown, error } = await admin.rpc("ops_moderate_endpoint", {
      p_endpoint_id: endpoint.id,
      p_off: true,
      p_category: "csam",
      p_reason: REASON,
      p_staff_id: staff.id,
    });
    if (error) throw error;
    const begun = await admin.rpc("ops_begin_endpoint_delete", {
      p_endpoint_id: endpoint.id,
      p_reason: "staff",
      p_category: "spam",
      p_note: REASON,
      p_staff_id: staff.id,
    });
    expect(begun.data).toMatchObject({ status: "ok", turned_off: false });
    await failDelete(endpoint.id);
    expect(await turnOffs()).toBe(1);
    const { data: off } = await admin
      .from("endpoints")
      .select("disabled_log_id")
      .eq("id", endpoint.id)
      .single();
    expect(off!.disabled_log_id).toBe(takedown);
    expect(await hold()).toBe(true);

    // A report's delete afterwards (no category of its own) neither logs a
    // takedown when it fails nor the delete when it succeeds: its report
    // records it.
    await admin.rpc("ops_begin_endpoint_delete", { p_endpoint_id: endpoint.id, p_reason: "abuse" });
    await failDelete(endpoint.id);
    expect(await turnOffs()).toBe(1);
    await admin.rpc("ops_begin_endpoint_delete", { p_endpoint_id: endpoint.id, p_reason: "abuse" });
    const finished = await finishDelete(endpoint.id);
    expect(finished.data).toEqual({ status: "deleted", log_id: null });
    // Gone, its takedown for it never undone: still held.
    expect(await hold()).toBe(true);
  });

  it("are not touched by a stalled delete's finish once the endpoint is back on", async () => {
    const owner = await createUser("csam-delete-stalled");
    const endpoint = await createEndpoint(owner, "csam-delete-stalled");
    await admin.rpc("ops_begin_endpoint_delete", {
      p_endpoint_id: endpoint.id,
      p_reason: "staff",
      p_category: "spam",
      p_note: REASON,
      p_staff_id: staff.id,
    });
    const { error: staleError } = await admin
      .from("endpoint_deletions")
      .update({ started_at: new Date(Date.now() - 31 * 60_000).toISOString() })
      .eq("endpoint_id", endpoint.id);
    if (staleError) throw staleError;
    const on = await admin.rpc("ops_moderate_endpoint", {
      p_endpoint_id: endpoint.id,
      p_off: false,
      p_category: null,
      p_reason: REASON,
      p_staff_id: staff.id,
    });
    expect(on.data).not.toBeNull();
    // The stalled process comes back and tries to finish: nothing happens.
    const late = await finishDelete(endpoint.id);
    expect(late.data).toEqual({ status: "stopped", log_id: null });
    const { data: still } = await admin
      .from("endpoints")
      .select("id, disabled_at")
      .eq("id", endpoint.id)
      .single();
    expect(still).toEqual({ id: endpoint.id, disabled_at: null });
  });

  it("are held once a staff delete for it succeeds, logged in the same transaction", async () => {
    const owner = await createUser("csam-deleted");
    const endpoint = await createEndpoint(owner, "csam-deleted");
    const begun = await admin.rpc("ops_begin_endpoint_delete", {
      p_endpoint_id: endpoint.id,
      p_reason: "staff",
      p_category: "csam",
      p_note: REASON,
      p_staff_id: staff.id,
    });
    expect(begun.data).toMatchObject({ status: "ok" });
    const finished = await finishDelete(endpoint.id);
    expect(finished.error).toBeNull();
    expect(finished.data).toMatchObject({ status: "deleted" });
    const logId = (finished.data as { log_id: number }).log_id;
    expect(logId).not.toBeNull();
    const { data: row } = await admin
      .from("moderation_actions")
      .select("action, category, reason, staff_id, slug, endpoint_id")
      .eq("id", logId)
      .single();
    expect(row).toEqual({
      action: "delete_endpoint",
      category: "csam",
      reason: REASON,
      staff_id: staff.id,
      slug: endpoint.slug,
      endpoint_id: null,
    });
    expect((await admin.rpc("ops_child_abuse_hold", { p_user_id: owner })).data).toBe(true);
    // Gone already: nothing more to delete or log.
    const again = await finishDelete(endpoint.id);
    expect(again.data).toEqual({ status: "gone", log_id: null });
    // A report's delete is logged by its report, not here.
    const other = await createEndpoint(owner, "csam-deleted-report");
    await admin.rpc("ops_begin_endpoint_delete", { p_endpoint_id: other.id, p_reason: "abuse" });
    const byReport = await finishDelete(other.id);
    expect(byReport.data).toEqual({ status: "deleted", log_id: null });
  });
  it("are held once a report's delete finishes a staff delete for it that stalled", async () => {
    const owner = await createUser("csam-delete-inherited");
    const endpoint = await createEndpoint(owner, "csam-delete-inherited");
    await admin.rpc("ops_begin_endpoint_delete", {
      p_endpoint_id: endpoint.id,
      p_reason: "staff",
      p_category: "csam",
      p_note: REASON,
      p_staff_id: staff.id,
    });
    const { error: staleError } = await admin
      .from("endpoint_deletions")
      .update({ started_at: new Date(Date.now() - 31 * 60_000).toISOString() })
      .eq("endpoint_id", endpoint.id);
    if (staleError) throw staleError;
    const byReport = await admin.rpc("ops_begin_endpoint_delete", {
      p_endpoint_id: endpoint.id,
      p_reason: "abuse",
    });
    expect(byReport.data).toMatchObject({ status: "ok" });
    const { data: deletion } = await admin
      .from("endpoint_deletions")
      .select("category, staff_delete")
      .eq("endpoint_id", endpoint.id)
      .single();
    expect(deletion).toEqual({ category: "csam", staff_delete: false });
    const finished = await finishDelete(endpoint.id);
    expect(finished.data).toMatchObject({ status: "deleted" });
    const logId = (finished.data as { log_id: number | null }).log_id;
    expect(logId).not.toBeNull();
    const { data: row } = await admin
      .from("moderation_actions")
      .select("action, category, reason, staff_id, slug")
      .eq("id", logId!)
      .single();
    expect(row).toEqual({
      action: "delete_endpoint",
      category: "csam",
      reason: REASON,
      staff_id: staff.id,
      slug: endpoint.slug,
    });
    expect((await admin.rpc("ops_child_abuse_hold", { p_user_id: owner })).data).toBe(true);
  });
});

describe("a report", () => {
  async function openReport(owner: string, slug: string, endpointId: string) {
    const { data: report, error } = await admin
      .from("abuse_reports")
      .insert({
        source: "staff",
        kind: "phishing",
        target: "endpoint",
        url: `http://localhost:3001/w/${slug}`,
        slug,
        endpoint_id: endpointId,
        user_id: owner,
        details: "Recorded for a test.",
        good_faith: true,
      })
      .select("id")
      .single();
    if (error) throw error;
    reportIds.push(report.id);
    return report.id as string;
  }

  it("is resolved as kept whatever suspension staff made apart from it", async () => {
    const owner = await createUser("kept-apart");
    const endpoint = await createEndpoint(owner, "kept-apart");
    const reportId = await openReport(owner, endpoint.slug, endpoint.id);
    // The report turned the endpoint off, and the owner contested it.
    await admin.rpc("ops_act_on_report", { p_report_id: reportId, p_action: "turn_off" });
    await admin.rpc("ops_set_endpoint_disabled", {
      p_endpoint_id: endpoint.id,
      p_disabled: false,
      p_reason: "abuse",
    });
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
    const resolved = await admin.rpc("ops_resolve_endpoint_report", {
      p_report_id: reportId,
      p_staff_id: staff.id,
      p_outcome: "kept",
      p_note: "The owner showed it was their own test page.",
    });
    expect(resolved.data).toBe("ok");
  });

  it("still stands while its own suspension does", async () => {
    const owner = await createUser("kept-own");
    const endpoint = await createEndpoint(owner, "kept-own");
    const reportId = await openReport(owner, endpoint.slug, endpoint.id);
    await admin.rpc("ops_act_on_report", {
      p_report_id: reportId,
      p_action: "suspend",
      p_staff_id: staff.id,
      p_reason: REASON,
    });
    const resolved = await admin.rpc("ops_resolve_endpoint_report", {
      p_report_id: reportId,
      p_staff_id: staff.id,
      p_outcome: "kept",
      p_note: "Tried to keep it for a test.",
    });
    expect(resolved.data).toBe("action_stands");
  });

  it("records nothing when its delete waits on another one", async () => {
    const owner = await createUser("report-del-busy");
    const endpoint = await createEndpoint(owner, "report-del-busy");
    const reportId = await openReport(owner, endpoint.slug, endpoint.id);
    await admin.rpc("ops_begin_endpoint_delete", {
      p_endpoint_id: endpoint.id,
      p_reason: "staff",
    });
    const { deleteEndpointForAbuse } = await import("@/lib/abuse/actions");
    await expect(deleteEndpointForAbuse(endpoint.id, reportId)).rejects.toMatchObject({
      status: 409,
    });
    const { data: report } = await admin
      .from("abuse_reports")
      .select("acted_at, endpoint_deleted_at")
      .eq("id", reportId)
      .single();
    expect(report).toEqual({ acted_at: null, endpoint_deleted_at: null });
    await failDelete(endpoint.id);
  });
});
