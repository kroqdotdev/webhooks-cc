import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * Migration 00133: what a client role reads through PostgREST follows the
 * account's suspension, as the web app's routes do. Realtime joins are in
 * supabase-realtime.test.ts, which runs on its own.
 *
 * The suspension is written to the row alone: the staff action also ends the
 * GoTrue sessions, which PostgREST never asks about. Needs psql on PATH and
 * SUPABASE_DB_URL.
 */

if (!process.env.SUPABASE_URL) throw new Error("SUPABASE_URL env var required");
const DB_URL = process.env.SUPABASE_DB_URL;
if (!DB_URL) throw new Error("SUPABASE_DB_URL env var required");
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
if (!SERVICE_ROLE_KEY) throw new Error("SUPABASE_SERVICE_ROLE_KEY env var required");
const ANON_KEY = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";

const PASSWORD = "TestPassword123!";
const options = { auth: { autoRefreshToken: false, persistSession: false } };
const admin = createClient(process.env.SUPABASE_URL, SERVICE_ROLE_KEY, options);
const anon = createClient(process.env.SUPABASE_URL, ANON_KEY, options);
const run = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;

/** Throws on any error, so a refused statement never reads as "no rows". */
async function rows(query: PromiseLike<{ data: unknown; error: unknown }>): Promise<unknown[]> {
  const { data, error } = await query;
  if (error) throw error;
  return data as unknown[];
}

interface Account {
  id: string;
  client: SupabaseClient;
}

async function account(label: string): Promise<Account> {
  const email = `suspended-sessions-${label}-${run}@webhooks-test.local`;
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
  });
  if (error) throw error;
  const client = createClient(process.env.SUPABASE_URL!, ANON_KEY, options);
  const signedIn = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (signedIn.error) throw signedIn.error;
  return { id: data.user!.id, client };
}

async function suspend(id: string, suspended = true): Promise<void> {
  const { error } = await admin
    .from("users")
    .update({ suspended_at: suspended ? new Date().toISOString() : null })
    .eq("id", id);
  if (error) throw error;
}

