import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Outgoing } from "./relay";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  answerHeaders,
  cloudflareEdgeError,
  isDelivered,
  jsonForward,
  parseRetryAfter,
  sendForward,
} from "./send";

let server: Server;
let base: string;
let lastRequest: { headers: IncomingMessage["headers"]; body: string; bytes: Buffer } | null = null;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bytes = Buffer.concat(chunks);
      lastRequest = { headers: req.headers, body: bytes.toString("utf8"), bytes };
      if (req.url === "/ok") {
        res.writeHead(200, { "content-type": "application/json" }).end('{"received":true}');
      } else if (req.url === "/redirect") {
        res.writeHead(302, { location: "/ok" }).end();
      } else if (req.url === "/answer") {
        res.writeHead(201, {
          "content-type": "text/plain",
          "set-cookie": "session=secret",
          "x-request-id": "r1",
        });
        res.end("y".repeat(70 * 1024));
      } else if (req.url === "/answer-small") {
        res.writeHead(200, { "content-type": "application/json" }).end('{"small":true}');
      } else if (req.url === "/big") {
        res.writeHead(500).end("x".repeat(10_000));
      } else if (req.url === "/stall") {
        // Starts the body and never finishes it.
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("partial");
      } else if (req.url === "/hang") {
        // Never answers.
      } else if (req.url === "/proxy") {
        // A stand-in for the notify proxy's forward mode.
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: 202, body: `to ${req.headers["x-target-url"]}` }));
      } else {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const local = { timeoutMs: 2000, proxy: null, allowPrivate: true };
const headers = { "content-type": "application/json", "webhook-id": "msg_1" };

describe("sendForward, direct", () => {
  it("posts the body with its headers and keeps the response start", async () => {
    const result = await sendForward(jsonForward(`${base}/ok`, headers, '{"a":1}'), local);
    expect(result).toMatchObject({ status: 200, excerpt: '{"received":true}', error: null });
    expect(isDelivered(result)).toBe(true);
    expect(lastRequest?.body).toBe('{"a":1}');
    expect(lastRequest?.headers["webhook-id"]).toBe("msg_1");
  });

  it("sends a body that is not UTF-8 byte for byte", async () => {
    // A form with a PNG part: bytes no text decoding keeps.
    const form = Buffer.concat([
      Buffer.from("--b\r\nContent-Type: image/png\r\n\r\n"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]),
      Buffer.from("\r\n--b--\r\n"),
    ]);
    const result = await sendForward(jsonForward(`${base}/ok`, headers, form), local);
    expect(result.status).toBe(200);
    expect(lastRequest?.bytes.equals(form)).toBe(true);
    expect(lastRequest?.headers["content-length"]).toBe(String(form.byteLength));
  });

  it("does not follow redirects, which do not count as delivered", async () => {
    const result = await sendForward(jsonForward(`${base}/redirect`, headers, "{}"), local);
    expect(result.status).toBe(302);
    expect(isDelivered(result)).toBe(false);
  });

  it("keeps only the first 1 KB of a response", async () => {
    const result = await sendForward(jsonForward(`${base}/big`, headers, "{}"), local);
    expect(result.status).toBe(500);
    expect(result.excerpt!.length).toBeLessThanOrEqual(1024 + 16 * 1024);
    expect(result.excerpt!.length).toBeGreaterThanOrEqual(1024);
  });

  it("gives up after the timeout", async () => {
    const result = await sendForward(jsonForward(`${base}/hang`, headers, "{}"), {
      ...local,
      timeoutMs: 300,
    });
    expect(result).toMatchObject({ status: null, error: "No answer within 1 s." });
  });

  it("refuses local addresses unless allowed", async () => {
    const result = await sendForward(jsonForward(`${base}/ok`, headers, "{}"), {
      ...local,
      allowPrivate: false,
    });
    expect(result.status).toBeNull();
    expect(result.error).toMatch(/https|public host/);
  });

  it("reports a refused connection", async () => {
    const result = await sendForward(jsonForward("http://127.0.0.1:1/x", headers, "{}"), local);
    expect(result).toMatchObject({ status: null, error: "The connection was refused." });
  });
});

