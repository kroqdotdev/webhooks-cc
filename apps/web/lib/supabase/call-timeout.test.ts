import { afterEach, describe, expect, test, vi } from "vitest";
import { timedFetch, withSupabaseCallTimeout, withSupabaseDeadline } from "./call-timeout";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("withSupabaseCallTimeout", () => {
  test("cuts off a call that takes longer than the timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: unknown, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          })
      )
    );
    await expect(
      withSupabaseCallTimeout(20, () => timedFetch("https://db.test/rest/v1/x"))
    ).rejects.toMatchObject({ name: "TimeoutError" });
  });

  test("leaves calls outside one alone, and keeps the caller's own signal", async () => {
    const fetchMock = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    await timedFetch("https://db.test/a");
    expect(fetchMock).toHaveBeenLastCalledWith("https://db.test/a", undefined);

    const own = new AbortController();
    await withSupabaseCallTimeout(1_000, () =>
      timedFetch("https://db.test/b", { signal: own.signal })
    );
    const signal = (fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit])[1].signal!;
    expect(signal.aborted).toBe(false);
    own.abort();
    expect(signal.aborted).toBe(true);
  });
});

describe("withSupabaseDeadline", () => {
  const hang = (_input: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      if (init?.signal?.aborted) reject(init.signal.reason);
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });

  test("rejects once the time is up, and cuts off every call", async () => {
    const fetchMock = vi.fn(hang);
    vi.stubGlobal("fetch", fetchMock);
    const outcomes: unknown[] = [];
    const work = withSupabaseDeadline(20, async () => {
      await Promise.allSettled([timedFetch("https://db.test/a"), timedFetch("https://db.test/b")]);
      // A later call ends as it starts.
      await timedFetch("https://db.test/c").catch((error) => outcomes.push(error.name));
    });
    await expect(work).rejects.toMatchObject({ name: "TimeoutError" });
    // AbortError: supabase-js tries a TimeoutError again.
    await vi.waitFor(() => expect(outcomes).toEqual(["AbortError"]));
    expect(fetchMock.mock.calls.every(([, init]) => init?.signal?.aborted)).toBe(true);
  });

  test("hands back what the work made, or its error", async () => {
    await expect(withSupabaseDeadline(1_000, async () => 7)).resolves.toBe(7);
    await expect(
      withSupabaseDeadline(1_000, async () => {
        throw new Error("down");
      })
    ).rejects.toThrow("down");
  });
});
