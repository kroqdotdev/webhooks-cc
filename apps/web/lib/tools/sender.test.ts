import { describe, expect, it } from "vitest";
import {
  SENDER_MAX_BODY_BYTES,
  SENDER_MAX_HEADERS,
  isDroppedHeader,
  parseSenderRequest,
  parseZapierHookUrl,
  senderCurl,
} from "./sender";

const base = {
  tool: "webhook-sender",
  method: "POST",
  url: "https://example.com/hook",
  headers: [["Content-Type", "application/json"]],
  body: '{"a":1}',
};

describe("parseSenderRequest", () => {
  it("accepts a plain request", () => {
    const parsed = parseSenderRequest(base);
    expect(parsed).toEqual({
      ok: true,
      request: {
        tool: "webhook-sender",
        method: "POST",
        url: "https://example.com/hook",
        headers: [["Content-Type", "application/json"]],
        body: '{"a":1}',
      },
      dropped: [],
    });
  });

  it("refuses an unknown tool and a method outside the list", () => {
    expect(parseSenderRequest({ ...base, tool: "other" })).toMatchObject({ ok: false });
    expect(parseSenderRequest({ ...base, method: "OPTIONS" })).toMatchObject({
      ok: false,
      field: "method",
    });
    expect(parseSenderRequest({ ...base, method: "patch" })).toMatchObject({
      ok: true,
      request: { method: "PATCH" },
    });
  });

  it("refuses URLs that are not http or https", () => {
    for (const url of ["", "example.com/hook", "ftp://example.com/x", "javascript:alert(1)"]) {
      expect(parseSenderRequest({ ...base, url })).toMatchObject({ ok: false, field: "url" });
    }
    expect(parseSenderRequest({ ...base, url: `https://e.com/${"a".repeat(3000)}` })).toMatchObject(
      { ok: false, field: "url" }
    );
  });

  it("drops hop-by-hop, proxy and client address headers and says which", () => {
    const parsed = parseSenderRequest({
      ...base,
      headers: [
        ["Host", "evil.example"],
        ["Content-Length", "5"],
        ["Connection", "close"],
        ["X-Forwarded-For", "1.2.3.4"],
        ["Forwarded", "for=1.2.3.4"],
        ["CF-Connecting-IP", "1.2.3.4"],
        ["X-Real-IP", "1.2.3.4"],
        ["X-Auth", "guess"],
        ["X-Signature", "abc"],
      ],
    });
    expect(parsed.ok && parsed.request.headers).toEqual([["X-Signature", "abc"]]);
    expect(parsed.ok && parsed.dropped).toEqual([
      "host",
      "content-length",
      "connection",
      "x-forwarded-for",
      "forwarded",
      "cf-connecting-ip",
      "x-real-ip",
      "x-auth",
    ]);
  });

  it("caps the number of headers and checks names and values", () => {
    const many = Array.from({ length: SENDER_MAX_HEADERS + 1 }, (_, i) => [`x-h${i}`, "v"]);
    expect(parseSenderRequest({ ...base, headers: many })).toMatchObject({
      ok: false,
      field: "headers",
    });
    expect(parseSenderRequest({ ...base, headers: [["bad name", "v"]] })).toMatchObject({
      ok: false,
      field: "headers",
    });
    expect(
      parseSenderRequest({ ...base, headers: [["x-a", "line\r\nX-Injected: 1"]] })
    ).toMatchObject({ ok: false, field: "headers" });
    expect(parseSenderRequest({ ...base, headers: [["x-a", "snow ☃"]] })).toMatchObject({
      ok: false,
      field: "headers",
    });
    expect(parseSenderRequest({ ...base, headers: "x-a: 1" })).toMatchObject({ ok: false });
  });

  it("caps the body at 100 KB of UTF-8 and refuses a body on GET", () => {
    expect(parseSenderRequest({ ...base, body: "a".repeat(SENDER_MAX_BODY_BYTES) }).ok).toBe(true);
    // Two bytes each in UTF-8: over the limit in bytes, not in characters.
    expect(
      parseSenderRequest({ ...base, body: "é".repeat(SENDER_MAX_BODY_BYTES / 2 + 1) })
    ).toMatchObject({ ok: false, field: "body" });
    expect(parseSenderRequest({ ...base, method: "GET" })).toMatchObject({
      ok: false,
      field: "body",
    });
    expect(parseSenderRequest({ ...base, method: "GET", body: "" })).toMatchObject({
      ok: true,
      request: { body: null },
    });
  });

  it("keeps the Zapier tester to catch hook URLs and Zapier's methods", () => {
    const zapier = { ...base, tool: "zapier-webhook-tester" };
    expect(parseSenderRequest(zapier)).toMatchObject({ ok: false, field: "url" });
    expect(
      parseSenderRequest({ ...zapier, url: "https://hooks.zapier.com/hooks/catch/123/abc/" })
    ).toMatchObject({ ok: true });
    expect(
      parseSenderRequest({
        ...zapier,
        url: "https://hooks.zapier.com/hooks/catch/123/abc/",
        method: "DELETE",
        body: null,
      })
    ).toMatchObject({ ok: false, field: "method" });
  });
});

