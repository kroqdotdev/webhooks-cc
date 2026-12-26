import { verifyStandardWebhookSignature } from "@webhooks-cc/sdk";
import { describe, expect, it } from "vitest";
import type { RequestRecord } from "@/lib/supabase/requests";
import { customChatPayload } from "./chat";
import { parseDestinationInput, templateProblem } from "./destination-input";
import { filterVerdict, outgoingFor } from "./worker";

const request: RequestRecord = {
  id: "7f3c9a2e-5b1d-4c8e-9a6f-2d4b8c1e7a90",
  endpointId: "e",
  method: "POST",
  path: "/stripe",
  headers: { "content-type": "application/json" },
  body: '{"type":"invoice.paid","data":{"amount":4200}}',
  queryParams: {},
  contentType: "application/json",
  ip: "203.0.113.7",
  size: 46,
  receivedAt: Date.UTC(2026, 0, 1),
  kind: "http",
};

const filter = (conditions: unknown[], logic = "and") => ({ logic, conditions }) as never;

describe("parseDestinationInput", () => {
  it("needs a URL to create", () => {
    expect(parseDestinationInput({}, { creating: true, allowPrivate: false })).toEqual({
      ok: false,
      error: "Enter the URL to send to.",
    });
  });

  it("turns the API's fields into changes", () => {
    const result = parseDestinationInput(
      {
        url: "https://api.example.com/hooks",
        name: " Billing ",
        http: true,
        email: false,
        format: "template",
        bodyTemplate: { event: "{{ json.type }}", signature: "{{ signature }}" },
        filter: { conditions: [{ field: "body_path", op: "eq", path: "type", value: "x" }] },
        throttleSeconds: 1,
        delaySeconds: 30,
      },
      { creating: true, allowPrivate: false }
    );
    expect(result).toEqual({
      ok: true,
      changes: {
        url: "https://api.example.com/hooks",
        name: "Billing",
        http: true,
        email: false,
        format: "template",
        bodyTemplate: { event: "{{ json.type }}", signature: "{{ signature }}" },
        filter: {
          logic: "and",
          conditions: [{ field: "body_path", op: "eq", path: "type", value: "x" }],
        },
        throttleSeconds: 1,
        delaySeconds: 30,
      },
    });
  });

  it("refuses placeholders the destination's kinds do not have", () => {
    const result = parseDestinationInput(
      { url: "https://a.example", http: true, email: false, messageTemplate: "{{ subject }}" },
      { creating: true, allowPrivate: false }
    );
    expect(result).toEqual({
      ok: false,
      error: "{{ subject }} is not a field of what this destination receives.",
    });
    expect(
      parseDestinationInput(
        { url: "https://a.example", email: true, messageTemplate: "{{ subject }}" },
        { creating: true, allowPrivate: false }
      ).ok
    ).toBe(true);
  });

  it("checks filters with RE2 and the filter fields", () => {
    expect(
      parseDestinationInput(
        {
          url: "https://a.example",
          filter: { conditions: [{ field: "path", op: "regex", value: "(?<=a)" }] },
        },
        { creating: true, allowPrivate: false }
      )
    ).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^filter\.conditions\[0\]: regex: /),
    });
    expect(
      parseDestinationInput(
        {
          url: "https://a.example",
          filter: { conditions: [{ field: "signature", op: "eq", value: "verified" }] },
        },
        { creating: true, allowPrivate: false }
      ).ok
    ).toBe(true);
  });

  it("needs at least one kind, counting the stored ones", () => {
    expect(
      parseDestinationInput(
        { http: false },
        { creating: false, current: { http: true, email: false }, allowPrivate: false }
      )
    ).toEqual({ ok: false, error: "Pick at least one: HTTP requests or emails." });
  });

  it("refuses private URLs outside development and long waits", () => {
    expect(
      parseDestinationInput({ url: "ftp://a.example" }, { creating: true, allowPrivate: false }).ok
    ).toBe(false);
    expect(
      parseDestinationInput(
        { url: "https://a.example", delaySeconds: 7200 },
        { creating: true, allowPrivate: false }
      )
    ).toEqual({
      ok: false,
      error: "delaySeconds must be a whole number of seconds from 0 to 3600.",
    });
  });

  describe("Sheets destinations and file drops", () => {
    const sheetsConfig = {
      connectionId: "4b3a2f1e-0d9c-4b8a-9f7e-6d5c4b3a2f1e",
      spreadsheetId: "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
      columns: [{ header: "Subject", value: "{{ subject }}" }],
    };
    const sheets = {
      http: false,
      email: true,
      format: "sheets" as const,
      config: { ...sheetsConfig, sheet: "Sheet1", rows: "email" },
    };
    const drop = {
      http: false,
      email: true,
      format: "file_drop" as const,
      config: { protocol: "sftp", host: "files.example.com" },
    };
    const change = (body: Record<string, unknown>, current: typeof sheets | typeof drop) =>
      parseDestinationInput(body, { creating: false, current, allowPrivate: false });

    it("moves a Sheets destination to another format only with a URL, clearing its config", () => {
      expect(change({ format: "json" }, sheets)).toEqual({
        ok: false,
        error: expect.stringMatching(/^Enter the URL to send to: a Google Sheets destination/),
      });
      expect(change({ format: "json", url: "https://a.example/in" }, sheets)).toEqual({
        ok: true,
        changes: { format: "json", url: "https://a.example/in", config: null },
      });
      // Clearing the config by name says the same.
      expect(
        change({ format: "auto", url: "https://a.example/in", config: null }, sheets)
      ).toMatchObject({ ok: true, changes: { config: null } });
    });

    it("moves a file drop to another format only with a URL, clearing its config and secret", () => {
      expect(change({ format: "json" }, drop)).toEqual({
        ok: false,
        error: expect.stringMatching(/^Enter the URL to send to: a file drop/),
      });
      for (const extra of [{}, { dropSecret: null }]) {
        expect(change({ format: "json", url: "https://a.example/in", ...extra }, drop)).toEqual({
          ok: true,
          changes: { format: "json", url: "https://a.example/in", config: null, dropSecret: null },
        });
      }
      expect(
        change({ format: "json", url: "https://a.example/in", dropSecret: { password: "x" } }, drop)
      ).toEqual({ ok: false, error: "dropSecret is for file drops only." });
    });

    it("clears a drop's secret whatever it becomes, a Sheets destination too", () => {
      expect(change({ format: "sheets", config: sheetsConfig }, drop)).toMatchObject({
        ok: true,
        changes: { format: "sheets", dropSecret: null, config: { sheet: "Sheet1" } },
      });
    });

    it("takes the spreadsheet's URL when a file drop becomes a Sheets destination", () => {
      // (The other way round, a drop's config is checked against the
      // server's environment: covered by the destinations integration suite.)
      const spreadsheet = `https://docs.google.com/spreadsheets/d/${sheetsConfig.spreadsheetId}/edit`;
      // A url sent with it never wins over the one the config gives.
      for (const extra of [{}, { url: "https://a.example/in" }]) {
        expect(change({ format: "sheets", config: sheetsConfig, ...extra }, drop)).toMatchObject({
          ok: true,
          changes: { format: "sheets", url: spreadsheet, dropSecret: null },
        });
      }
    });

    it("needs the config in the change that switches into sheets or file_drop", () => {
      const json = { http: true, email: true, format: "json" as const, config: sheetsConfig };
      for (const format of ["sheets", "file_drop"]) {
        expect(
          parseDestinationInput({ format }, { creating: false, current: json, allowPrivate: false })
        ).toEqual({
          ok: false,
          error: expect.stringMatching(new RegExp(`^Send the config with format "${format}"`)),
        });
      }
      expect(change({ format: "file_drop" }, sheets)).toMatchObject({ ok: false });
      expect(change({ format: "sheets" }, drop)).toMatchObject({ ok: false });
      // Staying on the format needs none.
      expect(change({ format: "sheets", name: "Orders" }, sheets)).toEqual({
        ok: true,
        changes: { format: "sheets", name: "Orders" },
      });
    });

    it("keeps a Sheets destination's config: null is refused while it stays one", () => {
      expect(change({ config: null }, sheets)).toEqual({
        ok: false,
        error: "A Google Sheets destination needs its config.",
      });
      expect(change({ format: "sheets", config: null }, sheets)).toMatchObject({ ok: false });
    });

    it("refuses a config for a format that takes none", () => {
      const refused = {
        ok: false,
        error:
          'config is for Google Sheets destinations and file drops: send format "sheets" or "file_drop" with it.',
      };
      expect(
        parseDestinationInput(
          { url: "https://a.example/in", format: "json", config: sheetsConfig },
          { creating: true, allowPrivate: false }
        )
      ).toEqual(refused);
      expect(
        parseDestinationInput(
          { url: "https://a.example/in", config: sheetsConfig },
          { creating: true, allowPrivate: false }
        )
      ).toEqual(refused);
      expect(
        change({ format: "json", url: "https://a.example/in", config: sheetsConfig }, sheets)
      ).toEqual(refused);
      expect(
        parseDestinationInput(
          { config: sheetsConfig },
          {
            creating: false,
            current: { http: true, email: true, format: "json", config: null },
            allowPrivate: false,
          }
        )
      ).toEqual(refused);
      // A config with its own format still works, and a null config on any format.
      expect(
        parseDestinationInput(
          {
            url: "https://a.example/in",
            format: "sheets",
            email: true,
            http: false,
            config: sheetsConfig,
          },
          { creating: true, allowPrivate: false }
        )
      ).toMatchObject({ ok: true, changes: { format: "sheets" } });
      expect(
        parseDestinationInput(
          { url: "https://a.example/in", format: "json", config: null },
          { creating: true, allowPrivate: false }
        ).ok
      ).toBe(true);
    });

    it("keeps a Sheets destination's URL the spreadsheet's", () => {
      expect(change({ url: "https://a.example/in" }, sheets)).toEqual({
        ok: false,
        error:
          "A Google Sheets destination's URL is its spreadsheet's: send its config to change the spreadsheet.",
      });
      // The dashboard's editor sends the URL with the config, which sets it.
      expect(
        change({ url: "https://a.example/in", format: "sheets", config: sheetsConfig }, sheets)
      ).toMatchObject({
        ok: true,
        changes: {
          url: `https://docs.google.com/spreadsheets/d/${sheetsConfig.spreadsheetId}/edit`,
        },
      });
      // Settings without a target change as before.
      expect(change({ name: "Orders", enabled: false }, sheets)).toEqual({
        ok: true,
        changes: { name: "Orders", enabled: false },
      });
      expect(change({ name: "Nightly" }, drop)).toEqual({ ok: true, changes: { name: "Nightly" } });
    });
  });

  it("asks a template destination for its template", () => {
    expect(templateProblem({ format: "template", bodyTemplate: null })).toMatch(
      /needs its bodyTemplate/
    );
    expect(templateProblem({ format: "json", bodyTemplate: null })).toBeNull();
  });
});

