/**
 * Templates: `{{ path }}` placeholders filled in from a captured request.
 * Mock responses are filled in by the receiver in Rust
 * (apps/receiver-rs/src/handlers/placeholders.rs); forwarded payloads and chat
 * messages by the web app with this module. Both read the same vectors
 * (conformance/placeholders.json, written by the conformance test); change them
 * together.
 *
 * A placeholder is a dot path into the template context, optionally followed
 * by filters: `{{ json.order.id }}`, `{{ headers.user-agent | lower }}`,
 * `{{ json.note | default: "none" }}`. There are no loops and no conditions:
 * which response or destination applies is decided by rules, and a template
 * only fills in values, so rendering always finishes.
 *
 * A placeholder whose first key is not part of the context (`{{ name }}` in
 * a body written for another template engine) stays as written, so bodies
 * saved before templates existed are sent unchanged. So does anything
 * between `{{` and `}}` that is not a valid placeholder.
 */

import { formatNumber, parsePath, valueToText, walkPath, parseStructuredBody } from "./rules";

/** The filters a placeholder can use, in the order they are applied. */
export type TemplateFilter =
  | { name: "default"; arg: string }
  | { name: "json" }
  | { name: "lower" }
  | { name: "upper" }
  | { name: "truncate"; arg: number };

export interface Placeholder {
  /** The keys of the path. */
  keys: string[];
  filters: TemplateFilter[];
}

/** One piece of a parsed template. */
export type TemplatePart =
  | { type: "text"; text: string }
  | { type: "placeholder"; placeholder: Placeholder; source: string };

/**
 * How filled-in values are written:
 * - `text` as they are;
 * - `json` for a JSON body: strings escaped for a JSON string (the template
 *   supplies the quotes), other values as JSON;
 * - `html` HTML-escaped;
 * - `header` for an HTTP header value, which carries printable ASCII only:
 *   every other character (a line break, a tab, `é`) is percent-encoded as
 *   its UTF-8 bytes (`%C3%A9`), and `truncate` ends with `...` rather than
 *   `…`. Only filled-in values are changed; the template's own text is not.
 */
export type TemplateMode = "text" | "json" | "html" | "header";

export interface RenderOptions {
  mode?: TemplateMode;
  /** The value of `uuid`; one per render. Generated when left out. */
  uuid?: string;
  /** The value of `now` (ISO 8601). The current time when left out. */
  now?: string;
  /**
   * Stop once the output reaches this many bytes (UTF-8); in a JSON template,
   * once the filled-in values take more than this as JSON. A placeholder reads
   * and makes no more than can still fit. Unlimited when left out.
   */
  maxBytes?: number;
  /**
   * What the placeholders may still take, for templates that share one limit
   * (the cells of a table): `templateWork()`. Below zero, they took too much
   * and the output ended early. From `maxBytes` when left out.
   */
  work?: TemplateWork;
}

/**
 * What the placeholders of one or more templates may still take: every UTF-16
 * unit a filter reads, and PLACEHOLDER_COST for each placeholder.
 */
export interface TemplateWork {
  left: number;
}

/** A template already split into its parts, to fill in more than once. */
export interface CompiledTemplate {
  readonly parts: readonly TemplatePart[];
}

/** Context keys that are generated per render rather than read from the request. */
const GENERATED_ROOTS = ["uuid", "now"] as const;

/** Keys of the context for an HTTP request in the receiver (mock responses). */
export const RESPONSE_TEMPLATE_ROOTS = [
  "id",
  "kind",
  "method",
  "path",
  "query",
  "headers",
  "body",
  "json",
  "contentType",
  "ip",
  "size",
  "receivedAt",
  "endpoint",
  ...GENERATED_ROOTS,
] as const;

/** Keys of the context for an HTTP request when it is forwarded. */
export const REQUEST_TEMPLATE_ROOTS = [...RESPONSE_TEMPLATE_ROOTS, "signature"] as const;

