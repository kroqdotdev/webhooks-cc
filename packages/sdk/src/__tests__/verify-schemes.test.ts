/**
 * Signature schemes providers added or documented after the first checks:
 * Twilio's JSON bodies, SharedKey algorithm and port variants, GitLab signing
 * tokens, asymmetric Standard Webhooks, every DocuSign signature header,
 * Adyen's header HMAC, HubSpot v1 and v2, Mailgun's parent signature and form
 * posts, and PayPal certificate redirects.
 */
import { createHash, createHmac, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  twilioSignatureAlgorithm,
  verifyAdyenSignature,
  verifyDocuSignSignature,
  verifyGitLabSignature,
  verifyHubSpotLegacySignature,
  verifyHubSpotSignature,
  verifyMailgunSignature,
  verifyPayPalSignature,
  verifySignature,
  verifyStandardWebhookSignature,
  verifyTwilioSignature,
} from "../index";

afterEach(() => {
  vi.restoreAllMocks();
});

function hmac(
  algorithm: "sha1" | "sha256",
  key: string | Buffer,
  data: string | Buffer,
  encoding: "hex" | "base64"
): string {
  return createHmac(algorithm, key).update(data).digest(encoding);
}

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

describe("Twilio", () => {
  const token = "acme_twilio_auth_token";
  const json = '{"event":"message.sent","note":"café ✓"}';
  const hashed = `https://example.com/twilio/status?bodySHA256=${sha256Hex(json)}`;

  it("verifies a JSON body by the URL alone and the body's hash", async () => {
    const signature = hmac("sha1", token, hashed, "base64");
    expect(await verifyTwilioSignature(hashed, json, signature, token)).toBe(true);
    expect(
      await verifyTwilioSignature(hashed, new TextEncoder().encode(json), signature, token)
    ).toBe(true);
  });

  it("refuses a JSON body that does not match bodySHA256", async () => {
    const signature = hmac("sha1", token, hashed, "base64");
    expect(await verifyTwilioSignature(hashed, `${json} `, signature, token)).toBe(false);
  });

  it("compares the body hash in any case", async () => {
    const upper = `https://example.com/twilio/status?bodySHA256=${sha256Hex(json).toUpperCase()}`;
    const signature = hmac("sha1", token, upper, "base64");
    expect(await verifyTwilioSignature(upper, json, signature, token)).toBe(true);
  });

  it("cannot check a bodySHA256 URL with a parsed body", async () => {
    const signature = hmac("sha1", token, hashed, "base64");
    expect(await verifyTwilioSignature(hashed, { event: "message.sent" }, signature, token)).toBe(
      false
    );
  });

  it("does not append body parameters to a bodySHA256 URL", async () => {
    const form = "To=%2B14155559876";
    const url = `https://example.com/twilio?bodySHA256=${sha256Hex(form)}`;
    const withParams = hmac("sha1", token, `${url}To+14155559876`, "base64");
    expect(await verifyTwilioSignature(url, form, withParams, token)).toBe(false);
  });

  it("verifies HMAC-SHA256 SharedKey signatures by the settings header", async () => {
    const url = "https://example.com/twilio";
    const body = "CallSid=CA123&From=%2B14155550123";
    const signature = hmac("sha256", token, `${url}CallSidCA123From+14155550123`, "base64");
    expect(
      await verifyTwilioSignature(url, body, signature, token, { algorithm: "HMAC_SHA256" })
    ).toBe(true);
    expect(
      await verifyTwilioSignature(url, body, signature, token, { algorithm: "hmac_sha256" })
    ).toBe(true);
    expect(await verifyTwilioSignature(url, body, signature, token)).toBe(false);
    const { valid } = await verifySignature(
      {
        body,
        headers: {
          "x-twilio-signature": signature,
          "x-twilio-webhooks-signature-settings": "key=webhooks_sharedkey_1, algorithm=HMAC_SHA256",
        },
      },
      { provider: "twilio", secret: token, url }
    );
    expect(valid).toBe(true);
  });

  it("refuses an algorithm it does not know", async () => {
    const url = "https://example.com/twilio";
    const signature = hmac("sha1", token, url, "base64");
    expect(
      await verifyTwilioSignature(url, "", signature, token, { algorithm: "HMAC_SHA512" })
    ).toBe(false);
  });

  it("reads the algorithm as twilio-node does", () => {
    expect(twilioSignatureAlgorithm(undefined)).toBe("HMAC_SHA1");
    expect(twilioSignatureAlgorithm("")).toBe("HMAC_SHA1");
    expect(twilioSignatureAlgorithm("key=abc")).toBe("HMAC_SHA1");
    expect(twilioSignatureAlgorithm("key=abc,algorithm=")).toBe("HMAC_SHA1");
    expect(twilioSignatureAlgorithm("key=abc, algorithm = HMAC_SHA256 ")).toBe("HMAC_SHA256");
  });

  it("tries the URL with the default port removed or added", async () => {
    const body = "To=%2B14155559876";
    const withPort = "https://example.com:443/twilio?x=1";
    const without = "https://example.com/twilio?x=1";
    const signedWithPort = hmac("sha1", token, `${withPort}To+14155559876`, "base64");
    const signedWithout = hmac("sha1", token, `${without}To+14155559876`, "base64");
    expect(await verifyTwilioSignature(without, body, signedWithPort, token)).toBe(true);
    expect(await verifyTwilioSignature(withPort, body, signedWithout, token)).toBe(true);

    const http = "http://user:pass@example.com/twilio";
    const signedHttp = hmac("sha1", token, "http://user:pass@example.com:80/twilio", "base64");
    expect(await verifyTwilioSignature(http, "", signedHttp, token)).toBe(true);
  });

  it("drops a port other than the default, as twilio-node does, but never adds one", async () => {
    const signed = hmac("sha1", token, "https://example.com/twilio", "base64");
    expect(await verifyTwilioSignature("https://example.com:8443/twilio", "", signed, token)).toBe(
      true
    );
    const signedWithPort = hmac("sha1", token, "https://example.com:8443/twilio", "base64");
    expect(
      await verifyTwilioSignature("https://example.com/twilio", "", signedWithPort, token)
    ).toBe(false);
  });

  it("counts a repeated name and value once, as twilio-node does", async () => {
    const url = "https://example.com/twilio";
    const body = "Digits=1&Digits=2&Digits=1";
    const once = hmac("sha1", token, `${url}Digits1Digits2`, "base64");
    const twice = hmac("sha1", token, `${url}Digits1Digits1Digits2`, "base64");
    expect(await verifyTwilioSignature(url, body, once, token)).toBe(true);
    expect(await verifyTwilioSignature(url, body, twice, token)).toBe(false);
  });
});

