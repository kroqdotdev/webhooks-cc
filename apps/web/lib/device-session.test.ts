import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  getSession: vi.fn(),
  owesSecondFactor: vi.fn(),
  accountActive: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: mocks.getUser, getSession: mocks.getSession },
  }),
}));
vi.mock("@/lib/account-status", () => ({ accountActive: mocks.accountActive }));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));
vi.mock("@/lib/mfa-session", () => ({ owesSecondFactor: mocks.owesSecondFactor }));

import { AuthSessionMissingError } from "@supabase/supabase-js";
import { deviceApprover } from "./device-session";

const user = { id: "user-1", email: "dev@example.com" };

describe("deviceApprover", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user }, error: null });
    mocks.getSession.mockResolvedValue({ data: { session: { access_token: "jwt" } } });
    mocks.owesSecondFactor.mockResolvedValue(false);
    mocks.accountActive.mockResolvedValue(true);
  });

  it("is the signed-in person", async () => {
    expect(await deviceApprover()).toEqual({ userId: "user-1", email: "dev@example.com" });
  });

  it("refuses a browser that is not signed in", async () => {
    mocks.getUser.mockResolvedValue({
      data: { user: null },
      error: new AuthSessionMissingError(),
    });
    const result = await deviceApprover();
    expect("error" in result && result.error.status).toBe(401);
  });

  it("refuses a session that skipped the account's two-factor sign-in", async () => {
    mocks.owesSecondFactor.mockResolvedValue(true);
    const result = await deviceApprover();
    expect("error" in result && result.error.status).toBe(401);
    expect(mocks.owesSecondFactor).toHaveBeenCalledWith(user, "jwt");
  });

  it("refuses a suspended account whose session still works", async () => {
    mocks.accountActive.mockResolvedValue(false);
    const result = await deviceApprover();
    expect("error" in result && result.error.status).toBe(401);
    expect(mocks.accountActive).toHaveBeenCalledWith("user-1");
  });

  it("asks to try again when the session could not be checked", async () => {
    mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error: { status: 503 } });
    const signIn = await deviceApprover();
    expect("error" in signIn && signIn.error.status).toBe(503);

    mocks.owesSecondFactor.mockRejectedValueOnce({ code: "PGRST003", message: "Timed out" });
    const factor = await deviceApprover();
    expect("error" in factor && factor.error.status).toBe(503);

    mocks.accountActive.mockRejectedValueOnce({ code: "57P03" });
    const account = await deviceApprover();
    expect("error" in account && account.error.status).toBe(503);
  });
});
