import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  reportError: vi.fn(),
  sendEmail: vi.fn(),
  owner: { data: null, error: null } as { data: unknown; error: unknown },
}));

vi.mock("@/lib/observability", () => ({ reportError: mocks.reportError }));
vi.mock("@/lib/email/mailer", () => ({ sendEmail: mocks.sendEmail }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => mocks.owner }) }) }),
  }),
}));

const {
  buildTwoFactorOffEmail,
  generateRecoveryCode,
  hashRecoveryCode,
  normalizeRecoveryCode,
  notifyTwoFactorOff,
} = await import("./mfa-recovery");

describe("recovery codes", () => {
  it("are 10 unambiguous symbols in two groups", () => {
    for (let i = 0; i < 50; i++) {
      const code = generateRecoveryCode();
      expect(code).toMatch(/^[2-9A-HJ-NP-Z]{5}-[2-9A-HJ-NP-Z]{5}$/);
      expect(code).not.toMatch(/[01OIL]/);
    }
  });

  it("match however they are typed", () => {
    expect(normalizeRecoveryCode(" ab3de-fg4hk ")).toBe("AB3DEFG4HK");
    expect(hashRecoveryCode("ab3de fg4hk")).toBe(hashRecoveryCode("AB3DE-FG4HK"));
    expect(hashRecoveryCode("AB3DE-FG4HK")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("are not repeated", () => {
    const codes = new Set(Array.from({ length: 200 }, generateRecoveryCode));
    expect(codes.size).toBe(200);
  });

  it("tells the owner how two-factor went off", () => {
    const email = buildTwoFactorOffEmail({
      to: "jordan@acme.example",
      how: "recovery_code",
      appUrl: "https://webhooks.cc",
    });
    expect(email.text).toContain("recovery code");
    expect(email.text).toContain("https://webhooks.cc/account/security");
    expect(email.text).toContain("If this was not you");
  });

  it("reports a notice it could not send because the owner could not be read", async () => {
    const error = { code: "PGRST003", message: "timed out" };
    mocks.owner = { data: null, error };
    await notifyTwoFactorOff("user-1", "recovery_code");
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.reportError).toHaveBeenCalledWith("[mfa] two-factor off notice failed", error);
  });
});