describe("GitLab signing tokens", () => {
  const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
  const key = Buffer.from(secret.slice(6), "base64");
  const body = '{"object_kind":"push"}';
  const headers = {
    "x-gitlab-event": "Push Hook",
    "webhook-id": "msg_gitlab_1",
    "webhook-timestamp": "1767225600",
    "webhook-signature": `v1,${hmac("sha256", key, `msg_gitlab_1.1767225600.${body}`, "base64")}`,
  };

  it("verifies Standard Webhooks headers when the secret is whsec_", async () => {
    expect((await verifySignature({ body, headers }, { provider: "gitlab", secret })).valid).toBe(
      true
    );
    expect(
      (await verifySignature({ body: `${body} `, headers }, { provider: "gitlab", secret })).valid
    ).toBe(false);
  });

  it("fails without webhook-signature, even with a matching token header", async () => {
    const { "webhook-signature": _dropped, ...rest } = headers;
    void _dropped;
    expect(
      (
        await verifySignature(
          { body, headers: { ...rest, "x-gitlab-token": secret } },
          { provider: "gitlab", secret }
        )
      ).valid
    ).toBe(false);
  });

  it("keeps comparing the token for any other secret", async () => {
    expect(
      (
        await verifySignature(
          { body, headers: { "x-gitlab-token": "acme-token" } },
          { provider: "gitlab", secret: "acme-token" }
        )
      ).valid
    ).toBe(true);
    expect(await verifyGitLabSignature(body, "acme-token", "acme-token")).toBe(true);
  });

  it("reports a missing secret as missing, not as a TypeError", async () => {
    await expect(
      verifySignature(
        { body, headers: { "x-gitlab-token": "acme-token" } },
        { provider: "gitlab", secret: undefined as unknown as string }
      )
    ).rejects.toThrow("requires a non-empty secret");
  });
});

