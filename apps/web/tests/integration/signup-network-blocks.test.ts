import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import * as jose from "jose";
import { createClient } from "@supabase/supabase-js";
import { mapAuthError, signupHookMessage } from "@/lib/auth-errors";
import {
  adminClient,
  APP,
  configureAgentEnv,
  jsonPost,
  loadAgentRoutes,
  sha256Hex,
  type AgentRoutes,
} from "./agent-helpers";

/*
 * Network blocks on sign-ups (migration 00120). GoTrue's before-user-created
 * hook refuses a new account from a network blocked with `signups`, reading
 * the address GoTrue passes in metadata.ip_address, and lets anything it
 * cannot read through; the agent paths that make accounts through the admin
 * API (which skips the hook) refuse it in the app. The last part signs up
 * through the dev gateway with X-Forwarded-For, as GoTrue sees it behind a
 * proxy.
 *
 * Calling the hook directly needs psql on PATH and SUPABASE_DB_URL: only
 * supabase_auth_admin (and the owner) may execute it.
 */

configureAgentEnv();

const admin = adminClient();
const RUN = Date.now();
const PASSWORD = "TestPassword123!";
const REASON = `signup network block test ${RUN}`;
const TEST_ISS = "https://test-idp.local";
const ID_JAG_TYPE = "urn:ietf:params:oauth:token-type:id-jag";
const MESSAGE =
  "New accounts cannot be created from this network. If you think this is a mistake, write to support@webhooks.cc.";
// Ranges of their own per run and test (a /48 each), so parallel or earlier
// runs, and the tests here, never collide.
const V6_BASE = randomInt(0x1000, 0xff00);
const v6 = (n: number) => `2001:db8:${(V6_BASE + n).toString(16)}`;
// The documentation range the gateway check uses (RFC 5737).
const GATEWAY_RANGE = "203.0.113.0/24";
const MAPPED_RANGE = "198.51.100.64/27";

const blockIds: string[] = [];
const emails: string[] = [];
const claimTokenHashes = new Set<string>();
const createdJtis = new Set<string>();

let routes: AgentRoutes;
let verifyOtpPost: (request: Request) => Promise<Response>;
let registerPost: (request: Request) => Promise<Response>;
let getLastOtpForEmail: (email: string) => string | null;
let resetNetworkBlocks: () => void;
let flushHits: () => Promise<void>;
let idJagKey: CryptoKey;

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const DB_URL = process.env.SUPABASE_DB_URL;
if (!DB_URL) throw new Error("SUPABASE_DB_URL env var required");

function email(label: string): string {
  const address = `signup-netblock-${label}-${RUN}@webhooks-test.local`;
  emails.push(address);
  return address;
}

async function block(network: string, surfaces: string[]): Promise<string> {
  const { data, error } = await admin.rpc("ops_network_block_add", {
    p_network: network,
    p_surfaces: surfaces,
    p_reason: REASON,
    p_expires_at: null,
    p_staff: randomUUID(),
  });
  if (error) throw error;
  const id = (data as { id: string }).id;
  blockIds.push(id);
  // The app reads blocks with a 15-second cache.
  resetNetworkBlocks();
  return id;
}

async function endBlock(id: string): Promise<void> {
  const { error } = await admin
    .from("network_blocks")
    .update({ ended_at: new Date().toISOString(), end_reason: "test over" })
    .eq("id", id);
  if (error) throw error;
  resetNetworkBlocks();
}

async function hits(id: string): Promise<Record<string, number>> {
  await flushHits();
  const { data, error } = await admin
    .from("network_block_hits")
    .select("surface, hits")
    .eq("block_id", id);
  if (error) throw error;
  return Object.fromEntries((data ?? []).map((row) => [row.surface, Number(row.hits)]));
}

