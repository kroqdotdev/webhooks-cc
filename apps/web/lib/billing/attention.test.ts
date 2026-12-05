import { beforeEach, describe, expect, it, vi } from "vitest";

const audit = vi.fn(async (input: unknown) => (void input, true));
vi.mock("@/lib/audit", () => ({ auditSystemEvent: (input: unknown) => audit(input) }));

const { recordBillingAttention } = await import("./attention");

beforeEach(() => audit.mockClear());

describe("recordBillingAttention", () => {
  it("records one audit event the exceptions page reads, with scalar details", async () => {
    await recordBillingAttention({
      kind: "overage_refused",
      userId: "user-1",
      targetId: "evt_1",
      details: { resource: "requests", amount: 4200, skipped: undefined, long: "x".repeat(300) },
    });
    expect(audit).toHaveBeenCalledWith({
      action: "billing.attention_needed",
      outcome: "error",
      userId: "user-1",
      teamId: null,
      targetId: "evt_1",
      metadata: {
        kind: "overage_refused",
        resource: "requests",
        amount: 4200,
        long: "x".repeat(200),
      },
    });
  });

  it("keeps the kind when a detail is named like it", async () => {
    await recordBillingAttention({
      kind: "multiple_live_plans",
      teamId: "team-1",
      details: { kind: "order_without_units", otherSubscriptionIds: "sub_a,sub_b" },
    });
    const call = audit.mock.calls[0][0] as { metadata: Record<string, unknown>; userId: unknown };
    expect(call.metadata.kind).toBe("multiple_live_plans");
    expect(call.metadata.otherSubscriptionIds).toBe("sub_a,sub_b");
    expect(call.userId).toBeNull();
  });

  it("says whether the case was stored", async () => {
    await expect(recordBillingAttention({ kind: "order_without_units" })).resolves.toBe(true);
    audit.mockResolvedValueOnce(false);
    await expect(recordBillingAttention({ kind: "order_without_units" })).resolves.toBe(false);
  });
});
