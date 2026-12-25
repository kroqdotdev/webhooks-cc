/**
 * Senders that do not wait for the answer: a request whose body arrived in
 * full is captured although its sender has hung up, and one cut short is not.
 *
 * Needs the receiver running (make dev-receiver).
 */
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database";
import { createEndpointForUser } from "@/lib/supabase/endpoints";

if (!process.env.SUPABASE_URL) throw new Error("SUPABASE_URL env var required");
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
if (!SERVICE_ROLE_KEY) {
  throw new Error("SUPABASE_SERVICE_ROLE_KEY env var required for integration tests");
}
const RECEIVER = new URL(process.env.NEXT_PUBLIC_WEBHOOK_URL ?? "http://localhost:3001");

const admin = createClient<Database>(process.env.SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const BODY = JSON.stringify({ id: "evt_1", data: "x".repeat(2000) });

/** Posts `sent` of a request that says it has all of BODY, and closes at once. */
function postAndHangUp(slug: string, path: string, sent: string) {
  return new Promise<void>((resolve, reject) => {
    const socket = net.connect(Number(RECEIVER.port || 80), RECEIVER.hostname);
    socket.on("error", reject);
    socket.on("close", () => resolve());
    socket.write(
      `POST /w/${slug}/${path} HTTP/1.1\r\nhost: ${RECEIVER.host}\r\n` +
        `content-type: application/json\r\ncontent-length: ${BODY.length}\r\n\r\n${sent}`,
      () => socket.destroy()
    );
  });
}

describe("Senders that hang up", () => {
  let userId: string;
  let endpoint: { id: string; slug: string };

  beforeAll(async () => {
    const { data, error } = await admin.auth.admin.createUser({
      email: `test-hangup-${Date.now()}@webhooks-test.local`,
      password: "TestPassword123!",
      email_confirm: true,
    });
    expect(error).toBeNull();
    userId = data.user!.id;
    const created = await createEndpointForUser({ userId, name: "Hang up" });
    endpoint = { id: created.id, slug: created.slug };
  });

  afterAll(async () => {
    if (endpoint) await admin.from("endpoints").delete().eq("id", endpoint.id);
    if (userId) await admin.auth.admin.deleteUser(userId);
  });

  it("captures every whole request once, and none that was cut short", async () => {
    const whole = Array.from({ length: 10 }, (_, i) => `whole-${i}`);
    await Promise.all([
      ...whole.map((path) => postAndHangUp(endpoint.slug, path, BODY)),
      ...whole.map((_, i) => postAndHangUp(endpoint.slug, `cut-${i}`, BODY.slice(0, -1))),
    ]);

    const paths = async () => {
      const { data, error } = await admin
        .from("requests")
        .select("path, size")
        .eq("endpoint_id", endpoint.id);
      expect(error).toBeNull();
      expect((data ?? []).every((row) => row.size === BODY.length)).toBe(true);
      return (data ?? []).map((row) => row.path).sort();
    };
    const expected = whole.map((path) => `/${path}`);
    await expect.poll(paths, { timeout: 10_000 }).toEqual(expected);
    // Nothing more turns up: no second insert, no cut request.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await paths()).toEqual(expected);
  });
});
