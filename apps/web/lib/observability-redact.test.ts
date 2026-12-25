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

  it("redacts after a line break, a tab and a control character, and in keys", () => {
    const text = "Undeliverable:\na@b.example\tc@d.example\u0001e@f.example";
    expect(redactEvent({ text, "g@h.example": 1 })).toEqual({
      text: "Undeliverable:\n[email]\t[email]\u0001[email]",
      "[email]": 1,
    });
  });

  it("marks only the property it could not read", () => {
    const event = {
      mail: "a@b.example",
      detail: {
        get broken(): string {
          throw new Error("unreadable");
        },
      },
    };
    expect(redactEvent(event)).toEqual({ mail: "[email]", detail: "[unreadable]" });
  });

  it("leaves other values as JSON holds them", () => {
    const shared = { n: 1 };
    const event = { a: shared, b: shared, at: new Date(0), none: null, list: [1, "x", true] };
    expect(redactEvent(event)).toEqual({ ...event, at: "1970-01-01T00:00:00.000Z" });
  });
});