describe("filterVerdict", () => {
  it("sends without a filter, and by the conditions with one", async () => {
    expect(await filterVerdict(null, request, null)).toBe("send");
    expect(
      await filterVerdict(
        filter([{ field: "body_path", op: "eq", path: "type", value: "invoice.paid" }]),
        request,
        null
      )
    ).toBe("send");
    expect(
      await filterVerdict(
        filter([{ field: "body_path", op: "gt", path: "data.amount", value: "5000" }]),
        request,
        null
      )
    ).toBe("skip");
  });

  it("waits for a signature check that has not reported yet", async () => {
    const onSignature = filter([{ field: "signature", op: "eq", value: "verified" }]);
    const now = request.receivedAt + 1000;
    expect(await filterVerdict(onSignature, request, "stripe", now)).toEqual({ waitMs: 2000 });
    // No signature check set up: it never reports, so the filter reads "missing".
    expect(await filterVerdict(onSignature, request, null, now)).toBe("skip");
    expect(
      await filterVerdict(onSignature, { ...request, signatureVerified: true }, "stripe", now)
    ).toBe("send");
    // Not waited for forever.
    expect(await filterVerdict(onSignature, request, "stripe", request.receivedAt + 60_000)).toBe(
      "skip"
    );
  });
});

describe("outgoingFor with templates", () => {
  const settings = {
    url: "https://api.example.com/in",
    appendPath: true,
    slug: "acme",
    name: null,
    showEmailExtracts: true,
    ownerHeaders: [["x-api-key", "k"]] as [string, string][],
    attempt: 1,
    secret: "whsec_c2VjcmV0LWZvci1jb25mb3JtYW5jZS10ZXN0cw==",
  };

  it("sends a filled-in JSON template, signed", async () => {
    const prepared = await outgoingFor(request, {
      ...settings,
      format: "template",
      bodyTemplate: { kind: "{{ json.type }}", amount: "{{ json.data.amount }}", id: "{{ id }}" },
    });
    if (!("outgoing" in prepared)) throw new Error(prepared.reason);
    const body = prepared.outgoing.body!.toString();
    expect(JSON.parse(body)).toEqual({ kind: "invoice.paid", amount: 4200, id: request.id });
    const headers = Object.fromEntries(prepared.outgoing.headers);
    expect(headers["x-api-key"]).toBe("k");
    await expect(verifyStandardWebhookSignature(body, headers, settings.secret)).resolves.toBe(
      true
    );
    expect(prepared.facts.format).toBe("template");
  });

  it("explains a template destination without a template", async () => {
    expect(
      await outgoingFor(request, { ...settings, format: "template", bodyTemplate: null })
    ).toMatchObject({
      reason: "The destination has no template.",
    });
  });

  it("posts the message template as a chat message", async () => {
    const prepared = await outgoingFor(request, {
      ...settings,
      url: "https://hooks.slack.com/services/T/B/X",
      format: "chat",
      messageTemplate: "Paid {{ json.data.amount }}",
    });
    if (!("outgoing" in prepared)) throw new Error(prepared.reason);
    expect(JSON.parse(prepared.outgoing.body!.toString())).toEqual({
      text: "Paid 4200",
      content: "Paid 4200",
    });
  });
});

describe("customChatPayload", () => {
  it("escapes for Slack and silences Discord mentions", () => {
    expect(customChatPayload("<!channel> & co", "https://hooks.slack.com/services/x")).toEqual({
      text: "&lt;!channel&gt; &amp; co",
      content: "<!channel> & co",
    });
    expect(customChatPayload("@everyone", "https://discord.com/api/webhooks/1/x")).toEqual({
      text: "@everyone",
      content: "@everyone",
      allowed_mentions: { parse: [] },
    });
  });
});
