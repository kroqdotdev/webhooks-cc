import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ accountActive: vi.fn(), generateLink: vi.fn() }));
const user = { id: "user-1", email: "me@example.com" };

vi.mock("@/lib/account-status", () => ({ accountActive: mocks.accountActive }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user } }),
      getSession: async () => ({ data: { session: { access_token: "jwt" } } }),
    },
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ auth: { admin: { generateLink: mocks.generateLink } } }),
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimitByKeyWithInfo: async () => ({}) }));
vi.mock("@/lib/mfa-session", () => ({ passedSecondFactor: async () => false }));
vi.mock("@/lib/audit", () => ({ auditUserAction: vi.fn() }));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));

import { newNonce, nonceHash, sealGrant } from "@/lib/site-switch";
import { GET } from "./route";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SIGNING_SECRET_KEY", Buffer.alloc(32, 7).toString("base64"));
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://webhooks.cc");
  vi.stubEnv("NEXT_PUBLIC_MAILHOOKS_URL", "https://mailhooks.cc");
  mocks.accountActive.mockResolvedValue(true);
  mocks.generateLink.mockResolvedValue({
    data: { user, properties: { hashed_token: "hash" } },
    error: null,
  });
});

async function issue(): Promise<URL> {
  const url = new URL("https://webhooks.cc/auth/switch/issue");
  url.searchParams.set("g", sealGrant({ userId: user.id, expires: Date.now() + 60_000 }));
  url.searchParams.set("n", nonceHash(newNonce()));
  const response = await GET(new Request(url, { headers: { host: "webhooks.cc" } }));
  return new URL(response.headers.get("location")!);
}

describe("a site switch's ticket", () => {
  it("is made for the signed-in account", async () => {
    const to = await issue();
    expect(to.origin + to.pathname).toBe("https://mailhooks.cc/auth/switch/finish");
    expect(mocks.accountActive).toHaveBeenCalledWith(user.id);
  });

  it("is not made for a suspended account, or one that could not be looked up", async () => {
    mocks.accountActive.mockResolvedValueOnce(false);
    expect((await issue()).searchParams.get("error")).toBe("switch_failed");
    mocks.accountActive.mockRejectedValueOnce(new Error("no answer"));
    expect((await issue()).searchParams.get("error")).toBe("switch_failed");
    expect(mocks.generateLink).not.toHaveBeenCalled();
  });
});
