import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  reportError: vi.fn(),
  parse: vi.fn(),
  assistSamples: vi.fn(),
}));

vi.mock("@/lib/observability", () => ({ reportError: mocks.reportError }));
vi.mock("@/lib/audit", () => ({ auditUserAction: vi.fn() }));
vi.mock("@/lib/email/mailer", () => ({ sendEmail: vi.fn() }));
vi.mock("@/lib/polar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/polar")>()),
  // Stands in for the real one: a Polar error comes back without its body.
  loggablePolarError: (error: unknown) => ({ name: "PolarError", detail: "scrubbed", error }),
}));
vi.mock("@/lib/ai/endpoint-assist", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/endpoint-assist")>()),
  assistSamples: mocks.assistSamples,
  aiAssistState: async () => "offered",
}));
vi.mock("./actions", () => ({ actionSpec: () => ({ parse: mocks.parse }) }));
vi.mock("./store", () => ({
  ApprovalError: class ApprovalError extends Error {},
  approvalEmailRecipient: vi.fn(),
  createApproval: vi.fn(),
}));

const { requestApproval } = await import("./request");
const { actionSpec } = await vi.importActual<typeof import("./actions")>("./actions");

beforeEach(() => mocks.reportError.mockClear());

describe("asking for an approval", () => {
  test("a failure while quoting is reported through loggablePolarError, never raw", async () => {
    const raw = new Error('{"detail":"customer jane@example.com not found"}');
    mocks.parse.mockRejectedValueOnce(raw);
    const response = await requestApproval(
      new Request("https://webhooks.cc/api/billing", { method: "POST" }),
      { userId: "owner", keyId: "key-1" },
      "billing.change",
      {}
    );
    expect(response.status).toBe(500);
    expect(mocks.reportError).toHaveBeenCalledTimes(1);
    const [, reported] = mocks.reportError.mock.calls[0];
    expect(reported).toMatchObject({ name: "PolarError", detail: "scrubbed" });
    expect(reported).not.toBe(raw);
  });
});

describe("the facts on an AI setup approval", () => {
  test("a failed read of the emails is reported, and never shown as emails that are gone", async () => {
    const failure = { code: "PGRST003", message: "timed out" };
    mocks.assistSamples.mockRejectedValueOnce(failure);
    const facts = await actionSpec("ai.assist").details(
      { slug: "abc123", ask: { kind: "layout", description: "" }, requestIds: ["request-1"] },
      "owner"
    );
    expect(facts).toContainEqual({
      label: "Emails",
      value: "They could not be read just now; reload to see them",
    });
    expect(mocks.reportError).toHaveBeenCalledWith(expect.any(String), failure);
  });
});
