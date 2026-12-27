import { describe, expect, it } from "vitest";
import type { SenderAnswer } from "./sender";
import {
  explainNoAnswer,
  explainSenderAnswer,
  explainZapierAnswer,
  zapierReceipt,
} from "./sender-answer";

function answer(status: number, body = "", headers: [string, string][] = []): SenderAnswer {
  return {
    sent: true,
    status,
    durationMs: 10,
    headers,
    body,
    truncated: false,
    location: status >= 300 && status < 400 ? "https://example.com/new" : null,
    dropped: [],
  };
}

describe("explainSenderAnswer", () => {
  it("counts only a 2xx as accepted", () => {
    expect(explainSenderAnswer(answer(204)).outcome).toBe("ok");
    for (const status of [301, 400, 401, 404, 418, 500, 503]) {
      expect(explainSenderAnswer(answer(status)).outcome, String(status)).toBe("failed");
    }
  });

  it("does not call an answer that broke off delivered, or silent", () => {
    const broken = { ...answer(200), truncated: true };
    expect(explainSenderAnswer(broken).detail).toMatch(/^Only the first part/);
    expect(explainZapierAnswer(broken).title).toBe("200: Zapier accepted the request");
  });

  it("names a redirect's target and a 429's wait", () => {
    expect(explainSenderAnswer(answer(308)).detail).toContain("https://example.com/new");
    expect(explainSenderAnswer(answer(429, "", [["retry-after", "30"]])).detail).toContain(
      "Retry-After: 30"
    );
  });
});

describe("explainNoAnswer", () => {
  const explain = (code: "timeout" | "unreachable", error: string) =>
    explainNoAnswer({ sent: false, code, error, durationMs: 1, dropped: [] });

  it("does not call a timeout or a dropped connection a failure, since the request may have landed", () => {
    expect(explain("timeout", "").outcome).toBe("unreadable");
    for (const error of ["The connection was reset.", "The connection failed."]) {
      expect(explain("unreachable", error).outcome).toBe("unreadable");
      expect(explain("unreachable", error).detail).not.toContain("Nothing was delivered");
    }
    expect(explain("unreachable", "The connection was refused.").detail).toBe(
      "The connection was refused. Nothing was delivered."
    );
  });
});

describe("explainZapierAnswer", () => {
  const receipt = '{"attempt":"a1","id":"i1","request_id":"r1","status":"success"}';

  it("reads Zapier's receipt and always warns that a 200 is not a run", () => {
    const explained = explainZapierAnswer(answer(200, receipt));
    expect(explained).toMatchObject({ outcome: "ok", title: "Zapier accepted the request" });
    expect(explained.detail).toContain("r1");
    expect(explained.warning).toMatch(/does not prove/);
    expect(explainZapierAnswer(answer(200, "")).title).toMatch(/silently/);
  });

  it("explains the errors Zapier documents", () => {
    expect(explainZapierAnswer(answer(404)).title).toMatch(/off or deleted/);
    expect(explainZapierAnswer(answer(413)).detail).toMatch(/10 MB/);
    expect(explainZapierAnswer(answer(429)).detail).toMatch(/20,000/);
    expect(explainZapierAnswer(answer(500)).outcome).toBe("failed");
  });
});

describe("zapierReceipt", () => {
  it("reads the status and request id, and nothing from other bodies", () => {
    expect(zapierReceipt('{"status":"success","id":"x"}')).toEqual({
      status: "success",
      requestId: null,
    });
    expect(zapierReceipt("ok")).toBeNull();
    expect(zapierReceipt("[1]")).toBeNull();
  });
});
