import { describe, expect, it } from "vitest";
import {
  EMAIL_TEMPLATE_ROOTS,
  REQUEST_TEMPLATE_ROOTS,
  RESPONSE_TEMPLATE_ROOTS,
  bindTemplate,
  compileTemplate,
  jsonByteLength,
  TemplateTooLargeError,
  emailTemplateContext,
  hasPlaceholders,
  renderJsonTemplate,
  renderTemplate,
  requestTemplateContext,
  templateWork,
  unknownJsonPlaceholders,
  unknownPlaceholders,
} from "../placeholders";

const request = requestTemplateContext(
  {
    id: "req_1",
    method: "POST",
    path: "/stripe",
    headers: { "Stripe-Signature": "t=1,v1=abc" },
    query: {},
    body: '{"type":"invoice.paid","data":{"object":{"id":"in_1","total":4200,"lines":[1,2]}}}',
    contentType: "application/json",
    ip: "203.0.113.7",
    size: 80,
    receivedAt: Date.UTC(2026, 0, 1),
    endpoint: { slug: "acme", name: null },
  },
  { signature: "verified" }
);

describe("renderJsonTemplate", () => {
  it("keeps the type of a lone placeholder", () => {
    expect(
      renderJsonTemplate(
        {
          text: "Invoice {{ json.data.object.id }} paid",
          total: "{{ json.data.object.total }}",
          lines: "{{ json.data.object.lines }}",
          missing: "{{ json.nope }}",
          verified: "{{ signature }}",
          nested: [{ id: "{{ id }}" }],
        },
        request
      )
    ).toEqual({
      text: "Invoice in_1 paid",
      total: 4200,
      lines: [1, 2],
      missing: null,
      verified: "verified",
      nested: [{ id: "req_1" }],
    });
  });

  it("leaves unknown placeholders and keys alone", () => {
    expect(renderJsonTemplate({ "{{ id }}": "{{ nope }}" }, request)).toEqual({
      "{{ id }}": "{{ nope }}",
    });
  });

  it("applies filters to a lone placeholder", () => {
    expect(renderJsonTemplate({ t: "{{ json.type | upper }}" }, request)).toEqual({
      t: "INVOICE.PAID",
    });
  });

  it("stops a template that repeats a large value", () => {
    const big = requestTemplateContext({
      id: "r",
      method: "POST",
      path: "/",
      headers: {},
      query: {},
      body: "x".repeat(1000),
      contentType: null,
      ip: "",
      size: 1000,
      receivedAt: 0,
      endpoint: { slug: "s", name: null },
    });
    const template = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`k${i}`, "{{ body }}"])
    );
    expect(() => renderJsonTemplate(template, big, { maxBytes: 10_000 })).toThrow(
      TemplateTooLargeError
    );
    expect(() => renderJsonTemplate(template, big, { maxBytes: 30_000 })).not.toThrow();
  });
});

describe("jsonByteLength", () => {
  const written = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value) ?? "null").length;

  it("is the size JSON.stringify writes", () => {
    const every = Array.from({ length: 0x10000 }, (_, i) => String.fromCharCode(i)).join("");
    const values = [
      every,
      "😀 é … \ud83d",
      ["\ude00\ud83d", "\ud83d\ud83d\ude00"],
      [],
      [undefined, null, () => 1, 1.5, -0, NaN, 1e21, true],
      {},
      { a: undefined, 'k"\n': "x", é: [{ b: {} }], at: new Date(0) },
      { a: 1, b: undefined, c: { toJSON: () => "é" } },
      undefined,
    ];
    for (const value of values) expect(jsonByteLength(value)).toBe(written(value));
  });

  it("stops counting past the limit", () => {
    const value = { a: "\u0001".repeat(1_000_000) };
    expect(jsonByteLength(value, 100)).toBeGreaterThan(100);
    expect(jsonByteLength(value, 100)).toBeLessThan(200);
  });
});

