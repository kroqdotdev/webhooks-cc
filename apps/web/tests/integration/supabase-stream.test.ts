import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database";
import { createEndpointForUser } from "@/lib/supabase/endpoints";
import { GET as streamRoute } from "@/app/api/stream/[slug]/route";

if (!process.env.SUPABASE_URL) throw new Error("SUPABASE_URL env var required");
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const ANON_KEY = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
const RECEIVER_URL = process.env.NEXT_PUBLIC_WEBHOOK_URL ?? "http://localhost:3001";
const TEST_PASSWORD = "TestPassword123!";

if (!SERVICE_ROLE_KEY) {
  throw new Error("SUPABASE_SERVICE_ROLE_KEY env var required for integration tests");
}

if (!ANON_KEY) {
  throw new Error("SUPABASE_ANON_KEY env var required for integration tests");
}

const admin = createClient<Database>(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

function createAnonClient() {
  return createClient<Database>(SUPABASE_URL, ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

function authRequest(path: string, accessToken: string, signal: AbortSignal): Request {
  return new Request(`https://webhooks.cc${path}`, {
    method: "GET",
    signal,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "text/event-stream",
    },
  });
}

/** The data of the first `count` events of a kind, or fewer when time runs out or the stream ends. */
async function collectEvents(
  stream: ReadableStream<Uint8Array>,
  expectedEvent: string,
  count: number
): Promise<string[]> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const collected: string[] = [];
  let buffer = "";
  // Longer than the 10 s after which the stream looks back for a capture whose
  // signal Realtime dropped.
  const deadline = Date.now() + 15_000;

  try {
    while (collected.length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const result = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), remaining)),
      ]);
      if (result === null || result.done) break;
      buffer += decoder.decode(result.value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const lines = frame.split("\n");
        if (lines.some((line) => line === `event: ${expectedEvent}`)) {
          const data = lines.find((line) => line.startsWith("data: "));
          if (data) collected.push(data.slice(6));
        }
      }
    }
    return collected;
  } finally {
    await reader.cancel();
  }
}