/** Keys of the context for an email when it is forwarded. */
export const EMAIL_TEMPLATE_ROOTS = [
  "id",
  "kind",
  "endpoint",
  "receivedAt",
  "address",
  "tag",
  "subject",
  "from",
  "to",
  "cc",
  "replyTo",
  "date",
  "messageId",
  "inReplyTo",
  "text",
  "html",
  "replyText",
  "fields",
  "parsed",
  "codes",
  "links",
  "attachments",
  "auth",
  "spam",
  "headers",
  "size",
  "truncated",
  "test",
  "signature",
  ...GENERATED_ROOTS,
] as const;

const FILTER_NAMES = new Set(["default", "json", "lower", "upper", "truncate"]);

/** Spaces inside `{{ }}`: ASCII only, so the receiver reads placeholders the same way. */
function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/** Parses what is between `{{` and `}}`; null when it is not a placeholder. */
export function parsePlaceholder(inner: string): Placeholder | null {
  let i = 0;
  const skipSpace = () => {
    while (i < inner.length && isSpace(inner[i])) i++;
  };
  skipSpace();
  const pathStart = i;
  // The path runs to whitespace or `|`, except inside brackets, and ends at
  // the first character no path can hold.
  let inBracket = false;
  let inString = false;
  while (i < inner.length) {
    const ch = inner[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (inBracket) {
      if (ch === '"') inString = true;
      else if (ch === "]") inBracket = false;
      else if (!/[0-9]/.test(ch)) return null;
    } else if (ch === "[") {
      inBracket = true;
    } else if (isSpace(ch) || ch === "|") {
      break;
    } else if (!/[A-Za-z0-9_\-$@.]/.test(ch)) {
      return null;
    }
    i++;
  }
  const pathText = inner.slice(pathStart, i);
  if (pathText === "" || pathText.startsWith(".") || pathText.startsWith("[")) return null;
  const keys = parsePath(pathText, true);
  if (!keys || keys.length === 0) return null;

  const filters: TemplateFilter[] = [];
  skipSpace();
  while (i < inner.length) {
    if (inner[i] !== "|") return null;
    i++;
    skipSpace();
    const nameStart = i;
    while (i < inner.length && /[a-z]/.test(inner[i])) i++;
    const name = inner.slice(nameStart, i);
    if (!FILTER_NAMES.has(name)) return null;
    skipSpace();
    let arg: string | number | undefined;
    if (inner[i] === ":") {
      i++;
      skipSpace();
      if (inner[i] === '"') {
        i++;
        let text = "";
        let closed = false;
        while (i < inner.length) {
          const ch = inner[i];
          if (ch === "\\") {
            const next = inner[i + 1];
            if (next !== '"' && next !== "\\") return null;
            text += next;
            i += 2;
            continue;
          }
          if (ch === '"') {
            closed = true;
            i++;
            break;
          }
          text += ch;
          i++;
        }
        if (!closed) return null;
        arg = text;
      } else {
        const digitsStart = i;
        while (i < inner.length && /[0-9]/.test(inner[i])) i++;
        if (i === digitsStart) return null;
        arg = Number(inner.slice(digitsStart, i));
      }
      skipSpace();
    }
    switch (name) {
      case "default":
        if (arg === undefined) return null;
        filters.push({ name: "default", arg: String(arg) });
        break;
      case "truncate":
        if (typeof arg !== "number" || arg < 1 || arg > 1_000_000) return null;
        filters.push({ name: "truncate", arg });
        break;
      default:
        if (arg !== undefined) return null;
        filters.push({ name: name as "json" | "lower" | "upper" });
    }
  }
  return { keys, filters };
}

/**
 * Splits a template into text and placeholders. A `{{` that does not open a
 * valid placeholder is text, and scanning goes on at the next character.
 */
export function parseTemplate(source: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let text = "";
  let i = 0;
  let close = 0;
  while (i < source.length) {
    const open = source.indexOf("{{", i);
    if (open === -1) {
      text += source.slice(i);
      break;
    }
    text += source.slice(i, open);
    if (close !== -1 && close < open + 2) close = source.indexOf("}}", open + 2);
    const placeholder = close === -1 ? null : parsePlaceholder(source.slice(open + 2, close));
    if (!placeholder) {
      text += source[open];
      i = open + 1;
      continue;
    }
    if (text) parts.push({ type: "text", text });
    text = "";
    parts.push({ type: "placeholder", placeholder, source: source.slice(open, close + 2) });
    i = close + 2;
  }
  if (text) parts.push({ type: "text", text });
  return parts;
}

/** Reads a template once, for filling in many times. */
export function compileTemplate(source: string): CompiledTemplate {
  return { parts: source.includes("{{") ? parseTemplate(source) : textParts(source) };
}

function textParts(text: string): TemplatePart[] {
  return text ? [{ type: "text", text }] : [];
}

/** Whether a string holds at least one placeholder (known roots or not). */
export function hasPlaceholders(source: string): boolean {
  return parseTemplate(source).some((part) => part.type === "placeholder");
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** The context a template reads, with the generated values for this render. */
type Context = Record<string, unknown>;

/** A value after filters; `raw` when the last filter was json (already JSON text). */
interface Filled {
  value: unknown;
  raw: boolean;
  /** How much of the value is used, in UTF-16 units: a longer one is cut there. */
  max: number;
}

/**
 * How many times over a template's filters may read its largest output, and
 * the size counted for a small one. Ordinary templates stay far below it;
 * past it the output ends as if it were full.
 */
const FILTER_PASSES = 8;
const MIN_FILTER_BYTES = 64 * 1024;

/** What each placeholder counts for, besides what its filters read. */
const PLACEHOLDER_COST = 32;

/** The work a template may do for an output of `maxBytes`. */
export function templateWork(maxBytes: number): TemplateWork {
  return { left: FILTER_PASSES * Math.max(maxBytes, MIN_FILTER_BYTES) };
}

/** What templates that share `work` found out about the values they write. */
interface Written {
  /** The keys of each object. */
  keys: Map<object, string[]>;
  /** The JSON of values of which only the start was needed. */
  json: Map<unknown, string>;
  /** How much more of such JSON may be made in full, in characters. */
  spare: number;
}

const writtenValues = new WeakMap<TemplateWork, Written>();

/** JSON made in full for values of which only the start is needed, in characters. */
const SPARE_JSON_CHARS = 8 * 1024 * 1024;

/** A caller that takes steps gets one about every this many units (a few milliseconds at most). */
const STEP_UNITS = 256 * 1024;

/**
 * What a filter reads beyond what the next step needs of its result:
 * truncate must see that the text goes on, and lower reads what follows a
 * final sigma.
 */
const FILTER_LOOKAHEAD = 64;

/** At least the first `max` UTF-16 units of a text, never half a surrogate pair. */
function head(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max + 1 : max);
}

/**
 * At most `max` characters. The cut ends with `…`, or in a header value with
 * `...` (when `max` leaves room for it).
 */
function truncate(text: string, max: number, mode: TemplateMode): string {
  if (text.length <= max) return text;
  const dots = mode !== "header" ? "…" : max <= 3 ? "" : "...";
  let kept = 0;
  let i = 0;
  for (let count = 0; i < text.length; count++) {
    if (count === max - dots.length) kept = i;
    if (count === max) return text.slice(0, kept) + dots;
    i += text.codePointAt(i)! > 0xffff ? 2 : 1;
  }
  return text;
}

/** Percent-encodes, as UTF-8, every character a header value cannot carry. */
function headerSafe(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (code >= 0x20 && code <= 0x7e) {
      out += ch;
      continue;
    }
    for (const byte of encoder.encode(ch)) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

/** The context's values, and those made for each render when a template reads them. */
class Values {
  private uuid: string | undefined;
  private now: string | undefined;

  constructor(
    private readonly context: Context,
    options: RenderOptions
  ) {
    this.uuid = options.uuid;
    this.now = options.now;
  }

  /** Whether a placeholder's first key is in the context (its path may still lead nowhere). */
  has(root: string): boolean {
    return (
      root === "uuid" || root === "now" || Object.prototype.hasOwnProperty.call(this.context, root)
    );
  }

  get(keys: readonly string[]): unknown {
    const root = keys[0];
    if (root === "uuid") {
      return walkPath({ uuid: (this.uuid ??= globalThis.crypto.randomUUID()) }, keys);
    }
    if (root === "now") return walkPath({ now: (this.now ??= new Date().toISOString()) }, keys);
    // Header names match in any case: the key after `headers` is lowercased,
    // and the context's header names are lowercase.
    if (root === "headers" && keys.length > 1) {
      return walkPath(this.context, [root, keys[1].toLowerCase(), ...keys.slice(2)]);
    }
    return walkPath(this.context, keys);
  }
}

/** Runs steps to their end at once. */
function finish<T>(steps: Generator<void, T, void>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/**
 * Fills in the placeholders of one template. A value is never built further
 * than the output can take: no filter, and no way of writing a value, makes
 * a text shorter except truncate, whose length is known, so what each step
 * needs to read follows from the room left. The receiver counts the same.
 */
class Filler {
  readonly values: Values;
  private readonly mode: TemplateMode;
  private readonly work: TemplateWork;
  private readonly written: Written;
  /** Units since the last step a caller could take. */
  private units = 0;

  constructor(context: Context, options: RenderOptions, work: TemplateWork) {
    this.values = new Values(context, options);
    this.mode = options.mode ?? "text";
    this.work = work;
    let written = writtenValues.get(work);
    if (!written) {
      written = { keys: new Map(), json: new Map(), spare: SPARE_JSON_CHARS };
      writtenValues.set(work, written);
    }
    this.written = written;
  }

  /** Whether enough was done since the last step to let the caller take one. */
  due(units: number): boolean {
    this.units += units;
    if (this.units < STEP_UNITS) return false;
    this.units = 0;
    return true;
  }

  /** The value for an output with room for `room` bytes; null when the work ran out. */
  *fill(placeholder: Placeholder, room: number): Generator<void, Filled | null, void> {
    // One more than fits, so that the output sees the value goes on.
    const max = room + 1;
    this.work.left -= PLACEHOLDER_COST;
    if (this.work.left < 0) return null;
    let value = this.values.get(placeholder.keys);
    const { filters } = placeholder;
    const needs = new Array<number>(filters.length);
    let need = max;
    for (let i = filters.length - 1; i >= 0; i--) {
      const filter = filters[i];
      // A character is at most two units.
      if (filter.name === "truncate") need = Math.min(need, 2 * filter.arg);
      need += FILTER_LOOKAHEAD;
      needs[i] = need;
    }
    let raw = false;
    for (const [i, filter] of filters.entries()) {
      raw = false;
      if (filter.name === "default") {
        if (value === undefined || value === null || value === "") value = filter.arg;
        continue;
      }
      const quoted = filter.name === "json" && typeof value !== "string";
      const text = quoted ? this.json(value, needs[i]) : this.text(value, needs[i]);
      this.work.left -= text.length;
      if (this.work.left < 0) return null;
      switch (filter.name) {
        case "json":
          value = quoted ? text : JSON.stringify(text);
          raw = true;
          break;
        case "lower":
          value = text.toLowerCase();
          break;
        case "upper":
          value = text.toUpperCase();
          break;
        case "truncate":
          value = truncate(text, filter.arg, this.mode);
          break;
      }
      if (this.due(text.length)) yield;
    }
    return { value, raw, max };
  }

  /** `fill()` for a placeholder without filters, which most are. */
  plain(placeholder: Placeholder, room: number): Filled | null {
    this.work.left -= PLACEHOLDER_COST;
    if (this.work.left < 0) return null;
    return { value: this.values.get(placeholder.keys), raw: false, max: room + 1 };
  }

  /** How a filled-in value is written in each mode. */
  write({ value, raw, max }: Filled): string {
    if (this.mode === "json" && !raw) {
      if (value === undefined) return "";
      if (typeof value === "string") return jsonEscape(head(value, max));
      return typeof value === "number" ? formatNumber(value) : this.json(value, max);
    }
    const text = this.text(value, max);
    if (this.mode === "header") return headerSafe(text);
    return this.mode === "html" ? htmlEscape(text) : text;
  }

  /** valueToText, but at most about `max` units of it. */
  private text(value: unknown, max: number): string {
    return head(
      value !== null && typeof value === "object" ? this.json(value, max) : valueToText(value),
      max
    );
  }

  /** JSON.stringify, but at most about `max` units of it; a missing value is null. */
  private json(value: unknown, max: number): string {
    const { written } = this;
    const kept = written.json.get(value);
    if (kept !== undefined) return head(kept, max);
    // JSON.stringify is several times faster than writing the start of a
    // value, and right for all that fit; SPARE_JSON_CHARS limits the rest.
    if (written.spare > 0 || max > 1024 * 1024) {
      const text = JSON.stringify(value) ?? "null";
      if (text.length > max) {
        written.spare -= text.length;
        written.json.set(value, text);
      }
      return head(text, max);
    }
    let out = "";
    const visit = (node: unknown) => {
      if (typeof node === "string") {
        out += JSON.stringify(head(node, max));
      } else if (Array.isArray(node)) {
        out += "[";
        for (let i = 0; i < node.length && out.length < max; i++) {
          if (i > 0) out += ",";
          visit(node[i]);
        }
        out += "]";
      } else if (isPlainObject(node)) {
        // Listing the keys of a large object takes as long as writing it.
        let keys = written.keys.get(node);
        if (!keys) written.keys.set(node, (keys = Object.keys(node)));
        let separator = "{";
        for (const key of keys) {
          if (out.length >= max) break;
          const item = node[key];
          if (item === undefined || typeof item === "function" || typeof item === "symbol")
            continue;
          out += `${separator}${JSON.stringify(head(key, max))}:`;
          separator = ",";
          visit(item);
        }
        out += separator === "{" ? "{}" : "}";
      } else {
        out += JSON.stringify(node) ?? "null";
      }
    };
    visit(value);
    return head(out, max);
  }
}

/** An object JSON.stringify writes key by key (not a Date, nor anything with a toJSON). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    typeof (value as { toJSON?: unknown }).toJSON !== "function"
  );
}

/**
 * How many UTF-8 bytes `JSON.stringify(value)` takes, counted without making
 * the text. Counting stops once it is past `limit`.
 */
export function jsonByteLength(value: unknown, limit = Number.MAX_SAFE_INTEGER): number {
  let bytes = 0;
  const string = (text: string) => {
    bytes += 2;
    for (let i = 0; i < text.length && bytes <= limit; i++) {
      const code = text.charCodeAt(i);
      if (code < 0x20) bytes += code >= 0x08 && code <= 0x0d && code !== 0x0b ? 2 : 6;
      else if (code < 0x80) bytes += code === 0x22 || code === 0x5c ? 2 : 1;
      else if (code < 0x800) bytes += 2;
      else if (code < 0xd800 || code > 0xdfff) bytes += 3;
      else if (text.codePointAt(i)! > 0xffff) {
        bytes += 4;
        i++;
      } else bytes += 6;
    }
  };
  const visit = (node: unknown) => {
    if (typeof node === "string") {
      string(node);
    } else if (Array.isArray(node)) {
      bytes += 2 + Math.max(node.length - 1, 0);
      for (let i = 0; i < node.length && bytes <= limit; i++) visit(node[i]);
    } else if (isPlainObject(node)) {
      bytes += 2;
      let separator = 0;
      for (const key of Object.keys(node)) {
        if (bytes > limit) return;
        const item = node[key];
        if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
        string(key);
        bytes += 1 + separator;
        separator = 1;
        visit(item);
      }
    } else if (typeof node === "number" && Number.isFinite(node)) {
      bytes += String(node).length;
    } else if (typeof node === "boolean") {
      bytes += node ? 4 : 5;
    } else {
      bytes += encoder.encode(JSON.stringify(node) ?? "null").length;
    }
  };
  visit(value);
  return bytes;
}

function htmlEscape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function jsonEscape(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

const encoder = new TextEncoder();

const decoder = new TextDecoder();

/** Appends `piece` unless the output would pass maxBytes; cut at a character. */
class Output {
  text = "";
  bytes = 0;
  full = false;
  constructor(private readonly maxBytes: number) {}
  get room(): number {
    return this.maxBytes - this.bytes;
  }
  push(piece: string) {
    if (this.full || piece === "") return;
    const size = encoder.encode(piece).length;
    if (this.bytes + size <= this.maxBytes) {
      this.text += piece;
      this.bytes += size;
      return;
    }
    const { room } = this;
    // At most `room` characters can fit (each is a byte at least), and a
    // surrogate pair is never split; the bytes are then cut at the last
    // character boundary within room, in one step rather than one
    // character at a time (a long value would take seconds).
    let head = piece.slice(0, room);
    const last = head.charCodeAt(head.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
    const bytes = encoder.encode(head);
    let end = Math.min(room, bytes.length);
    while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    const cut = decoder.decode(bytes.subarray(0, end));
    this.text += cut;
    this.bytes += end;
    this.full = true;
  }
}

/** Writes the value of one placeholder; false when the output ends with it. */
function* writePlaceholder(
  placeholder: Placeholder,
  filler: Filler,
  out: Output
): Generator<void, boolean, void> {
  const filled =
    placeholder.filters.length === 0
      ? filler.plain(placeholder, out.room)
      : yield* filler.fill(placeholder, out.room);
  if (filled) out.push(filler.write(filled));
  else out.full = true;
  return !out.full;
}

function* renderParts(
  parts: readonly TemplatePart[],
  filler: Filler,
  maxBytes: number
): Generator<void, Output, void> {
  const out = new Output(maxBytes);
  for (const part of parts) {
    const before = out.bytes;
    if (part.type === "text") out.push(part.text);
    else if (!filler.values.has(part.placeholder.keys[0])) out.push(part.source);
    else yield* writePlaceholder(part.placeholder, filler, out);
    if (out.full) break;
    if (filler.due(out.bytes - before + PLACEHOLDER_COST)) yield;
  }
  return out;
}

/** A template whose output would pass the size it may take. */
export class TemplateTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`The template's output is larger than ${maxBytes} bytes.`);
    this.name = "TemplateTooLargeError";
  }
}

/** Fills in a template: a string, or one compiled before. */
export function renderTemplate(
  template: string | CompiledTemplate,
  context: Record<string, unknown>,
  options: RenderOptions = {}
): string {
  return finish(renderTemplateSteps(template, context, options));
}

/**
 * renderTemplate() in steps of a few milliseconds, for a server that has other
 * work to do in between.
 */
export function* renderTemplateSteps(
  template: string | CompiledTemplate,
  context: Record<string, unknown>,
  options: RenderOptions = {}
): Generator<void, string, void> {
  const { parts } = typeof template === "string" ? compileTemplate(template) : template;
  if (parts.length === 0) return "";
  if (parts.length === 1 && parts[0].type === "text") return parts[0].text;
  const maxBytes = options.maxBytes ?? Number.MAX_SAFE_INTEGER;
  const filler = new Filler(context, options, options.work ?? templateWork(maxBytes));
  return (yield* renderParts(parts, filler, maxBytes)).text;
}

/**
 * Fills in what a template takes from `context` and leaves the placeholders
 * whose first key is in `later`, for a template filled in many times with
 * little that differs: `renderTemplate()` of the result, with a context that
 * holds the `later` keys and the same options, gives what it would have given
 * for the whole template.
 */
export function bindTemplate(
  template: CompiledTemplate,
  context: Record<string, unknown>,
  later: readonly string[],
  options: RenderOptions = {}
): CompiledTemplate {
  return finish(bindTemplateSteps(template, context, later, options));
}

/** bindTemplate() in steps, as renderTemplateSteps(). */
export function* bindTemplateSteps(
  template: CompiledTemplate,
  context: Record<string, unknown>,
  later: readonly string[],
  options: RenderOptions = {}
): Generator<void, CompiledTemplate, void> {
  const maxBytes = options.maxBytes ?? Number.MAX_SAFE_INTEGER;
  const filler = new Filler(context, options, options.work ?? templateWork(maxBytes));
  const out = new Output(maxBytes);
  const parts: TemplatePart[] = [];
  let start = 0;
  const flush = () => {
    parts.push(...textParts(out.text.slice(start)));
    start = out.text.length;
  };
  for (const part of template.parts) {
    if (part.type === "text") out.push(part.text);
    else if (later.includes(part.placeholder.keys[0])) {
      flush();
      parts.push(part);
    } else if (!filler.values.has(part.placeholder.keys[0])) out.push(part.source);
    else yield* writePlaceholder(part.placeholder, filler, out);
    // Nothing after this can be written, whatever the rest is.
    if (out.full) break;
    if (filler.due(PLACEHOLDER_COST)) yield;
  }
  flush();
  return { parts };
}

/**
 * Fills in a JSON document whose string values hold placeholders. A string
 * that is exactly one placeholder takes the value's own type (an object, a
 * number, null when the path leads nowhere); any other string is filled in
 * as text. Keys are left alone.
 */
export function renderJsonTemplate(
  template: unknown,
  context: Record<string, unknown>,
  options: Omit<RenderOptions, "mode"> = {}
): unknown {
  return finish(renderJsonTemplateSteps(template, context, options));
}

/** renderJsonTemplate() in steps, as renderTemplateSteps(). */
export function* renderJsonTemplateSteps(
  template: unknown,
  context: Record<string, unknown>,
  options: Omit<RenderOptions, "mode"> = {}
): Generator<void, unknown, void> {
  const maxBytes = options.maxBytes ?? Number.MAX_SAFE_INTEGER;
  // Every filled-in value counts against maxBytes with the size it has in
  // the document.
  let budget = maxBytes;
  // Strings count without their escapes at first; those are only counted at
  // the end, and only when they could make a difference.
  const strings: string[] = [];
  let chars = 0;
  const filler = new Filler(
    context,
    { ...options, mode: "text" },
    options.work ?? templateWork(maxBytes)
  );
  const spend = (value: unknown) => {
    if (typeof value === "string") {
      strings.push(value);
      chars += value.length;
      budget -= value.length + 2;
    } else {
      budget -= jsonByteLength(value, budget);
    }
    if (budget < 0) throw new TemplateTooLargeError(maxBytes);
  };
  function* visit(node: unknown): Generator<void, unknown, void> {
    if (typeof node === "string") {
      if (!node.includes("{{")) return node;
      const parts = parseTemplate(node);
      const before = budget;
      let value: unknown;
      if (parts.length === 1 && parts[0].type === "placeholder") {
        const { placeholder, source } = parts[0];
        if (!filler.values.has(placeholder.keys[0])) return source;
        const filled = yield* filler.fill(placeholder, budget);
        if (!filled) throw new TemplateTooLargeError(maxBytes);
        value = filled.value === undefined ? null : filled.value;
      } else {
        const out = yield* renderParts(parts, filler, budget);
        if (out.full) throw new TemplateTooLargeError(maxBytes);
        value = out.text;
      }
      spend(value);
      if (filler.due(before - budget)) yield;
      return value;
    }
    if (Array.isArray(node)) {
      const out: unknown[] = [];
      for (const item of node) out.push(yield* visit(item));
      return out;
    }
    if (node !== null && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node)) out[key] = yield* visit(value);
      return out;
    }
    return node;
  }
  const filled = yield* visit(template);
  // A character is at most six bytes (\u0001).
  if (5 * chars > budget) {
    for (const text of strings) {
      const plain = text.length + 2;
      budget -= jsonByteLength(text, budget + plain) - plain;
      if (budget < 0) throw new TemplateTooLargeError(maxBytes);
      if (filler.due(text.length)) yield;
    }
  }
  return filled;
}