describe("parseZapierHookUrl", () => {
  it("reads the forms Zapier's documentation shows", () => {
    expect(parseZapierHookUrl("https://hooks.zapier.com/hooks/catch/1234567/f8f22dgg/")).toEqual({
      ok: true,
      url: "https://hooks.zapier.com/hooks/catch/1234567/f8f22dgg/",
      userId: "1234567",
      hookIds: ["f8f22dgg"],
      silent: false,
    });
    expect(parseZapierHookUrl("https://hooks.zapier.com/hooks/catch/123456/zbB61")).toMatchObject({
      ok: true,
    });
    expect(
      parseZapierHookUrl("https://zapier.com/hooks/catch/123456/zbB61,kzXC4,2Ajjn")
    ).toMatchObject({ ok: true, hookIds: ["zbB61", "kzXC4", "2Ajjn"] });
    expect(
      parseZapierHookUrl("https://hooks.zapier.com/hooks/catch/123/abc/silent/")
    ).toMatchObject({ ok: true, silent: true });
    expect(parseZapierHookUrl("https://hooks.zapier.com/hooks/catch/123/abc/silent")).toMatchObject(
      { ok: true, silent: true }
    );
    expect(
      parseZapierHookUrl("https://hooks.zapier.com/hooks/catch/123/abc?field=1")
    ).toMatchObject({ ok: true });
  });

  it("refuses everything else", () => {
    for (const url of [
      "",
      "hooks.zapier.com/hooks/catch/1/a",
      "http://hooks.zapier.com/hooks/catch/1/a/",
      "https://hooks.zapier.com.evil.example/hooks/catch/1/a/",
      "https://evil.example/hooks/catch/1/a/",
      "https://hooks.zapier.com:8443/hooks/catch/1/a/",
      "https://user:pw@hooks.zapier.com/hooks/catch/1/a/",
      "https://hooks.zapier.com/hooks/standard/1/a/",
      "https://hooks.zapier.com/hooks/catch/abc/a/",
      "https://hooks.zapier.com/hooks/catch/1/a/../../x",
    ]) {
      expect(parseZapierHookUrl(url).ok, url).toBe(false);
    }
  });
});

describe("isDroppedHeader", () => {
  it("matches case-insensitively", () => {
    expect(isDroppedHeader("HOST")).toBe(true);
    expect(isDroppedHeader("Proxy-Authorization")).toBe(true);
    expect(isDroppedHeader("Authorization")).toBe(false);
  });
});

describe("senderCurl", () => {
  it("quotes every part for a POSIX shell", () => {
    expect(
      senderCurl({
        method: "PUT",
        url: "https://example.com/a?b=1",
        headers: [["X-Note", "it's"]],
        body: '{"a":"b"}',
      })
    ).toBe(
      `curl -i -X PUT 'https://example.com/a?b=1' \\\n  -H 'X-Note: it'\\''s' \\\n  --data-binary '{"a":"b"}'`
    );
    expect(senderCurl({ method: "GET", url: "https://e.com/", headers: [], body: null })).toBe(
      "curl -i -X GET 'https://e.com/'"
    );
  });
});