describe("asymmetric Standard Webhooks", () => {
  // The Standard Webhooks specification's own example.
  const spec = {
    endpointId: "ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb",
    secretKey: "whsk_4uKPjji/dhB8w6GW3YYDnIMYvXcdHrvH6lidTr4Z+EY=",
    publicKey: "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=",
    messageId: "msg_2KWPBgLlAfxdpx2AI54pPJ85f4W",
    timestamp: "1674087231",
    body: '{"type":"contact.created","timestamp":"2022-11-03T20:26:10.344522Z","data":{"id":"1f81eb52-5198-4599-803e-771906343485"}}',
    v1: "v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=",
    v2a: "v2a,kG9XaxZjAEpKB8KeQQb5G1Xp73YH5Rf5gxoWe7cg1kYMiyspdtZXe9w+dAwKeOurAwxfqmlOG/QR4m9s37DzAg==",
  };
  const headers = (signature: string) => ({
    "webhook-id": spec.messageId,
    "webhook-timestamp": spec.timestamp,
    "webhook-signature": signature,
  });
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.from(spec.secretKey.slice(5), "base64"),
    ]),
    format: "der",
    type: "pkcs8",
  });

  it("derives the example public key from the example secret key", () => {
    const der = createPublicKey(privateKey).export({ format: "der", type: "spki" });
    expect(`whpk_${der.subarray(-32).toString("base64")}`).toBe(spec.publicKey);
  });

  it("verifies the specification's v2a example", async () => {
    expect(
      await verifyStandardWebhookSignature(spec.body, headers(spec.v2a), spec.publicKey, {
        endpointId: spec.endpointId,
      })
    ).toBe(true);
    expect(
      await verifyStandardWebhookSignature(
        spec.body,
        headers(spec.v2a),
        `${spec.publicKey}:${spec.endpointId}`
      )
    ).toBe(true);
    expect(
      (
        await verifySignature(
          { body: spec.body, headers: headers(`${spec.v1} ${spec.v2a}`) },
          { provider: "standard-webhooks", secret: `${spec.publicKey}:${spec.endpointId}` }
        )
      ).valid
    ).toBe(true);
  });

  it("needs the endpoint ID for v2a, and the option wins over the suffix", async () => {
    expect(await verifyStandardWebhookSignature(spec.body, headers(spec.v2a), spec.publicKey)).toBe(
      false
    );
    expect(
      await verifyStandardWebhookSignature(
        spec.body,
        headers(spec.v2a),
        `${spec.publicKey}:ep_other`,
        { endpointId: spec.endpointId }
      )
    ).toBe(true);
    expect(
      await verifyStandardWebhookSignature(
        spec.body,
        headers(spec.v2a),
        `${spec.publicKey}:${spec.endpointId}`,
        { endpointId: "ep_other" }
      )
    ).toBe(false);
  });

  it("takes the endpoint ID from verifySignature's options; empty means the suffix", async () => {
    const request = { body: spec.body, headers: headers(spec.v2a) };
    const check = async (secret: string, endpointId?: string) =>
      (await verifySignature(request, { provider: "standard-webhooks", secret, endpointId })).valid;
    expect(await check(spec.publicKey, spec.endpointId)).toBe(true);
    expect(await check(`${spec.publicKey}:ep_other`, spec.endpointId)).toBe(true);
    expect(await check(`${spec.publicKey}:${spec.endpointId}`, "ep_other")).toBe(false);
    expect(await check(`${spec.publicKey}:${spec.endpointId}`, "")).toBe(true);
    expect(await check(spec.publicKey, "")).toBe(false);
    expect(
      await verifyStandardWebhookSignature(
        spec.body,
        headers(spec.v2a),
        `${spec.publicKey}:${spec.endpointId}`,
        { endpointId: "" }
      )
    ).toBe(true);
  });

  it("reads entries of folded headers, each but the last ending in a comma", async () => {
    expect(
      await verifyStandardWebhookSignature(
        spec.body,
        headers(`${spec.v2a}, v1a,AAAA`),
        `${spec.publicKey}:${spec.endpointId}`
      )
    ).toBe(true);
  });

  it("throws when the runtime cannot import an Ed25519 key", async () => {
    vi.spyOn(globalThis.crypto.subtle, "importKey").mockRejectedValue(
      new DOMException("Unrecognized name.", "NotSupportedError")
    );
    await expect(
      verifyStandardWebhookSignature(
        spec.body,
        headers(spec.v2a),
        `${spec.publicKey}:${spec.endpointId}`
      )
    ).rejects.toThrow(/Ed25519/);
  });

  it("refuses a changed body", async () => {
    expect(
      await verifyStandardWebhookSignature(
        `${spec.body} `,
        headers(spec.v2a),
        `${spec.publicKey}:${spec.endpointId}`
      )
    ).toBe(false);
  });

  it("verifies deprecated v1a signatures without an endpoint ID", async () => {
    const content = Buffer.from(`${spec.messageId}.${spec.timestamp}.${spec.body}`);
    const v1a = `v1a,${sign(null, content, privateKey).toString("base64")}`;
    expect(await verifyStandardWebhookSignature(spec.body, headers(v1a), spec.publicKey)).toBe(
      true
    );
    expect(
      await verifyStandardWebhookSignature(
        new TextEncoder().encode(spec.body),
        headers(v1a),
        spec.publicKey
      )
    ).toBe(true);
  });

  it("ignores the other scheme's signatures", async () => {
    const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    const v1 = `v1,${hmac(
      "sha256",
      Buffer.from(secret.slice(6), "base64"),
      `${spec.messageId}.${spec.timestamp}.${spec.body}`,
      "base64"
    )}`;
    expect(await verifyStandardWebhookSignature(spec.body, headers(v1), secret)).toBe(true);
    expect(
      await verifyStandardWebhookSignature(
        spec.body,
        headers(v1),
        `${spec.publicKey}:${spec.endpointId}`
      )
    ).toBe(false);
    expect(await verifyStandardWebhookSignature(spec.body, headers(spec.v2a), secret)).toBe(false);
  });

  it("refuses a public key that is not 32 bytes", async () => {
    await expect(
      verifyStandardWebhookSignature(spec.body, headers(spec.v2a), "whpk_")
    ).rejects.toThrow(/32-byte/);
    await expect(
      verifyStandardWebhookSignature(spec.body, headers(spec.v2a), "whpk_dGVzdA==")
    ).rejects.toThrow(/32-byte/);
    await expect(verifyStandardWebhookSignature(spec.body, {}, "whsec_")).rejects.toThrow(
      /empty key/
    );
  });
});