describe("sendForward, reading the whole answer", () => {
  const relay = (url: string): Outgoing => ({
    method: "GET",
    url,
    headers: [],
    body: null,
    mode: "relay",
  });

  it("returns the headers without cookies and the body up to the limit", async () => {
    const result = await sendForward(relay(`${base}/answer`), {
      ...local,
      answer: { maxBytes: 64 * 1024 },
    });
    expect(result.status).toBe(201);
    expect(result.excerpt).toHaveLength(1024);
    expect(result.answer?.body).toHaveLength(64 * 1024);
    expect(result.answer?.truncated).toBe(true);
    const names = result.answer?.headers?.map(([name]) => name);
    expect(names).toContain("x-request-id");
    expect(names).not.toContain("set-cookie");
  });

  it("says a body that fits is whole", async () => {
    const result = await sendForward(relay(`${base}/answer-small`), {
      ...local,
      answer: { maxBytes: 64 * 1024 },
    });
    expect(result.answer).toMatchObject({ body: '{"small":true}', truncated: false });
  });

  it("says a body cut short by the timeout is not whole", async () => {
    const result = await sendForward(relay(`${base}/stall`), {
      ...local,
      timeoutMs: 300,
      answer: { maxBytes: 64 * 1024 },
    });
    expect(result.status).toBe(200);
    expect(result.answer).toMatchObject({ body: "partial", truncated: true });
  });

  it("refuses the receiver's own URL unless allowed", async () => {
    const receiverUrl = process.env.NEXT_PUBLIC_WEBHOOK_URL;
    process.env.NEXT_PUBLIC_WEBHOOK_URL = base;
    try {
      const refused = await sendForward(relay(`${base}/answer-small`), local);
      expect(refused.error).toMatch(/capture URL/);
      const sent = await sendForward(relay(`${base}/answer-small`), {
        ...local,
        allowOwnReceiver: true,
      });
      expect(sent.status).toBe(200);
    } finally {
      if (receiverUrl === undefined) delete process.env.NEXT_PUBLIC_WEBHOOK_URL;
      else process.env.NEXT_PUBLIC_WEBHOOK_URL = receiverUrl;
    }
  });

  it("asks the proxy for the answer and reads an older proxy's excerpt as possibly cut", async () => {
    const result = await sendForward(relay("https://api.example.com/hook"), {
      ...local,
      timeoutMs: 10_000,
      proxy: { url: `${base}/proxy`, secret: "s" },
      answer: { maxBytes: 64 * 1024 },
    });
    expect(JSON.parse(lastRequest!.body)).toMatchObject({
      answer: { maxBytes: 64 * 1024 },
      timeoutMs: 10_000,
    });
    // The stand-in answers like a Worker from before `answer`: no headers.
    expect(result.answer).toEqual({
      headers: null,
      body: "to undefined",
      truncated: false,
    });
  });

  it("bounds the headers it hands back", () => {
    const many = Array.from({ length: 150 }, (_, i) => [`X-H${i}`, "v".repeat(3000)] as const);
    const kept = answerHeaders([["Set-Cookie", "a=b"], ...many]);
    expect(kept).toHaveLength(100);
    expect(kept[0]).toEqual(["x-h0", "v".repeat(2048)]);
  });
});

