import { beforeEach, describe, expect, test, vi } from "vitest";

const mockFns = vi.hoisted(() => ({
  authenticateRequestRequireUser: vi.fn(),
  validateNotificationUrl: vi.fn(),
  validateMockResponseField: vi.fn(),
  validateResponseRules: vi.fn(),
  resolveEndpointAccess: vi.fn(),
  getEndpointBySlugForUser: vi.fn(),
  updateEndpointBySlugForUser: vi.fn(),
  deleteEndpointBySlugForUser: vi.fn(),
  isSigningKeyConfigured: vi.fn(),
  endpointRetentionCap: vi.fn(),
  isFavoriteEndpoint: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({
  authenticateRequestRequireUser: mockFns.authenticateRequestRequireUser,
}));

vi.mock("@/lib/request-validation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/request-validation")>();
  return {
    ...actual,
    validateNotificationUrl: mockFns.validateNotificationUrl,
    validateMockResponseField: mockFns.validateMockResponseField,
    validateResponseRules: mockFns.validateResponseRules,
  };
});

vi.mock("@/lib/forwarding/config", () => ({
  allowPrivateTargets: () => false,
}));

vi.mock("@/lib/supabase/teams", () => ({
  resolveEndpointAccess: mockFns.resolveEndpointAccess,
}));

vi.mock("@/lib/supabase/endpoints", () => ({
  getEndpointBySlugForUser: mockFns.getEndpointBySlugForUser,
  updateEndpointBySlugForUser: mockFns.updateEndpointBySlugForUser,
  deleteEndpointBySlugForUser: mockFns.deleteEndpointBySlugForUser,
  endpointRetentionCap: mockFns.endpointRetentionCap,
}));

vi.mock("@/lib/supabase/endpoint-favorites", () => ({
  isFavoriteEndpoint: mockFns.isFavoriteEndpoint,
}));

vi.mock("@/lib/crypto", () => ({
  isSigningKeyConfigured: mockFns.isSigningKeyConfigured,
}));

const params = { params: Promise.resolve({ slug: "demo" }) };

function patchRequest(body: Record<string, unknown>) {
  return new Request("https://webhooks.cc/api/endpoints/demo", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("GET /api/endpoints/[slug]", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mockFns.authenticateRequestRequireUser.mockResolvedValue({ success: true, userId: "member_1" });
    mockFns.getEndpointBySlugForUser.mockResolvedValue({
      slug: "demo",
      notificationUrl: "https://hooks.example.com/secret",
      forwardUrl: null,
      forwardHeaders: [],
    });
  });

  test("reports the caller's own favourite, also on an endpoint shared with them", async () => {
    mockFns.resolveEndpointAccess.mockResolvedValue({
      ownerId: "owner_123",
      endpointId: "endpoint_123",
      isOwner: false,
    });
    mockFns.isFavoriteEndpoint.mockResolvedValue(true);
    const { GET } = await import("./route");
    const response = await GET(new Request("https://webhooks.cc/api/endpoints/demo"), params);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.favorite).toBe(true);
    expect(body.notificationUrl).toBeUndefined();
    expect(mockFns.isFavoriteEndpoint).toHaveBeenCalledWith("member_1", "endpoint_123");
  });
});

