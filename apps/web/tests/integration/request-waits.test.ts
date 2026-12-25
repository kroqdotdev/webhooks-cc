/**
 * GET /api/endpoints/{slug}/requests with `wait=` (lib/waits), against the
 * real database and Realtime: a held call answers with each capture once, in
 * order, and ends when its caller may no longer read the endpoint.
 */
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { GET as listRoute } from "@/app/api/endpoints/[slug]/requests/route";
import { createEndpointForUser } from "@/lib/supabase/endpoints";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const run = `${Date.now()}`;
const users: string[] = [];
let ownerId: string;
let ownerKey: string;
let memberId: string;
let memberKey: string;
let teamId: string;

function must<T>(result: { data: T; error: { message: string } | null }): T {
  if (result.error) throw new Error(result.error.message);
  return result.data;
}

async function account(name: string): Promise<string> {
  const { data, error } = await admin.auth.admin.createUser({
    email: `test-waits-${name}-${run}@webhooks-test.local`,
    password: randomBytes(12).toString("hex"),
    email_confirm: true,
  });
  if (error) throw error;
  users.push(data.user!.id);
  return data.user!.id;
}

async function apiKey(userId: string): Promise<string> {
  const key = `whcc_${randomBytes(18).toString("hex")}`;
  must(
    await admin.from("api_keys").insert({
      user_id: userId,
      key_hash: createHash("sha256").update(key).digest("hex"),
      key_prefix: key.slice(0, 12),
      name: "waits test",
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })
  );
  return key;
}

interface TestEndpoint {
  id: string;
  slug: string;
}

async function endpoint(name: string): Promise<TestEndpoint> {
  const created = await createEndpointForUser({ userId: ownerId, name: `waits ${name}` });
  return { id: created.id, slug: created.slug };
}

async function capture(
  { id }: TestEndpoint,
  paths: string[],
  row: Record<string, unknown> = {}
): Promise<void> {
  must(
    await admin.from("requests").insert(
      paths.map((path) => ({
        endpoint_id: id,
        user_id: ownerId,
        method: "POST",
        path,
        headers: { "content-type": "application/json" },
        body: "{}",
        query_params: {},
        content_type: "application/json",
        ip: "127.0.0.1",
        size: 2,
        received_at: new Date().toISOString(),
        ...row,
      }))
    )
  );
}

interface Answer {
  status: number;
  paths: string[];
  ids: string[];
  cursor: string | null;
  tookMs: number;
}

async function ask(
  slug: string,
  params: Record<string, string | number>,
  { key = ownerKey, signal }: { key?: string; signal?: AbortSignal } = {}
): Promise<Answer> {
  const query = new URLSearchParams(
    Object.entries(params).map(([name, value]) => [name, String(value)])
  );
  const started = Date.now();
  const response = await listRoute(
    new Request(`https://webhooks.cc/api/endpoints/${slug}/requests?${query}`, {
      headers: { authorization: `Bearer ${key}` },
      signal,
    }),
    { params: Promise.resolve({ slug }) }
  );
  const body = response.status === 200 ? await response.json() : [];
  return {
    status: response.status,
    paths: body.map((request: { path: string }) => request.path),
    ids: body.map((request: { id: string }) => request.id),
    cursor: response.headers.get("x-wait-cursor"),
    tookMs: Date.now() - started,
  };
}

const nap = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A first call that found nothing, so the next ones only say what is new. */
async function begin(slug: string, key = ownerKey, lookBackMs = 1_000): Promise<string> {
  const since = Date.now() - lookBackMs;
  const { status, cursor } = await ask(slug, { since, wait: 0 }, { key });
  expect(status).toBe(200);
  return cursor!;
}

