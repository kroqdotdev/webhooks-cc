/**
 * Account administration in the operations center (migration 00117):
 * revoking keys, agents and OAuth grants and ending sessions without
 * suspending, help with signing in, comp grants of credits and plans that
 * the database keeps, a subscription replaces and the job ends on their
 * date, and the Teams pages. Staff sign-in (a session that passed two-factor)
 * is stood in for: the routes admit the user id in x-test-staff, and
 * everything after that is real. Nothing here may reach Polar.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import type { Database } from "@/lib/supabase/database";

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

const polarCalled = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/lib/polar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/polar")>();
  return {
    ...actual,
    createPolarClient: () => {
      polarCalled.count += 1;
      throw new Error("Polar must not be called here");
    },
  };
});

import { hashApiKey } from "@/lib/supabase/api-keys";
import { createTeam } from "@/lib/supabase/teams-crud";
import { listTeamsForUser } from "@/lib/supabase/teams-crud";

if (!process.env.SUPABASE_URL) throw new Error("SUPABASE_URL env var required");
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
if (!SERVICE_ROLE_KEY) throw new Error("SUPABASE_SERVICE_ROLE_KEY env var required");
const admin = createClient<Database>(process.env.SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

type Handler = (r: Request, c: { params: Promise<Record<string, string>> }) => Promise<Response>;
type Route = { POST?: Handler; GET?: Handler; DELETE?: Handler };

let routes: Record<string, Route>;
let lastMessage: (
  email: string
) => { subject: string; text: string; html?: string; kind?: string } | null;

const ts = Date.now();
let counter = 0;
const userIds: string[] = [];
const teamIds: string[] = [];
let staffId: string;
const PASSWORD = "TestPassword123!";

async function createUser(confirmed = true) {
  counter += 1;
  const email = `test-ops-admin-${counter}-${ts}@webhooks-test.local`;
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: confirmed,
  });
  if (error) throw error;
  userIds.push(data.user!.id);
  return { id: data.user!.id, email };
}

async function call(
  route: string,
  method: "GET" | "POST" | "DELETE",
  opts: {
    body?: unknown;
    params?: Record<string, string>;
    query?: string;
    staff?: string | null;
  } = {}
) {
  const staff = opts.staff === undefined ? staffId : opts.staff;
  const res = await routes[route][method]!(
    new Request(`http://localhost/api/ops/x${opts.query ?? ""}`, {
      method,
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.41",
        ...(staff ? { "x-test-staff": staff } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    { params: Promise.resolve(opts.params ?? {}) }
  );
  // The routes' answers are read field by field below.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function userRow(id: string) {
  const { data, error } = await admin.from("users").select("*").eq("id", id).single();
  if (error) throw error;
  return data;
}

async function teamRow(id: string) {
  const { data, error } = await admin.from("teams").select("*").eq("id", id).single();
  if (error) throw error;
  return data;
}

async function grantRow(id: string) {
  const { data, error } = await admin.from("comp_grants").select("*").eq("id", id).single();
  if (error) throw error;
  return data;
}

async function lastAudit(action: string, targetUserId?: string) {
  let query = admin
    .from("audit_events")
    .select("action, outcome, metadata, actor_user_id, target_user_id")
    .eq("action", action)
    .order("occurred_at", { ascending: false })
    .limit(1);
  if (targetUserId) query = query.eq("target_user_id", targetUserId);
  const { data, error } = await query;
  if (error) throw error;
  return data?.[0] ?? null;
}

/** This staff member's views of one team, newest first. */
async function teamViews(teamId: string) {
  const { data, error } = await admin
    .from("audit_events")
    .select("id, outcome, actor_user_id, team_id")
    .eq("action", "ops.team_viewed")
    .eq("actor_user_id", staffId)
    .eq("team_id", teamId)
    .order("occurred_at", { ascending: false });
  if (error) throw error;
  return data ?? [];
}

/** Polls the dev Inbucket (mailbox = the address's local part) for a matching message. */
async function waitForMail(mailbox: string, subject: RegExp) {
  const base = process.env.INBUCKET_URL ?? "http://localhost:9000";
  for (let attempt = 0; attempt < 20; attempt++) {
    const res = await fetch(`${base}/api/v1/mailbox/${encodeURIComponent(mailbox)}`);
    const messages = res.ok ? ((await res.json()) as { subject: string }[]) : [];
    const match = messages.find((message) => subject.test(message.subject));
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`No message matching ${subject} in Inbucket mailbox ${mailbox}`);
}

/**
 * Runs SQL in its own psql session (one transaction when the SQL says so),
 * resolving `marked` once the output shows `marker`. Needs SUPABASE_DB_URL
 * and psql on PATH, as the other held-transaction tests do.
 */