describe("DocuSign", () => {
  const secret = "acme_docusign_hmac_key";
  const body = '{"event":"envelope-completed"}';
  const good = hmac("sha256", secret, body, "base64");
  const other = hmac("sha256", "another_key", body, "base64");

  it("accepts any of several signatures", async () => {
    expect(await verifyDocuSignSignature(body, [other, good], secret)).toBe(true);
    expect(await verifyDocuSignSignature(body, [other], secret)).toBe(false);
    expect(await verifyDocuSignSignature(body, [], secret)).toBe(false);
    expect(await verifyDocuSignSignature(body, good, secret)).toBe(true);
  });

  it("reads every X-DocuSign-Signature-N header from a request", async () => {
    const check = async (headers: Record<string, string>) =>
      (await verifySignature({ body, headers }, { provider: "docusign", secret })).valid;
    expect(await check({ "X-DocuSign-Signature-1": other, "X-DocuSign-Signature-2": good })).toBe(
      true
    );
    expect(await check({ "x-docusign-signature-100": good })).toBe(true);
    expect(await check({ "x-docusign-signature-101": good })).toBe(false);
    expect(await check({ "x-docusign-signature-0": good })).toBe(false);
  });

  it("signs the raw bytes of a body that is not UTF-8", async () => {
    const raw = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
    const signature = hmac("sha256", secret, raw, "base64");
    expect(await verifyDocuSignSignature(new Uint8Array(raw), signature, secret)).toBe(true);
    const request = {
      body: raw.toString("utf8"),
      bodyRaw: raw.toString("base64"),
      headers: { "x-docusign-signature-1": signature },
    };
    expect((await verifySignature(request, { provider: "docusign", secret })).valid).toBe(true);
  });
});

