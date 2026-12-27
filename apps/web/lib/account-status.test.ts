import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ account: vi.fn(), eq: vi.fn(), getUser: vi.fn() }));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    auth: { getUser: mocks.getUser },
    from: (table: string) => ({
      select: () => ({
        eq: (column: string, value: string) => {
          mocks.eq(table, column, value);
          return {
            limit: mocks.account,
            maybeSingle: async () => ({ data: { user_id: value }, error: null }),
          };
        },
      }),
    }),
  }),
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));
vi.mock("@/lib/mfa-session", () => ({ passedSecondFactor: async () => true }));

import { accountActive } from "./account-status";
import { staffSession } from "./staff";

const SUSPENDED = { data: [{ suspended_at: "2026-12-01T00:00:00Z" }], error: null };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.account.mockResolvedValue({ data: [{ suspended_at: null }], error: null });
  mocks.getUser.mockResolvedValue({ data: { user: { id: "user-1" } }, error: null });
});

describe("accountActive", () => {
  it("is the account's own row, not suspended", async () => {
    expect(await accountActive("user-1")).toBe(true);
    expect(mocks.eq).toHaveBeenCalledWith("users", "id", "user-1");
  });

  it("is false for a suspended account and for one without a row", async () => {
    mocks.account.mockResolvedValueOnce(SUSPENDED);
    expect(await accountActive("user-1")).toBe(false);
    mocks.account.mockResolvedValueOnce({ data: [], error: null });
    expect(await accountActive("user-1")).toBe(false);
  });

  it("throws when the row could not be looked up", async () => {
    mocks.account.mockResolvedValueOnce({ data: null, error: { code: "57P03" } });
    await expect(accountActive("user-1")).rejects.toMatchObject({ code: "57P03" });
    mocks.account.mockResolvedValueOnce({ data: null, error: null });
    await expect(accountActive("user-1")).rejects.toThrow("empty");
  });
});

describe("staffSession", () => {
  const request = new Request("https://webhooks.cc/api/ops", {
    headers: { Authorization: "Bearer session" },
  });

  it("is the staff member's, unless the account is suspended or cannot be looked up", async () => {
    expect(await staffSession(request)).toMatchObject({ userId: "user-1", aal2: true });
    mocks.account.mockResolvedValueOnce(SUSPENDED);
    expect(await staffSession(request)).toBeNull();
    mocks.account.mockResolvedValueOnce({ data: null, error: { code: "57P03" } });
    expect(await staffSession(request)).toBeNull();
  });
});
