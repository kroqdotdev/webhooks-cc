import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomInt } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { configureAgentEnv } from "./agent-helpers";

/*
 * Network blocks and per-account rate-limit overrides (migration 00119):
 * the staff routes that add, change and lift blocks and set and clear
 * overrides, the database functions behind them, the entry points a block
 * refuses (guest endpoints, agent registration, OAuth client registration,
 * the report form), the refusal counts, and an override changing an
 * account-keyed limit. Staff sign-in is stood in for as in abuse-reports:
 * the routes admit the user id in x-test-staff.
 */

configureAgentEnv();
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
type Route = Partial<Record<"GET" | "POST" | "PUT" | "PATCH" | "DELETE", Handler>>;

let routes: Record<string, Route>;
let flushHits: () => Promise<void>;
let forgetNetworkBlocks: () => void;

const ts = Date.now();
// Ranges of their own per run, so parallel or earlier runs never collide.
const V6 = `2001:db8:${randomInt(0x1000, 0xffff).toString(16)}`;
const V4 = `100.${64 + randomInt(0, 63)}.${randomInt(0, 255)}`;
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const userIds: string[] = [];
const blockIds: string[] = [];
let staffId: string;
let counter = 0;

async function createUser() {
  counter += 1;
  const { data, error } = await admin.auth.admin.createUser({
    email: `test-network-blocks-${counter}-${ts}@webhooks-test.local`,
    password: "TestPassword123!",
    email_confirm: true,
  });
  if (error) throw error;
  userIds.push(data.user!.id);
  return data.user!.id;
}

