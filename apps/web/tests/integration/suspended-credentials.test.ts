/**
 * @fileoverview Migration 00133: a login or connection approved before an
 * account was suspended hands over no credential during the suspension.
 * Covers the device code, the OAuth authorization code, the claim grant, a
 * claim completed by a session checked just before, a team issuer's connect
 * window and an approved API key; and what stays: a connection made earlier
 * keeps refreshing, with tokens that are refused until the suspension ends.
 *
 * Needs the local Supabase stack, and AGENT_ASSERTION_SIGNING_KEY plus
 * AGENT_POW_SECRET in .env.local. Route handlers are called directly. Run with:
 *   cd apps/web && npx vitest run --config vitest.config.ts tests/integration/suspended-credentials.test.ts
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import {
  adminClient,
  APP,
  bearer,
  cleanupRegistrations,
  configureAgentEnv,
  formPost,
  jsonPost,
  loadAgentRoutes,
  registerAnonymous,
  type AgentRoutes,
} from "./agent-helpers";

configureAgentEnv();

const admin = adminClient();
const RUN = Date.now();
const PASSWORD = "TestPassword123!";
const CLAIM_GRANT = "urn:workos:agent-auth:grant-type:claim";
const REDIRECT = "http://127.0.0.1:50123/callback";

type Handler = (request: Request) => Promise<Response>;
interface Account {
  id: string;
  email: string;
  session: string;
}

let routes: AgentRoutes;
let deviceClaim: Handler;
let authorizePost: Handler;
let completePost: Handler;
let registrationsGet: Handler;
let approvalGet: (r: Request, c: { params: Promise<{ id: string }> }) => Promise<Response>;
let clientId: string;
const accounts: string[] = [];
const registrations = new Set<string>();

async function account(label: string): Promise<Account> {
  const email = `suspended-credentials-${label}-${RUN}@webhooks-test.local`;
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
  });
  if (error) throw error;
  accounts.push(data.user!.id);
  const anon = createClient(process.env.SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const signedIn = await anon.auth.signInWithPassword({ email, password: PASSWORD });
  if (signedIn.error) throw signedIn.error;
  return { id: data.user!.id, email, session: signedIn.data.session!.access_token };
}

/** The staff action's own function, which also ends the account's sessions. */
async function suspend(id: string, suspended = true): Promise<void> {
  const { data, error } = await admin.rpc("ops_set_account_suspended", {
    p_user_id: id,
    p_suspended: suspended,
  });
  if (error) throw error;
  expect(data).toMatchObject({ status: "ok" });
}

async function keyIds(userId: string): Promise<string[]> {
  const { data, error } = await admin.from("api_keys").select("id").eq("user_id", userId);
  if (error) throw error;
  return data.map((row) => row.id as string).sort();
}

async function connections(userId: string): Promise<number> {
  const { data, error } = await admin
    .from("agent_registrations")
    .select("id")
    .eq("user_id", userId);
  if (error) throw error;
  for (const row of data) registrations.add(row.id);
  return data.length;
}

async function tokenWorks(token: string): Promise<boolean> {
  const res = await registrationsGet(bearer("GET", "/api/agent/registrations", token));
  return res.status === 200;
}