describe("PATCH /api/endpoints/[slug]", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mockFns.authenticateRequestRequireUser.mockResolvedValue({ success: true, userId: "user_123" });
    mockFns.validateNotificationUrl.mockReturnValue({ valid: true });
    mockFns.validateMockResponseField.mockReturnValue({ valid: true });
    mockFns.validateResponseRules.mockReturnValue({ valid: true });
    mockFns.resolveEndpointAccess.mockResolvedValue({
      ownerId: "owner_123",
      endpointId: "endpoint_123",
      isOwner: true,
    });
    mockFns.getEndpointBySlugForUser.mockResolvedValue({
      signingProvider: null,
      hasSigningSecret: false,
      signingHeader: null,
    });
    mockFns.updateEndpointBySlugForUser.mockResolvedValue({ slug: "demo" });
    mockFns.isSigningKeyConfigured.mockReturnValue(true);
    mockFns.endpointRetentionCap.mockResolvedValue(31);
  });

  test("refuses a retention longer than the plan's, and changes nothing", async () => {
    const { PATCH } = await import("./route");
    const response = await PATCH(patchRequest({ retentionDays: 32 }), params);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "retentionDays: at most 31 days on this endpoint's plan",
    });
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();
  });

  test("turns signature verification off on a Generic HMAC endpoint", async () => {
    mockFns.getEndpointBySlugForUser.mockResolvedValue({
      signingProvider: "generic-hmac",
      hasSigningSecret: true,
      signingHeader: "x-signature",
    });
    const { PATCH } = await import("./route");
    const off = { signingProvider: null, signingSecret: null, signingHeader: null };
    const response = await PATCH(patchRequest(off), params);

    expect(response.status).toBe(200);
    expect(mockFns.updateEndpointBySlugForUser).toHaveBeenCalledWith(expect.objectContaining(off));
    // The header alone still has to be a valid one while the provider stays.
    const bad = await PATCH(patchRequest({ signingHeader: null }), params);
    expect(bad.status).toBe(400);
  });

  test("sets, normalises and clears the agent repository", async () => {
    const { PATCH } = await import("./route");
    for (const [sent, stored] of [
      ["acme/api", "acme/api"],
      [" acme/api.git ", "acme/api"],
      [null, null],
      ["", null],
    ] as const) {
      mockFns.updateEndpointBySlugForUser.mockClear();
      const response = await PATCH(patchRequest({ agentRepo: sent }), params);
      expect(response.status).toBe(200);
      expect(mockFns.updateEndpointBySlugForUser).toHaveBeenCalledWith(
        expect.objectContaining({ agentRepo: stored })
      );
    }
  });

  test("refuses an agent repository that is not owner/name", async () => {
    const { PATCH } = await import("./route");
    for (const agentRepo of ["acme", "https://github.com/acme/api", "-acme/api", "acme/..", 7]) {
      const response = await PATCH(patchRequest({ agentRepo }), params);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toMatch(/^agentRepo must be/);
    }
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();
  });

  test("leaves the agent repository alone when it is not sent", async () => {
    const { PATCH } = await import("./route");
    await PATCH(patchRequest({ name: "Orders" }), params);
    expect(mockFns.updateEndpointBySlugForUser).toHaveBeenCalledWith(
      expect.objectContaining({ agentRepo: undefined })
    );
  });

  test("rejects SendGrid as a signing provider", async () => {
    const { PATCH } = await import("./route");
    const response = await PATCH(patchRequest({ signingProvider: "sendgrid" }), params);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid signing provider" });
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();
  });

  test("requires a fresh secret when changing provider", async () => {
    mockFns.getEndpointBySlugForUser.mockResolvedValue({
      signingProvider: "stripe",
      hasSigningSecret: true,
      signingHeader: null,
    });

    const { PATCH } = await import("./route");
    const response = await PATCH(patchRequest({ signingProvider: "github" }), params);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "A signing secret is required for github",
    });
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();
  });

  test("refuses a Discord public key that is not 64 hex characters, and saves nothing", async () => {
    const { PATCH } = await import("./route");
    const response = await PATCH(
      patchRequest({ signingProvider: "discord", signingSecret: "not-a-key" }),
      params
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error:
        "signingSecret for discord is the application's public key: 64 hex characters, from the Discord developer portal's General Information page.",
    });
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();
  });

  test("checks a new Discord key when the provider stays Discord", async () => {
    mockFns.getEndpointBySlugForUser.mockResolvedValue({
      signingProvider: "discord",
      hasSigningSecret: true,
      signingHeader: null,
    });

    const { PATCH } = await import("./route");
    const refused = await PATCH(patchRequest({ signingSecret: "a".repeat(63) }), params);
    expect(refused.status).toBe(400);
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();

    const key = "0123456789abcdef".repeat(4);
    const saved = await PATCH(patchRequest({ signingSecret: key }), params);
    expect(saved.status).toBe(200);
    expect(mockFns.updateEndpointBySlugForUser).toHaveBeenCalledWith(
      expect.objectContaining({ signingSecret: key })
    );
  });

  test("requires a header when configuring Generic HMAC", async () => {
    const { PATCH } = await import("./route");
    const response = await PATCH(
      patchRequest({ signingProvider: "generic-hmac", signingSecret: "secret" }),
      params
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid signing header name" });
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();
  });

  test("checks signing key only after endpoint access succeeds", async () => {
    mockFns.resolveEndpointAccess.mockResolvedValue(null);
    mockFns.isSigningKeyConfigured.mockReturnValue(false);

    const { PATCH } = await import("./route");
    const response = await PATCH(patchRequest({ signingSecret: "secret" }), params);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Endpoint not found" });
    expect(mockFns.isSigningKeyConfigured).not.toHaveBeenCalled();
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();
  });

  test("rejects owner-only notification updates from team members", async () => {
    mockFns.resolveEndpointAccess.mockResolvedValue({
      ownerId: "owner_123",
      endpointId: "endpoint_123",
      isOwner: false,
    });

    const { PATCH } = await import("./route");
    const response = await PATCH(
      patchRequest({ notificationUrl: "https://example.com/webhook" }),
      params
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error:
        "Only the endpoint owner can update where it is listed, or its email, retention, agent repository, notification, forwarding or signing settings",
    });
    expect(mockFns.getEndpointBySlugForUser).not.toHaveBeenCalled();
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();
  });

  test("rejects retention updates from team members", async () => {
    mockFns.resolveEndpointAccess.mockResolvedValue({
      ownerId: "owner_123",
      endpointId: "endpoint_123",
      isOwner: false,
    });

    const { PATCH } = await import("./route");
    for (const body of [
      { deleteAfterDelivery: true },
      { retentionDays: 1 },
      { agentRepo: "acme/api" },
    ]) {
      const response = await PATCH(patchRequest(body), params);
      expect(response.status).toBe(403);
    }
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();
  });

  test("rejects owner-only signing updates from team members", async () => {
    mockFns.resolveEndpointAccess.mockResolvedValue({
      ownerId: "owner_123",
      endpointId: "endpoint_123",
      isOwner: false,
    });

    const { PATCH } = await import("./route");
    const response = await PATCH(
      patchRequest({ signingProvider: "stripe", signingSecret: "whsec_test" }),
      params
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error:
        "Only the endpoint owner can update where it is listed, or its email, retention, agent repository, notification, forwarding or signing settings",
    });
    expect(mockFns.getEndpointBySlugForUser).not.toHaveBeenCalled();
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();
  });

  test("rejects forwarding updates from team members", async () => {
    mockFns.resolveEndpointAccess.mockResolvedValue({
      ownerId: "owner_123",
      endpointId: "endpoint_123",
      isOwner: false,
    });

    const { PATCH } = await import("./route");
    const response = await PATCH(
      patchRequest({ forwardEnabled: true, forwardUrl: "https://api.example.com/hooks/email" }),
      params
    );

    expect(response.status).toBe(403);
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();
  });

  test("rejects the email extracts setting from team members", async () => {
    mockFns.resolveEndpointAccess.mockResolvedValue({
      ownerId: "owner_123",
      endpointId: "endpoint_123",
      isOwner: false,
    });

    const { PATCH } = await import("./route");
    const response = await PATCH(patchRequest({ showEmailExtracts: false }), params);

    expect(response.status).toBe(403);
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();
  });

  test("refuses a forwarding URL that is not public https", async () => {
    const { PATCH } = await import("./route");
    for (const forwardUrl of [
      "http://api.example.com/x",
      "https://10.0.0.5/x",
      "https://localhost/x",
    ]) {
      const response = await PATCH(patchRequest({ forwardUrl }), params);
      expect(response.status, forwardUrl).toBe(400);
    }
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();
  });

  test("allows team members to update non-secret endpoint settings", async () => {
    mockFns.resolveEndpointAccess.mockResolvedValue({
      ownerId: "owner_123",
      endpointId: "endpoint_123",
      isOwner: false,
    });

    const { PATCH } = await import("./route");
    const response = await PATCH(patchRequest({ name: "Shared Demo" }), params);

    expect(response.status).toBe(200);
    expect(mockFns.updateEndpointBySlugForUser).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "owner_123",
        slug: "demo",
        name: "Shared Demo",
      })
    );
  });

  test("returns 503 for valid signing updates when the encryption key is missing", async () => {
    mockFns.isSigningKeyConfigured.mockReturnValue(false);

    const { PATCH } = await import("./route");
    const response = await PATCH(
      patchRequest({
        signingProvider: "stripe",
        signingSecret: "whsec_test",
      }),
      params
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: "Signature verification is not available. Contact support.",
    });
    expect(mockFns.updateEndpointBySlugForUser).not.toHaveBeenCalled();
  });
});