function psqlSession(sql: string, marker = "started") {
  const psql = spawn("psql", [process.env.SUPABASE_DB_URL!, "-At", "-v", "ON_ERROR_STOP=1"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  let errors = "";
  psql.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()));
  const done = new Promise<{ code: number | null; output: string; errors: string }>((resolve) =>
    psql.on("close", (code) => resolve({ code, output, errors }))
  );
  // Fails, rather than hangs, when psql ends without printing the marker.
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

async function apiKey(userId: string, name: string) {
  const key = `whcc_${randomBytes(24).toString("hex")}`;
  const { data, error } = await admin
    .from("api_keys")
    .insert({ user_id: userId, name, key_hash: hashApiKey(key), key_prefix: key.slice(0, 12) })
    .select("id")
    .single();
  if (error) throw error;
  return data.id;
}

async function connection(userId: string, kind: "service_auth" | "oauth", name: string) {
  const { data, error } = await admin
    .from("agent_registrations")
    .insert({
      kind,
      user_id: userId,
      client_name: name,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      claimed_at: new Date().toISOString(),
      ...(kind === "oauth" ? { oauth_client_id: "https://client.example/metadata.json" } : {}),
    } as never)
    .select("id")
    .single();
  if (error) throw error;
  return (data as { id: string }).id;
}

const until = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

beforeAll(async () => {
  ({ getLastMessageForEmail: lastMessage } = (await import("@/lib/email/dev-transport")) as never);
  routes = {
    admin: await import("@/app/api/ops/accounts/[id]/admin/route"),
    access: await import("@/app/api/ops/accounts/[id]/access/route"),
    signIn: await import("@/app/api/ops/accounts/[id]/sign-in/route"),
    accountGrants: await import("@/app/api/ops/accounts/[id]/grants/route"),
    teamGrants: await import("@/app/api/ops/teams/[id]/grants/route"),
    grant: await import("@/app/api/ops/grants/[grantId]/route"),
    teams: await import("@/app/api/ops/teams/route"),
    team: await import("@/app/api/ops/teams/[id]/route"),
  } as unknown as Record<string, Route>;
  staffId = (await createUser()).id;
  const { error } = await admin.from("staff").insert({ user_id: staffId });
  if (error) throw error;
});

afterAll(async () => {
  await admin.from("staff").delete().eq("user_id", staffId);
  if (teamIds.length > 0) {
    await admin.from("comp_grants").delete().in("team_id", teamIds);
    await admin.from("teams").delete().in("id", teamIds);
  }
  await admin.from("comp_grants").delete().in("user_id", userIds);
  for (const id of userIds) await admin.auth.admin.deleteUser(id);
  expect(polarCalled.count).toBe(0);
});

describe("routes are for staff only", () => {
  it("answers 404 without a staff session", async () => {
    const { id } = await createUser();
    for (const [route, method] of [
      ["admin", "GET"],
      ["access", "POST"],
      ["signIn", "POST"],
      ["accountGrants", "POST"],
      ["teams", "GET"],
    ] as const) {
      const res = await call(route, method, {
        params: { id },
        body: method === "POST" ? { action: "sign_out", confirm: true } : undefined,
        staff: null,
      });
      expect(res.status, route).toBe(404);
    }
  });
});

describe("access", () => {
  it("lists keys, agents and OAuth apps without secrets", async () => {
    const owner = await createUser();
    await apiKey(owner.id, "CI key");
    await connection(owner.id, "service_auth", "Build agent");
    await connection(owner.id, "oauth", "Assistant");
    const res = await call("admin", "GET", { params: { id: owner.id } });
    expect(res.status).toBe(200);
    expect(res.body.email).toBe(owner.email);
    expect(res.body.emailConfirmedAt).not.toBeNull();
    expect(res.body.apiKeys).toHaveLength(1);
    expect(res.body.apiKeys[0]).toMatchObject({ name: "CI key" });
    expect(JSON.stringify(res.body)).not.toContain("key_hash");
    expect(res.body.agents.map((a: { clientName: string }) => a.clientName)).toEqual([
      "Build agent",
    ]);
    expect(res.body.oauth).toHaveLength(1);
    expect(res.body.oauth[0].clientId).toBe("https://client.example/metadata.json");
    expect(res.body.polar).toMatchObject({ customerId: null, customerUrl: null });
  });

  it("revokes one key, then all, and emails the owner when asked", async () => {
    const owner = await createUser();
    const first = await apiKey(owner.id, "one");
    const two = await apiKey(owner.id, "two");
    const three = await apiKey(owner.id, "three");

    const one = await call("access", "POST", {
      params: { id: owner.id },
      body: { action: "revoke_keys", ids: [first], notify: false, confirm: true },
    });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body.emailed).toBeNull();
    expect(lastMessage(owner.email)).toBeNull();
    const { data: left } = await admin.from("api_keys").select("id").eq("user_id", owner.id);
    expect((left ?? []).map((row) => row.id).sort()).toEqual([two, three].sort());

    const all = await call("access", "POST", {
      params: { id: owner.id },
      body: { action: "revoke_keys", notify: true, confirm: true },
    });
    expect(all.status).toBe(200);
    expect(all.body.emailed).toBe(true);
    const { data: none } = await admin.from("api_keys").select("id").eq("user_id", owner.id);
    expect(none).toHaveLength(0);
    const mail = lastMessage(owner.email)!;
    expect(mail.subject).toBe("Support changed how your webhooks.cc account is accessed");
    expect(mail.text).toContain("We revoked all of your API keys");
    expect(mail.text).toContain("/login");
    expect(mail.text).not.toContain("\u2014");

    const audit = await lastAudit("ops.api_keys_revoked", owner.id);
    expect(audit).toMatchObject({ outcome: "ok", actor_user_id: staffId });
    expect(JSON.stringify(audit!.metadata)).not.toContain("@");
  });

  it("refuses a key of another account and a missing confirmation", async () => {
    const owner = await createUser();
    const other = await createUser();
    const foreign = await apiKey(other.id, "theirs");
    const res = await call("access", "POST", {
      params: { id: owner.id },
      body: { action: "revoke_keys", ids: [foreign], confirm: true },
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const { data } = await admin.from("api_keys").select("id").eq("id", foreign);
    expect(data).toHaveLength(1);
    const unconfirmed = await call("access", "POST", {
      params: { id: owner.id },
      body: { action: "sign_out" },
    });
    expect(unconfirmed.status).toBe(400);
  });

  it("disconnects agents and OAuth apps separately", async () => {
    const owner = await createUser();
    const agent = await connection(owner.id, "service_auth", "Agent");
    const app = await connection(owner.id, "oauth", "App");
    const res = await call("access", "POST", {
      params: { id: owner.id },
      body: { action: "revoke_oauth", notify: false, confirm: true },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { data } = await admin
      .from("agent_registrations")
      .select("id, revoked_at")
      .in("id", [agent, app]);
    const byId = new Map((data ?? []).map((row) => [row.id, row.revoked_at]));
    expect(byId.has(app)).toBe(true);
    expect(typeof byId.get(app)).toBe("string");
    expect(Number.isNaN(Date.parse(byId.get(app)!))).toBe(false);
    expect(byId.has(agent)).toBe(true);
    expect(byId.get(agent)).toBeNull();
  });

  it("signs the account out everywhere, so an old token stops working", async () => {
    const owner = await createUser();
    const client = createClient(
      process.env.SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        auth: { autoRefreshToken: false, persistSession: false },
      }
    );
    const { data: signedIn, error } = await client.auth.signInWithPassword({
      email: owner.email,
      password: PASSWORD,
    });
    if (error) throw error;
    const before = await call("admin", "GET", { params: { id: owner.id } });
    expect(before.body.sessions.count).toBeGreaterThanOrEqual(1);

    const res = await call("access", "POST", {
      params: { id: owner.id },
      body: { action: "sign_out", notify: true, confirm: true },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(lastMessage(owner.email)!.text).toContain("signed your account out");
    const after = await call("admin", "GET", { params: { id: owner.id } });
    expect(after.body.sessions.count).toBe(0);

    const { error: userError } = await admin.auth.getUser(signedIn.session!.access_token);
    expect(userError).not.toBeNull();
    const { error: refreshError } = await client.auth.refreshSession({
      refresh_token: signedIn.session!.refresh_token,
    });
    expect(refreshError).not.toBeNull();
    expect((await lastAudit("ops.signed_out_everywhere", owner.id))?.outcome).toBe("ok");
  });
});

describe("signing out an account with no session", () => {
  it("ends nothing and tells the owner nothing, even when asked to", async () => {
    const owner = await createUser();
    const res = await call("access", "POST", {
      params: { id: owner.id },
      body: { action: "sign_out", notify: true, confirm: true },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.message).toContain("no session to end");
    expect(res.body.emailed).toBeNull();
    expect(res.body.warnings).toEqual([]);
    expect(lastMessage(owner.email)).toBeNull();
  });
});

describe("sign-in help", () => {
  it("resends the confirmation only to an unconfirmed account", async () => {
    const confirmed = await createUser();
    const refused = await call("signIn", "POST", {
      params: { id: confirmed.id },
      body: { action: "resend_confirmation", confirm: true },
    });
    expect(refused.status).toBe(409);

    const pending = await createUser(false);
    const res = await call("signIn", "POST", {
      params: { id: pending.id },
      body: { action: "resend_confirmation", confirm: true },
    });
    // GoTrue may still be holding its per-address minute from the sign-up.
    expect([200, 429], JSON.stringify(res.body)).toContain(res.status);
    const admin2 = await call("admin", "GET", { params: { id: pending.id } });
    expect(admin2.body.emailConfirmedAt).toBeNull();
  });

  it("sends a password reset link through GoTrue to the account's address", async () => {
    // A fresh address GoTrue has never mailed: nothing holds its minute.
    const owner = await createUser();
    const res = await call("signIn", "POST", {
      params: { id: owner.id },
      body: { action: "password_reset", confirm: true },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.message).toContain(owner.email);
    const mail = await waitForMail(owner.email.split("@")[0], /reset|password/i);
    expect(mail.subject).toMatch(/reset|password/i);
    expect(await lastAudit("ops.password_reset_sent", owner.id)).toMatchObject({
      outcome: "ok",
      actor_user_id: staffId,
    });
  });

  it("says when GoTrue holds off a second reset", async () => {
    const owner = await createUser();
    const first = await call("signIn", "POST", {
      params: { id: owner.id },
      body: { action: "password_reset", confirm: true },
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const second = await call("signIn", "POST", {
      params: { id: owner.id },
      body: { action: "password_reset", confirm: true },
    });
    expect(second.status, JSON.stringify(second.body)).toBe(429);
    expect(second.body.error).toContain("Wait a minute");
  });

  it("changes the email, keeps users.email in step and tells both addresses", async () => {
    const owner = await createUser();
    const other = await createUser();
    const capture = await call("signIn", "POST", {
      params: { id: owner.id },
      body: { action: "change_email", email: `someone-${ts}@mailhooks.cc`, confirm: true },
    });
    expect(capture.status).toBe(400);
    expect(capture.body.error).toContain("capture domain");

    const taken = await call("signIn", "POST", {
      params: { id: owner.id },
      body: { action: "change_email", email: other.email.toUpperCase(), confirm: true },
    });
    expect(taken.status).toBe(409);

    const next = `test-ops-admin-moved-${ts}@webhooks-test.local`;
    const res = await call("signIn", "POST", {
      params: { id: owner.id },
      body: { action: "change_email", email: next, confirm: true },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.warnings).toEqual([]);
    expect((await userRow(owner.id)).email).toBe(next);
    const { data } = await admin.auth.admin.getUserById(owner.id);
    expect(data.user!.email).toBe(next);
    expect(data.user!.email_confirmed_at).not.toBeNull();

    const toNew = lastMessage(next)!;
    expect(toNew.text).toContain(next);
    const toOld = lastMessage(owner.email)!;
    expect(toOld.text).toContain(owner.email);
    expect(toOld.text).not.toContain(next);
    expect(toOld.text).toContain("t*****");
    const audit = await lastAudit("ops.email_changed", owner.id);
    expect(audit?.outcome).toBe("ok");
    expect(JSON.stringify(audit!.metadata)).not.toContain("@");
  });

  it("never changes a staff account's email", async () => {
    const res = await call("signIn", "POST", {
      params: { id: staffId },
      body: {
        action: "change_email",
        email: `test-ops-staff-${ts}@webhooks-test.local`,
        confirm: true,
      },
    });
    expect(res.status).toBe(403);
  });
});

describe("comp grants for an account", () => {
  it("adds request blocks and takes back what is left of them", async () => {
    const owner = await createUser();
    const res = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "requests", units: 2, reason: "Outage on the 3rd", confirm: true },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Number((await userRow(owner.id)).credit_requests)).toBe(50_000);
    const audit = await lastAudit("ops.comp_granted", owner.id);
    expect(audit?.metadata).toMatchObject({ kind: "requests", units: 2, amount: 50_000 });
    expect(JSON.stringify(audit!.metadata)).not.toContain("Outage");

    // Some were spent meanwhile.
    await admin.from("users").update({ credit_requests: 20_000 }).eq("id", owner.id);
    const revoked = await call("grant", "DELETE", {
      params: { grantId: res.body.id },
      query: "?confirm=true",
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body.takenBack).toBe(20_000);
    expect(Number((await userRow(owner.id)).credit_requests)).toBe(0);
    const again = await call("grant", "DELETE", {
      params: { grantId: res.body.id },
      query: "?confirm=true",
    });
    expect(again.status).toBe(409);
  });

  it("takes back nothing without a confirmation", async () => {
    const owner = await createUser();
    const res = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "requests", units: 1, reason: "Outage on the 3rd", confirm: true },
    });
    expect(res.status).toBe(200);
    const unconfirmed = await call("grant", "DELETE", { params: { grantId: res.body.id } });
    expect(unconfirmed.status).toBe(400);
    expect(Number((await userRow(owner.id)).credit_requests)).toBe(25_000);
    expect((await grantRow(res.body.id)).ended_at).toBeNull();
  });

  it("never takes back credits bought or given after the grant", async () => {
    const owner = await createUser();
    const first = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "requests", units: 2, reason: "Outage on the 3rd", confirm: true },
    });
    expect(first.status).toBe(200);
    // The owner buys a block, and staff give another one.
    const { error: buyError } = await admin.from("capacity_purchases").insert({
      polar_order_id: `test-order-${crypto.randomUUID()}`,
      user_id: owner.id,
      kind: "credits",
      units: 1,
      requests: 25_000,
    });
    expect(buyError).toBeNull();
    await admin.from("users").update({ credit_requests: 75_000 }).eq("id", owner.id);
    const later = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "requests", units: 1, reason: "Second outage", confirm: true },
    });
    expect(later.status).toBe(200);
    expect(Number((await userRow(owner.id)).credit_requests)).toBe(100_000);

    // 40,000 were spent: the 50,000 bought and given since stay, so only
    // 10,000 of the first grant are left to take back.
    await admin.from("users").update({ credit_requests: 60_000 }).eq("id", owner.id);
    const revoked = await call("grant", "DELETE", {
      params: { grantId: first.body.id },
      query: "?confirm=true",
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body.takenBack).toBe(10_000);
    expect(Number((await userRow(owner.id)).credit_requests)).toBe(50_000);
  });

  it("protects a purchase that started before the grant but added its credits after it", async () => {
    if (!process.env.SUPABASE_DB_URL) throw new Error("SUPABASE_DB_URL env var required");
    const owner = await createUser();
    const order = `test-order-${crypto.randomUUID()}`;
    // The purchase's transaction starts first (its created_at is its start)
    // and adds its block only once the grant is given and spent.
    const purchase = psqlSession(`begin;
select 'started';
do $$
begin
  for i in 1..300 loop
    if exists (
      select 1 from public.comp_grants g join public.users u on u.id = g.user_id
       where g.user_id = '${owner.id}' and u.credit_requests = 0
    ) then
      return;
    end if;
    perform pg_sleep(0.05);
  end loop;
  raise exception 'the grant was not given and spent within 15 seconds';
end
$$;
select public.grant_capacity_purchase('${order}', '${owner.id}', null, 'credits', 1, 100) ->> 'status';
commit;`);
    await purchase.marked;

    const grant = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "requests", units: 2, reason: "Outage on the 3rd", confirm: true },
    });
    expect(grant.status, JSON.stringify(grant.body)).toBe(200);
    // All 50,000 given were spent before the purchase landed.
    await admin.from("users").update({ credit_requests: 0 }).eq("id", owner.id);
    const finished = await purchase.done;
    expect(finished.code, finished.errors).toBe(0);
    expect(finished.output).toContain("ok");
    expect(Number((await userRow(owner.id)).credit_requests)).toBe(25_000);

    const { data: bought } = await admin
      .from("capacity_purchases")
      .select("created_at, credit_order")
      .eq("polar_order_id", order)
      .single();
    const given = await grantRow(grant.body.id);
    // Started first, added last.
    expect(Date.parse(bought!.created_at)).toBeLessThan(Date.parse(given.created_at));
    expect(Number(bought!.credit_order)).toBeGreaterThan(Number(given.credit_order));

    const revoked = await call("grant", "DELETE", {
      params: { grantId: grant.body.id },
      query: "?confirm=true",
    });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    expect(revoked.body.takenBack).toBe(0);
    expect(Number((await userRow(owner.id)).credit_requests)).toBe(25_000);
  });

  it("protects a purchase made in the same transaction, after the grant", async () => {
    if (!process.env.SUPABASE_DB_URL) throw new Error("SUPABASE_DB_URL env var required");
    const owner = await createUser();
    const order = `test-order-${crypto.randomUUID()}`;
    // One transaction: the grant and the purchase share created_at exactly.
    const run = psqlSession(`begin;
select public.ops_grant_comp_credits('${owner.id}', null, 'requests', 1, 'Same moment', '${staffId}') ->> 'status';
update public.users set credit_requests = 0 where id = '${owner.id}';
select public.grant_capacity_purchase('${order}', '${owner.id}', null, 'credits', 1, 100) ->> 'status';
select 'started';
commit;`);
    const finished = await run.done;
    expect(finished.code, finished.errors).toBe(0);

    const { data: given } = await admin
      .from("comp_grants")
      .select("id, created_at, credit_order")
      .eq("user_id", owner.id)
      .single();
    const { data: bought } = await admin
      .from("capacity_purchases")
      .select("created_at, credit_order")
      .eq("polar_order_id", order)
      .single();
    expect(bought!.created_at).toBe(given!.created_at);
    expect(Number(bought!.credit_order)).toBeGreaterThan(Number(given!.credit_order));
    expect(Number((await userRow(owner.id)).credit_requests)).toBe(25_000);

    const revoked = await call("grant", "DELETE", {
      params: { grantId: given!.id },
      query: "?confirm=true",
    });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    expect(revoked.body.takenBack).toBe(0);
    expect(Number((await userRow(owner.id)).credit_requests)).toBe(25_000);
  });

  it("counts what was spent against earlier credits, so a grant after a purchase comes back whole", async () => {
    const owner = await createUser();
    const order = `test-order-${crypto.randomUUID()}`;
    const { data: bought, error } = await admin.rpc("grant_capacity_purchase", {
      p_order_id: order,
      p_user_id: owner.id,
      p_team_id: null,
      p_kind: "credits",
      p_units: 1,
      p_amount: 100,
    });
    expect(error).toBeNull();
    expect((bought as { status: string }).status).toBe("ok");
    const grant = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "requests", units: 1, reason: "Outage on the 3rd", confirm: true },
    });
    expect(grant.status).toBe(200);
    // 10,000 spent of 50,000 came out of the purchase, added first; the
    // grant is whole, and only it is taken back.
    await admin.from("users").update({ credit_requests: 40_000 }).eq("id", owner.id);
    const revoked = await call("grant", "DELETE", {
      params: { grantId: grant.body.id },
      query: "?confirm=true",
    });
    expect(revoked.body.takenBack).toBe(25_000);
    expect(Number((await userRow(owner.id)).credit_requests)).toBe(15_000);
  });

  it("adds parsed pages", async () => {
    const owner = await createUser();
    const res = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "pages", units: 3, reason: "Trial of layouts", confirm: true },
    });
    expect(res.status).toBe(200);
    expect(Number((await userRow(owner.id)).credit_pages)).toBe(3_000);
  });

  it("refuses a grant without a reason, confirmation or sane end", async () => {
    const owner = await createUser();
    for (const body of [
      { kind: "requests", units: 1, reason: "", confirm: true },
      { kind: "requests", units: 1, reason: "fine reason" },
      { kind: "requests", units: 5000, reason: "fine reason", confirm: true },
      { kind: "plan", plan: "pro", until: until(0.01), reason: "fine reason", confirm: true },
      { kind: "plan", plan: "pro", until: until(4 * 365), reason: "fine reason", confirm: true },
      { kind: "plan", plan: "team", until: until(30), reason: "fine reason", confirm: true },
    ]) {
      const res = await call("accountGrants", "POST", { params: { id: owner.id }, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await userRow(owner.id)).plan).toBe("free");
  });

  it("holds a plan, gives way to a subscription and ends on its date", async () => {
    const owner = await createUser();
    const res = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "plan", plan: "pro", until: until(30), reason: "Partner trial", confirm: true },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    let row = await userRow(owner.id);
    expect(row).toMatchObject({ plan: "pro", request_limit: 100_000, comp_plan: "pro" });
    expect(row.subscription_status).toBeNull();
    expect(row.period_end).not.toBeNull();

    // The period job or a stray write cannot take it away.
    await admin.from("users").update({ plan: "free", request_limit: 50 }).eq("id", owner.id);
    expect((await userRow(owner.id)).plan).toBe("pro");

    // Listed on the account, with who gave it.
    const listed = await call("admin", "GET", { params: { id: owner.id } });
    expect(listed.body.comp).toMatchObject({ plan: "pro" });
    expect(listed.body.grants[0]).toMatchObject({ kind: "plan", plan: "pro", endedAt: null });

    // A grant of Business replaces it.
    const upgrade = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "plan", plan: "business", until: until(60), reason: "Upgrade", confirm: true },
    });
    expect(upgrade.status).toBe(200);
    expect((await grantRow(res.body.id)).end_reason).toBe("replaced");
    expect((await userRow(owner.id)).plan).toBe("business");

    // A real subscription wins: the grant ends and the webhook's state stands.
    await admin
      .from("users")
      .update({
        polar_subscription_id: `sub_test_${ts}`,
        subscription_status: "active",
        plan: "pro",
        request_limit: 100_000,
      })
      .eq("id", owner.id);
    row = await userRow(owner.id);
    expect(row).toMatchObject({ plan: "pro", comp_plan: null, comp_until: null });
    expect((await grantRow(upgrade.body.id)).end_reason).toBe("subscription");

    // Now subscribed, a plan grant is refused.
    const refused = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "plan", plan: "business", until: until(30), reason: "Again", confirm: true },
    });
    expect(refused.status).toBe(409);
  });

  it("ends a plan on its date and when revoked, back to Free", async () => {
    const owner = await createUser();
    const res = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "plan", plan: "business", until: until(10), reason: "Short", confirm: true },
    });
    expect(res.status).toBe(200);
    // Its date passes.
    await admin
      .from("comp_grants")
      .update({ ends_at: until(-0.01) } as never)
      .eq("id", res.body.id);
    await admin
      .from("users")
      .update({ comp_until: until(-0.01) } as never)
      .eq("id", owner.id);
    const { error } = await admin.rpc("ops_end_expired_comp_plans");
    expect(error).toBeNull();
    let row = await userRow(owner.id);
    expect(row).toMatchObject({ plan: "free", comp_plan: null });
    expect((await grantRow(res.body.id)).end_reason).toBe("expired");

    const second = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "plan", plan: "pro", until: until(10), reason: "Again", confirm: true },
    });
    expect(second.status).toBe(200);
    const revoked = await call("grant", "DELETE", {
      params: { grantId: second.body.id },
      query: "?confirm=true",
    });
    expect(revoked.status).toBe(200);
    row = await userRow(owner.id);
    expect(row).toMatchObject({ plan: "free", comp_plan: null, request_limit: 50 });
    const grant = await grantRow(second.body.id);
    expect(grant).toMatchObject({ end_reason: "revoked", ended_by: staffId });
  });

  it("notes paid_since, and a lower plan in place of a higher keeps its retention for 7 days", async () => {
    const owner = await createUser();
    const business = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "plan", plan: "business", until: until(30), reason: "Partner", confirm: true },
    });
    expect(business.status).toBe(200);
    expect((await userRow(owner.id)).paid_since).not.toBeNull();

    const pro = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "plan", plan: "pro", until: until(30), reason: "Smaller", confirm: true },
    });
    expect(pro.status).toBe(200);
    expect((await grantRow(business.body.id)).end_reason).toBe("replaced");
    const { data: days } = await admin
      .from("plan_entitlements")
      .select("key, retention_days")
      .in("key", ["pro", "business"]);
    const retention = Object.fromEntries((days ?? []).map((d) => [d.key, d.retention_days]));
    expect(retention.business).toBeGreaterThan(retention.pro);
    const row = await userRow(owner.id);
    expect(row).toMatchObject({ plan: "pro", comp_plan: "pro" });
    expect(row.retention_floor_days).toBe(retention.business);
    expect(Date.parse(row.retention_floor_until!)).toBeGreaterThan(Date.now() + 6 * 86_400_000);
  });

  it("lets the period job roll a complimentary plan's quota on, never down", async () => {
    const owner = await createUser();
    const res = await call("accountGrants", "POST", {
      params: { id: owner.id },
      body: { kind: "plan", plan: "pro", until: until(90), reason: "Partner trial", confirm: true },
    });
    expect(res.status).toBe(200);
    // Its 30-day request period has run out, with some of it used.
    await admin
      .from("users")
      .update({
        requests_used: 1_234,
        period_start: until(-31),
        period_end: until(-1),
      })
      .eq("id", owner.id);
    // Not in the generated types, which list only the RPCs the app calls.
    const { error } = await admin.rpc("process_billing_period_resets" as never);
    expect(error).toBeNull();
    const row = await userRow(owner.id);
    expect(row).toMatchObject({ plan: "pro", comp_plan: "pro", requests_used: 0 });
    expect(Date.parse(row.period_end!)).toBeGreaterThan(Date.now());
    expect((await grantRow(res.body.id)).ended_at).toBeNull();
  });

  it("refuses a plan for a staff account", async () => {
    const res = await call("accountGrants", "POST", {
      params: { id: staffId },
      body: { kind: "plan", plan: "pro", until: until(30), reason: "Not for staff", confirm: true },
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("Business already");
  });
});