describe("Adyen header HMAC", () => {
  const key = "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056";
  const body =
    '{"type":"balancePlatform.accountHolder.created","data":{"id":"AH00000000000000000000001"}}';
  const signature = hmac("sha256", Buffer.from(key, "hex"), body, "base64");

  it("verifies the hmacsignature header over the raw body", async () => {
    expect(await verifyAdyenSignature(body, key, signature)).toBe(true);
    expect(await verifyAdyenSignature(body, key, signature, "HmacSHA256")).toBe(true);
    expect(await verifyAdyenSignature(body, key, signature, "hmacsha256")).toBe(true);
    expect(await verifyAdyenSignature(`${body} `, key, signature)).toBe(false);
    expect(await verifyAdyenSignature(body, "00".repeat(32), signature)).toBe(false);
  });

  it("refuses another protocol and a missing signature", async () => {
    expect(await verifyAdyenSignature(body, key, signature, "HmacSHA512")).toBe(false);
    expect(await verifyAdyenSignature(body, key)).toBe(false);
  });

  it("reads the headers from a request", async () => {
    const check = async (headers: Record<string, string>) =>
      (await verifySignature({ body, headers }, { provider: "adyen", secret: key })).valid;
    expect(await check({ HmacSignature: signature, Protocol: "HmacSHA256" })).toBe(true);
    expect(await check({ hmacsignature: signature, protocol: "HmacSHA1" })).toBe(false);
    expect(await check({})).toBe(false);
  });

  it("checks a standard notification by its items, not the header", async () => {
    const standard = '{"live":"false","notificationItems":[]}';
    const headerSignature = hmac("sha256", Buffer.from(key, "hex"), standard, "base64");
    expect(await verifyAdyenSignature(standard, key, headerSignature)).toBe(false);
  });
});