describe("the size of a JSON template", () => {
  const sized = (body: string) => ({ body });
  const template = { a: "{{ body }}", b: "say {{ body }}" };

  it("counts filled-in values as they are written in the document", () => {
    for (const body of ["plain", 'a "quoted" \\ line\n', "\u0001\u0002", "æøå 😀"]) {
      const size = jsonByteLength(body) + jsonByteLength(`say ${body}`);
      const render = (maxBytes: number) => renderJsonTemplate(template, sized(body), { maxBytes });
      expect(render(size)).toEqual({ a: body, b: `say ${body}` });
      expect(() => render(size - 1)).toThrow(TemplateTooLargeError);
    }
  });

  it("takes every document that is within the limit as a whole", () => {
    const body = JSON.stringify({ note: 'He said "æ"\n', path: "C:\\x" }).repeat(50);
    const document = renderJsonTemplate(template, sized(body));
    const maxBytes = new TextEncoder().encode(JSON.stringify(document)).length;
    expect(renderJsonTemplate(template, sized(body), { maxBytes })).toEqual(document);
  });
});

describe("renderTemplate", () => {
  it("returns a string without placeholders as it is", () => {
    expect(renderTemplate("{ok}", request)).toBe("{ok}");
  });

  it("generates a uuid and the time when not given", () => {
    const out = renderTemplate("{{ uuid }} {{ now }}", request);
    expect(out).toMatch(/^[0-9a-f-]{36} \d{4}-\d\d-\d\dT/);
  });
});

describe("unknownPlaceholders", () => {
  it("lists placeholders the context cannot fill", () => {
    expect(
      unknownPlaceholders("{{ subjct }} {{ json.a }} {{ uuid }}", RESPONSE_TEMPLATE_ROOTS)
    ).toEqual(["{{ subjct }}"]);
  });

  it("knows signature only where the worker sets it", () => {
    expect(unknownPlaceholders("{{ signature }}", RESPONSE_TEMPLATE_ROOTS)).toHaveLength(1);
    expect(unknownPlaceholders("{{ signature }}", REQUEST_TEMPLATE_ROOTS)).toHaveLength(0);
  });

  it("walks JSON templates", () => {
    expect(
      unknownJsonPlaceholders(
        { a: ["{{ nope }}", { b: "{{ nope }} {{ subject }}" }] },
        EMAIL_TEMPLATE_ROOTS
      )
    ).toEqual(["{{ nope }}"]);
  });

  it("tells whether a string has placeholders", () => {
    expect(hasPlaceholders("{{ a }}")).toBe(true);
    expect(hasPlaceholders("{{ }}")).toBe(false);
  });
});

describe("emailTemplateContext", () => {
  const data = {
    id: "req_e",
    subject: "Your code",
    from: { name: "Acme", address: "no-reply@acme.example" },
    headers: { "Message-ID": "<1@acme.example>" },
  };

  it("reads the email JSON and lowercases header names", () => {
    const context = emailTemplateContext(data, { signature: null });
    expect(renderTemplate("{{ subject }} from {{ from.address }}", context)).toBe(
      "Your code from no-reply@acme.example"
    );
    expect(renderTemplate("{{ headers.Message-ID }}", context)).toBe("<1@acme.example>");
    expect(renderTemplate("{{ signature }}", context)).toBe("missing");
  });

  it("fills codes with nothing when the endpoint does not find them", () => {
    expect(renderTemplate("[{{ codes.0 }}]", emailTemplateContext(data))).toBe("[]");
  });

  it("leaves signature out unless given", () => {
    expect(renderTemplate("{{ signature }}", emailTemplateContext(data))).toBe("{{ signature }}");
  });
});

describe("renderTemplate maxBytes", () => {
  const utf8 = (text: string) => new TextEncoder().encode(text).length;

  it("cuts a long value at a character boundary, quickly", () => {
    const value = "aé€😀".repeat(250_000);
    const started = performance.now();
    const out = renderTemplate("{{ v }}", { v: value }, { maxBytes: 200_000 });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(utf8(out)).toBeLessThanOrEqual(200_000);
    expect(value.startsWith(out)).toBe(true);
    // Nothing that would still fit was left out: the next character would not.
    const next = String.fromCodePoint(value.codePointAt(out.length)!);
    expect(utf8(out) + utf8(next)).toBeGreaterThan(200_000);
  });

  it("never splits a surrogate pair or a multibyte character", () => {
    for (let max = 1; max <= 12; max++) {
      const out = renderTemplate("x{{ v }}", { v: "😀é😀" }, { maxBytes: max });
      expect(utf8(out)).toBeLessThanOrEqual(max);
      expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|�/);
      expect("x😀é😀".startsWith(out)).toBe(true);
    }
  });

  it("gives the start of the whole output, whatever the filters", () => {
    const context = {
      text: 'ΟΔΟΣ "ß" ŉ İ 😀\n\u0001'.repeat(3),
      data: { a: [1, "é", null, { 'k"': undefined, n: true }], at: new Date(0), e: {}, l: [] },
    };
    const filters = ["json", "lower", "upper", "truncate: 1", "truncate: 7", "truncate: 30"];
    const chains = [
      "",
      ...filters.flatMap((a) => [a, ...filters.map((b) => `${a} | ${b} | json`)]),
    ];
    for (const mode of ["text", "json", "html", "header"] as const) {
      for (const key of ["text", "data"]) {
        for (const chain of chains) {
          const template = `{{ ${key}${chain && ` | ${chain}`} }}`;
          const whole = new TextEncoder().encode(renderTemplate(template, context, { mode }));
          for (const maxBytes of [1, 2, 7, 20, 41]) {
            const out = new TextEncoder().encode(
              renderTemplate(template, context, { mode, maxBytes })
            );
            expect(out, `${template} ${mode} ${maxBytes}`).toEqual(whole.slice(0, out.length));
            // At most the character that did not fit is missing.
            expect(out.length).toBeGreaterThan(Math.min(whole.length, maxBytes) - 4);
          }
        }
      }
    }
  });
});

