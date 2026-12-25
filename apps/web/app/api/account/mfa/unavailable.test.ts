import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  owesSecondFactor: vi.fn(),
  redeemRecoveryCode: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ auth: { getUser: mocks.getUser } }),
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));
vi.mock("@/lib/audit", () => ({ auditUserAction: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: async () => null,
  checkRateLimitByKey: async () => null,
}));
vi.mock("@/lib/mfa-session", () => ({ owesSecondFactor: mocks.owesSecondFactor }));
vi.mock("@/lib/mfa-recovery", () => ({
  notifyTwoFactorOff: vi.fn(),
  redeemRecoveryCode: mocks.redeemRecoveryCode,
}));

import { POST as recover } from "./recover/route";
import { GET as status } from "./status/route";

const headers = { Authorization: "Bearer session" };
const askStatus = () =>
  status(new Request("https://webhooks.cc/api/account/mfa/status", { headers }));
const useCode = () =>
  recover(
    new Request("https://webhooks.cc/api/account/mfa/recover", {
      method: "POST",
      headers,
      body: JSON.stringify({ code: "abcd-efgh" }),
    })
  );

const refusal = { status: 403, code: "bad_jwt", message: "invalid JWT" };
const fault = { status: 503, message: "upstream connect error" };

async function expectUnavailable(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("5");
  expect(await response.json()).toMatchObject({ code: "auth_unavailable" });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getUser.mockResolvedValue({ data: { user: { id: "user-1" } }, error: null });
  mocks.owesSecondFactor.mockResolvedValue(true);
  mocks.redeemRecoveryCode.mockResolvedValue(true);
});

describe("the two-factor routes that check the session themselves", () => {
  test("answer a session that was checked", async () => {
    expect(await (await askStatus()).json()).toEqual({ owesCode: true });
    expect((await useCode()).status).toBe(200);
  });

  test("refuse one GoTrue refuses", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: refusal });
    expect((await askStatus()).status).toBe(401);
    expect((await useCode()).status).toBe(401);
    expect(mocks.redeemRecoveryCode).not.toHaveBeenCalled();
  });

  test("ask to try again when GoTrue did not answer, and use up no code", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: fault });
    await expectUnavailable(await askStatus());
    await expectUnavailable(await useCode());
    expect(mocks.redeemRecoveryCode).not.toHaveBeenCalled();
  });

  test("ask to try again when the second factor could not be looked up", async () => {
    mocks.owesSecondFactor.mockRejectedValue({ code: "PGRST003", message: "Timed out" });
    await expectUnavailable(await askStatus());
  });
});