describe("HubSpot v1 and v2", () => {
  const secret = "acme_hubspot_client_secret";
  const body = '[{"eventId":1,"subscriptionType":"contact.creation"}]';
  const url = "https://example.com/hubspot?next=%2Fdone";
  const v1 = sha256Hex(`${secret}${body}`);
  const v2 = sha256Hex(`${secret}POST${url}${body}`);

  it("verifies v1, a plain SHA-256 of secret and body", async () => {
    expect(await verifyHubSpotLegacySignature("POST", url, body, v1, undefined, secret)).toBe(true);
    expect(await verifyHubSpotLegacySignature("POST", url, body, v1, "V1", secret)).toBe(true);
    expect(
      await verifyHubSpotLegacySignature("POST", url, body, v1.toUpperCase(), "v1", secret)
    ).toBe(true);
    expect(await verifyHubSpotLegacySignature("POST", url, `${body} `, v1, "v1", secret)).toBe(
      false
    );
  });

  it("verifies v2 over method, the URL as given, and body", async () => {
    expect(await verifyHubSpotLegacySignature("post", url, body, v2, "v2", secret)).toBe(true);
    expect(await verifyHubSpotLegacySignature("PUT", url, body, v2, "v2", secret)).toBe(false);
    const decoded = sha256Hex(`${secret}POSThttps://example.com/hubspot?next=/done${body}`);
    expect(await verifyHubSpotLegacySignature("POST", url, body, decoded, "v2", secret)).toBe(
      false
    );
  });

  it("refuses any other version", async () => {
    expect(await verifyHubSpotLegacySignature("POST", url, body, v1, "v3", secret)).toBe(false);
  });

  it("hashes the raw bytes of a body that is not UTF-8, v1 to v3", async () => {
    const raw = Buffer.from([0x5b, 0x22, 0xff, 0xfe, 0x22, 0x5d]);
    const base = { body: raw.toString("utf8"), bodyRaw: raw.toString("base64") };
    const legacy = sha256Hex(Buffer.concat([Buffer.from(secret), raw]));
    expect(
      (
        await verifySignature(
          { ...base, headers: { "x-hubspot-signature": legacy } },
          { provider: "hubspot", secret, hubspotLegacy: "any" }
        )
      ).valid
    ).toBe(true);
    const timestamp = "1767225600000";
    const plainUrl = "https://example.com/hubspot";
    const v3 = hmac(
      "sha256",
      secret,
      Buffer.concat([Buffer.from(`POST${plainUrl}`), raw, Buffer.from(timestamp)]),
      "base64"
    );
    expect(
      (
        await verifySignature(
          {
            ...base,
            headers: { "x-hubspot-signature-v3": v3, "x-hubspot-request-timestamp": timestamp },
          },
          { provider: "hubspot", secret, url: plainUrl, method: "POST", now: Number(timestamp) }
        )
      ).valid
    ).toBe(true);
  });

  it("reads the version header, and needs no URL for v1", async () => {
    const check = (headers: Record<string, string>, withUrl = true) =>
      verifySignature(
        { body, headers },
        { provider: "hubspot", secret, hubspotLegacy: "any", ...(withUrl ? { url } : {}) }
      );
    expect((await check({ "X-HubSpot-Signature": v1 }, false)).valid).toBe(true);
    expect(
      (await check({ "x-hubspot-signature": v2, "x-hubspot-signature-version": "v2" })).valid
    ).toBe(true);
    await expect(
      check({ "x-hubspot-signature": v2, "x-hubspot-signature-version": "v2" }, false)
    ).rejects.toThrow(/options\.url/);
    await expect(check({}, false)).rejects.toThrow(/options\.url/);
  });

  it("reads v1 and v2 only when legacy signatures are allowed", async () => {
    // v1 and v2 have no timestamp: a captured request that carried v3 as
    // well must not verify for good once its v3 headers are removed.
    const options = { provider: "hubspot" as const, secret, url };
    for (const headers of [
      { "x-hubspot-signature": v1 } as Record<string, string>,
      { "x-hubspot-signature": v2, "x-hubspot-signature-version": "v2" },
    ]) {
      expect((await verifySignature({ body, headers }, options)).valid).toBe(false);
      expect(
        (await verifySignature({ body, headers }, { ...options, hubspotLegacy: "any" })).valid
      ).toBe(true);
    }
    await expect(
      verifySignature(
        { body, headers: { "x-hubspot-signature": v1 } },
        { provider: "hubspot", secret }
      )
    ).rejects.toThrow(/options\.url/);
  });

  it("reads only the legacy version asked for", async () => {
    // v1 covers the body alone: a v1 request captured from another of the
    // app's endpoints must not pass where v2 is expected.
    const v1Request = { body, headers: { "x-hubspot-signature": v1 } };
    const v2Request = {
      body,
      headers: { "x-hubspot-signature": v2, "x-hubspot-signature-version": "v2" },
    };
    const check = async (request: typeof v1Request, mode: "v1" | "v2") =>
      (await verifySignature(request, { provider: "hubspot", secret, url, hubspotLegacy: mode }))
        .valid;
    expect(await check(v2Request, "v2")).toBe(true);
    expect(await check(v1Request, "v2")).toBe(false);
    expect(await check(v1Request, "v1")).toBe(true);
    expect(await check(v2Request, "v1")).toBe(false);
    // A refused version is answered without the URL it would not use.
    expect(
      (
        await verifySignature(v1Request, {
          provider: "hubspot",
          secret,
          hubspotLegacy: "v2",
        })
      ).valid
    ).toBe(false);
    await expect(
      verifySignature(v1Request, {
        provider: "hubspot",
        secret,
        url,
        hubspotLegacy: true as unknown as "any",
      })
    ).rejects.toThrow(/hubspotLegacy/);
  });

  it("prefers v3 when the request carries it", async () => {
    const now = 1767225600000;
    const v3 = hmac("sha256", secret, `POST${url.split("%2F").join("/")}${body}${now}`, "base64");
    expect(
      await verifyHubSpotSignature("POST", url, body, v3, String(now), secret, undefined, now)
    ).toBe(true);
    const { valid } = await verifySignature(
      {
        body,
        headers: {
          "x-hubspot-signature-v3": "bm90IGl0",
          "x-hubspot-request-timestamp": String(now),
          "x-hubspot-signature": v1,
        },
      },
      { provider: "hubspot", secret, url, now, hubspotLegacy: "any" }
    );
    expect(valid).toBe(false);
  });
});