async function call(
  route: string,
  method: keyof Route,
  opts: { body?: unknown; params?: Record<string, string>; staff?: string | null; ip?: string } = {}
) {
  const staff = opts.staff === undefined ? staffId : opts.staff;
  const res = await routes[route][method]!(
    new Request("http://localhost/api/ops/blocks", {
      method,
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": opts.ip ?? "198.51.100.41",
        ...(staff ? { "x-test-staff": staff } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    { params: Promise.resolve(opts.params ?? {}) }
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function block(network: string, extra: Record<string, unknown> = {}) {
  const res = await call("blocks", "POST", {
    body: { network, reason: "Scripted guest endpoints", ...extra },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  blockIds.push(String(res.body.id));
  return String(res.body.id);
}

function from(ip: string, url: string, init: RequestInit = {}) {
  return new Request(url, {
    method: "POST",
    ...init,
    headers: {
      "cf-connecting-ip": ip,
      "user-agent": BROWSER_UA,
      "content-type": "application/json",
      ...(init.headers as Record<string, string> | undefined),
    },
  });
}

async function hits(id: string) {
  await flushHits();
  const { data, error } = await admin
    .from("network_block_hits")
    .select("surface, hits")
    .eq("block_id", id);
  if (error) throw error;
  return Object.fromEntries((data ?? []).map((row) => [row.surface, Number(row.hits)]));
}

async function audited(action: string, targetId: string) {
  const { data, error } = await admin
    .from("audit_events")
    .select("actor_user_id, target_id, target_user_id, metadata")
    .eq("action", action)
    .eq("target_id", targetId)
    .order("occurred_at", { ascending: false })
    .limit(1);
  if (error) throw error;
  return data?.[0] ?? null;
}

beforeAll(async () => {
  routes = {
    blocks: await import("@/app/api/ops/blocks/route"),
    block: await import("@/app/api/ops/blocks/[id]/route"),
    limits: await import("@/app/api/ops/accounts/[id]/rate-limits/route"),
    guest: await import("@/app/api/go/endpoint/route"),
    challenge: await import("@/app/api/agent/identity/challenge/route"),
    oauth: await import("@/app/api/oauth2/register/route"),
    report: await import("@/app/api/report/route"),
    favorite: await import("@/app/api/endpoints/[slug]/favorite/route"),
    toolSend: await import("@/app/api/tools/send/route"),
  } as unknown as Record<string, Route>;
  ({ flushHits, forgetNetworkBlocks } = await import("@/lib/network-blocks"));
  staffId = await createUser();
  const { error } = await admin.from("staff").insert({ user_id: staffId });
  if (error) throw error;
});

afterAll(async () => {
  if (blockIds.length > 0) await admin.from("network_blocks").delete().in("id", blockIds);
  await admin.from("network_blocks").delete().like("reason", `%run ${ts}%`);
  await admin.from("staff").delete().eq("user_id", staffId);
  for (const id of userIds) await admin.auth.admin.deleteUser(id);
});

describe("network blocks in the operations center", () => {
  it("are for staff only", async () => {
    expect((await call("blocks", "GET", { staff: null })).status).toBe(404);
    expect(
      (await call("blocks", "POST", { staff: null, body: { network: `${V4}.1` } })).status
    ).toBe(404);
  });

  it("refuse what is not a network, too wide a range, and a missing reason", async () => {
    const bad = await call("blocks", "POST", { body: { network: "10.0.0.0/4", reason: "Wide" } });
    expect(bad.status).toBe(400);
    expect(String(bad.body.error)).toMatch(/too wide/);
    const noReason = await call("blocks", "POST", { body: { network: `${V4}.9` } });
    expect(noReason.status).toBe(400);
    const past = await call("blocks", "POST", {
      body: { network: `${V4}.9`, reason: "Past end", expiresAt: "2020-01-01T00:00:00Z" },
    });
    expect(past.status).toBe(400);
  });

  it("add a block once, list it with the caller's own address, and audit it", async () => {
    const id = await block(`${V6}::77/48`, { surfaces: ["guest_endpoints", "reports"] });
    const again = await call("blocks", "POST", {
      body: { network: `${V6}::/48`, reason: "Twice" },
    });
    expect(again.status).toBe(409);

    const list = await call("blocks", "GET", { ip: "198.51.100.42" });
    expect(list.status).toBe(200);
    expect(list.body.you).toBe("198.51.100.42");
    const listed = (list.body.live as { id: string; network: string; surfaces: string[] }[]).find(
      (b) => b.id === id
    );
    expect(listed?.network).toBe(`${V6}::/48`);
    expect(listed?.surfaces).toEqual(["guest_endpoints", "reports"]);

    const event = await audited("ops.network_block_added", `${V6}::/48`);
    expect(event?.actor_user_id).toBe(staffId);
  });

  it("refuse guest endpoints, agent and OAuth registration, and the report form from the range", async () => {
    const id = await block(`${V4}.0/24`);
    const inside = `${V4}.200`;
    const outside = `${V4.split(".").slice(0, 2).join(".")}.${(Number(V4.split(".")[2]) + 1) % 256}.5`;

    const guest = await routes.guest.POST!(from(inside, "https://webhooks.cc/api/go/endpoint"), {
      params: Promise.resolve({}),
    });
    expect(guest.status).toBe(403);
    expect(((await guest.json()) as { code: string }).code).toBe("network_blocked");

    const challenge = await routes.challenge.POST!(
      from(inside, "https://webhooks.cc/api/agent/identity/challenge", { body: "{}" }),
      { params: Promise.resolve({}) }
    );
    expect(challenge.status).toBe(403);
    expect(await challenge.json()).toMatchObject({
      error: "access_denied",
      code: "network_blocked",
    });

    const oauth = await routes.oauth.POST!(
      from(inside, "https://webhooks.cc/api/oauth2/register", {
        body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:33418/callback"] }),
      }),
      { params: Promise.resolve({}) }
    );
    expect(oauth.status).toBe(403);
    expect(await oauth.json()).toMatchObject({ error: "access_denied", code: "network_blocked" });

    const report = await routes.report.POST!(
      from(inside, "https://webhooks.cc/api/report", {
        body: JSON.stringify({ url: "https://example.com", kind: "spam", details: "Spam." }),
      }),
      { params: Promise.resolve({}) }
    );
    expect(report.status).toBe(403);
    expect(((await report.json()) as { error: string }).error).toMatch(/support@webhooks.cc/);

    // Outside the range, the same guest request goes through.
    const allowed = await routes.guest.POST!(from(outside, "https://webhooks.cc/api/go/endpoint"), {
      params: Promise.resolve({}),
    });
    expect(allowed.status).toBe(200);
    const { slug } = (await allowed.json()) as { slug?: string };
    expect(slug).toEqual(expect.any(String));
    await admin.from("endpoints").delete().eq("slug", slug!);

    expect(await hits(id)).toEqual({
      guest_endpoints: 1,
      agent_registration: 1,
      oauth_registration: 1,
      reports: 1,
    });
  });

  it("refuse only on the surfaces chosen", async () => {
    const id = await block(`${V6}:1::/64`, { surfaces: ["reports"] });
    const ip = `${V6}:1::5`;
    const guest = await routes.guest.POST!(from(ip, "https://webhooks.cc/api/go/endpoint"), {
      params: Promise.resolve({}),
    });
    // The /48 above refuses guest endpoints for the whole range; this /64
    // inside it only adds reports, and the narrowest block is the one counted.
    expect(guest.status).toBe(403);
    const report = await routes.report.POST!(
      from(ip, "https://webhooks.cc/api/report", {
        body: JSON.stringify({ url: "https://example.com", kind: "spam", details: "Spam." }),
      }),
      { params: Promise.resolve({}) }
    );
    expect(report.status).toBe(403);
    const challenge = await routes.challenge.POST!(
      from(ip, "https://webhooks.cc/api/agent/identity/challenge", { body: "{}" }),
      { params: Promise.resolve({}) }
    );
    expect(challenge.status).toBe(200);
    expect((await hits(id)).reports).toBe(1);
  });

  it("change a block's end, and stop refusing once it has passed or it is lifted", async () => {
    const id = await block(`${V6}:2::9`, { surfaces: ["agent_registration"] });
    const blocked = () =>
      routes.challenge.POST!(
        from(`${V6}:2::9`, "https://webhooks.cc/api/agent/identity/challenge", { body: "{}" }),
        { params: Promise.resolve({}) }
      );
    expect((await blocked()).status).toBe(403);

    const soon = new Date(Date.now() + 90_000).toISOString();
    const changed = await call("block", "PATCH", { params: { id }, body: { expiresAt: soon } });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    const { data: row } = await admin
      .from("network_blocks")
      .select("expires_at")
      .eq("id", id)
      .single();
    expect(new Date(row!.expires_at!).getTime()).toBe(new Date(soon).getTime());
    const changeEvent = await audited("ops.network_block_changed", `${V6}:2::9/128`);
    expect((changeEvent?.metadata as { block: string }).block).toBe(id);

    // The route refuses an end in the past or too close to now.
    expect(
      (
        await call("block", "PATCH", {
          params: { id },
          body: { expiresAt: "2020-01-01T00:00:00Z" },
        })
      ).status
    ).toBe(400);
    // Expiry is checked on every match, not only when the list is read: warm
    // the cache with an end three seconds out (set in the database, as the
    // route refuses one that close), then drop the end from the row, so a
    // read in between would keep refusing. Past the end the cached copy
    // must stop refusing without a read.
    await admin
      .from("network_blocks")
      .update({ expires_at: new Date(Date.now() + 3_000).toISOString() })
      .eq("id", id);
    forgetNetworkBlocks();
    expect((await blocked()).status).toBe(403);
    await admin.from("network_blocks").update({ expires_at: null }).eq("id", id);
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect((await blocked()).status).toBe(200);
    // Now past its end in the database too, as the next test step needs.
    await admin
      .from("network_blocks")
      .update({ expires_at: new Date(Date.now() - 1000).toISOString() })
      .eq("id", id);
    forgetNetworkBlocks();

    // Adding the same network again closes the expired row and opens a new one.
    const again = await block(`${V6}:2::9`, { surfaces: ["agent_registration"] });
    expect(again).not.toBe(id);
    const { data: old } = await admin
      .from("network_blocks")
      .select("ended_at")
      .eq("id", id)
      .single();
    expect(old?.ended_at).not.toBeNull();
    expect((await blocked()).status).toBe(403);

    expect((await call("block", "DELETE", { params: { id: again }, body: {} })).status).toBe(400);
    const lifted = await call("block", "DELETE", {
      params: { id: again },
      body: { reason: "Their office moved" },
    });
    expect(lifted.status).toBe(200);
    expect((await blocked()).status).toBe(200);
    expect(
      (await call("block", "DELETE", { params: { id: again }, body: { reason: "Twice" } })).status
    ).toBe(404);
    expect(
      (await call("block", "PATCH", { params: { id: again }, body: { expiresAt: null } })).status
    ).toBe(404);
    const liftEvent = await audited("ops.network_block_lifted", `${V6}:2::9/128`);
    expect(liftEvent?.actor_user_id).toBe(staffId);

    const list = await call("blocks", "GET");
    const ended = (list.body.ended as { id: string; endReason: string | null }[]).find(
      (b) => b.id === again
    );
    expect(ended?.endReason).toBe("Their office moved");
  });

  it("audit the end each of two changes at once really replaced", async () => {
    const id = await block(`${V6}:6::1`, { surfaces: ["reports"] });
    const one = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const two = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const results = await Promise.all([
      call("block", "PATCH", { params: { id }, body: { expiresAt: one } }),
      call("block", "PATCH", { params: { id }, body: { expiresAt: two } }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    const { data, error } = await admin
      .from("audit_events")
      .select("metadata")
      .eq("action", "ops.network_block_changed")
      .eq("target_id", `${V6}:6::1/128`);
    if (error) throw error;
    const changes = (data ?? []).map(
      (row) => row.metadata as { expires_at: string; previous_expires_at: string | null }
    );
    expect(changes).toHaveLength(2);
    // One replaced no end; the other replaced exactly the end the first set.
    const first = changes.find((c) => c.previous_expires_at === null);
    const second = changes.find((c) => c.previous_expires_at !== null);
    expect(first).toBeDefined();
    expect(Date.parse(second!.previous_expires_at!)).toBe(Date.parse(first!.expires_at));
  });

  it("list every open block and all its refusals past the database's row cap", async () => {
    const { listNetworkBlocks } = await import("@/lib/network-blocks/ops");
    const bulk = Array.from({ length: 1_005 }, (_, i) => ({
      network: `${V6}:5:${i.toString(16)}::/96`,
      surfaces: ["reports"],
      reason: `Bulk, run ${ts}`,
      created_by: staffId,
    }));
    const ids: string[] = [];
    for (let i = 0; i < bulk.length; i += 500) {
      const { data, error } = await admin
        .from("network_blocks")
        .insert(bulk.slice(i, i + 500))
        .select("id");
      if (error) throw error;
      ids.push(...(data ?? []).map((row) => row.id as string));
    }
    // 30 blocks refused on five entry points on each of 7 days: 1,050 rows.
    const surfaces = [
      "guest_endpoints",
      "agent_registration",
      "oauth_registration",
      "reports",
      "guest_captures",
    ];
    const counted = ids.slice(0, 30);
    const entries = counted.flatMap((blockId) =>
      surfaces.flatMap((surface) =>
        Array.from({ length: 7 }, (_, day) => ({
          block_id: blockId,
          surface,
          hits: 1,
          last_hit_at: new Date(Date.now() - day * 86_400_000).toISOString(),
        }))
      )
    );
    // And one filed under tomorrow, which is not this week's.
    entries.push({
      block_id: counted[0],
      surface: "reports",
      hits: 100,
      last_hit_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    });
    const { error: hitError } = await admin.rpc("network_block_hits_add", { p_hits: entries });
    if (hitError) throw hitError;

    const { live } = await listNetworkBlocks();
    const listed = new Map(live.map((b) => [b.id, b]));
    expect(ids.every((blockId) => listed.has(blockId))).toBe(true);
    for (const blockId of counted) {
      expect(listed.get(blockId)?.hits7d).toBe(35);
      expect(listed.get(blockId)?.hitsToday).toBe(5);
    }
  }, 60_000);
});

/*
 * Guest captures are refused by the receiver from its own in-memory copy of
 * the blocks, read every NETWORK_BLOCKS_REFRESH_SECS (15 by default), so the
 * test waits for the receiver to pick the block up, probing a guest endpoint
 * of its own: each probe before the block applies is a capture, and must not
 * spend the quota of the endpoint the checks after it send to.
 */
const RECEIVER_URL = process.env.NEXT_PUBLIC_WEBHOOK_URL ?? "http://localhost:3001";

describe("guest captures through the receiver", () => {
  it("refuse a guest endpoint's senders in the range, and never an account's endpoint", async () => {
    const owner = await createUser();
    const range = `${V4.split(".").slice(0, 2).join(".")}.${(Number(V4.split(".")[2]) + 2) % 256}`;
    const inside = `${range}.9`;
    const outside = `${range.split(".").slice(0, 2).join(".")}.${(Number(range.split(".")[2]) + 1) % 256}.9`;
    const guestSlug = `nb-guest-${ts}`;
    const probeSlug = `nb-probe-${ts}`;
    const ownedSlug = `nb-owned-${ts}`;
    for (const slug of [guestSlug, probeSlug]) {
      const { error: guestError } = await admin.from("endpoints").insert({
        slug,
        name: "guest",
        is_ephemeral: true,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
      if (guestError) throw guestError;
    }
    const { error: ownedError } = await admin
      .from("endpoints")
      .insert({ slug: ownedSlug, user_id: owner, name: "owned" });
    if (ownedError) throw ownedError;

    try {
      const id = await block(`${range}.0/24`, { surfaces: ["guest_captures"] });
      const send = (slug: string, ip: string) =>
        fetch(`${RECEIVER_URL}/w/${slug}/hook`, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": ip },
          body: JSON.stringify({ run: ts }),
        });

      // The receiver reads the blocks again within its refresh interval: up
      // to 15 probes a second apart, inside a guest endpoint's 25 captures.
      let ready = false;
      for (let attempt = 0; attempt < 24 && !ready; attempt += 1) {
        ready = (await send(probeSlug, inside)).status === 403;
        if (!ready) await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      expect(ready, "the receiver never refused the blocked sender").toBe(true);
      const refused = await send(guestSlug, inside);
      expect(refused.status).toBe(403);
      const body = (await refused.json()) as { error: string; message: string };
      expect(body.error).toBe("network_blocked");
      expect((body as { code?: string }).code).toBe("network_blocked");
      expect(body.message).toMatch(/support@webhooks.cc/);

      // The same network still reaches an endpoint that belongs to an account,
      // and another network still reaches the guest endpoint.
      expect((await send(ownedSlug, inside)).status).toBe(200);
      expect((await send(guestSlug, outside)).status).toBe(200);

      // Claimed into an account meanwhile (the receiver's cached guest key
      // does not hear of it), the endpoint takes the blocked network's
      // captures at once: the receiver looks a cached key up before refusing.
      const { error: claimError } = await admin
        .from("endpoints")
        .update({ user_id: owner, is_ephemeral: false, expires_at: null })
        .eq("slug", guestSlug);
      if (claimError) throw claimError;
      expect((await send(guestSlug, inside)).status).toBe(200);

      // The receiver adds its count on its next refresh.
      let counted = 0;
      for (let attempt = 0; attempt < 40 && counted === 0; attempt += 1) {
        const { data } = await admin
          .from("network_block_hits")
          .select("hits")
          .eq("block_id", id)
          .eq("surface", "guest_captures");
        counted = (data ?? []).reduce((sum, row) => sum + Number(row.hits), 0);
        if (counted === 0) await new Promise((resolve) => setTimeout(resolve, 500));
      }
      expect(counted).toBeGreaterThanOrEqual(1);
    } finally {
      await admin.from("endpoints").delete().in("slug", [guestSlug, probeSlug, ownedSlug]);
    }
  }, 60_000);
});

describe("the free webhook sender (migration 00122)", () => {
  /** A send the route would make, from `ip`, posted from our own page. */
  async function toolSend(ip: string, url: string) {
    const { webhooksOrigin } = await import("@/lib/site");
    return routes.toolSend.POST!(
      from(ip, "https://webhooks.cc/api/tools/send", {
        headers: { origin: webhooksOrigin() },
        body: JSON.stringify({
          tool: "webhook-sender",
          method: "POST",
          url,
          headers: [],
          body: "{}",
        }),
      }),
      { params: Promise.resolve({}) }
    );
  }

  it("refuses a network blocked from it, and counts the refusal", async () => {
    const id = await block(`${V6}:7::/64`, { surfaces: ["tools_send"] });
    forgetNetworkBlocks();
    const refused = await toolSend(`${V6}:7::9`, "https://example.com/hook");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "network_blocked" });
    expect(await hits(id)).toEqual({ tools_send: 1 });
  });

  it("refuses a send to a guest capture URL from a network blocked from guest captures, never an account's", async () => {
    const guestSlug = `nb-send-guest-${ts}`;
    const ownedSlug = `nb-send-owned-${ts}`;
    const owner = await createUser();
    const { error: guestError } = await admin.from("endpoints").insert({
      slug: guestSlug,
      name: "guest",
      is_ephemeral: true,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    if (guestError) throw guestError;
    const { error: ownedError } = await admin
      .from("endpoints")
      .insert({ slug: ownedSlug, user_id: owner, name: "owned" });
    if (ownedError) throw ownedError;
    try {
      const id = await block(`${V6}:8::/64`, { surfaces: ["guest_captures"] });
      forgetNetworkBlocks();
      const receiver = process.env.NEXT_PUBLIC_WEBHOOK_URL ?? "https://go.webhooks.cc";
      const refused = await toolSend(`${V6}:8::9`, `${receiver}/w/${guestSlug}`);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ code: "network_blocked" });
      expect(await hits(id)).toEqual({ guest_captures: 1 });
      // An account's endpoint is never refused by a block; the send goes out
      // (whatever the receiver then answers).
      const owned = await toolSend(`${V6}:8::9`, `${receiver}/w/${ownedSlug}`);
      expect((await owned.json()).code).not.toBe("network_blocked");
    } finally {
      await admin.from("endpoints").delete().in("slug", [guestSlug, ownedSlug]);
    }
  }, 30_000);

  it("is among the surfaces a new block refuses by default", async () => {
    const id = await block(`${V6}:9::/64`);
    const { data } = await admin.from("network_blocks").select("surfaces").eq("id", id).single();
    expect(data?.surfaces).toContain("tools_send");
  });

  it("pauses for everyone behind its switch, and says so", async () => {
    const { resetSwitchCache } = await import("@/lib/ops/switches");
    const set = async (off: boolean) => {
      const { error } = await admin.from("ops_switches").update({ off }).eq("name", "tools_send");
      if (error) throw error;
      resetSwitchCache();
    };
    try {
      await set(true);
      const paused = await toolSend(`${V6}:a::9`, "https://example.com/hook");
      expect(paused.status).toBe(503);
      expect(await paused.json()).toMatchObject({ code: "paused" });
      const status = await routes.toolSend.GET!(new Request("https://webhooks.cc/api/tools/send"), {
        params: Promise.resolve({}),
      });
      expect(await status.json()).toEqual({ paused: true });
    } finally {
      await set(false);
    }
    const status = await routes.toolSend.GET!(new Request("https://webhooks.cc/api/tools/send"), {
      params: Promise.resolve({}),
    });
    expect(await status.json()).toEqual({ paused: false });
  });
});

describe("the network block functions", () => {
  it("refuse an end in the past and a second live block on one network", async () => {
    const past = await admin.rpc("ops_network_block_add", {
      p_network: `${V6}:3::/64`,
      p_surfaces: ["reports"],
      p_reason: `Past end, run ${ts}`,
      p_expires_at: "2020-01-01T00:00:00Z",
      p_staff: staffId,
    });
    expect(past.error?.code).toBe("22023");
    const first = await admin.rpc("ops_network_block_add", {
      p_network: `${V6}:3::/64`,
      p_surfaces: ["reports"],
      p_reason: `First, run ${ts}`,
      p_expires_at: null,
      p_staff: staffId,
    });
    expect(first.error).toBeNull();
    const second = await admin.rpc("ops_network_block_add", {
      p_network: `${V6}:3::/64`,
      p_surfaces: ["reports"],
      p_reason: `Second, run ${ts}`,
      p_expires_at: null,
      p_staff: staffId,
    });
    expect(second.error?.code).toBe("23505");
  });

  it("add hit counts per day and surface, and skip unknown blocks and surfaces", async () => {
    const id = await block(`${V6}:4::/64`, { surfaces: ["reports"] });
    const now = new Date().toISOString();
    const add = (rows: unknown[]) => admin.rpc("network_block_hits_add", { p_hits: rows });
    expect(
      (
        await add([
          { block_id: id, surface: "reports", hits: 3, last_hit_at: now },
          { block_id: id, surface: "nonsense", hits: 5, last_hit_at: now },
          {
            block_id: "00000000-0000-4000-8000-000000000000",
            surface: "reports",
            hits: 5,
            last_hit_at: now,
          },
        ])
      ).error
    ).toBeNull();
    expect(
      (await add([{ block_id: id, surface: "reports", hits: 2, last_hit_at: now }])).error
    ).toBeNull();
    expect(await hits(id)).toEqual({ reports: 5 });
  });

  it("are not callable by client roles", async () => {
    const anon = createClient(
      process.env.SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        auth: { autoRefreshToken: false, persistSession: false },
      }
    );
    const { error } = await anon.rpc("network_block_hits_add", { p_hits: [] });
    expect(error).not.toBeNull();
    const { data } = await anon.from("network_blocks").select("id").limit(1);
    expect(data ?? []).toEqual([]);
  });
});

describe("rate-limit overrides", () => {
  it("are set, listed, applied to the account's own limits, and cleared, with audit events", async () => {
    const userId = await createUser();
    const { generateApiKey, hashApiKey } = await import("@/lib/supabase/api-keys");
    const { createEndpointForUser } = await import("@/lib/supabase/endpoints");
    const apiKey = generateApiKey();
    await admin.from("api_keys").insert({
      user_id: userId,
      key_hash: hashApiKey(apiKey),
      key_prefix: apiKey.slice(0, 12),
      name: "Rate limit override test",
    });
    const endpoint = await createEndpointForUser({ userId, name: "Limits" });

    expect((await call("limits", "GET", { params: { id: userId }, staff: null })).status).toBe(404);
    const bad = await call("limits", "POST", {
      params: { id: userId },
      body: { family: "endpoints", multiplier: 1, reason: "Same" },
    });
    expect(bad.status).toBe(400);
    expect(
      (
        await call("limits", "POST", {
          params: { id: "00000000-0000-4000-8000-000000000000" },
          body: { family: "endpoints", multiplier: 2, reason: "Nobody" },
        })
      ).status
    ).toBe(404);

    const set = await call("limits", "POST", {
      params: { id: userId },
      body: { family: "endpoints", multiplier: 0.1, reason: "Hammering the favourite route" },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const list = await call("limits", "GET", { params: { id: userId } });
    const overrides = list.body.overrides as {
      family: string;
      multiplier: number;
      ended: boolean;
    }[];
    expect(overrides).toEqual([
      expect.objectContaining({ family: "endpoints", multiplier: 0.1, ended: false }),
    ]);
    const setEvent = await audited("ops.rate_limit_set", "endpoints");
    expect(setEvent?.target_user_id).toBe(userId);

    // The favourite route allows 60 a minute; a tenth of that is 6.
    const favorite = () =>
      routes.favorite.PUT!(
        new Request(`http://localhost/api/endpoints/${endpoint.slug}/favorite`, {
          method: "PUT",
          headers: { authorization: `Bearer ${apiKey}` },
        }),
        { params: Promise.resolve({ slug: endpoint.slug }) }
      );
    const first = await favorite();
    expect(first.status).toBe(200);
    expect(first.headers.get("x-ratelimit-limit")).toBe("6");
    for (let i = 0; i < 5; i++) expect((await favorite()).status).toBe(200);
    expect((await favorite()).status).toBe(429);

    const cleared = await call("limits", "DELETE", {
      params: { id: userId },
      body: { family: "endpoints", reason: "Back to normal" },
    });
    expect(cleared.body).toEqual({ ok: true, cleared: true });
    const clearedAgain = await call("limits", "DELETE", {
      params: { id: userId },
      body: { family: "endpoints", reason: "Back to normal" },
    });
    expect(clearedAgain.body).toEqual({ ok: true, cleared: false });
    expect((await audited("ops.rate_limit_cleared", "endpoints"))?.target_user_id).toBe(userId);

    // The route forgot this process's overrides itself.
    const back = await favorite();
    expect(back.headers.get("x-ratelimit-limit")).toBe("60");
  });
});