/**
 * The mode for a mock response body: json when the Content-Type says JSON
 * (or, without one, when the body starts with `{` or `[`), html for HTML and
 * XML, text otherwise.
 */
export function responseTemplateMode(
  body: string,
  headers: Record<string, string> | undefined
): TemplateMode {
  let contentType: string | undefined;
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (name.toLowerCase() === "content-type") contentType = value.toLowerCase();
  }
  if (contentType !== undefined) {
    if (contentType.includes("json")) return "json";
    if (contentType.includes("html") || contentType.includes("xml")) return "html";
    return "text";
  }
  const start = body.trimStart()[0];
  return start === "{" || start === "[" ? "json" : "text";
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Placeholders a template uses that cannot be filled in: an unknown first
 * key (a typo, or a key this kind of request does not have). Returned as
 * written, for a message such as "{{ subjct }} is not a field".
 */
export function unknownPlaceholders(source: string, roots: readonly string[]): string[] {
  const allowed = new Set(roots);
  const unknown: string[] = [];
  for (const part of parseTemplate(source)) {
    if (part.type === "placeholder" && !allowed.has(part.placeholder.keys[0])) {
      unknown.push(part.source);
    }
  }
  return unknown;
}

/** unknownPlaceholders for every string in a JSON template. */
export function unknownJsonPlaceholders(template: unknown, roots: readonly string[]): string[] {
  const found: string[] = [];
  const visit = (node: unknown) => {
    if (typeof node === "string") found.push(...unknownPlaceholders(node, roots));
    else if (Array.isArray(node)) node.forEach(visit);
    else if (node !== null && typeof node === "object") Object.values(node).forEach(visit);
  };
  visit(template);
  return [...new Set(found)];
}