/** The hook as GoTrue calls it, run as the database owner. */
function hook(ipAddress?: unknown, address = email("hook")): Record<string, unknown> {
  const event = {
    metadata: {
      uuid: randomUUID(),
      time: new Date().toISOString(),
      name: "before-user-created",
      ...(ipAddress === undefined ? {} : { ip_address: ipAddress }),
    },
    user: { id: randomUUID(), aud: "authenticated", role: "", email: address },
  };
  const out = execFileSync(
    "psql",
    [DB_URL!, "-At", "-v", "ON_ERROR_STOP=1", "-v", `event=${JSON.stringify(event)}`],
    { input: "select public.hook_before_user_created(:'event'::jsonb);", encoding: "utf8" }
  );
  return JSON.parse(out.trim()) as Record<string, unknown>;
}

function refused(answer: Record<string, unknown>): boolean {
  const error = answer.error as { http_code?: number; message?: string } | undefined;
  if (!error) return false;
  expect(error).toEqual({ http_code: 403, message: MESSAGE });
  return true;
}

async function mintIdJag(sub: string, address: string): Promise<string> {
  const jti = randomUUID();
  createdJtis.add(jti);
  return new jose.SignJWT({
    client_id: TEST_ISS,
    email: address,
    email_verified: true,
    auth_time: Math.floor(Date.now() / 1000) - 60,
  })
    .setProtectedHeader({ alg: "ES256", typ: "oauth-id-jag+jwt", kid: "test-signup-block" })
    .setIssuer(TEST_ISS)
    .setSubject(sub)
    .setAudience(`${APP}/api/`)
    .setIssuedAt()
    .setExpirationTime("5m")
    .setJti(jti)
    .sign(idJagKey);
}

/** GoTrue through the gateway, with the given X-Forwarded-For (or none). */
function gotrue(forwardedFor?: string) {
  return createClient(SUPABASE_URL, ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: forwardedFor === undefined ? {} : { "X-Forwarded-For": forwardedFor } },
  });
}

async function userExists(address: string): Promise<boolean> {
  const { data, error } = await admin.from("users").select("id").eq("email", address);
  if (error) throw error;
  return (data ?? []).length > 0;
}