describe("Supabase Stream Route Integration", () => {
  let testUserId = "";
  let testUserEmail = "";
  let testEndpointId = "";
  let testEndpointSlug = "";

  beforeAll(async () => {
    testUserEmail = `test-stream-${Date.now()}@webhooks-test.local`;

    const { data, error } = await admin.auth.admin.createUser({
      email: testUserEmail,
      password: TEST_PASSWORD,
      email_confirm: true,
      user_metadata: {
        full_name: "Stream Test User",
      },
    });

    expect(error).toBeNull();
    testUserId = data.user!.id;

    const endpoint = await createEndpointForUser({
      userId: testUserId,
      name: "Stream Endpoint",
    });

    testEndpointId = endpoint.id;
    testEndpointSlug = endpoint.slug;
  });

  afterAll(async () => {
    if (testUserId) {
      await admin.auth.admin.deleteUser(testUserId);
    }
  });

  /** Opens the stream with a session of its own; close() ends both. */
  async function openStream(slug: string, query = "") {
    const anonClient = createAnonClient();
    const signIn = await anonClient.auth.signInWithPassword({
      email: testUserEmail,
      password: TEST_PASSWORD,
    });
    expect(signIn.error).toBeNull();

    const controller = new AbortController();
    const response = await streamRoute(
      authRequest(
        `/api/stream/${slug}${query}`,
        signIn.data.session!.access_token,
        controller.signal
      ),
      { params: Promise.resolve({ slug }) }
    );
    expect(response.status).toBe(200);
    expect(response.body).toBeTruthy();

    return {
      body: response.body!,
      close: async () => {
        controller.abort();
        await anonClient.auth.signOut();
      },
    };
  }

  it("streams Supabase request inserts as SSE request events", async () => {
    const { body, close } = await openStream(testEndpointSlug);

    const requestEventPromise = collectEvents(body, "request", 1);

    const { error: insertError } = await admin.from("requests").insert({
      endpoint_id: testEndpointId,
      user_id: testUserId,
      method: "POST",
      path: "/stream-live",
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
      query_params: { from: "stream-test" },
      query_raw: "from=first&from=stream-test",
      content_type: "application/json",
      ip: "127.0.0.1",
      size: 11,
    });

    expect(insertError).toBeNull();

    const [data] = await requestEventPromise;
    expect(data).toBeDefined();
    const payload = JSON.parse(data) as {
      _id: string;
      endpointId: string;
      method: string;
      path: string;
    };

    expect(payload).toMatchObject({
      _id: expect.any(String),
      endpointId: testEndpointId,
      method: "POST",
      path: "/stream-live",
      queryRaw: "from=first&from=stream-test",
      kind: "http",
    });

    await close();
  }, 30_000);

  it("streams a burst of inserts once each, in order", async () => {
    const { body, close } = await openStream(testEndpointSlug);

    const burst = 30;
    const eventsPromise = collectEvents(body, "request", burst);
    // Let the route subscribe before the burst, so it is served by signals
    // rather than only by the initial backlog read.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    for (let index = 0; index < burst; index++) {
      const { error } = await admin.from("requests").insert({
        endpoint_id: testEndpointId,
        user_id: testUserId,
        method: "POST",
        path: `/stream-burst/${index}`,
        headers: {},
        body: "{}",
        query_params: {},
        content_type: "application/json",
        ip: "127.0.0.1",
        size: 2,
      });
      expect(error).toBeNull();
    }

    const events = (await eventsPromise).map((data) => JSON.parse(data) as { path: string });
    expect(events.map((event) => event.path)).toEqual(
      Array.from({ length: burst }, (_, index) => `/stream-burst/${index}`)
    );

    await close();
  }, 30_000);

  it("streams a request that commits after a newer one already went out", async () => {
    const { body, close } = await openStream(testEndpointSlug);

    const eventsPromise = collectEvents(body, "request", 2);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const row = (path: string, receivedAt?: string) => ({
      endpoint_id: testEndpointId,
      user_id: testUserId,
      method: "POST",
      path,
      headers: {},
      body: "{}",
      query_params: {},
      content_type: "application/json",
      ip: "127.0.0.1",
      size: 2,
      ...(receivedAt ? { received_at: receivedAt } : {}),
    });
    // The receiver stamps received_at before the capture commits, so a
    // capture that waited (for a slot, for an attachment upload) commits
    // stamped earlier than one that already streamed.
    const newer = await admin.from("requests").insert(row("/commit-order/newer"));
    expect(newer.error).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const late = await admin
      .from("requests")
      .insert(row("/commit-order/late", new Date(Date.now() - 1500).toISOString()));
    expect(late.error).toBeNull();

    const events = (await eventsPromise).map((data) => JSON.parse(data) as { path: string });
    expect(events.map((event) => event.path)).toEqual([
      "/commit-order/newer",
      "/commit-order/late",
    ]);

    await close();
  }, 30_000);

  it("streams every request when more than a page share one timestamp", async () => {
    // Rows tied on received_at, read by the initial backlog through the
    // (received_at, id) cursor. user_id is null so the rows send no broadcast
    // signals: 150 at once would trip the Realtime tenant's rate limit and
    // starve suites running alongside.
    const tied = 150;
    const receivedAt = new Date(Date.now() - 5_000).toISOString();
    const { error } = await admin.from("requests").insert(
      Array.from({ length: tied }, (_, index) => ({
        endpoint_id: testEndpointId,
        user_id: null,
        method: "POST",
        path: `/stream-tied/${index}`,
        headers: {},
        body: "{}",
        query_params: {},
        content_type: "application/json",
        ip: "127.0.0.1",
        size: 2,
        received_at: receivedAt,
      }))
    );
    expect(error).toBeNull();

    const { body, close } = await openStream(
      testEndpointSlug,
      `?since=${Date.parse(receivedAt) - 1}`
    );

    const paths = (await collectEvents(body, "request", tied + 10))
      .map((data) => (JSON.parse(data) as { path: string }).path)
      .filter((path) => path.startsWith("/stream-tied/"));
    expect(paths).toHaveLength(tied);
    expect(new Set(paths).size).toBe(tied);

    await close();
  }, 30_000);

  it("streams endpoint_deleted and closes when the endpoint is deleted", async () => {
    const doomed = await createEndpointForUser({ userId: testUserId, name: "Doomed Stream" });
    const { body, close } = await openStream(doomed.slug);

    const deletedPromise = collectEvents(body, "endpoint_deleted", 1);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const { error } = await admin.from("endpoints").delete().eq("id", doomed.id);
    expect(error).toBeNull();

    const [data] = await deletedPromise;
    expect(data).toBeDefined();
    expect(JSON.parse(data)).toEqual({ slug: doomed.slug });

    await close();
  }, 30_000);

  it("streams bodyRaw for non-UTF-8 binary payloads via receiver", async () => {
    // Set user as pro with quota
    await admin
      .from("users")
      .update({
        plan: "pro",
        request_limit: 10000,
        requests_used: 0,
        period_end: new Date(Date.now() + 86400000).toISOString(),
      })
      .eq("id", testUserId);

    const { body, close } = await openStream(testEndpointSlug);

    const requestEventPromise = collectEvents(body, "request", 1);

    // Send a binary payload through the actual receiver
    const binaryPayload = Buffer.from([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x80, 0x81, 0x82, 0xff]);
    const receiverResp = await fetch(`${RECEIVER_URL}/w/${testEndpointSlug}/stream-binary`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: binaryPayload,
    });
    expect(receiverResp.status).toBe(200);

    const [data] = await requestEventPromise;
    expect(data).toBeDefined();
    const payload = JSON.parse(data) as {
      _id: string;
      endpointId: string;
      method: string;
      path: string;
      body: string;
      bodyRaw?: string;
    };

    expect(payload.method).toBe("POST");
    expect(payload.path).toBe("/stream-binary");

    // body should be the lossy UTF-8 text
    expect(payload.body).toContain("Hello");

    // bodyRaw should be present and decode to exact original bytes
    expect(payload.bodyRaw).toBeDefined();
    const decoded = Buffer.from(payload.bodyRaw!, "base64");
    expect(decoded).toEqual(binaryPayload);

    await close();
  }, 30_000);

  it("streams UTF-8 requests without bodyRaw", async () => {
    const { body, close } = await openStream(testEndpointSlug);

    const requestEventPromise = collectEvents(body, "request", 1);

    // Send a normal UTF-8 JSON payload through the receiver
    const jsonBody = JSON.stringify({ event: "stream.test", data: { ok: true } });
    const receiverResp = await fetch(`${RECEIVER_URL}/w/${testEndpointSlug}/stream-utf8`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: jsonBody,
    });
    expect(receiverResp.status).toBe(200);

    const [data] = await requestEventPromise;
    expect(data).toBeDefined();
    const payload = JSON.parse(data) as {
      _id: string;
      method: string;
      path: string;
      body: string;
      bodyRaw?: string;
    };

    expect(payload.method).toBe("POST");
    expect(payload.path).toBe("/stream-utf8");
    expect(payload.body).toBe(jsonBody);
    // UTF-8 payload: bodyRaw should be absent (null/undefined)
    expect(payload.bodyRaw).toBeFalsy();

    await close();
  }, 30_000);
});
