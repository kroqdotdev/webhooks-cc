import { beforeEach, describe, expect, it, vi } from "vitest";

const mockFns = vi.hoisted(() => ({
  rpc: vi.fn(),
  ingest: vi.fn(),
  reportError: vi.fn(),
  announce: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: mockFns.rpc }),
}));
vi.mock("@/lib/polar", () => ({
  createPolarClient: () => ({ events: { ingest: mockFns.ingest } }),
  getCapacityProductIds: () => null,
  loggablePolarError: (error: unknown) => error,
}));
vi.mock("@/lib/observability", () => ({ reportError: mockFns.reportError }));
vi.mock("@/lib/audit", () => ({ announceSystemEvent: mockFns.announce }));

import { overageEvent, reportOverage, type OverageReport } from "./overage-reporter";

const alice: OverageReport = {
  account_kind: "user",
  account_id: "user_a",
  polar_customer_id: "cus_a",
  from_total: 10,
  to_total: 25,
  lease: "2026-12-05T19:02:00.123456+00:00",
};
const acme: OverageReport = {
  account_kind: "team",
  account_id: "team_b",
  polar_customer_id: "cus_b",
  from_total: 0,
  to_total: 4,
  lease: "2026-12-05T19:02:00.654321+00:00",
};

function claims(rows: OverageReport[]) {
  mockFns.rpc.mockImplementation(async (name: string) =>
    name === "claim_overage_reports" ? { data: rows, error: null } : { data: null, error: null }
  );
}

describe("overageEvent", () => {
  it("names the range it covers, so a resend is the same event", () => {
    expect(overageEvent(alice)).toEqual({
      name: "request.overage",
      customer_id: "cus_a",
      external_id: "overage:user:user_a:10-25",
      metadata: { requests: 15 },
    });
  });
});

