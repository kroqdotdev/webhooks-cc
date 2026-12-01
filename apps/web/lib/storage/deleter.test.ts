import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  deletePrefix: vi.fn(),
  reportError: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: mocks.rpc }),
}));
vi.mock("@/lib/observability", () => ({ reportError: mocks.reportError }));
vi.mock("./object-store", () => ({
  deletePrefix: mocks.deletePrefix,
  isObjectStorageConfigured: () => true,
}));

const { deleteQueuedObjects, REPORT_AFTER_ATTEMPTS } = await import("./deleter");

const PREFIX_A = "m/00000000-0000-4000-8000-00000000000a/";
const PREFIX_B = "m/00000000-0000-4000-8000-00000000000b/";

function claims(rows: { id: number; prefix: string; attempts: number }[]) {
  mocks.rpc.mockImplementation(async (name: string) =>
    name === "claim_storage_deletions"
      ? { data: rows, error: null }
      : { data: rows.length, error: null }
  );
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllMocks();
  warn.mockRestore();
});

describe("deleteQueuedObjects", () => {
  it("completes the prefixes it deleted", async () => {
    claims([
      { id: 1, prefix: PREFIX_A, attempts: 1 },
      { id: 2, prefix: PREFIX_B, attempts: 1 },
    ]);
    mocks.deletePrefix.mockResolvedValue(1);

    await expect(deleteQueuedObjects()).resolves.toBe(2);
    expect(mocks.rpc).toHaveBeenCalledWith("complete_storage_deletions", { p_ids: [1, 2] });
    expect(mocks.reportError).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("only logs a failure that its next lease may still fix", async () => {
    claims([
      { id: 1, prefix: PREFIX_A, attempts: REPORT_AFTER_ATTEMPTS - 1 },
      { id: 2, prefix: PREFIX_B, attempts: 1 },
    ]);
    mocks.deletePrefix.mockImplementation(async (prefix: string) => {
      if (prefix === PREFIX_A) throw new Error("object storage refused a delete (503)");
      return 1;
    });

    await expect(deleteQueuedObjects()).resolves.toBe(1);
    expect(mocks.rpc).toHaveBeenCalledWith("complete_storage_deletions", { p_ids: [2] });
    expect(mocks.reportError).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]).toContain("object storage refused a delete (503)");
  });

  it("names the fetch's own cause in the log line", async () => {
    claims([{ id: 1, prefix: PREFIX_A, attempts: 1 }]);
    mocks.deletePrefix.mockRejectedValue(
      new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") })
    );

    await deleteQueuedObjects();
    expect(warn.mock.calls[0]).toContain("fetch failed: connect ECONNREFUSED");
  });

  it("reports a prefix that keeps failing, with the error", async () => {
    claims([
      { id: 1, prefix: PREFIX_A, attempts: REPORT_AFTER_ATTEMPTS },
      { id: 2, prefix: PREFIX_B, attempts: 1 },
    ]);
    const error = new Error("object storage refused a delete (403)");
    mocks.deletePrefix.mockRejectedValue(error);

    await expect(deleteQueuedObjects()).resolves.toBe(0);
    expect(mocks.rpc).not.toHaveBeenCalledWith("complete_storage_deletions", expect.anything());
    expect(mocks.reportError).toHaveBeenCalledWith(
      "[storage] deleting stored objects failed",
      error,
      {
        failed: 2,
        persistent: 1,
        claimed: 2,
        attempts: REPORT_AFTER_ATTEMPTS,
      }
    );
    expect(warn).not.toHaveBeenCalled();
  });
});