// ---------------------------------------------------------------------------
// Contexts
// ---------------------------------------------------------------------------

/** What an HTTP request's context is built from. */
export interface TemplateRequest {
  id: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  /** Query parameters (one value per name). */
  query: Record<string, string>;
  /** The body as text; null or "" when there is none. */
  body: string | null;
  contentType: string | null;
  ip: string;
  size: number;
  /** Milliseconds since the epoch, or an ISO 8601 string. */
  receivedAt: number | string;
  endpoint: { slug: string; name: string | null };
}

function isoTime(value: number | string): string {
  return typeof value === "number" ? new Date(value).toISOString() : value;
}

function lowercaseKeys(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) out[name.toLowerCase()] = value;
  return out;
}

/**
 * The context for an HTTP request: what `{{ ... }}` can read in a mock
 * response or a forwarded payload. `json` is the body parsed as JSON, or its
 * fields when it is a form; it is left out when the body is neither.
 */
export function requestTemplateContext(
  request: TemplateRequest,
  extra: { signature?: string | null } = {}
): Record<string, unknown> {
  const body = request.body ?? "";
  return {
    id: request.id,
    kind: "http",
    method: request.method,
    path: request.path,
    query: request.query,
    headers: lowercaseKeys(request.headers),
    body,
    // Present even when the body is neither JSON nor a form, so
    // `{{ json.id }}` is empty rather than left as written.
    json: parseStructuredBody(body, request.contentType),
    contentType: request.contentType,
    ip: request.ip,
    size: request.size,
    receivedAt: isoTime(request.receivedAt),
    endpoint: { slug: request.endpoint.slug, name: request.endpoint.name },
    ...("signature" in extra ? { signature: extra.signature ?? "missing" } : {}),
  };
}

/**
 * The context for an email: the `data` of its `email.received` JSON (what
 * the dashboard's JSON tab shows), plus `kind`, with header names in
 * lowercase.
 */
export function emailTemplateContext(
  data: Record<string, unknown>,
  extra: { signature?: string | null } = {}
): Record<string, unknown> {
  const headers =
    data.headers && typeof data.headers === "object"
      ? lowercaseKeys(data.headers as Record<string, string>)
      : {};
  const context: Record<string, unknown> = {};
  // Every key is present (codes and links are left out of the JSON when the
  // endpoint does not show them), so a placeholder for one is empty, not
  // left as written.
  for (const root of EMAIL_TEMPLATE_ROOTS) context[root] = undefined;
  Object.assign(context, data, { kind: "email", headers });
  if ("signature" in extra) context.signature = extra.signature ?? "missing";
  else delete context.signature;
  for (const root of GENERATED_ROOTS) delete context[root];
  return context;
}
