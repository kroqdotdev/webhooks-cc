import {
  RESPONSE_TEMPLATE_ROOTS,
  renderTemplateSteps,
  responseTemplateMode,
  templateWork,
  unknownPlaceholders,
  type MockResponse,
  type ResponseRule,
} from "@webhooks-cc/sdk";
import { BLOCKED_RESPONSE_HEADERS } from "./blocked-response-headers";
import { templateContextFor, ruleSubjectFor } from "./request-context";
import { conditionsHold } from "./rules";
import { inTurns, rest } from "./turns";
import type { RequestRecord } from "./supabase/requests";

/**
 * What a sender would get back for a captured request: which rule matches,
 * and the response with its placeholders filled in. The receiver does this
 * in Rust when the request arrives (apps/receiver-rs/src/handlers/rules.rs
 * and placeholders.rs); both pass the same vectors, so the preview says what
 * the receiver sends.
 */

export interface ResponsePreview {
  /** The rule that matched (its position from 0), or null for the default response. */
  rule: { index: number; name: string | null } | null;
  /** The response sent; null means the plain `200 OK` (no mock response set). */
  response: { status: number; headers: Record<string, string>; body: string; delay: number } | null;
  /** Placeholders the receiver leaves as written, for a hint about typos. */
  unknownPlaceholders: string[];
  /** Emails get a standard mail-server reply, never a mock response. */
  email: boolean;
}

/** The largest body placeholders may produce (as in the receiver). */
const MAX_FILLED_BODY_BYTES = 1024 * 1024;
const MAX_HEADER_VALUE_BYTES = 8192;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e]*$/;

const encoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

async function fill(
  mock: MockResponse,
  context: Record<string, unknown>,
  generated: { uuid: string; now: string }
): Promise<NonNullable<ResponsePreview["response"]>> {
  // One limit for the body and the headers, spent in the receiver's order.
  const work = templateWork(MAX_FILLED_BODY_BYTES);
  const body = await inTurns(
    renderTemplateSteps(mock.body ?? "", context, {
      ...generated,
      mode: responseTemplateMode(mock.body ?? "", mock.headers),
      maxBytes: MAX_FILLED_BODY_BYTES,
      work,
    })
  );
  // Left out before they are filled in, whatever their value is.
  const values = Object.fromEntries(
    Object.entries(mock.headers ?? {}).filter(
      ([name]) => !BLOCKED_RESPONSE_HEADERS.has(name.toLowerCase())
    )
  );
  for (const name of Object.keys(values).sort()) {
    values[name] = await inTurns(
      renderTemplateSteps(values[name], context, {
        ...generated,
        mode: "header",
        maxBytes: MAX_HEADER_VALUE_BYTES + 1,
        work,
      })
    );
    await rest();
  }
  const headers: Record<string, string> = {};
  for (const [name, filled] of Object.entries(values)) {
    // The receiver drops headers that end up too long (in UTF-8 bytes) or hold a line break
    // (header mode encodes one a placeholder fills in, so only the template's own text can).
    if (utf8Bytes(filled) > MAX_HEADER_VALUE_BYTES || /[\r\n]/.test(filled)) continue;
    headers[name] = filled;
  }
  // A kept header the receiver cannot send (a name that is not a token, or a
  // value with anything but tab and printable ASCII, which only the header's
  // own text can hold) makes it answer a plain 200 "OK" instead of the mock,
  // after the same delay.
  const sendable = Object.entries(headers).every(
    ([name, value]) => HEADER_NAME.test(name) && HEADER_VALUE.test(value)
  );
  if (!sendable) {
    return {
      status: 200,
      headers: {},
      body: "OK",
      delay: Math.min(Math.max(mock.delay ?? 0, 0), 30_000),
    };
  }
  return {
    status: mock.status,
    headers,
    body,
    delay: Math.min(Math.max(mock.delay ?? 0, 0), 30_000),
  };
}

function placeholdersIn(mock: MockResponse | null | undefined): string[] {
  if (!mock) return [];
  return [mock.body ?? "", ...Object.values(mock.headers ?? {})].flatMap((text) =>
    unknownPlaceholders(text, RESPONSE_TEMPLATE_ROOTS)
  );
}

export async function previewResponse(
  settings: { mockResponse: MockResponse | null; responseRules: ResponseRule[] | null },
  request: RequestRecord,
  endpoint: { slug: string; name: string | null },
  generated: { uuid: string; now: string } = {
    uuid: crypto.randomUUID(),
    now: new Date().toISOString(),
  }
): Promise<ResponsePreview> {
  const rules = settings.responseRules ?? [];
  const unknown = [
    ...new Set([
      ...placeholdersIn(settings.mockResponse),
      ...rules.flatMap((rule) => placeholdersIn(rule.response)),
    ]),
  ];
  if (request.kind === "email") {
    return { rule: null, response: null, unknownPlaceholders: unknown, email: true };
  }
  const subject = ruleSubjectFor(request);
  const context = await templateContextFor(request, endpoint);
  for (const [index, rule] of rules.entries()) {
    if (rule.enabled === false || rule.conditions.length === 0) continue;
    if (await conditionsHold({ logic: rule.logic, conditions: rule.conditions }, subject)) {
      return {
        rule: { index, name: rule.name ?? null },
        response: await fill(rule.response, context, generated),
        unknownPlaceholders: unknown,
        email: false,
      };
    }
  }
  return {
    rule: null,
    response: settings.mockResponse ? await fill(settings.mockResponse, context, generated) : null,
    unknownPlaceholders: unknown,
    email: false,
  };
}
