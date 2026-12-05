import { describe, expect, it } from "vitest";
import { BILLING_ATTENTION_KINDS } from "@/lib/billing/attention";
import { ITEM_KEY, draftFromCase, factValue, type CaseRow } from "./billing-exceptions";

const USER = "6f1c1a52-5f43-4d0c-9a4b-1f2e3d4c5b6a";
const TEAM = "0b7e5f8a-1c2d-4e3f-8a9b-0c1d2e3f4a5b";

// Keys, repeats and handled marks are the database's
// (ops_billing_exception_cases(), migration 00118; tested in
// tests/integration/ops-health.test.ts). Here: what each case says.
function row(over: Partial<CaseRow> = {}): CaseRow {
  return {
    item_key: `dup:${USER}:sub_second:not_a_twin`,
    source: "billing.duplicate_plan_reported",
    kind: "duplicate_plan",
    user_id: USER,
    team_id: null,
    target_id: "sub_second",
    details: { reason: "not_a_twin", stored_subscription_id: "sub_held" },
    first_at: "2026-12-01T10:00:00.000Z",
    last_at: "2026-12-01T10:00:00.000Z",
    occurrences: 1,
    reopens: true,
    note: null,
    handled_by: null,
    handled_at: null,
    handled: false,
    ...over,
  };
}

describe("draftFromCase", () => {
  it("reads a second plan subscription left for a person", () => {
    const draft = draftFromCase(row({ occurrences: 3, last_at: "2026-12-02T10:00:00Z" }));
    expect(draft).toMatchObject({
      key: `dup:${USER}:sub_second:not_a_twin`,
      kind: "duplicate_plan",
      title: "A second live plan subscription",
      handleable: true,
      occurrences: 3,
      at: "2026-12-02T10:00:00Z",
      subscriptions: [
        { label: "The second subscription", id: "sub_second" },
        { label: "The one held", id: "sub_held" },
      ],
    });
    expect(draft.what).toMatch(/did not start within two hours/);
    expect(ITEM_KEY.test(draft.key)).toBe(true);
  });

  it("names a team's second plan", () => {
    const draft = draftFromCase(
      row({ source: "team.duplicate_plan_reported", user_id: null, team_id: TEAM })
    );
    expect(draft.title).toBe("A second live team plan subscription");
    expect(draft.teamId).toBe(TEAM);
  });

  it("reads an adopted plan with both subscriptions", () => {
    const draft = draftFromCase(
      row({
        source: "billing.plan_adopted",
        kind: "plan_adopted",
        target_id: "sub_new",
        details: { ended_subscription_id: "sub_old" },
      })
    );
    expect(draft.subscriptions).toEqual([
      { label: "Adopted", id: "sub_new" },
      { label: "Revoked", id: "sub_old" },
    ]);
  });

  it("reads what billing flagged, with its details as facts", () => {
    const draft = draftFromCase(
      row({
        source: "billing.attention_needed",
        kind: "overage_refused",
        target_id: "evt_1",
        details: { kind: "overage_refused", resource: "requests", amount: 4200, nested: { a: 1 } },
      })
    );
    expect(draft.facts).toEqual([
      { label: "Meter event", value: "evt_1" },
      { label: "Resource", value: "requests" },
      { label: "Unbilled", value: "4,200" },
    ]);
  });

  it("writes our codes and flags as words, keeping ids", () => {
    expect(factValue("credits", "page_credits")).toBe("page credits");
    expect(factValue("increase", true)).toBe("yes");
    expect(factValue("endedSubscriptionId", "sub_a_b")).toBe("sub_a_b");
    expect(factValue("otherSubscriptionIds", "sub_a,sub_b")).toBe("sub_a,sub_b");
  });

  it("tells a change that recorded no result from one that failed after Polar was asked", () => {
    const base = {
      source: "approvals",
      kind: "change_outcome_unknown",
      target_id: "8d2c9e40-0000-4000-8000-000000000001",
    };
    const unknown = draftFromCase(row({ ...base, details: { change: "Add 2 seats" } }));
    const unrecorded = draftFromCase(
      row({ ...base, details: { change: "Add 2 seats", unrecorded: true } })
    );
    expect(unknown.what).toMatch(/failed after Polar was asked/);
    expect(unrecorded.what).toMatch(/recorded no result/);
    expect(unrecorded.facts).toEqual([
      { label: "Approval", value: base.target_id },
      { label: "Change", value: "Add 2 seats" },
    ]);
  });

  it("reads a checkout link from the copies the case keeps", () => {
    const draft = draftFromCase(
      row({
        source: "billing_checkouts",
        kind: "checkout_mismatch",
        target_id: "link_1",
        details: {
          item: { kind: "plan", plan: "pro", interval: "month" },
          bought: { product: "prod_x", seats: null, units: null, amount: 900, currency: "usd" },
          mismatch: "replaced",
        },
      })
    );
    expect(draft.what).toMatch(/^The checkout session behind a link was replaced/);
    expect(draft.facts).toEqual([
      { label: "Link asked for", value: "The Pro plan, billed monthly." },
      { label: "Bought", value: "$9.00 before tax" },
      { label: "Link", value: "link_1" },
    ]);
  });

  it("still reads a checkout link whose stored item no longer parses", () => {
    const draft = draftFromCase(
      row({
        source: "billing_checkouts",
        kind: "checkout_unsettled",
        target_id: "link_2",
        details: { item: { kind: "gone" } },
      })
    );
    expect(draft.facts).toEqual([{ label: "Link", value: "link_2" }]);
  });

  it("has words for every kind billing records", () => {
    for (const kind of BILLING_ATTENTION_KINDS) {
      const draft = draftFromCase(
        row({ source: "billing.attention_needed", kind, target_id: "x_1", details: { kind } })
      );
      expect(draft.title, kind).not.toBe("Billing left a case for a person");
      expect(draft.todo, kind).toBeTruthy();
    }
  });

  it("shows a kind it has no words for rather than dropping it, since the count has it", () => {
    const draft = draftFromCase(
      row({ source: "billing.attention_needed", kind: "made_up", details: { kind: "made_up" } })
    );
    expect(draft.title).toBe("Billing left a case for a person");
    expect(draft.what).toContain("made up");
  });

  it("carries the note and whether it still covers the case", () => {
    const draft = draftFromCase(
      row({
        note: "Revoked it.",
        handled_by: USER,
        handled_at: "2026-12-02T12:00:00Z",
        handled: false,
      })
    );
    expect(draft.mark).toEqual({
      note: "Revoked it.",
      handled_by: USER,
      handled_at: "2026-12-02T12:00:00Z",
    });
    expect(draft.handled).toBe(false);
  });
});