describe("teams", () => {
  let teamId: string;
  let ownerId: string;
  let ownerEmail: string;

  beforeAll(async () => {
    const owner = await createUser();
    ownerId = owner.id;
    ownerEmail = owner.email;
    const created = await createTeam(ownerId, `Acme ops ${ts}`);
    if ("error" in created) throw new Error(created.error);
    teamId = created.id;
    teamIds.push(teamId);
  });

  it("finds a team by name and by id, and shows its page", async () => {
    const byName = await call("teams", "GET", { query: `?q=${encodeURIComponent(`ops ${ts}`)}` });
    expect(byName.status).toBe(200);
    expect(byName.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: teamId, owner: ownerEmail, members: 1, state: "suspended" }),
      ])
    );
    const byId = await call("teams", "GET", { query: `?q=${teamId}` });
    expect((byId.body as unknown as { id: string }[])[0].id).toBe(teamId);
    const wild = await call("teams", "GET", { query: `?q=${encodeURIComponent("%")}` });
    expect(wild.status).toBe(200);
    expect((wild.body as unknown as unknown[]).length).toBeLessThanOrEqual(30);

    const viewedBefore = await teamViews(teamId);
    const page = await call("team", "GET", { params: { id: teamId } });
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ id: teamId, state: "suspended", staffOwned: false });
    expect(page.body.members[0]).toMatchObject({ userId: ownerId, role: "owner" });
    expect(page.body.billing.customerUrl).toBeNull();
    const viewedAfter = await teamViews(teamId);
    expect(viewedAfter.length).toBe(viewedBefore.length + 1);
    expect(viewedAfter[0]).toMatchObject({
      outcome: "ok",
      actor_user_id: staffId,
      team_id: teamId,
    });
    expect(viewedBefore.map((row) => row.id)).not.toContain(viewedAfter[0].id);
    const missing = await call("team", "GET", { params: { id: crypto.randomUUID() } });
    expect(missing.status).toBe(404);
  });

  it("gives a team a plan with seats, which ends back to inactive", async () => {
    const tooFew = await call("teamGrants", "POST", {
      params: { id: teamId },
      body: {
        kind: "plan",
        plan: "team_business",
        seats: 0,
        until: until(30),
        reason: "No seats",
        confirm: true,
      },
    });
    expect(tooFew.status).toBe(400);

    const res = await call("teamGrants", "POST", {
      params: { id: teamId },
      body: {
        kind: "plan",
        plan: "team_business",
        seats: 3,
        until: until(30),
        reason: "Design partner",
        confirm: true,
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    let row = await teamRow(teamId);
    expect(row).toMatchObject({
      subscription_status: "active",
      business: true,
      seats: 3,
      comp_plan: "team_business",
      comp_seats: 3,
      polar_subscription_id: null,
    });
    expect(Number(row.request_limit)).toBeGreaterThan(0);

    // The owner sees it as complimentary until its date, and may subscribe.
    const [listed] = await listTeamsForUser(ownerId);
    expect(listed.complimentary).toBe(true);
    expect(listed.complimentaryUntil).toBe(Date.parse(row.comp_until!));

    const revoked = await call("grant", "DELETE", {
      params: { grantId: res.body.id },
      query: "?confirm=true",
    });
    expect(revoked.status).toBe(200);
    row = await teamRow(teamId);
    expect(row).toMatchObject({ subscription_status: null, comp_plan: null });
    const [after] = await listTeamsForUser(ownerId);
    expect(after.complimentaryUntil).toBeNull();
  });

  it("keeps Team Business retention for 7 days when Teams replaces it", async () => {
    const business = await call("teamGrants", "POST", {
      params: { id: teamId },
      body: {
        kind: "plan",
        plan: "team_business",
        seats: 2,
        until: until(30),
        reason: "Design partner",
        confirm: true,
      },
    });
    expect(business.status, JSON.stringify(business.body)).toBe(200);
    expect((await teamRow(teamId)).paid_since).not.toBeNull();
    const teams = await call("teamGrants", "POST", {
      params: { id: teamId },
      body: {
        kind: "plan",
        plan: "team",
        seats: 2,
        until: until(30),
        reason: "Smaller",
        confirm: true,
      },
    });
    expect(teams.status, JSON.stringify(teams.body)).toBe(200);
    const { data: entitlement } = await admin
      .from("plan_entitlements")
      .select("retention_days")
      .eq("key", "team_business")
      .single();
    const row = await teamRow(teamId);
    expect(row).toMatchObject({ business: false, comp_plan: "team" });
    expect(row.retention_floor_days).toBe(entitlement!.retention_days);
    expect(Date.parse(row.retention_floor_until!)).toBeGreaterThan(Date.now() + 6 * 86_400_000);

    const revoked = await call("grant", "DELETE", {
      params: { grantId: teams.body.id },
      query: "?confirm=true",
    });
    expect(revoked.status).toBe(200);
  });

  it("refuses fewer seats than members and credits land on the team", async () => {
    const member = await createUser();
    await admin
      .from("team_members")
      .insert({ team_id: teamId, user_id: member.id, role: "member" });
    const res = await call("teamGrants", "POST", {
      params: { id: teamId },
      body: {
        kind: "plan",
        plan: "team",
        seats: 1,
        until: until(30),
        reason: "One",
        confirm: true,
      },
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("2 members");

    const credits = await call("teamGrants", "POST", {
      params: { id: teamId },
      body: { kind: "requests", units: 1, reason: "Make good", confirm: true },
    });
    expect(credits.status).toBe(200);
    expect(Number((await teamRow(teamId)).credit_requests)).toBe(25_000);
    const page = await call("team", "GET", { params: { id: teamId } });
    expect(page.body.grants.map((g: { kind: string }) => g.kind)).toContain("requests");
  });

  it("ends a team's plan on its date, and gives way to a subscription", async () => {
    const give = () =>
      call("teamGrants", "POST", {
        params: { id: teamId },
        body: {
          kind: "plan",
          plan: "team",
          seats: 2,
          until: until(10),
          reason: "Trial",
          confirm: true,
        },
      });
    const first = await give();
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await admin
      .from("comp_grants")
      .update({ ends_at: until(-0.01) } as never)
      .eq("id", first.body.id);
    await admin
      .from("teams")
      .update({ comp_until: until(-0.01) } as never)
      .eq("id", teamId);
    const { error } = await admin.rpc("ops_end_expired_comp_plans");
    expect(error).toBeNull();
    expect(await teamRow(teamId)).toMatchObject({ subscription_status: null, comp_plan: null });
    expect((await grantRow(first.body.id)).end_reason).toBe("expired");

    const second = await give();
    expect(second.status).toBe(200);
    // The webhook stores a subscription: the grant ends and its state stands.
    await admin
      .from("teams")
      .update({
        polar_subscription_id: `sub_test_team_${ts}`,
        subscription_status: "active",
        seats: 3,
        business: true,
      })
      .eq("id", teamId);
    expect(await teamRow(teamId)).toMatchObject({
      subscription_status: "active",
      seats: 3,
      business: true,
      comp_plan: null,
      comp_until: null,
    });
    expect((await grantRow(second.body.id)).end_reason).toBe("subscription");
    const refused = await give();
    expect(refused.status).toBe(409);
  });
});