describe("held request lists", () => {
  beforeAll(async () => {
    [ownerId, memberId] = await Promise.all([account("owner"), account("member")]);
    [ownerKey, memberKey] = await Promise.all([apiKey(ownerId), apiKey(memberId)]);
    const team = must(
      await admin
        .from("teams")
        .insert({ name: `Waits ${run}`, created_by: ownerId })
        .select("id")
        .single()
    );
    teamId = team!.id;
    must(
      await admin
        .from("teams")
        .update({
          subscription_status: "active",
          seats: 2,
          request_limit: 200_000,
          period_start: new Date().toISOString(),
          period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        })
        .eq("id", teamId)
    );
    must(
      await admin.from("team_members").insert([
        { team_id: teamId, user_id: ownerId, role: "owner" },
        { team_id: teamId, user_id: memberId, role: "member" },
      ])
    );
  }, 30_000);

  afterAll(async () => {
    if (teamId) await admin.from("teams").delete().eq("id", teamId);
    for (const id of users) {
      await admin.from("endpoints").delete().eq("user_id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 30_000);

  it("is the plain list without wait, and holds nothing it was not asked to", async () => {
    const target = await endpoint("plain");
    await capture(target, ["/a"]);
    const plain = await ask(target.slug, { since: 0 });
    expect(plain).toMatchObject({ status: 200, paths: ["/a"], cursor: null });
    expect((await ask(target.slug, { wait: "soon" })).status).toBe(400);
    const held = await ask(target.slug, { since: 0, wait: 10 });
    expect(held).toMatchObject({ status: 200, paths: ["/a"] });
    expect(held.tookMs).toBeLessThan(5_000);
  });

  it("answers a capture as it arrives, and an empty list when none does", async () => {
    const target = await endpoint("arrives");
    let cursor = await begin(target.slug);
    // Longer than a look apart: only the signal can bring the answer sooner.
    const pending = ask(target.slug, { wait: 9, cursor });
    await nap(2_000);
    const sent = Date.now();
    await capture(target, ["/one"]);
    const answer = await pending;
    expect(answer.paths).toEqual(["/one"]);
    expect(Date.now() - sent).toBeLessThan(2_000);

    cursor = answer.cursor!;
    const nothing = await ask(target.slug, { wait: 1.5, cursor });
    expect(nothing.paths).toEqual([]);
    expect(nothing.tookMs).toBeGreaterThanOrEqual(1_400);
  }, 20_000);

  it("gives each capture once, whatever the times say and however many", async () => {
    const target = await endpoint("once");
    let cursor = await begin(target.slug, ownerKey, 60_000);
    const now = Date.now();
    const at = (ms: number) => ({ received_at: new Date(ms).toISOString() });
    // 230 with one timestamp, then two that commit behind them.
    await capture(
      target,
      Array.from({ length: 230 }, (_, i) => `/same/${i}`),
      at(now)
    );
    const seen: string[] = [];
    const drain = async () => {
      for (;;) {
        const answer = await ask(target.slug, { wait: 0.6, cursor });
        cursor = answer.cursor!;
        seen.push(...answer.ids);
        expect(answer.ids.length).toBeLessThanOrEqual(100);
        if (answer.ids.length === 0) return;
      }
    };
    await drain();
    expect(seen).toHaveLength(230);
    await capture(target, ["/late/5"], at(now - 5_000));
    await capture(target, ["/late/20"], at(now - 20_000));
    // Before since, as in any list: not asked for.
    await capture(target, ["/before"], at(now - 90_000));
    await drain();
    expect(seen).toHaveLength(232);
    expect(new Set(seen).size).toBe(232);
  }, 30_000);

  it("goes through more than one answer holds from the first call on, oldest first", async () => {
    const target = await endpoint("backlog");
    const start = Date.now() - 120_000;
    const backlog: { path: string; at: string }[] = [];
    for (let i = 0; i < 230; i += 1) {
      const at = new Date(start + i * 500).toISOString();
      backlog.push({ path: `/b/${i}`, at });
    }
    must(
      await admin.from("requests").insert(
        backlog.map(({ path, at }) => ({
          endpoint_id: target.id,
          user_id: ownerId,
          method: "POST",
          path,
          headers: {},
          body: "{}",
          query_params: {},
          ip: "127.0.0.1",
          size: 2,
          received_at: at,
        }))
      )
    );
    const paths: string[] = [];
    let answer = await ask(target.slug, { since: start - 1_000, wait: 0.5 });
    while (answer.paths.length > 0) {
      paths.push(...answer.paths);
      answer = await ask(target.slug, { wait: 0.5, cursor: answer.cursor! });
    }
    expect(paths).toEqual(backlog.map(({ path }) => path));

    // Without since: the newest, then only what comes after them.
    const newest = await ask(target.slug, { wait: 5, limit: 3 });
    expect(newest.paths).toEqual(["/b/229", "/b/228", "/b/227"]);
    const next = ask(target.slug, { wait: 5, cursor: newest.cursor! });
    await capture(target, ["/new"]);
    expect((await next).paths).toEqual(["/new"]);
  }, 30_000);

  it("shows nothing past the endpoint's own retention", async () => {
    const target = await endpoint("retention");
    must(await admin.from("endpoints").update({ retention_days: 1 }).eq("id", target.id));
    const received_at = new Date(Date.now() - 2 * 86_400_000).toISOString();
    await capture(target, ["/expired"], { received_at });
    await capture(target, ["/kept"]);
    expect((await ask(target.slug, { since: 0, wait: 1 })).paths).toEqual(["/kept"]);
    expect((await ask(target.slug, { wait: 1 })).paths).toEqual(["/kept"]);
  }, 20_000);

  it("gives more than 420 of the newest at once, newest first", async () => {
    // As many ids in one URL are past what PostgREST's answer can echo in a header.
    const target = await endpoint("many");
    const paths = Array.from({ length: 450 }, (_, i) => `/${i}`);
    for (let at = 0; at < paths.length; at += 50) await capture(target, paths.slice(at, at + 50));
    const plain = await ask(target.slug, { limit: 1_000 });
    const held = await ask(target.slug, { limit: 1_000, wait: 5 });
    expect(held.status).toBe(200);
    expect(new Set(held.ids)).toEqual(new Set(plain.ids));
    expect(held.ids).toHaveLength(450);
    // Those inserted together have one time, and may come in any order.
    const batches = held.paths.map((path) => Math.floor(Number(path.slice(1)) / 50));
    expect(batches).toEqual([...batches].sort((a, b) => b - a));
  }, 30_000);

  it("gives large captures over several answers", async () => {
    const target = await endpoint("large");
    const cursor = await begin(target.slug);
    const size = 1_500_000;
    for (const path of ["/1", "/2", "/3", "/4"]) {
      await capture(target, [path], { body: "x".repeat(size), size });
    }
    const first = await ask(target.slug, { wait: 5, cursor });
    const second = await ask(target.slug, { wait: 5, cursor: first.cursor! });
    expect([first.paths, second.paths]).toEqual([
      ["/1", "/2"],
      ["/3", "/4"],
    ]);
  }, 30_000);

  it("gives an answer that was lost again, to the cursor that asked for it", async () => {
    const target = await endpoint("lost");
    const cursor = await begin(target.slug);
    await capture(target, ["/x"]);
    await capture(target, ["/y"]);
    const first = await ask(target.slug, { wait: 5, cursor });
    const again = await ask(target.slug, { wait: 5, cursor });
    // Oldest first, unlike a list without a cursor.
    expect(first.paths).toEqual(["/x", "/y"]);
    expect(again.ids).toEqual(first.ids);
  }, 20_000);

  it("keeps to the kind asked for", async () => {
    const target = await endpoint("kind");
    const cursor = await begin(target.slug);
    const pending = ask(target.slug, { wait: 6, cursor, kind: "email" });
    await capture(target, ["/http"]);
    await nap(700);
    await capture(target, ["/mail"], { kind: "email", method: "EMAIL" });
    expect((await pending).paths).toEqual(["/mail"]);
  }, 20_000);

  it("ends when the client goes away", async () => {
    const target = await endpoint("leaves");
    const cursor = await begin(target.slug);
    const client = new AbortController();
    const pending = ask(target.slug, { wait: 20, cursor }, { signal: client.signal });
    await nap(500);
    client.abort();
    const answer = await pending;
    expect(answer.status).toBe(499);
    expect(answer.tookMs).toBeLessThan(3_000);
  }, 20_000);

  it("is not found once the endpoint is deleted, at once", async () => {
    const target = await endpoint("deleted");
    const cursor = await begin(target.slug);
    const pending = ask(target.slug, { wait: 20, cursor });
    await nap(2_000);
    must(await admin.from("endpoints").delete().eq("id", target.id));
    const answer = await pending;
    expect(answer.status).toBe(404);
    expect(answer.tookMs).toBeLessThan(6_000);
  }, 25_000);

  it("shows nothing that arrives after a key is revoked or an account suspended", async () => {
    const target = await endpoint("revoked");
    const revokedKey = await apiKey(ownerId);
    const cursor = await begin(target.slug);
    const pending = ask(target.slug, { wait: 9, cursor }, { key: revokedKey });
    await nap(1_500);
    must(await admin.from("api_keys").delete().eq("key_prefix", revokedKey.slice(0, 12)));
    await capture(target, ["/secret"]);
    expect(await pending).toMatchObject({ status: 401, paths: [] });

    const otherId = await account("suspended");
    const otherKey = await apiKey(otherId);
    const own = await createEndpointForUser({ userId: otherId, name: "waits suspended" });
    const held = ask(
      own.slug,
      { wait: 9, cursor: await begin(own.slug, otherKey) },
      { key: otherKey }
    );
    await nap(1_500);
    must(
      await admin.from("users").update({ suspended_at: new Date().toISOString() }).eq("id", otherId)
    );
    await capture({ id: own.id, slug: own.slug }, ["/secret"], { user_id: otherId });
    const refused = await held;
    expect(refused.paths).toEqual([]);
    expect([401, 403]).toContain(refused.status);
  }, 40_000);

  it("serves a team member until the share is withdrawn", async () => {
    const target = await endpoint("shared");
    must(
      await admin
        .from("team_endpoints")
        .insert({ team_id: teamId, endpoint_id: target.id, shared_by: ownerId })
    );
    let cursor = await begin(target.slug, memberKey);
    const first = ask(target.slug, { wait: 9, cursor }, { key: memberKey });
    await nap(1_500);
    await capture(target, ["/shared"]);
    const answer = await first;
    expect(answer.paths).toEqual(["/shared"]);

    cursor = answer.cursor!;
    const second = ask(target.slug, { wait: 9, cursor }, { key: memberKey });
    await nap(1_500);
    must(await admin.from("team_endpoints").delete().eq("endpoint_id", target.id));
    await capture(target, ["/private"]);
    expect(await second).toMatchObject({ status: 404, paths: [] });
  }, 30_000);
});