describe("reportOverage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFns.ingest.mockResolvedValue({ inserted: 1, duplicates: 0 });
  });

  it("sends every claimed range in one batch and confirms each", async () => {
    claims([alice, acme]);
    await expect(reportOverage()).resolves.toEqual({ sent: 2, failed: 0 });
    expect(mockFns.ingest).toHaveBeenCalledTimes(1);
    expect(mockFns.ingest.mock.calls[0][0].events).toHaveLength(2);
    expect(mockFns.rpc).toHaveBeenCalledWith("complete_overage_report", {
      p_account_kind: "team",
      p_account_id: "team_b",
      p_to_total: 4,
    });
  });

  it("falls back to one event at a time, so one bad customer cannot hold up the rest", async () => {
    claims([alice, acme]);
    mockFns.ingest
      .mockRejectedValueOnce(new Error("batch refused"))
      .mockRejectedValueOnce(new Error("unknown customer"))
      .mockResolvedValueOnce({ inserted: 1, duplicates: 0 });

    await expect(reportOverage()).resolves.toEqual({ sent: 1, failed: 1 });
    const completed = mockFns.rpc.mock.calls.filter(([name]) => name === "complete_overage_report");
    expect(completed).toEqual([
      [
        "complete_overage_report",
        { p_account_kind: "team", p_account_id: "team_b", p_to_total: 4 },
      ],
    ]);
  });

  it("sets aside a range Polar refuses for good, with its case, in one call", async () => {
    claims([alice]);
    mockFns.ingest
      .mockRejectedValueOnce(Object.assign(new Error("unprocessable"), { statusCode: 422 }))
      .mockRejectedValueOnce(Object.assign(new Error("unprocessable"), { statusCode: 422 }));

    await expect(reportOverage()).resolves.toEqual({ sent: 0, failed: 1 });
    // The range and the record for a person are one transaction
    // (set_aside_overage_report()), so neither happens without the other.
    expect(mockFns.rpc).toHaveBeenCalledWith("set_aside_overage_report", {
      p_resource: "requests",
      p_account_kind: "user",
      p_account_id: "user_a",
      p_to_total: 25,
      p_amount: 15,
      p_event_id: "overage:user:user_a:10-25",
      // Only the claim that still holds the range sets it aside.
      p_lease: "2026-12-05T19:02:00.123456+00:00",
    });
    expect(mockFns.rpc).not.toHaveBeenCalledWith("complete_overage_report", expect.anything());
    expect(mockFns.reportError).toHaveBeenCalled();
    // Not set aside (the mock answers null): nothing was recorded to announce.
    expect(mockFns.announce).not.toHaveBeenCalled();
  });

  it("announces the case SQL recorded when the range was set aside", async () => {
    mockFns.rpc.mockImplementation(async (name: string) =>
      name === "claim_overage_reports"
        ? { data: [acme], error: null }
        : name === "set_aside_overage_report"
          ? { data: true, error: null }
          : { data: null, error: null }
    );
    mockFns.ingest
      .mockRejectedValueOnce(Object.assign(new Error("unprocessable"), { statusCode: 422 }))
      .mockRejectedValueOnce(Object.assign(new Error("unprocessable"), { statusCode: 422 }));

    await reportOverage();
    expect(mockFns.announce).toHaveBeenCalledWith({
      action: "billing.attention_needed",
      outcome: "error",
      userId: null,
      teamId: "team_b",
      targetId: "overage:team:team_b:0-4",
      metadata: { kind: "overage_refused", resource: "requests", amount: 4 },
    });
  });

  it("reports a refused range it could not set aside", async () => {
    mockFns.rpc.mockImplementation(async (name: string) =>
      name === "claim_overage_reports"
        ? { data: [alice], error: null }
        : name === "set_aside_overage_report"
          ? { data: null, error: { message: "boom" } }
          : { data: null, error: null }
    );
    mockFns.ingest
      .mockRejectedValueOnce(Object.assign(new Error("unprocessable"), { statusCode: 422 }))
      .mockRejectedValueOnce(Object.assign(new Error("unprocessable"), { statusCode: 422 }));

    await reportOverage();
    expect(mockFns.reportError).toHaveBeenCalledWith(
      "[overage] refused range not set aside",
      "boom",
      expect.objectContaining({ accountId: "user_a" })
    );
    expect(mockFns.announce).not.toHaveBeenCalled();
  });

  it("never sets a range aside without the lease that names its claim", async () => {
    claims([{ ...alice, lease: null }]);
    mockFns.ingest
      .mockRejectedValueOnce(Object.assign(new Error("unprocessable"), { statusCode: 422 }))
      .mockRejectedValueOnce(Object.assign(new Error("unprocessable"), { statusCode: 422 }));

    await expect(reportOverage()).resolves.toEqual({ sent: 0, failed: 1 });
    expect(mockFns.rpc).not.toHaveBeenCalledWith("set_aside_overage_report", expect.anything());
  });

  it.each([401, 403])("keeps a range for a retry when Polar answers %i", async (statusCode) => {
    claims([alice]);
    mockFns.ingest
      .mockRejectedValueOnce(Object.assign(new Error("refused"), { statusCode }))
      .mockRejectedValueOnce(Object.assign(new Error("refused"), { statusCode }));

    await expect(reportOverage()).resolves.toEqual({ sent: 0, failed: 1 });
    expect(mockFns.rpc).not.toHaveBeenCalledWith("complete_overage_report", expect.anything());
    expect(mockFns.rpc).not.toHaveBeenCalledWith("set_aside_overage_report", expect.anything());
  });

  it("retries a range after a transient failure", async () => {
    claims([alice]);
    mockFns.ingest
      .mockRejectedValueOnce(Object.assign(new Error("busy"), { statusCode: 503 }))
      .mockRejectedValueOnce(Object.assign(new Error("busy"), { statusCode: 503 }));

    await expect(reportOverage()).resolves.toEqual({ sent: 0, failed: 1 });
    expect(mockFns.rpc).not.toHaveBeenCalledWith("complete_overage_report", expect.anything());
  });

  it("does nothing without claimed overage", async () => {
    claims([]);
    await expect(reportOverage()).resolves.toEqual({ sent: 0, failed: 0 });
    expect(mockFns.ingest).not.toHaveBeenCalled();
  });
});