describe("a session of a suspended account", () => {
  const slug = `ss${run}`.toLowerCase();
  let owner: Account;
  let member: Account;
  let teamId = "";
  let endpointId = "";

  /**
   * How many rows of each table the client sees: any account's for users and
   * keys, the shared endpoint's for the rest (row security checks a whole
   * table of requests row by row, which a large database takes long over).
   */
  async function visible(client: SupabaseClient): Promise<Record<string, number>> {
    const [users, endpoints, requests, keys] = await Promise.all([
      rows(client.from("users").select("id")),
      rows(client.from("endpoints").select("id").eq("id", endpointId)),
      rows(client.from("requests").select("id").eq("endpoint_id", endpointId)),
      rows(client.from("api_keys").select("id")),
    ]);
    return {
      users: users.length,
      endpoints: endpoints.length,
      requests: requests.length,
      api_keys: keys.length,
    };
  }

  beforeAll(async () => {
    [owner, member] = await Promise.all([account("owner"), account("member")]);
    const [endpoint] = (await rows(
      admin.from("endpoints").insert({ slug, user_id: owner.id }).select("id")
    )) as { id: string }[];
    endpointId = endpoint!.id;
    await rows(
      admin
        .from("requests")
        .insert({ endpoint_id: endpointId, user_id: owner.id, method: "POST", path: "/", ip: "" })
        .select("id")
    );
    await rows(
      admin
        .from("api_keys")
        .insert({ user_id: owner.id, key_hash: `test-${run}`, key_prefix: "whcc_test", name: "t" })
        .select("id")
    );
    const [team] = (await rows(
      admin
        .from("teams")
        .insert({
          name: "Suspended sessions",
          created_by: owner.id,
          subscription_status: "active",
          seats: 2,
        })
        .select("id")
    )) as { id: string }[];
    teamId = team!.id;
    await rows(
      admin
        .from("team_members")
        .insert({ team_id: teamId, user_id: member.id, role: "member" })
        .select("user_id")
    );
    await rows(
      admin
        .from("team_endpoints")
        .insert({ team_id: teamId, endpoint_id: endpointId, shared_by: owner.id })
        .select("endpoint_id")
    );
  });

  afterAll(async () => {
    if (teamId) await admin.from("teams").delete().eq("id", teamId);
    for (const user of [owner, member]) {
      if (user) await admin.auth.admin.deleteUser(user.id);
    }
  });

  it("reads nothing of its own, and everything again after", async () => {
    const own = { users: 1, endpoints: 1, requests: 1, api_keys: 1 };
    expect(await visible(owner.client)).toEqual(own);

    await suspend(owner.id);
    expect(await visible(owner.client)).toEqual({
      users: 0,
      endpoints: 0,
      requests: 0,
      api_keys: 0,
    });
    // The server still reads it: staff and the jobs work on such accounts.
    expect(await rows(admin.from("endpoints").select("id").eq("user_id", owner.id))).toHaveLength(
      1
    );

    await suspend(owner.id, false);
    expect(await visible(owner.client)).toEqual(own);
  });

  it("reads nothing a team shared with it, while the others still do", async () => {
    const shared = { users: 1, endpoints: 1, requests: 1, api_keys: 0 };
    expect(await visible(member.client)).toEqual(shared);
    await suspend(member.id);
    expect(await visible(member.client)).toEqual({
      users: 0,
      endpoints: 0,
      requests: 0,
      api_keys: 0,
    });
    expect((await visible(owner.client)).requests).toBe(1);
    await suspend(member.id, false);
    expect(await visible(member.client)).toEqual(shared);
  });

  it("still reads what is public, as anyone without a session does", async () => {
    const [post] = (await rows(
      admin
        .from("blog_posts")
        .insert({
          slug,
          title: "A post",
          description: "d",
          content: "c",
          category: "Guides",
          read_minutes: 1,
          author_name: "webhooks.cc",
          seo_title: "t",
          seo_description: "d",
          schema_type: "blog-posting",
          status: "published",
          published_at: new Date().toISOString(),
        })
        .select("id")
    )) as { id: string }[];
    await suspend(owner.id);
    try {
      for (const client of [anon, owner.client]) {
        expect(await rows(client.from("blog_posts").select("id").eq("slug", slug))).toHaveLength(1);
        expect(await rows(client.from("site_stats").select("id"))).toHaveLength(1);
      }
      expect(await visible(anon)).toEqual({ users: 0, endpoints: 0, requests: 0, api_keys: 0 });
    } finally {
      await suspend(owner.id, false);
      await admin.from("blog_posts").delete().eq("id", post!.id);
    }
  });

  it("counts one without a users row as suspended", async () => {
    const gone = await account("gone");
    try {
      const ok = () => gone.client.rpc("session_account_ok");
      expect(await ok()).toMatchObject({ data: true, error: null });
      const { error } = await admin.from("users").delete().eq("id", gone.id);
      expect(error).toBeNull();
      expect(await ok()).toMatchObject({ data: false, error: null });
    } finally {
      await admin.auth.admin.deleteUser(gone.id);
    }
  });
});

describe("the tables a client role can read", () => {
  /**
   * Every table that PostgREST serves or Realtime asks, that a signed-in
   * client may select from and that some policy (or no row security at all)
   * gives rows of, and whether it is held to the suspension once a statement.
   */
  const READABLE = `
select coalesce(json_object_agg(t.name, t.held), '{}') from (
  select c.oid::regclass::text as name,
         exists (select 1 from pg_policies r
                  where r.schemaname = n.nspname and r.tablename = c.relname
                    and r.permissive = 'RESTRICTIVE' and r.cmd in ('SELECT', 'ALL')
                    and 'authenticated' = any(r.roles)
                    and r.qual ~* '^\\( SELECT (public\\.)?session_account_ok\\(\\) AS session_account_ok\\)$') as held
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where (n.nspname = 'public' or c.oid = 'realtime.messages'::regclass)
     and c.relkind in ('r', 'p', 'v', 'm', 'f')
     and has_any_column_privilege('authenticated', c.oid, 'SELECT')
     and (not c.relrowsecurity
          or exists (select 1 from pg_policies p
                      where p.schemaname = n.nspname and p.tablename = c.relname
                        and p.permissive = 'PERMISSIVE' and p.cmd in ('SELECT', 'ALL')
                        and p.roles && array['public', 'authenticated']::name[]
                        and p.qual <> 'false'))) t;`;

  it("are all held to the suspension, but for the public ones", () => {
    const out = execFileSync("psql", [DB_URL!, "-qAt", "-v", "ON_ERROR_STOP=1", "-c", READABLE], {
      encoding: "utf8",
    });
    expect(JSON.parse(out)).toEqual({
      users: true,
      endpoints: true,
      requests: true,
      api_keys: true,
      "realtime.messages": true,
      // Published posts and the site's totals: anyone reads them.
      blog_posts: false,
      site_stats: false,
    });
  });
});