describe("sendForward, through the proxy", () => {
  it("fails rather than sending directly when the proxy has no secret", async () => {
    const before = lastRequest;
    const result = await sendForward(jsonForward(`${base}/ok`, headers, "{}"), {
      ...local,
      proxy: { url: `${base}/proxy`, secret: "" },
    });
    expect(result).toMatchObject({ status: null, error: expect.stringMatching(/NOTIFY_SECRET/) });
    expect(lastRequest).toBe(before);
  });

  it("says so when the proxy itself cannot be reached, never blaming the target", async () => {
    // Port 9 on loopback: nothing listens, so the connection is refused.
    const result = await sendForward(jsonForward("https://api.example.com/hook", headers, "{}"), {
      ...local,
      proxy: { url: "http://127.0.0.1:9/proxy", secret: "s" },
    });
    expect(result).toMatchObject({
      status: null,
      error: expect.stringMatching(/^The forwarding proxy could not be reached: /),
    });
  });

  it("reads the destination's status and body start from the proxy's answer", async () => {
    const result = await sendForward(jsonForward("https://api.example.com/hook", headers, "{}"), {
      ...local,
      proxy: { url: `${base}/proxy`, secret: "s" },
    });
    expect(result).toMatchObject({ status: 202, excerpt: "to https://api.example.com/hook" });
    expect(lastRequest?.headers["x-proxy-mode"]).toBe("forward");
    expect(lastRequest?.headers["x-auth"]).toBe("s");
    expect(lastRequest?.headers["webhook-id"]).toBe("msg_1");
  });

  it("passes a body that is not UTF-8 to the proxy byte for byte", async () => {
    const form = Buffer.from([0x2d, 0x2d, 0x62, 0x0d, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0xc3]);
    await sendForward(jsonForward("https://api.example.com/hook", headers, form), {
      ...local,
      proxy: { url: `${base}/proxy`, secret: "s" },
    });
    expect(lastRequest?.headers["x-proxy-mode"]).toBe("forward");
    expect(lastRequest?.bytes.equals(form)).toBe(true);
  });

  it("never lets a delivery's headers steer the proxy", async () => {
    const result = await sendForward(
      jsonForward(
        "https://api.example.com/hook",
        {
          ...headers,
          "X-Target-URL": "https://evil.example",
          "x-auth": "nope",
          "x-proxy-mode": "x",
        },
        "{}"
      ),
      { ...local, proxy: { url: `${base}/proxy`, secret: "s" } }
    );
    expect(result.excerpt).toBe("to https://api.example.com/hook");
    expect(lastRequest?.headers["x-auth"]).toBe("s");
    expect(lastRequest?.headers["x-proxy-mode"]).toBe("forward");
  });

  it("sends a relay as a JSON envelope with the method, headers and base64 body", async () => {
    const bytes = Buffer.from([0, 255, 1]);
    await sendForward(
      {
        method: "PATCH",
        url: "https://api.example.com/hook",
        headers: [["x-api-key", "k"]],
        body: bytes,
        mode: "relay",
      },
      { ...local, proxy: { url: `${base}/proxy`, secret: "s" } }
    );
    expect(lastRequest?.headers["x-proxy-mode"]).toBe("relay");
    // An older Worker without relay mode then refuses it instead of posting it on.
    expect(lastRequest?.headers["x-target-url"]).toBeUndefined();
    expect(JSON.parse(lastRequest!.body)).toEqual({
      url: "https://api.example.com/hook",
      method: "PATCH",
      headers: [["x-api-key", "k"]],
      body: bytes.toString("base64"),
    });
  });
});

describe("cloudflareEdgeError", () => {
  it("reads Cloudflare's own 530 answers as connection failures", () => {
    expect(cloudflareEdgeError(530, "error code: 1016")).toBe(
      "The host name could not be resolved (Cloudflare error 1016)."
    );
    expect(cloudflareEdgeError(530, "error code: 1033\n")).toBe(
      "The host could not be reached (Cloudflare error 1033)."
    );
  });

  it("leaves a server's own answers alone", () => {
    expect(cloudflareEdgeError(530, "Site is frozen")).toBeNull();
    expect(cloudflareEdgeError(502, "error code: 502")).toBeNull();
    expect(cloudflareEdgeError(200, "error code: 1016")).toBeNull();
    expect(cloudflareEdgeError(530, null)).toBeNull();
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds, rounding fractions up, and HTTP dates", () => {
    const now = Date.parse("2026-10-11T10:00:00Z");
    expect(parseRetryAfter("2", now)).toBe(2);
    expect(parseRetryAfter("1.5", now)).toBe(2);
    expect(parseRetryAfter("Sun, 11 Oct 2026 10:00:30 GMT", now)).toBe(30);
    expect(parseRetryAfter("Sun, 11 Oct 2026 09:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfter("2001", now)).toBe(2001);
    expect(parseRetryAfter("-1", now)).toBeNull();
    expect(parseRetryAfter("soon", now)).toBeNull();
    expect(parseRetryAfter(null, now)).toBeNull();
  });
});
