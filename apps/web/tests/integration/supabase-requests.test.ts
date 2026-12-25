import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { heldIdKey } from "@/lib/recent-requests";
import { createEndpointForUser } from "@/lib/supabase/endpoints";
import {
  clearRequestsForEndpointByUser,
  getRequestByIdForUser,
  listPaginatedRequestsForEndpointByUser,
  listRequestChangesForEndpointByUser,
  listRequestsForEndpointByUser,
} from "@/lib/supabase/requests";

if (!process.env.SUPABASE_URL) throw new Error("SUPABASE_URL env var required");
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

if (!SERVICE_ROLE_KEY) {
  throw new Error("SUPABASE_SERVICE_ROLE_KEY env var required for integration tests");
}

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const TEST_EMAIL = `test-requests-${Date.now()}@webhooks-test.local`;
const TEST_PASSWORD = "TestPassword123!";

let testUserId: string;
let testEndpointId: string;
let testEndpointSlug: string;

async function insertRequest(path: string, receivedAt: number) {
  const { data, error } = await admin
    .from("requests")
    .insert({
      endpoint_id: testEndpointId,
      user_id: testUserId,
      method: "POST",
      path,
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
      query_params: { page: "1" },
      content_type: "application/json",
      ip: "127.0.0.1",
      size: 11,
      received_at: new Date(receivedAt).toISOString(),
    })
    .select("id")
    .single();

  if (error) {
    throw error;
  }

  return data.id;
}

