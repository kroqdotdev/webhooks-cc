import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * GoTrue's ban follows what the database holds, read just before it is set
 * (migration 00116): an account that cannot be read leaves GoTrue alone.
 */

const updateUserById = vi.fn();
const rpc = vi.fn();
let reads: { data: unknown; error: unknown }[] = [];

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc,
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => reads.shift() ?? { data: null, error: null },
        }),
      }),
    }),
    auth: { admin: { updateUserById } },
  }),
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));
let tunnels: object | null = null;
const stopShares = vi.fn();
vi.mock("@/lib/tunnels/config", () => ({ tunnelConfig: () => tunnels }));
vi.mock("@/lib/tunnels/stops", () => ({ stopShares }));
vi.mock("@/lib/tunnels/access", () => ({ closeRunsWithoutAccess: vi.fn() }));

const { AbuseActionError, setAccountSuspended, stopSharesOfSuspended, syncGoTrueBan } =
  await import("./actions");

const USER = "00000000-0000-4000-8000-000000000001";
const REPORT = { id: "report", staffId: USER };
const readError = { data: null, error: new Error("connection lost") };
const timedOut = (until: string) => ({
  data: { suspended_at: "2026-12-04T10:00:00Z", suspended_until: until },
  error: null,
});

beforeEach(() => {
  updateUserById.mockReset().mockResolvedValue({ error: null });
  rpc.mockReset();
  stopShares.mockReset().mockResolvedValue({ stopped: 0, edgeReached: true });
  tunnels = null;
  reads = [];
});

describe("syncGoTrueBan", () => {
  it("leaves GoTrue alone when the account cannot be read", async () => {
    reads = [readError];
    const sync = await syncGoTrueBan(USER);
    expect(sync.ok).toBe(false);
    expect(sync.warnings).toHaveLength(1);
    expect(updateUserById).not.toHaveBeenCalled();
  });

  it("bans until a timeout's end, never for a hundred years", async () => {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    reads = [timedOut(until), timedOut(until)];
    const sync = await syncGoTrueBan(USER);
    expect(sync).toMatchObject({ ok: true, state: { suspended: true, until } });
    expect(updateUserById).toHaveBeenCalledTimes(1);
    expect(updateUserById.mock.calls[0][1].ban_duration).toMatch(/^\d+s$/);
  });

  it("sets GoTrue again when the account changed while it was set", async () => {
    const lifted = { data: { suspended_at: null, suspended_until: null }, error: null };
    reads = [
      { data: { suspended_at: "2026-12-04T10:00:00Z", suspended_until: null }, error: null },
    ];
    reads.push(lifted, lifted);
    const sync = await syncGoTrueBan(USER);
    expect(sync).toMatchObject({ ok: true, state: { suspended: false } });
    expect(updateUserById.mock.calls.map((call) => call[1].ban_duration)).toEqual([
      "876000h",
      "none",
    ]);
  });
});

describe("setAccountSuspended", () => {
  it("does not touch GoTrue when the timeout of an account suspended already cannot be read", async () => {
    rpc.mockResolvedValue({ data: { status: "unchanged" }, error: null });
    reads = [readError];
    const attempt = setAccountSuspended(USER, true, REPORT);
    await expect(attempt).rejects.toBeInstanceOf(AbuseActionError);
    await expect(attempt).rejects.toMatchObject({ status: 502 });
    expect(updateUserById).not.toHaveBeenCalled();
  });

  it("keeps a timeout's end in GoTrue for an account timed out already", async () => {
    rpc.mockResolvedValue({ data: { status: "unchanged" }, error: null });
    const until = new Date(Date.now() + 86_400_000).toISOString();
    reads = [timedOut(until), timedOut(until)];
    await expect(setAccountSuspended(USER, true, REPORT)).rejects.toMatchObject({ status: 409 });
    expect(updateUserById.mock.calls[0][1].ban_duration).not.toBe("876000h");
  });
});

describe("lifting from a report", () => {
  it("tries GoTrue again for a lift that committed, and fails while GoTrue still refuses", async () => {
    rpc.mockResolvedValue({ data: { status: "not_suspended" }, error: null });
    const lifted = { data: { suspended_at: null, suspended_until: null }, error: null };
    reads = [lifted, lifted];
    updateUserById.mockResolvedValue({ error: new Error("GoTrue is down") });
    const attempt = setAccountSuspended(USER, false, REPORT);
    await expect(attempt).rejects.toMatchObject({ status: 502 });
    expect(updateUserById.mock.calls[0][1].ban_duration).toBe("none");
  });
});

describe("stopSharesOfSuspended", () => {
  beforeEach(() => {
    tunnels = {};
  });

  it("stops every share while the account is still suspended", async () => {
    reads = [{ data: { suspended_at: "2026-12-04T10:00:00Z" }, error: null }];
    await stopSharesOfSuspended(USER, [], "2026-12-04T10:00:00Z");
    expect(stopShares).toHaveBeenCalledWith({ userId: USER, startedBefore: undefined }, "staff");
  });

  it("stops only shares started before the suspension when it was lifted since", async () => {
    reads = [{ data: { suspended_at: null }, error: null }];
    await stopSharesOfSuspended(USER, [], "2026-12-04T10:00:00Z");
    expect(stopShares).toHaveBeenCalledWith(
      { userId: USER, startedBefore: "2026-12-04T10:00:00Z" },
      "staff"
    );
  });
});