describe("network blocks on sign-ups", () => {
  beforeAll(async () => {
    const { publicKey, privateKey } = await jose.generateKeyPair("ES256", { extractable: true });
    idJagKey = privateKey;
    const jwk = { ...(await jose.exportJWK(publicKey)), kid: "test-signup-block", alg: "ES256" };
    process.env.AGENT_IDJAG_PROVIDERS = JSON.stringify([
      { iss: TEST_ISS, jwks: { keys: [jwk] }, algs: ["ES256"], display_name: "Test IdP" },
    ]);
    routes = await loadAgentRoutes();
    const [verifyOtp, register, devTransport, blocks] = await Promise.all([
      import("@/app/api/agent/auth/claim/verify-otp/route"),
      import("@/app/api/agent/auth/route"),
      import("@/lib/email/dev-transport"),
      import("@/lib/network-blocks"),
    ]);
    verifyOtpPost = verifyOtp.POST;
    registerPost = register.POST;
    getLastOtpForEmail = devTransport.getLastOtpForEmail;
    resetNetworkBlocks = blocks.resetNetworkBlocks;
    flushHits = blocks.flushHits;

    // A block on either fixed range left live by an earlier, interrupted run
    // of this suite would refuse adding it again.
    await admin
      .from("network_blocks")
      .update({ ended_at: new Date().toISOString() })
      .in("network", [GATEWAY_RANGE, MAPPED_RANGE])
      .like("reason", "signup network block test %")
      .is("ended_at", null);
  });

  afterAll(async () => {
    if (blockIds.length > 0) await admin.from("network_blocks").delete().in("id", blockIds);
    if (claimTokenHashes.size > 0) {
      await admin
        .from("agent_claims")
        .delete()
        .in("claim_token_hash", [...claimTokenHashes]);
    }
    if (createdJtis.size > 0) {
      await admin
        .from("agent_idjag_jti")
        .delete()
        .in("jti", [...createdJtis]);
    }
    const { data: users } = await admin.from("users").select("id").in("email", emails);
    for (const user of users ?? []) {
      await admin.from("agent_registrations").delete().eq("user_id", user.id);
      await admin.auth.admin.deleteUser(user.id).catch(() => {});
    }
  });

  describe("the hook", () => {
    it("refuses an address in a block with sign-ups, the narrowest, and counts it", async () => {
      const wide = await block(`${v6(0)}::/48`, ["signups"]);
      const narrow = await block(`${v6(0)}:1::/64`, ["signups", "reports"]);

      expect(refused(hook(`${v6(0)}:1::9`))).toBe(true);
      expect(refused(hook(`${v6(0)}:2::9`))).toBe(true);
      // Written in another form of the same address, and with a mask.
      expect(refused(hook(`${v6(0).toUpperCase()}:0001:0:0:0:9`))).toBe(true);
      expect(refused(hook(` ${v6(0)}:1::9/64 `))).toBe(true);

      expect(await hits(narrow)).toEqual({ signups: 3 });
      expect(await hits(wide)).toEqual({ signups: 1 });
    });

    it("lets through what it cannot use: no block, another surface, nothing readable", async () => {
      await block(`${v6(1)}:3::/64`, ["guest_endpoints", "reports"]);
      // Another surface only.
      expect(hook(`${v6(1)}:3::9`)).toEqual({});
      // Outside every block.
      expect(hook("2001:db8:ffff:ffff::1")).toEqual({});
      // Missing, empty, garbage, a number.
      expect(hook()).toEqual({});
      expect(hook("")).toEqual({});
      expect(hook("not an address")).toEqual({});
      expect(hook("203.0.113.9, 198.51.100.1")).toEqual({});
      expect(hook(42)).toEqual({});
    });

    it("never matches a private address, even inside a block", async () => {
      // Written straight in, ending within seconds and deleted right after:
      // the web app does not skip private addresses as the hook does, so a
      // live block here would refuse local clients of other suites.
      const privateBlocks: string[] = [];
      try {
        for (const network of ["10.0.0.0/8", "fd00::/16"]) {
          const { data, error } = await admin
            .from("network_blocks")
            .insert({
              network,
              surfaces: ["signups"],
              reason: REASON,
              created_by: randomUUID(),
              expires_at: new Date(Date.now() + 15_000).toISOString(),
            })
            .select("id")
            .single();
          // A live block on the network from someone else's work: skip it.
          if (error?.code === "23505") continue;
          if (error) throw error;
          privateBlocks.push(data.id);
        }
        for (const address of [
          "10.1.2.3",
          "127.0.0.1",
          "172.18.0.5",
          "192.168.1.1",
          "100.64.0.1",
          "169.254.1.1",
          "::1",
          "fe80::1",
          "fd00::1",
          "::ffff:10.1.2.3",
        ]) {
          expect(hook(address), address).toEqual({});
        }
      } finally {
        if (privateBlocks.length > 0) {
          await admin.from("network_blocks").delete().in("id", privateBlocks);
        }
      }
    });

    it("reads an IPv4-mapped IPv6 address as its IPv4 address", async () => {
      const id = await block(MAPPED_RANGE, ["signups"]);
      expect(refused(hook("::ffff:198.51.100.70"))).toBe(true);
      expect(refused(hook("198.51.100.71"))).toBe(true);
      expect(hook("198.51.100.200")).toEqual({});
      expect(await hits(id)).toEqual({ signups: 2 });
    });

    it("stops refusing once the block expires or ends", async () => {
      const id = await block(`${v6(2)}:4::/64`, ["signups"]);
      expect(refused(hook(`${v6(2)}:4::1`))).toBe(true);
      await admin
        .from("network_blocks")
        .update({ expires_at: new Date(Date.now() - 1000).toISOString() })
        .eq("id", id);
      expect(hook(`${v6(2)}:4::1`)).toEqual({});
      const again = await block(`${v6(2)}:4::/64`, ["signups"]);
      expect(refused(hook(`${v6(2)}:4::1`))).toBe(true);
      await endBlock(again);
      expect(hook(`${v6(2)}:4::1`)).toEqual({});
    });

    it("answers only with messages the sign-up pages know", async () => {
      // The pages show the hook's messages word for word (lib/auth-errors.ts);
      // a migration rewording one would otherwise fall back to a generic error.
      const domain = `netblock-${RUN}.example`;
      const banned = `signup-netblock-banned-${RUN}@webhooks-test.local`;
      const psql = (sql: string) =>
        execFileSync("psql", [DB_URL!, "-At", "-v", "ON_ERROR_STOP=1", "-c", sql], {
          encoding: "utf8",
        });
      psql(`insert into public.signup_blocked_domains (domain) values ('${domain}')`);
      psql(
        `insert into public.banned_emails (email_hash) values (public.moderation_email_hash('${banned}'))`
      );
      try {
        const id = await block(`${v6(6)}::/48`, ["signups"]);
        const answers = [
          hook(`${v6(6)}::1`),
          hook(undefined, `someone-${RUN}@mailhooks.cc`),
          hook(undefined, `someone@${domain}`),
          hook(undefined, banned),
        ];
        for (const answer of answers) {
          const message = (answer.error as { message?: string } | undefined)?.message;
          expect(signupHookMessage(message), message).toBe(message);
        }
        expect(await hits(id)).toEqual({ signups: 1 });
      } finally {
        psql(`delete from public.signup_blocked_domains where domain = '${domain}'`);
        psql(
          `delete from public.banned_emails where email_hash = public.moderation_email_hash('${banned}')`
        );
      }
    });

    it("lets a sign-up through rather than wait on a lock on the blocks", async () => {
      const id = await block(`${v6(5)}::/48`, ["signups"]);
      expect(refused(hook(`${v6(5)}::1`))).toBe(true);
      // Another session holds the table as a migration altering it would, only
      // until the hook has answered: the app's own reads of the blocks wait on
      // the lock too, and other suites use them. The timeout ends the hold if
      // the hook waits for it after all.
      const holder = spawn("psql", [DB_URL!, "-At", "-v", "ON_ERROR_STOP=1"], {
        stdio: ["pipe", "pipe", "inherit"],
      });
      const locked = new Promise<void>((resolve) =>
        holder.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("locked")) resolve();
        })
      );
      holder.stdin.write(
        "set idle_in_transaction_session_timeout = '4s'; begin; lock table public.network_blocks in access exclusive mode; select 'locked';\n"
      );
      const exited = new Promise((resolve) => holder.on("exit", resolve));
      await locked;
      const started = Date.now();
      try {
        expect(hook(`${v6(5)}::1`)).toEqual({});
        expect(Date.now() - started).toBeLessThan(2_500);
      } finally {
        holder.stdin.end("commit;\n");
        await exited;
      }
      expect(refused(hook(`${v6(5)}::1`))).toBe(true);
      expect(await hits(id)).toEqual({ signups: 2 });
    });

    it("keeps the earlier checks first", () => {
      // The capture domain is refused with its own message, whatever the address.
      const answer = hook(`${v6(0)}:1::9`, `someone-${RUN}@mailhooks.cc`);
      expect((answer.error as { message: string }).message).toContain("mailhooks.cc");
    });
  });

  describe("the agent paths", () => {
    it("verified_email refuses a new account from a blocked network, keeps the claim", async () => {
      const address = email("otp");
      const id = await block(`${v6(3)}:5::/64`, ["signups"]);
      const reg = await registerPost(
        jsonPost(
          "/api/agent/auth",
          {
            type: "identity_assertion",
            assertion_type: "verified_email",
            assertion: address,
            client_name: "signup-block-agent",
          },
          { "cf-connecting-ip": "198.18.200.1" }
        )
      );
      expect(reg.status).toBe(200);
      const { claim_token: claimToken } = await reg.json();
      claimTokenHashes.add(sha256Hex(claimToken));
      const otp = getLastOtpForEmail(address);
      expect(otp).toMatch(/^\d{6}$/);

      const blocked = await verifyOtpPost(
        jsonPost(
          "/api/agent/auth/claim/verify-otp",
          { claim_token: claimToken, otp },
          { "cf-connecting-ip": `${v6(3)}:5::7` }
        )
      );
      expect(blocked.status).toBe(403);
      expect(await blocked.json()).toMatchObject({
        error: "access_denied",
        error_description: MESSAGE,
        code: "network_blocked",
      });
      expect(await userExists(address)).toBe(false);
      expect(await hits(id)).toEqual({ signups: 1 });

      // From elsewhere the same claim completes and makes the account.
      const allowed = await verifyOtpPost(
        jsonPost(
          "/api/agent/auth/claim/verify-otp",
          { claim_token: claimToken, otp },
          { "cf-connecting-ip": "198.18.200.2" }
        )
      );
      expect(allowed.status).toBe(200);
      expect(await userExists(address)).toBe(true);
    });

    it("an ID-JAG refuses a new account from a blocked network", async () => {
      const address = email("idjag");
      const sub = `signup-block-${RUN}`;
      const id = await block(`${v6(4)}:6::/64`, ["signups"]);
      const present = async (ip: string) =>
        routes.identity(
          jsonPost(
            "/api/agent/identity",
            {
              type: "identity_assertion",
              assertion_type: ID_JAG_TYPE,
              assertion: await mintIdJag(sub, address),
            },
            { "cf-connecting-ip": ip }
          )
        );

      const blocked = await present(`${v6(4)}:6::7`);
      expect(blocked.status).toBe(403);
      expect(await blocked.json()).toMatchObject({
        error: "access_denied",
        error_description: MESSAGE,
        code: "network_blocked",
      });
      expect(await userExists(address)).toBe(false);
      expect(await hits(id)).toEqual({ signups: 1 });

      const allowed = await present("198.18.200.3");
      expect(allowed.status).toBe(200);
      expect(await userExists(address)).toBe(true);

      // An existing account is never refused: the identity links again.
      const again = await present(`${v6(4)}:6::7`);
      expect(again.status).toBe(200);
      expect(await hits(id)).toEqual({ signups: 1 });
    });
  });

  describe("GoTrue through the gateway", () => {
    it("refuses the blocked address in X-Forwarded-For and lets the rest through", async () => {
      const id = await block(GATEWAY_RANGE, ["signups"]);

      const first = email("gateway-blocked");
      const refusedSignup = await gotrue("203.0.113.9").auth.signUp({
        email: first,
        password: PASSWORD,
      });
      expect(refusedSignup.data.user).toBeNull();
      expect(refusedSignup.error?.status).toBe(403);
      expect(refusedSignup.error?.message).toBe(MESSAGE);
      // The sign-up form shows it as it is.
      expect(mapAuthError(refusedSignup.error)).toBe(MESSAGE);
      expect(await userExists(first)).toBe(false);
      expect(await hits(id)).toEqual({ signups: 1 });

      for (const [label, header] of [
        ["none", undefined],
        ["garbage", "not-an-address"],
        ["other", "198.51.100.9"],
      ] as const) {
        const address = email(`gateway-${label}`);
        const { data, error } = await gotrue(header).auth.signUp({
          email: address,
          password: PASSWORD,
        });
        expect(error, label).toBeNull();
        expect(data.user?.email, label).toBe(address);
      }
      expect(await hits(id)).toEqual({ signups: 1 });

      // Once the block ends, the same address signs up.
      await endBlock(id);
      const { data, error } = await gotrue("203.0.113.9").auth.signUp({
        email: first,
        password: PASSWORD,
      });
      expect(error).toBeNull();
      expect(data.user?.email).toBe(first);
    });
  });
});