async function answer(res: Response) {
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

const fakeKey = () => ({
  key_hash: createHash("sha256").update(randomUUID()).digest("hex"),
  key_prefix: "whcc_test",
});

/** An OAuth code the account approved, and what redeems it. */
async function approvedCode(who: Account) {
  const verifier = randomBytes(32).toString("base64url");
  const res = await authorizePost(
    bearer("POST", "/api/oauth2/authorize", who.session, {
      client_id: clientId,
      redirect_uri: REDIRECT,
      response_type: "code",
      state: "s1",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      scope: "webhooks:read webhooks:write",
      resource: `${APP}/mcp`,
      decision: "approve",
    })
  );
  expect(res.status).toBe(200);
  const { redirect } = (await res.json()) as { redirect: string };
  const code = new URL(redirect).searchParams.get("code")!;
  return async () =>
    answer(
      await routes.token(
        formPost("/api/oauth2/token", {
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: REDIRECT,
          client_id: clientId,
        })
      )
    );
}

/** A sandbox agent's claim attempt for the account, not yet confirmed. */
async function startedClaim(who: Account) {
  const { body } = await registerAnonymous(routes, registrations);
  const res = await routes.claim(
    jsonPost("/api/agent/identity/claim", { claim_token: body.claim_token, email: who.email })
  );
  expect(res.status).toBe(200);
  const started = (await res.json()) as {
    claim_attempt: { user_code: string; verification_uri: string };
  };
  return {
    registrationId: body.registration_id,
    claimToken: body.claim_token,
    code: started.claim_attempt.user_code,
    attempt: new URL(started.claim_attempt.verification_uri).searchParams.get("attempt")!,
  };
}

async function poll(claimToken: string) {
  return answer(
    await routes.token(
      formPost("/api/oauth2/token", { grant_type: CLAIM_GRANT, claim_token: claimToken })
    )
  );
}

describe("credentials approved before a suspension", () => {
  beforeAll(async () => {
    routes = await loadAgentRoutes();
    const [device, authorize, complete, regs, approval, register] = await Promise.all([
      import("@/app/api/auth/device-claim/route"),
      import("@/app/api/oauth2/authorize/route"),
      import("@/app/api/agent/identity/claim/complete/route"),
      import("@/app/api/agent/registrations/route"),
      import("@/app/api/approvals/[id]/route"),
      import("@/app/api/oauth2/register/route"),
    ]);
    deviceClaim = device.POST;
    authorizePost = authorize.POST;
    completePost = complete.POST;
    registrationsGet = regs.GET;
    approvalGet = approval.GET;
    const registered = await register.POST(
      jsonPost("/api/oauth2/register", {
        client_name: "Suspension test",
        redirect_uris: ["http://127.0.0.1/callback"],
      })
    );
    expect(registered.status).toBe(201);
    clientId = ((await registered.json()) as { client_id: string }).client_id;
  });

  afterAll(async () => {
    await cleanupRegistrations(admin, registrations);
    for (const id of accounts) await admin.auth.admin.deleteUser(id).catch(() => {});
    if (clientId) await admin.from("oauth_clients").delete().eq("client_id", clientId);
  });

  it("a device code makes no key, and removes none at the key cap", async () => {
    const { authorizeDeviceCodeForUser, createDeviceCodeRecord } =
      await import("@/lib/supabase/device-auth");
    const { MAX_KEYS_PER_USER } = await import("@/lib/supabase/api-keys");
    const who = await account("device");
    const { error } = await admin.from("api_keys").insert(
      Array.from({ length: MAX_KEYS_PER_USER }, () => ({
        ...fakeKey(),
        user_id: who.id,
        name: "CLI (device auth)",
        is_device_auth: true,
      }))
    );
    if (error) throw error;
    const before = await keyIds(who.id);
    const created = await createDeviceCodeRecord();
    await authorizeDeviceCodeForUser(who.id, created.userCode);
    const claim = async () =>
      answer(
        await deviceClaim(jsonPost("/api/auth/device-claim", { deviceCode: created.deviceCode }))
      );

    await suspend(who.id);
    expect(await claim()).toEqual({ status: 400, body: { error: "Claim failed" } });
    expect(await keyIds(who.id)).toEqual(before);

    // The approval stands: it is good again for what is left of its time.
    await suspend(who.id, false);
    expect(await claim()).toMatchObject({ status: 200, body: { userId: who.id } });
    expect(await keyIds(who.id)).toHaveLength(MAX_KEYS_PER_USER);
  });

  it("an OAuth code makes no connection", async () => {
    const who = await account("oauth");
    const redeem = await approvedCode(who);
    await suspend(who.id);
    expect(await redeem()).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect(await connections(who.id)).toBe(0);
    expect(await keyIds(who.id)).toEqual([]);
  });

  it("a connection from before keeps refreshing, with tokens refused meanwhile", async () => {
    const who = await account("refresh");
    const first = await (await approvedCode(who))();
    expect(first.status).toBe(200);
    expect(await tokenWorks(first.body.access_token)).toBe(true);
    await connections(who.id);

    await suspend(who.id);
    const refreshed = await answer(
      await routes.token(
        formPost("/api/oauth2/token", {
          grant_type: "refresh_token",
          refresh_token: first.body.refresh_token,
          client_id: clientId,
        })
      )
    );
    expect(refreshed.status).toBe(200);
    expect(await tokenWorks(first.body.access_token)).toBe(false);
    expect(await tokenWorks(refreshed.body.access_token)).toBe(false);

    await suspend(who.id, false);
    expect(await tokenWorks(refreshed.body.access_token)).toBe(true);
  });

  it("a confirmed claim is not collected, and is not used up either", async () => {
    const who = await account("collect");
    const claim = await startedClaim(who);
    const done = await completePost(
      bearer("POST", "/api/agent/identity/claim/complete", who.session, {
        claim_attempt_token: claim.attempt,
        user_code: claim.code,
      })
    );
    expect(done.status).toBe(200);

    await suspend(who.id);
    const refused = await poll(claim.claimToken);
    expect(refused).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect(refused.body.identity_assertion).toBeUndefined();
    expect(await keyIds(who.id)).toEqual([]);

    await suspend(who.id, false);
    // One poll per claim token every 5 seconds.
    await new Promise((resolve) => setTimeout(resolve, 5_100));
    const collected = await poll(claim.claimToken);
    expect(collected.status).toBe(200);
    expect(await tokenWorks(collected.body.access_token)).toBe(true);
  }, 20_000);

  it("a claim is not completed by a session checked just before", async () => {
    const { completeClaim } = await import("@/lib/agent/claims");
    const who = await account("complete");
    const claim = await startedClaim(who);
    // The route refuses the session; this is the call it makes after that.
    await suspend(who.id);
    const result = await completeClaim({
      attemptToken: claim.attempt,
      userCode: claim.code,
      userId: who.id,
      email: who.email,
    });
    expect(result.status).toBe("invalid");
    expect(await connections(who.id)).toBe(0);
  });

  it("a team issuer's connect window binds nothing", async () => {
    const who = await account("window");
    const { data: team, error } = await admin.rpc("create_team_with_owner", {
      p_user_id: who.id,
      p_name: `Suspension ${RUN}`,
    });
    if (error) throw error;
    const teamId = (team as { id: string }).id;
    const issuer = `https://identity.idjag-test.local/issuers/suspended-${RUN}`;
    const { data: trust, error: trustError } = await admin
      .from("team_idjag_issuers")
      .insert({ team_id: teamId, issuer, added_by: who.id })
      .select("id")
      .single();
    if (trustError) throw trustError;
    const { openConnectWindow } = await import("@/lib/agent/org-issuers");
    expect((await openConnectWindow({ teamId, userId: who.id, issuerId: trust.id })).status).toBe(
      "ok"
    );
    const { linkOrgIdJag } = await import("@/lib/agent/org-id-jag");
    const present = () =>
      linkOrgIdJag({
        ok: true,
        iss: issuer,
        sub: "person-1",
        clientId: "https://client.idjag-test.local/client.json",
        email: who.email,
        authTime: null,
      });

    await suspend(who.id);
    const refused = await present();
    if (refused.status === "interaction_required") registrations.add(refused.registration.id);
    expect(refused.status).toBe("interaction_required");
    expect(await connections(who.id)).toBe(0);
    expect(await keyIds(who.id)).toEqual([]);

    // The window is still theirs for what is left of its ten minutes.
    await suspend(who.id, false);
    expect(await present()).toMatchObject({ status: "linked", bound: true });
    await connections(who.id);
  });

  it("an approved API key is not collected", async () => {
    const { createApiKeyForUser } = await import("@/lib/supabase/api-keys");
    const { createApproval, decideApproval } = await import("@/lib/approvals/store");
    const who = await account("approval");
    const asker = await createApiKeyForUser(who.id, "Asker", 1);
    const [keyId] = await keyIds(who.id);
    const { approval } = await createApproval({
      asker: { userId: who.id, keyId },
      action: "api_keys.create",
      params: { name: "CI", expiresInDays: 30 },
      requester: { client: null, country: null, network: null, remote: false },
    });
    await decideApproval(approval.code, who.id, true);
    const collect = async () =>
      answer(
        await approvalGet(bearer("GET", `/api/approvals/${approval.id}`, asker.key), {
          params: Promise.resolve({ id: approval.id }),
        })
      );

    await suspend(who.id);
    expect((await collect()).status).toBe(401);
    expect(await keyIds(who.id)).toEqual([keyId]);

    await suspend(who.id, false);
    expect((await collect()).status).toBe(200);
    expect(await keyIds(who.id)).toHaveLength(2);
  });
});
