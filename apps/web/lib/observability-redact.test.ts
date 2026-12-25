import { describe, expect, it } from "vitest";
import { redactEvent } from "./observability-redact";

describe("redactEvent", () => {
  it("still redacts what JSON cannot hold", () => {
    const detail: Record<string, unknown> = { mail: "a@b.example", size: BigInt(12) };
    detail.self = detail;
    expect(redactEvent({ detail })).toEqual({
      detail: { mail: "[email]", size: "12", self: "[repeated]" },
    });
  });

  it("gives nothing rather than what it could not read", () => {
    const event = {
      mail: "a@b.example",
      get broken(): string {
        throw new Error("unreadable");
      },
    };
    expect(redactEvent(event)).toEqual({});
  });
});
