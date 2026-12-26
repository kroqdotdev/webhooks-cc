import { describe, expect, it } from "vitest";
import { buildCurlExport, buildHarExport } from "../request-export";
import type { Request } from "../types";

const URL_OF = "https://go.test.webhooks.cc/w/abc123";
const request: Request = {
  id: "r1",
  endpointId: "ep1",
  method: "GET",
  path: "/hooks",
  headers: {},
  queryParams: { id: "2", q: "a b" },
  ip: "127.0.0.1",
  size: 0,
  receivedAt: 1000,
};

describe("the query of an export", () => {
  it("is the one sent, repeated names and encoding included", () => {
    const sent = { ...request, queryRaw: "id=1&id=2&q=a%20b&$x=`y`&f[a]={b,c}!d" };
    // curl takes brackets and braces as patterns without -g, and a shell reads $, ` and ! in "".
    expect(buildCurlExport(URL_OF, [sent])[0]).toBe(
      `curl -X GET -g \\\n  '${URL_OF}/hooks?${sent.queryRaw}'`
    );
    const { url, queryString } = buildHarExport(URL_OF, [sent], "1.0.0").log.entries[0].request;
    expect(url).toBe(`${URL_OF}/hooks?${sent.queryRaw}`);
    expect(queryString.slice(0, 3)).toEqual([
      { name: "id", value: "1" },
      { name: "id", value: "2" },
      { name: "q", value: "a b" },
    ]);
  });

  it("is the parsed one when the sent one is missing or may be cut short", () => {
    for (const queryRaw of [undefined, "id=2&q=".padEnd(8192, "a")]) {
      const [entry] = buildHarExport(URL_OF, [{ ...request, queryRaw }], "1.0.0").log.entries;
      expect(entry.request.url).toBe(`${URL_OF}/hooks?id=2&q=a+b`);
    }
    expect(buildCurlExport(URL_OF, [{ ...request, queryParams: {} }])[0]).toContain(
      `'${URL_OF}/hooks'`
    );
  });
});
