import { describe, expect, it } from "vitest";
import { buildZapierPayload, parseFieldLines } from "./zapier";

const url = "https://hooks.zapier.com/hooks/catch/123/abc/";

describe("buildZapierPayload", () => {
  it("sends JSON as it was written, with its content type", () => {
    expect(
      buildZapierPayload({ url, method: "POST", mode: "json", json: '{"a": 1}', fields: "" })
    ).toEqual({
      ok: true,
      url,
      headers: [["Content-Type", "application/json"]],
      body: '{"a": 1}',
    });
  });

  it("refuses JSON that does not parse, an empty body, and JSON on GET", () => {
    expect(
      buildZapierPayload({ url, method: "POST", mode: "json", json: "{a:1}", fields: "" }).ok
    ).toBe(false);
    expect(buildZapierPayload({ url, method: "PUT", mode: "json", json: " ", fields: "" }).ok).toBe(
      false
    );
    expect(
      buildZapierPayload({ url, method: "GET", mode: "json", json: "{}", fields: "" }).ok
    ).toBe(false);
  });

  it("form-encodes fields, or puts them in the query string for GET", () => {
    const fields = "name=Ada Lovelace\nnote=a&b=c\n\nflag";
    expect(buildZapierPayload({ url, method: "POST", mode: "fields", json: "", fields })).toEqual({
      ok: true,
      url,
      headers: [["Content-Type", "application/x-www-form-urlencoded"]],
      body: "name=Ada+Lovelace&note=a%26b%3Dc&flag=",
    });
    expect(buildZapierPayload({ url, method: "GET", mode: "fields", json: "", fields })).toEqual({
      ok: true,
      url: `${url}?name=Ada+Lovelace&note=a%26b%3Dc&flag=`,
      headers: [],
      body: null,
    });
  });

  it("refuses no fields and a field without a name", () => {
    expect(
      buildZapierPayload({ url, method: "POST", mode: "fields", json: "", fields: "" }).ok
    ).toBe(false);
    expect(
      buildZapierPayload({ url, method: "POST", mode: "fields", json: "", fields: "=x" }).ok
    ).toBe(false);
  });
});

describe("parseFieldLines", () => {
  it("splits at the first equals sign and trims", () => {
    expect(parseFieldLines(" a = 1 \nb=x=y")).toEqual([
      ["a", "1"],
      ["b", "x=y"],
    ]);
  });
});