describe("Supabase Requests Integration", () => {
  beforeAll(async () => {
    const { data, error } = await admin.auth.admin.createUser({
      email: TEST_EMAIL,
      password: TEST_PASSWORD,
      email_confirm: true,
      user_metadata: {
        full_name: "Requests Test User",
      },
    });

    if (error) {
      throw error;
    }

    testUserId = data.user!.id;

    const endpoint = await createEndpointForUser({
      userId: testUserId,
      name: "Requests Endpoint",
    });

    testEndpointId = endpoint.id;
    testEndpointSlug = endpoint.slug;
  });

  afterAll(async () => {
    if (testUserId) {
      await admin.auth.admin.deleteUser(testUserId);
    }
  });

  it("lists and fetches retained requests for an owned endpoint", async () => {
    const recentId = await insertRequest("/recent", Date.now() - 60_000);
    await insertRequest("/too-old", Date.now() - 8 * 24 * 60 * 60 * 1000);

    const listed = await listRequestsForEndpointByUser({
      userId: testUserId,
      slug: testEndpointSlug,
      limit: 10,
    });

    expect(listed).toHaveLength(1);
    expect(listed?.[0].id).toBe(recentId);
    expect(listed?.[0].endpointId).toBe(testEndpointId);
    expect(listed?.[0].queryParams).toEqual({ page: "1" });
    expect(listed?.[0].detectedProvider).toBeNull();
    expect(listed?.[0].detectedEvent).toBeNull();

    const fetched = await getRequestByIdForUser(testUserId, recentId);
    expect(fetched?.path).toBe("/recent");
    expect(fetched?.contentType).toBe("application/json");
    expect(fetched?.detectedProvider).toBeNull();
    expect(fetched?.detectedEvent).toBeNull();
  });

  it("derives detected provider and event from stored request headers/body", async () => {
    await clearRequestsForEndpointByUser({
      userId: testUserId,
      slug: testEndpointSlug,
    });

    const { data, error } = await admin
      .from("requests")
      .insert({
        endpoint_id: testEndpointId,
        user_id: testUserId,
        method: "POST",
        path: "/stripe",
        headers: { "stripe-signature": "t=123,v1=abc" },
        body: '{"type":"checkout.session.completed"}',
        query_params: {},
        content_type: "application/json",
        ip: "127.0.0.1",
        size: 37,
        received_at: new Date().toISOString(),
      })
      .select("id")
      .single();

    if (error) {
      throw error;
    }

    const request = await getRequestByIdForUser(testUserId, data.id);
    expect(request?.detectedProvider).toBe("stripe");
    expect(request?.detectedEvent).toBe("checkout.session.completed");
  });

  it("leaves bodies out of every list when asked, and claims nothing the bodies would deny", async () => {
    const make = (path: string, headers: Record<string, string>, body: string, extra = {}) => ({
      endpoint_id: testEndpointId,
      user_id: testUserId,
      method: "POST",
      path,
      headers,
      body,
      body_raw: null,
      content_type: "application/json",
      ip: "127.0.0.1",
      size: body.length,
      received_at: new Date().toISOString(),
      live_response: null,
      ...extra,
    });
    const live = {
      status: 201,
      headers: { "x-app": "1" },
      body: "local answer",
      bodyTruncated: false,
      bodyEncoding: "utf8",
      ms: 12,
      outcome: "answered",
    };
    const { error } = await admin.from("requests").insert([
      make("/no-body/stripe", { "stripe-signature": "t=1,v1=abc" }, '{"type":"invoice.paid"}'),
      // Meta signs with GitHub's header, Resend sends Clerk's.
      make("/no-body/meta", { "x-hub-signature-256": "x" }, '{"object":"page","entry":[]}'),
      make(
        "/no-body/resend",
        { "svix-id": "1" },
        '{"type":"email.sent","created_at":"2026-01-01"}',
        { live_response: live }
      ),
      make("/no-body/plain", {}, '{"a":1}'),
    ]);
    expect(error).toBeNull();

    const input = { userId: testUserId, slug: testEndpointSlug };
    const [full, light, changes, page] = await Promise.all([
      listRequestsForEndpointByUser(input),
      listRequestsForEndpointByUser({ ...input, bodies: false }),
      listRequestChangesForEndpointByUser({ ...input, bodies: false, held: new Set() }),
      listPaginatedRequestsForEndpointByUser({ ...input, bodies: false }),
    ]);
    const answers = JSON.parse(JSON.stringify([light, page!.items, changes!.requests]));
    for (const list of answers as Record<string, unknown>[][]) {
      expect(list.map((r) => r.id).sort()).toEqual(full!.map((r) => r.id).sort());
      for (const request of list) {
        const { detectedProvider, detectedEvent, body, bodyRaw, liveResponse, ...rest } =
          full!.find((r) => r.id === request.id)!;
        expect([body, bodyRaw].some(Boolean)).toBe(true);
        const { detectedProvider: named, liveResponse: answered, bodyOmitted, ...others } = request;
        expect(others).toEqual(JSON.parse(JSON.stringify(rest)));
        expect(bodyOmitted).toBe(true);
        if (named !== undefined) expect(named).toBe(detectedProvider);
        expect(request).not.toHaveProperty("detectedEvent");
        expect(detectedEvent === undefined).toBe(false);
        const answer: Record<string, unknown> = { ...liveResponse };
        delete answer.body;
        expect(answered).toEqual(liveResponse ? answer : null);
      }
      const at = (path: string) => list.find((r) => r.path === path)!;
      expect(at("/no-body/stripe").detectedProvider).toBe("stripe");
      expect(at("/no-body/meta")).not.toHaveProperty("detectedProvider");
      expect(at("/no-body/resend")).not.toHaveProperty("detectedProvider");
      expect(at("/no-body/resend").liveResponse).toMatchObject({ status: 201, ms: 12 });
      expect(at("/no-body/plain")).not.toHaveProperty("detectedProvider");
    }
    const held = full!.find((r) => r.path === "/no-body/meta")!;
    expect(held.detectedProvider).toBe("meta");
  });

  it("paginates requests with an opaque cursor", async () => {
    await clearRequestsForEndpointByUser({
      userId: testUserId,
      slug: testEndpointSlug,
    });

    await insertRequest("/one", Date.now() - 1_000);
    await insertRequest("/two", Date.now() - 2_000);
    await insertRequest("/three", Date.now() - 3_000);

    const firstPage = await listPaginatedRequestsForEndpointByUser({
      userId: testUserId,
      slug: testEndpointSlug,
      limit: 2,
    });

    expect(firstPage?.items).toHaveLength(2);
    expect(firstPage?.hasMore).toBe(true);
    expect(firstPage?.cursor).toBeTruthy();

    const secondPage = await listPaginatedRequestsForEndpointByUser({
      userId: testUserId,
      slug: testEndpointSlug,
      limit: 2,
      cursor: firstPage?.cursor,
    });

    expect(secondPage?.items).toHaveLength(1);
    expect(secondPage?.hasMore).toBe(false);
    expect(secondPage?.items[0]?.path).toBe("/three");
  });

  it("keeps pages exact when requests arrive or are deleted between pages", async () => {
    await clearRequestsForEndpointByUser({ userId: testUserId, slug: testEndpointSlug });
    const now = Date.now();
    const ids: Record<string, string> = {};
    for (const [index, path] of ["/a", "/b", "/c", "/d", "/e"].entries()) {
      ids[path] = await insertRequest(path, now - (index + 1) * 1_000);
    }
    const page = (cursor?: string) =>
      listPaginatedRequestsForEndpointByUser({
        userId: testUserId,
        slug: testEndpointSlug,
        limit: 2,
        cursor,
      });

    const first = await page();
    expect(first?.items.map((item) => item.path)).toEqual(["/a", "/b"]);

    // A deletion above the cursor: an offset cursor would skip /c.
    const { error } = await admin.from("requests").delete().eq("id", ids["/a"]);
    expect(error).toBeNull();
    const second = await page(first?.cursor);
    expect(second?.items.map((item) => item.path)).toEqual(["/c", "/d"]);

    // New requests at the top: an offset cursor would repeat /d.
    await insertRequest("/new", now);
    await insertRequest("/newer", now + 1_000);
    const third = await page(second?.cursor);
    expect(third?.items.map((item) => item.path)).toEqual(["/e"]);
    expect(third?.hasMore).toBe(false);
  });

  it("still reads an offset cursor written before keyset cursors", async () => {
    await clearRequestsForEndpointByUser({ userId: testUserId, slug: testEndpointSlug });
    const now = Date.now();
    await insertRequest("/x", now - 1_000);
    await insertRequest("/y", now - 2_000);
    await insertRequest("/z", now - 3_000);
    const legacy = Buffer.from(JSON.stringify({ offset: 1, cutoff: 0 })).toString("base64url");
    const result = await listPaginatedRequestsForEndpointByUser({
      userId: testUserId,
      slug: testEndpointSlug,
      limit: 1,
      cursor: legacy,
    });
    expect(result?.items.map((item) => item.path)).toEqual(["/y"]);
    // The next cursor is a keyset one and carries on from there.
    const next = await listPaginatedRequestsForEndpointByUser({
      userId: testUserId,
      slug: testEndpointSlug,
      limit: 1,
      cursor: result?.cursor,
    });
    expect(next?.items.map((item) => item.path)).toEqual(["/z"]);
  });

  it("refuses a cursor whose position is not a timestamp and a uuid", async () => {
    const forged = Buffer.from(
      JSON.stringify({
        at: "2026-01-01T00:00:00Z,id.not.is.null",
        id: "00000000-0000-0000-0000-000000000000",
        cutoff: 0,
      })
    ).toString("base64url");
    await expect(
      listPaginatedRequestsForEndpointByUser({
        userId: testUserId,
        slug: testEndpointSlug,
        cursor: forged,
      })
    ).rejects.toThrow("invalid_cursor");
  });

  it("answers with only what the caller does not hold, and what changed on the rest", async () => {
    await clearRequestsForEndpointByUser({ userId: testUserId, slug: testEndpointSlug });
    const now = Date.now();
    const input = { userId: testUserId, slug: testEndpointSlug, limit: 3 };
    const changes = async (ids: string[]) =>
      (await listRequestChangesForEndpointByUser({ ...input, held: new Set(ids.map(heldIdKey)) }))!;
    // Whatever is held, the page named is the one a full read gives.
    const expectSamePage = async (named: { id: string }[]) =>
      expect(named.map((head) => head.id)).toEqual(
        (await listRequestsForEndpointByUser(input))!.map((record) => record.id)
      );

    const signed = await insertRequest("/signed", now - 5_000);
    const live = await insertRequest("/live", now - 4_000);
    const nothingHeld = await changes([]);
    expect(nothingHeld.requests).toHaveLength(2);
    expect(nothingHeld.recent).toEqual([
      { id: live, receivedAt: now - 4_000 },
      { id: signed, receivedAt: now - 5_000 },
    ]);
    expect((await changes([live, signed])).requests).toEqual([]);

    // Written after the insert: a signature result, and a live capture's answer.
    await admin
      .from("requests")
      .update({ signature_verified: true, signing_provider: "stripe" })
      .eq("id", signed);
    const { error: liveError } = await admin.rpc("record_live_response", {
      p_request_id: live,
      p_status: 201,
      p_headers: {},
      p_body: "made",
      p_body_truncated: false,
      p_ms: 5,
    });
    expect(liveError).toBeNull();
    const updated = await changes([live, signed]);
    expect(updated.requests).toEqual([]);
    expect(updated.recent).toEqual([
      { id: live, receivedAt: now - 4_000, responseStatus: 201, liveOutcome: "answered" },
      {
        id: signed,
        receivedAt: now - 5_000,
        signatureVerified: true,
        signingProvider: "stripe",
      },
    ]);

    // One that committed late, between two that are held, comes in full.
    const late = await insertRequest("/late", now - 4_500);
    const withLate = await changes([live, signed]);
    expect(withLate.requests.map((record) => record.path)).toEqual(["/late"]);
    expect(withLate.requests[0].body).toBe('{"ok":true}');
    await expectSamePage(withLate.recent);

    // More than a page arrived: the page moves on, and the deleted are gone.
    await insertRequest("/newer", now - 1_000);
    await insertRequest("/newest", now - 500);
    await admin.from("requests").delete().eq("id", live);
    const moved = await changes([live, late, signed]);
    expect(moved.requests.map((record) => record.path).sort()).toEqual(["/newer", "/newest"]);
    expect(moved.recent.map((head) => head.id)).not.toContain(live);
    await expectSamePage(moved.recent);

    await clearRequestsForEndpointByUser({ userId: testUserId, slug: testEndpointSlug });
    expect(await changes([late, signed])).toEqual({ recent: [], requests: [] });
  });

  it("gives an email's parse result to a caller that holds the email", async () => {
    await clearRequestsForEndpointByUser({ userId: testUserId, slug: testEndpointSlug });
    const id = await insertRequest("/", Date.now() - 1_000);
    await admin.from("requests").update({ kind: "email", email: {} }).eq("id", id);
    // Claimed until later, so a parse worker running on this database leaves it alone.
    const { error } = await admin.from("request_parses").insert({
      request_id: id,
      endpoint_id: testEndpointId,
      status: "pending",
      locked_until: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(error).toBeNull();
    const input = { userId: testUserId, slug: testEndpointSlug, held: new Set([heldIdKey(id)]) };
    const pending = await listRequestChangesForEndpointByUser(input);
    expect(pending?.recent[0].parsed).toBeNull();

    await admin
      .from("request_parses")
      .update({
        status: "done",
        summary: { status: "matched", layout: { id: "l1", name: "Orders" }, fields: {}, pages: 0 },
      })
      .eq("request_id", id);
    const done = await listRequestChangesForEndpointByUser(input);
    expect(done?.requests).toEqual([]);
    expect(done?.recent[0].parsed?.layout?.name).toBe("Orders");
    const [full] = (await listRequestsForEndpointByUser(input))!;
    expect(done?.recent[0].parsed).toEqual(full.parsed);
  });

  it("clears endpoint requests and reports the delete count", async () => {
    await clearRequestsForEndpointByUser({
      userId: testUserId,
      slug: testEndpointSlug,
    });

    await insertRequest("/delete-a", Date.now() - 5_000);
    await insertRequest("/delete-b", Date.now() - 4_000);

    const cleared = await clearRequestsForEndpointByUser({
      userId: testUserId,
      slug: testEndpointSlug,
    });

    expect(cleared).toEqual({
      deleted: 2,
      complete: true,
    });

    const remaining = await listRequestsForEndpointByUser({
      userId: testUserId,
      slug: testEndpointSlug,
      limit: 10,
    });

    expect(remaining).toEqual([]);
  });
});
