import { describe, expect, it } from "vitest";
import { isTransientDbError, withStatus } from "./transient-errors";

describe("isTransientDbError", () => {
  it("tells passing database errors from lasting ones", () => {
    for (const code of ["08006", "40001", "40P01", "53300", "57014", "57P01", "55P03", "PGRST001"])
      expect(isTransientDbError({ code, message: "x" })).toBe(true);
    expect(isTransientDbError(new TypeError("fetch failed"))).toBe(true);
    for (const code of ["23502", "22P02", "42883", "PGRST202"])
      expect(isTransientDbError({ code, message: "x" })).toBe(false);
  });

  it("takes a gateway's own answer while what is behind it is away as passing", () => {
    const envoy = {
      message:
        "upstream connect error or disconnect/reset before headers. reset reason: connection termination",
    };
    expect(isTransientDbError(envoy)).toBe(false);
    for (const status of [502, 503, 504])
      expect(isTransientDbError(withStatus({ ...envoy }, status))).toBe(true);
  });

  it("takes a fetch that failed as postgrest-js reports it as passing", () => {
    expect(isTransientDbError({ message: "TypeError: fetch failed", code: "" })).toBe(true);
    expect(
      isTransientDbError(withStatus({ message: "TypeError: fetch failed", code: "" }, 0))
    ).toBe(true);
    expect(
      isTransientDbError(
        withStatus({ message: "TypeError: Headers.append: invalid header value", code: "" }, 0)
      )
    ).toBe(false);
  });

  it("keeps a refusal a retry cannot change as lasting, whatever its status", () => {
    expect(isTransientDbError(withStatus({ message: "Invalid API key" }, 401))).toBe(false);
    expect(isTransientDbError(withStatus({ code: "PGRST202", message: "x" }, 404))).toBe(false);
    expect(isTransientDbError(withStatus({ code: "23502", message: "x" }, 503))).toBe(false);
    expect(isTransientDbError(new Error("boom"))).toBe(false);
  });

  it("takes only the TypeError a failed fetch throws as passing", () => {
    expect(isTransientDbError(new TypeError("fetch failed"))).toBe(true);
    expect(
      isTransientDbError(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }))
    ).toBe(true);
    expect(isTransientDbError(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(
      isTransientDbError({ message: "TimeoutError: The operation timed out.", code: "" })
    ).toBe(true);
  });

  it("looks at a wrapped error's cause", () => {
    const passing = new Error("claim failed: x", { cause: withStatus({ message: "x" }, 503) });
    const lasting = new Error("claim failed: x", { cause: { code: "42883", message: "x" } });
    expect(isTransientDbError(passing)).toBe(true);
    expect(isTransientDbError(lasting)).toBe(false);
  });
});