describe("bindTemplate", () => {
  it("leaves only what is filled in later, with the same result", () => {
    const context = { a: 'x "æ🙂"', b: { c: [1, null] }, list: ["{{ item }}"] };
    const items = [{ n: 1 }, { n: "two" }, null];
    for (const source of [
      "",
      "{{ a | upper }} {{ item.n }}/{{ b }}{{ item | json }}",
      "{{ list.0 }}{{ a }}",
      "{{ nope }} {{ item.n | default: a }} {{",
    ]) {
      for (const maxBytes of [3, 11, 1000]) {
        const template = bindTemplate(compileTemplate(source), context, ["item"], { maxBytes });
        for (const item of items) {
          expect(renderTemplate(template, { item }, { maxBytes }), source).toBe(
            renderTemplate(source, { ...context, item }, { maxBytes })
          );
        }
      }
    }
    const { parts } = bindTemplate(compileTemplate("{{ a }} {{ b.c.0 }}"), context, ["item"]);
    expect(parts.every((part) => part.type === "text")).toBe(true);
  });
});

describe("the work of a template", () => {
  const MB = 1024 * 1024;
  const quickly = <T>(run: () => T): T => {
    const started = performance.now();
    const result = run();
    expect(performance.now() - started).toBeLessThan(2000);
    return result;
  };
  const body = 'aB"é '.repeat(200_000);
  const json = { rows: Array.from({ length: 50_000 }, (_, i) => ({ id: i, name: `n${i}` })) };

  it("is small for the start of a large value", () => {
    const render = (template: string, context: Record<string, unknown>) =>
      quickly(() => renderTemplate(template.repeat(500), context, { maxBytes: MB }));
    expect(render("{{ body | lower | truncate: 2 }}", { body })).toBe("a…".repeat(500));
    expect(render("{{ json | json | truncate: 3 }}", { json })).toBe('{"…'.repeat(500));
    const headers = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`x-${i}`, "v"]));
    expect(render("{{ headers | truncate: 3 }}", { headers })).toBe('{"…'.repeat(500));
  });

  it("can be counted for several templates together", () => {
    const work = templateWork(0);
    const options = { maxBytes: 100, work };
    expect(renderTemplate("{{ v | upper }}", { v: "ab" }, options)).toBe("AB");
    // 32 for a placeholder, and what its filters read.
    expect(work.left).toBe(templateWork(0).left - 34);
    work.left = 33;
    expect(renderTemplate("x{{ v | upper }}y", { v: "ab" }, options)).toBe("x");
    expect(work.left).toBeLessThan(0);
  });

  it("counts every placeholder", () => {
    const render = (count: number) =>
      renderTemplate(`${"{{json}}".repeat(count)}end`, { json: undefined }, { maxBytes: 100 });
    const most = templateWork(100).left / 32;
    expect(render(most)).toBe("end");
    expect(render(most + 1)).toBe("");
  });

  it("is small for braces that are text", () => {
    for (const piece of ["{", "{{a", '{{a["', "{{ ", "{{a|", "{{a[0"]) {
      const text = `${piece.repeat(5_000)}}}`;
      expect(quickly(() => renderTemplate(text, { v: 1 }))).toBe(text);
    }
  });
});