describe("Mailgun parent signatures and forms", () => {
  const key = "acme_mailgun_signing_key";
  const parentKey = "acme_parent_signing_key";
  const fields = (
    signingKey: string,
    token = "a8ce0edb2dd8301dee6c2405235584e45aa91d1e9f979f3de0"
  ) => ({
    timestamp: "1767225600",
    token,
    signature: hmac("sha256", signingKey, `1767225600${token}`, "hex"),
  });

  it("accepts the parent-signature of a subaccount event", async () => {
    const body = JSON.stringify({
      signature: fields(key),
      "parent-signature": fields(parentKey, "b".repeat(50)),
      "event-data": { event: "delivered" },
    });
    expect(await verifyMailgunSignature(body, key)).toBe(true);
    expect(await verifyMailgunSignature(body, parentKey)).toBe(true);
    expect(await verifyMailgunSignature(body, "another_key")).toBe(false);
  });

  it("verifies a form-encoded Routes post", async () => {
    const signed = fields(key);
    const body = new URLSearchParams({
      recipient: "orders@acme.test",
      subject: "Order 1001",
      ...signed,
    }).toString();
    expect(await verifyMailgunSignature(body, key)).toBe(true);
    expect(await verifyMailgunSignature(body, "another_key")).toBe(false);
    expect(
      await verifyMailgunSignature(
        new URLSearchParams({ recipient: "orders@acme.test", token: signed.token }).toString(),
        key
      )
    ).toBe(false);
  });
});

describe("PayPal certificate redirects", () => {
  const headers = {
    "paypal-transmission-id": "db49fb10-1343-11ef-ac58-e32457403f67",
    "paypal-transmission-time": "2024-05-16T05:19:23Z",
    "paypal-auth-algo": "SHA256withRSA",
    "paypal-transmission-sig": "c2ln",
  };

  function mockFetch(answer: (url: string) => Response) {
    const seen: { url: string; redirect?: RequestRedirect }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      seen.push({ url, redirect: init?.redirect });
      return answer(url);
    });
    return seen;
  }

  it("follows a redirect only to another PayPal certificate URL", async () => {
    const seen = mockFetch((url) =>
      url.endsWith("CERT-redirect-a")
        ? new Response(null, {
            status: 302,
            headers: { location: "/v1/notifications/certs/CERT-redirect-b" },
          })
        : new Response("not a certificate", { status: 200 })
    );
    await verifyPayPalSignature(
      "{}",
      {
        ...headers,
        "paypal-cert-url": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-redirect-a",
      },
      "WEBHOOK_ID"
    );
    expect(seen.map((call) => call.url)).toEqual([
      "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-redirect-a",
      "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-redirect-b",
    ]);
    expect(seen.every((call) => call.redirect === "manual")).toBe(true);
  });

  it("refuses a redirect off PayPal's certificate URLs", async () => {
    mockFetch(
      () =>
        new Response(null, {
          status: 301,
          headers: { location: "https://example.com/v1/notifications/certs/CERT-evil" },
        })
    );
    await expect(
      verifyPayPalSignature(
        "{}",
        {
          ...headers,
          "paypal-cert-url":
            "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-redirect-c",
        },
        "WEBHOOK_ID"
      )
    ).rejects.toThrow(/redirected outside PayPal's certificate URLs/);
  });

  it("stops after five redirects", async () => {
    let hop = 0;
    mockFetch(() => {
      hop++;
      return new Response(null, {
        status: 302,
        headers: { location: `/v1/notifications/certs/CERT-loop-${hop}` },
      });
    });
    await expect(
      verifyPayPalSignature(
        "{}",
        {
          ...headers,
          "paypal-cert-url": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-loop-0",
        },
        "WEBHOOK_ID"
      )
    ).rejects.toThrow(/too many redirects/);
    expect(hop).toBe(6);
  });
});
