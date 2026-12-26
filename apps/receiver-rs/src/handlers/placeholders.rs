//! Placeholders in mock responses: `{{ json.id }}`, `{{ headers.user-agent |
//! lower }}`, `{{ uuid }}`, filled in from the request that is being
//! answered.
//!
//! A port of the SDK's `packages/sdk/src/placeholders.ts`, which fills in
//! forwarded payloads and the dashboard's preview. Both run the vectors in
//! `packages/sdk/conformance/placeholders.json`; change them together.
//!
//! There are no loops or conditions (rules choose the response), so filling
//! in always finishes, and the output stops at a byte limit: a step builds no
//! more of a value than the output still has room for. A placeholder
//! whose first key is not part of the context (`{{ name }}` in a body
//! written for another template engine) stays as written, so bodies saved
//! before placeholders existed are sent unchanged.

use serde_json::{Map, Value};
use std::borrow::Cow;
use std::cell::OnceCell;
use std::collections::HashMap;

use super::values::{self, LazyBody};

/// Keys of the context; anything else stays as written.
const ROOTS: &[&str] = &[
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
    "uuid",
    "now",
];

/// How filled-in values are written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    /// As they are.
    Text,
    /// Inside a JSON body: strings escaped (the template has the quotes),
    /// other values as JSON.
    Json,
    /// HTML-escaped.
    Html,
    /// An HTTP header value, which carries printable ASCII only: every other
    /// character is percent-encoded as its UTF-8 bytes, and `truncate` ends
    /// with `...` rather than `…`. The template's own text is not changed.
    Header,
}

#[derive(Debug, Clone, PartialEq)]
enum Filter {
    Default(String),
    Json,
    Lower,
    Upper,
    Truncate(usize),
}

#[derive(Debug, Clone, PartialEq)]
struct Placeholder {
    keys: Vec<String>,
    filters: Vec<Filter>,
}

enum Part<'s> {
    Text(&'s str),
    Placeholder(Placeholder, &'s str),
}

/// The request a response answers, as placeholders read it.
pub(crate) struct TemplateRequest<'a> {
    pub id: &'a str,
    pub method: &'a str,
    pub path: &'a str,
    /// Header names in lowercase.
    pub headers: &'a HashMap<String, String>,
    pub query: &'a HashMap<String, String>,
    pub body: &'a LazyBody<'a>,
    pub body_text: &'a str,
    pub content_type: Option<&'a str>,
    pub ip: &'a str,
    pub size: u64,
    /// RFC 3339, UTC, milliseconds.
    pub received_at: &'a str,
    pub endpoint_slug: &'a str,
    pub endpoint_name: Option<&'a str>,
    /// One per response.
    pub uuid: &'a str,
    /// RFC 3339, UTC, milliseconds.
    pub now: &'a str,
    pub wholes: Wholes,
}

/// The parts of a request that placeholders read as one JSON value
/// (`{{ headers }}`), each made at most once per response.
#[derive(Default)]
pub(crate) struct Wholes {
    query: OnceCell<Value>,
    headers: OnceCell<Value>,
    endpoint: OnceCell<Value>,
}

fn is_space(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r')
}

/// Parses what is between `{{` and `}}`; `None` when it is not a placeholder.
fn parse_placeholder(inner: &str) -> Option<Placeholder> {
    let bytes = inner.as_bytes();
    let mut i = 0;
    let skip_space = |i: &mut usize| {
        while *i < bytes.len() && is_space(bytes[*i]) {
            *i += 1;
        }
    };
    skip_space(&mut i);
    let path_start = i;
    // The path runs to whitespace or `|`, except inside brackets, and ends at
    // the first character no path can hold.
    let mut in_bracket = false;
    let mut in_string = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            if b == b'\\' {
                i += 1;
            } else if b == b'"' {
                in_string = false;
            }
        } else if in_bracket {
            if b == b'"' {
                in_string = true;
            } else if b == b']' {
                in_bracket = false;
            } else if !b.is_ascii_digit() {
                return None;
            }
        } else if b == b'[' {
            in_bracket = true;
        } else if is_space(b) || b == b'|' {
            break;
        } else if !(b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'$' | b'@' | b'.')) {
            return None;
        }
        i += 1;
    }
    let i_path_end = i.min(bytes.len());
    let path_text = inner.get(path_start..i_path_end)?;
    if path_text.is_empty() || path_text.starts_with('.') || path_text.starts_with('[') {
        return None;
    }
    let keys = values::parse_path(path_text, true)?;
    if keys.is_empty() {
        return None;
    }
    let mut i = i_path_end;

    let mut filters = Vec::new();
    skip_space(&mut i);
    while i < bytes.len() {
        if bytes[i] != b'|' {
            return None;
        }
        i += 1;
        skip_space(&mut i);
        let name_start = i;
        while i < bytes.len() && bytes[i].is_ascii_lowercase() {
            i += 1;
        }
        let name = &inner[name_start..i];
        if !matches!(name, "default" | "json" | "lower" | "upper" | "truncate") {
            return None;
        }
        skip_space(&mut i);
        enum Arg {
            Text(String),
            Digits(String),
        }
        let mut arg = None;
        if bytes.get(i) == Some(&b':') {
            i += 1;
            skip_space(&mut i);
            if bytes.get(i) == Some(&b'"') {
                i += 1;
                let mut text = String::new();
                let mut closed = false;
                let rest = &inner[i..];
                let mut chars = rest.char_indices();
                while let Some((offset, ch)) = chars.next() {
                    if ch == '\\' {
                        match chars.next() {
                            Some((_, next @ ('"' | '\\'))) => text.push(next),
                            _ => return None,
                        }
                        continue;
                    }
                    if ch == '"' {
                        closed = true;
                        i += offset + 1;
                        break;
                    }
                    text.push(ch);
                }
                if !closed {
                    return None;
                }
                arg = Some(Arg::Text(text));
            } else {
                let digits_start = i;
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                if i == digits_start {
                    return None;
                }
                arg = Some(Arg::Digits(inner[digits_start..i].to_string()));
            }
            skip_space(&mut i);
        }
        let filter = match (name, arg) {
            ("default", Some(Arg::Text(text))) => Filter::Default(text),
            ("default", Some(Arg::Digits(digits))) => {
                // JavaScript reads the digits as a number and writes it back.
                let n: f64 = digits.parse().ok()?;
                Filter::Default(values::format_number(&serde_json::Number::from_f64(n)?))
            }
            ("truncate", Some(Arg::Digits(digits))) => {
                let n: usize = digits.parse().ok()?;
                if !(1..=1_000_000).contains(&n) {
                    return None;
                }
                Filter::Truncate(n)
            }
            ("json", None) => Filter::Json,
            ("lower", None) => Filter::Lower,
            ("upper", None) => Filter::Upper,
            _ => return None,
        };
        filters.push(filter);
    }
    Some(Placeholder { keys, filters })
}

/// Splits a template into text and placeholders. A `{{` that does not open a
/// valid placeholder is text, and scanning goes on at the next character.
fn parse_template(source: &str) -> Vec<Part<'_>> {
    let mut parts = Vec::new();
    let mut text_start = 0;
    let mut i = 0;
    let mut close = Some(0);
    while i < source.len() {
        let Some(open_rel) = source[i..].find("{{") else {
            break;
        };
        let open = i + open_rel;
        if close.is_some_and(|close| close < open + 2) {
            close = source[open + 2..].find("}}").map(|rel| open + 2 + rel);
        }
        let placeholder = close.and_then(|close| parse_placeholder(&source[open + 2..close]));
        match (placeholder, close) {
            (Some(placeholder), Some(close)) => {
                if open > text_start {
                    parts.push(Part::Text(&source[text_start..open]));
                }
                parts.push(Part::Placeholder(placeholder, &source[open..close + 2]));
                i = close + 2;
                text_start = i;
            }
            _ => {
                i = open + 1;
            }
        }
    }
    if text_start < source.len() {
        parts.push(Part::Text(&source[text_start..]));
    }
    parts
}

fn string_map(map: &HashMap<String, String>) -> Value {
    let mut entries: Vec<_> = map.iter().collect();
    entries.sort();
    Value::Object(
        entries
            .into_iter()
            .map(|(k, v)| (k.clone(), Value::String(v.clone())))
            .collect::<Map<_, _>>(),
    )
}

/// A value a placeholder reads or a filter made; borrowed from the request
/// where it can be, so a large body is not copied for every placeholder.
enum Item<'a> {
    Text(Cow<'a, str>),
    Json(Cow<'a, Value>),
}

/// The value a placeholder's keys lead to, or `None` when it leads nowhere.
fn lookup<'a>(request: &'a TemplateRequest<'_>, keys: &[String]) -> Option<Item<'a>> {
    let (root, rest) = keys.split_first()?;
    let text = |text: &'a str| Item::Text(Cow::Borrowed(text));
    let json = |value: &'a Value| Item::Json(Cow::Borrowed(value));
    let wholes = &request.wholes;
    let (found, rest) = match (root.as_str(), rest) {
        ("id", rest) => (text(request.id), rest),
        ("kind", rest) => (text("http"), rest),
        ("method", rest) => (text(request.method), rest),
        ("path", rest) => (text(request.path), rest),
        ("query", []) => (
            json(wholes.query.get_or_init(|| string_map(request.query))),
            rest,
        ),
        ("query", [name, rest @ ..]) => (text(request.query.get(name.as_str())?), rest),
        ("headers", []) => (
            json(wholes.headers.get_or_init(|| string_map(request.headers))),
            rest,
        ),
        ("headers", [name, rest @ ..]) => (text(request.headers.get(&name.to_lowercase())?), rest),
        ("body", rest) => (text(request.body_text), rest),
        ("json", rest) => match values::walk(request.body.get()?, rest)? {
            Value::String(s) => (text(s), &[][..]),
            other => (json(other), &[][..]),
        },
        ("contentType", rest) => (request.content_type.map_or(json(&Value::Null), text), rest),
        ("ip", rest) => (text(request.ip), rest),
        ("size", rest) => (
            Item::Json(Cow::Owned(Value::Number(request.size.into()))),
            rest,
        ),
        ("receivedAt", rest) => (text(request.received_at), rest),
        ("endpoint", []) => {
            let endpoint = wholes.endpoint.get_or_init(|| {
                serde_json::json!({
                    "slug": request.endpoint_slug,
                    "name": request.endpoint_name,
                })
            });
            (json(endpoint), rest)
        }
        ("endpoint", [key, rest @ ..]) => match key.as_str() {
            "slug" => (text(request.endpoint_slug), rest),
            "name" => (request.endpoint_name.map_or(json(&Value::Null), text), rest),
            _ => return None,
        },
        ("uuid", rest) => (text(request.uuid), rest),
        ("now", rest) => (text(request.now), rest),
        _ => return None,
    };
    // What is left of the path leads nowhere: these hold no further keys.
    rest.is_empty().then_some(found)
}

/// A value after filters; `raw` when the last filter was json.
struct Filled<'a> {
    value: Option<Item<'a>>,
    raw: bool,
    /// How much of the value is used, in UTF-16 units: a longer one is cut there.
    max: usize,
}

/// How many times over a template's filters may read its largest output, and
/// the size counted for a small one. Ordinary templates stay far below it;
/// past it the output ends as if it were full.
const FILTER_PASSES: usize = 8;
const MIN_FILTER_BYTES: usize = 64 * 1024;

/// What each placeholder counts for, besides what its filters read.
const PLACEHOLDER_COST: i64 = 32;

/// What a filter reads beyond what the next step needs of its result:
/// truncate must see that the text goes on, and lower reads what follows a
/// final sigma.
const FILTER_LOOKAHEAD: usize = 64;

/// At least the first `max` UTF-16 units of a text (what JavaScript counts),
/// cut at a character, or all of it.
fn head(text: &str, max: usize) -> &str {
    let mut end = 0;
    let mut units = 0;
    // A unit takes at least one byte, so the units still missing end at least
    // that many bytes further on.
    while units < max {
        let next = end + (max - units);
        if next >= text.len() {
            return text;
        }
        let next = text.ceil_char_boundary(next);
        units += utf16_len(&text[end..next]);
        end = next;
    }
    &text[..end]
}

/// How many UTF-16 units a text has.
fn utf16_len(text: &str) -> usize {
    // One for every character, and one more for those of four bytes; counted
    // in runs short enough for a byte, which the compiler vectorizes.
    let units = |b: &u8| u8::from((*b as i8) >= -0x40) + u8::from(*b >= 0xf0);
    text.as_bytes()
        .chunks(127)
        .map(|run| usize::from(run.iter().map(units).sum::<u8>()))
        .sum()
}

/// `head` of a text that may be owned.
fn head_of(text: Cow<'_, str>, max: usize) -> Cow<'_, str> {
    match text {
        Cow::Borrowed(text) => Cow::Borrowed(head(text, max)),
        Cow::Owned(mut text) => {
            text.truncate(head(&text, max).len());
            Cow::Owned(text)
        }
    }
}

/// The JSON of a value, or at least its first `max` UTF-16 units.
fn json_of(value: &Value, max: usize) -> Cow<'static, str> {
    // A unit is at most three bytes.
    Cow::Owned(values::to_json_within(value, max.saturating_mul(3)))
}

/// A value as text (`values::value_to_text`), or its first `max` UTF-16
/// units.
fn text_of(value: Option<Item<'_>>, max: usize) -> Cow<'_, str> {
    let text = match value {
        None => Cow::Borrowed(""),
        Some(Item::Text(text)) => text,
        Some(Item::Json(value)) => match &*value {
            Value::Array(_) | Value::Object(_) => json_of(&value, max),
            other => Cow::Owned(values::value_to_text(other)),
        },
    };
    head_of(text, max)
}

/// At most `max` characters. The cut ends with `…`, or in a header value
/// with `...` (when `max` leaves room for it).
fn truncate(text: Cow<'_, str>, max: usize, mode: Mode) -> Cow<'_, str> {
    if text.chars().nth(max).is_none() {
        return text;
    }
    let dots = match mode {
        Mode::Header if max <= 3 => "",
        Mode::Header => "...",
        _ => "…",
    };
    let mut out: String = text.chars().take(max - dots.chars().count()).collect();
    out.push_str(dots);
    Cow::Owned(out)
}

/// Percent-encodes, as UTF-8, every character a header value cannot carry.
fn header_safe(text: &str) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if (' '..='~').contains(&ch) {
            out.push(ch);
            continue;
        }
        let mut buf = [0u8; 4];
        for byte in ch.encode_utf8(&mut buf).bytes() {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

/// Fills in one placeholder for an output with room for `room` bytes.
///
/// A value is never built further than the output can take: no filter, and
/// no way of writing a value, makes a text shorter in UTF-16 units except
/// truncate, whose length is known, so what each step needs to read follows
/// from the room left. `work` is what the template may still take: every
/// UTF-16 unit a filter reads and `PLACEHOLDER_COST` for each placeholder;
/// `None` when this one took too much. The SDK counts the same.
fn fill<'a>(
    placeholder: &'a Placeholder,
    request: &'a TemplateRequest<'_>,
    mode: Mode,
    room: usize,
    work: &mut i64,
) -> Option<Filled<'a>> {
    *work -= PLACEHOLDER_COST;
    if *work < 0 {
        return None;
    }
    // One more than fits, so that the output sees the value goes on.
    let max = room.saturating_add(1);
    let mut need = max;
    let mut needs: Vec<usize> = placeholder
        .filters
        .iter()
        .rev()
        .map(|filter| {
            if let Filter::Truncate(chars) = filter {
                // A character is at most two units.
                need = need.min(2 * chars);
            }
            need = need.saturating_add(FILTER_LOOKAHEAD);
            need
        })
        .collect();
    needs.reverse();
    let mut value = lookup(request, &placeholder.keys);
    let mut raw = false;
    for (filter, need) in placeholder.filters.iter().zip(needs) {
        raw = false;
        if let Filter::Default(text) = filter {
            let empty = match &value {
                None => true,
                Some(Item::Text(text)) => text.is_empty(),
                Some(Item::Json(value)) => value.is_null(),
            };
            if empty {
                value = Some(Item::Text(Cow::Borrowed(text)));
            }
            continue;
        }
        let is_text = matches!(value, Some(Item::Text(_)));
        let text = match value {
            Some(Item::Json(value)) if *filter == Filter::Json => {
                head_of(json_of(&value, need), need)
            }
            None if *filter == Filter::Json => Cow::Borrowed("null"),
            value => text_of(value, need),
        };
        *work -= utf16_len(&text) as i64;
        if *work < 0 {
            return None;
        }
        value = Some(Item::Text(match filter {
            Filter::Json => {
                raw = true;
                if is_text {
                    Cow::Owned(values::json_string(&text))
                } else {
                    text
                }
            }
            Filter::Lower => Cow::Owned(text.to_lowercase()),
            Filter::Upper => Cow::Owned(text.to_uppercase()),
            Filter::Truncate(chars) => truncate(text, *chars, mode),
            Filter::Default(_) => text,
        }));
    }
    Some(Filled { value, raw, max })
}

fn html_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn write(filled: Filled<'_>, mode: Mode) -> Cow<'_, str> {
    let Filled { value, raw, max } = filled;
    if mode == Mode::Json && !raw {
        return match value {
            None => Cow::Borrowed(""),
            Some(Item::Text(text)) => {
                let quoted = values::json_string(head(&text, max));
                Cow::Owned(quoted[1..quoted.len() - 1].to_string())
            }
            Some(Item::Json(value)) => json_of(&value, max),
        };
    }
    let text = text_of(value, max);
    match mode {
        Mode::Text | Mode::Json => text,
        Mode::Html => Cow::Owned(html_escape(&text)),
        Mode::Header => Cow::Owned(header_safe(&text)),
    }
}

/// Appends pieces until the output would pass `max_bytes`, cutting at a
/// character.
struct Output {
    text: String,
    max_bytes: usize,
    full: bool,
}

impl Output {
    fn push(&mut self, piece: &str) {
        if self.full || piece.is_empty() {
            return;
        }
        if self.text.len() + piece.len() <= self.max_bytes {
            self.text.push_str(piece);
            return;
        }
        for ch in piece.chars() {
            if self.text.len() + ch.len_utf8() > self.max_bytes {
                break;
            }
            self.text.push(ch);
        }
        self.full = true;
    }
}

/// Whether a string holds anything that could be a placeholder.
pub(crate) fn may_have_placeholders(source: &str) -> bool {
    source.contains("{{")
}

/// The work a template may do for an output of `max_bytes`, in UTF-16 units.
pub(crate) fn work_for(max_bytes: usize) -> i64 {
    let work = FILTER_PASSES.saturating_mul(max_bytes.max(MIN_FILTER_BYTES));
    i64::try_from(work).unwrap_or(i64::MAX)
}

/// Fills in a template, stopping once the output reaches `max_bytes` or its
/// placeholders have used up `work`, which the templates of one response share.
pub(crate) fn render(
    source: &str,
    request: &TemplateRequest<'_>,
    mode: Mode,
    max_bytes: usize,
    work: &mut i64,
) -> String {
    if !may_have_placeholders(source) {
        return source.to_string();
    }
    let mut out = Output {
        text: String::new(),
        max_bytes,
        full: false,
    };
    for part in parse_template(source) {
        match part {
            Part::Text(text) => out.push(text),
            Part::Placeholder(placeholder, written) => {
                if ROOTS.contains(&placeholder.keys[0].as_str()) {
                    let room = out.max_bytes - out.text.len();
                    match fill(&placeholder, request, mode, room, work) {
                        Some(filled) => out.push(&write(filled, mode)),
                        None => out.full = true,
                    }
                } else {
                    out.push(written);
                }
            }
        }
        if out.full {
            break;
        }
    }
    out.text
}

/// The mode for a mock response body: json when the Content-Type says JSON
/// (or, without one, when the body starts with `{` or `[`), html for HTML
/// and XML, text otherwise.
pub(crate) fn response_mode(body: &str, headers: &HashMap<String, String>) -> Mode {
    let content_type = headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case("content-type"))
        .map(|(_, value)| value.to_lowercase())
        .last();
    if let Some(content_type) = content_type {
        if content_type.contains("json") {
            return Mode::Json;
        }
        if content_type.contains("html") || content_type.contains("xml") {
            return Mode::Html;
        }
        return Mode::Text;
    }
    match body.trim_start().chars().next() {
        Some('{' | '[') => Mode::Json,
        _ => Mode::Text,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct VectorRequest {
        method: String,
        path: String,
        headers: HashMap<String, String>,
        query: HashMap<String, String>,
        body: String,
        #[serde(rename = "contentType")]
        content_type: Option<String>,
        size: u64,
    }

    #[derive(Deserialize)]
    struct Vector {
        name: String,
        request: String,
        template: String,
        mode: String,
        #[serde(rename = "maxBytes")]
        max_bytes: Option<usize>,
        expected: String,
        work: i64,
    }

    #[derive(Deserialize)]
    struct ModeVector {
        name: String,
        body: String,
        headers: HashMap<String, String>,
        expected: String,
    }

    #[derive(Deserialize)]
    struct Vectors {
        requests: HashMap<String, VectorRequest>,
        vectors: Vec<Vector>,
        modes: Vec<ModeVector>,
    }

    fn vectors() -> Vectors {
        serde_json::from_str(include_str!(
            "../../../../packages/sdk/conformance/placeholders.json"
        ))
        .unwrap()
    }

    fn mode_of(name: &str) -> Mode {
        match name {
            "json" => Mode::Json,
            "html" => Mode::Html,
            "header" => Mode::Header,
            _ => Mode::Text,
        }
    }

    #[test]
    fn shared_vectors() {
        let file = vectors();
        assert!(file.vectors.len() > 40);
        for vector in &file.vectors {
            let request = &file.requests[&vector.request];
            let id = format!("req_{}", vector.request);
            let body = LazyBody::new(&request.body, request.content_type.as_deref());
            let template_request = TemplateRequest {
                id: &id,
                method: &request.method,
                path: &request.path,
                headers: &request.headers,
                query: &request.query,
                body: &body,
                body_text: &request.body,
                content_type: request.content_type.as_deref(),
                ip: "203.0.113.7",
                size: request.size,
                received_at: "2026-01-01T00:00:00.123Z",
                endpoint_slug: "acme-orders",
                endpoint_name: (vector.request != "empty").then_some("Acme orders"),
                uuid: "00000000-0000-4000-8000-000000000000",
                now: "2026-01-01T00:00:00.000Z",
                wholes: Wholes::default(),
            };
            let max_bytes = vector.max_bytes.unwrap_or(usize::MAX);
            let most = work_for(vector.max_bytes.unwrap_or(0));
            let mut work = most;
            let out = render(
                &vector.template,
                &template_request,
                mode_of(&vector.mode),
                max_bytes,
                &mut work,
            );
            assert_eq!(out, vector.expected, "{}", vector.name);
            assert_eq!(most - work, vector.work, "{}", vector.name);
        }
    }

    /// `render` with a request that holds only `body`.
    fn fill_in(template: &str, body: &str, mode: Mode, max_bytes: usize) -> String {
        fill_in_with(&HashMap::new(), template, body, mode, max_bytes)
    }

    /// `fill_in` with query parameters.
    fn fill_in_with(
        query: &HashMap<String, String>,
        template: &str,
        body: &str,
        mode: Mode,
        max_bytes: usize,
    ) -> String {
        let empty = HashMap::new();
        let request = TemplateRequest {
            id: "r",
            method: "POST",
            path: "/",
            headers: &empty,
            query,
            body: &LazyBody::new(body, None),
            body_text: body,
            content_type: None,
            ip: "",
            size: body.len() as u64,
            received_at: "",
            endpoint_slug: "s",
            endpoint_name: None,
            uuid: "",
            now: "",
            wholes: Wholes::default(),
        };
        render(
            template,
            &request,
            mode,
            max_bytes,
            &mut work_for(max_bytes),
        )
    }

    #[test]
    fn a_cap_gives_the_start_of_the_whole_output() {
        let text = "ΟΔΟΣ \"ß\" ŉ İ 😀\n\u{1}".repeat(3);
        let data = r#"{"a":[1,"é",null,{"k\"":0.5}],"e":{},"l":[]}"#;
        let filters = ["json", "lower", "upper", "truncate: 1", "truncate: 7"];
        let mut chains = vec![String::new()];
        for a in filters {
            chains.push(format!(" | {a}"));
            chains.extend(filters.map(|b| format!(" | {a} | {b} | json")));
        }
        for mode in [Mode::Text, Mode::Json, Mode::Html, Mode::Header] {
            for (key, body) in [("body", text.as_str()), ("json", data)] {
                for chain in &chains {
                    let template = format!("{{{{ {key}{chain} }}}}");
                    let whole = fill_in(&template, body, mode, usize::MAX);
                    for max in [1, 2, 7, 20, 41] {
                        let out = fill_in(&template, body, mode, max);
                        assert!(whole.starts_with(&out), "{template} {mode:?} {max}");
                        assert!(out.len() + 4 > whole.len().min(max), "{template} {max}");
                    }
                }
            }
        }
    }

    #[test]
    fn large_values_and_templates_are_quick() {
        const MB: usize = 1024 * 1024;
        let started = std::time::Instant::now();
        let body = "aB\"é ".repeat(170_000);
        let template = "{{ body | lower | truncate: 2 }}".repeat(500);
        assert_eq!(fill_in(&template, &body, Mode::Text, MB), "a…".repeat(500));
        let json = format!("[{}1]", "{\"a\":1},".repeat(100_000));
        let template = "{{ json | json | truncate: 3 }}".repeat(500);
        assert_eq!(fill_in(&template, &json, Mode::Text, MB), "[{…".repeat(500));

        let query = (0..1000)
            .map(|i| (format!("p{i:03}"), String::new()))
            .collect();
        let template = "{{query|truncate:4}}".repeat(500);
        let out = fill_in_with(&query, &template, "", Mode::Text, MB);
        assert_eq!(out, "{\"p…".repeat(500));

        // Braces that are text.
        for piece in ["{", "{{a", "{{a[\"", "{{ ", "{{a|", "{{a[0"] {
            let text = format!("{}}}}}", piece.repeat(5_000));
            assert_eq!(fill_in(&text, "", Mode::Text, usize::MAX), text);
        }
        // Generous: a debug build on a busy machine takes about a second.
        assert!(started.elapsed().as_secs() < 20);
    }

    #[test]
    fn work_is_counted_across_templates() {
        let empty = HashMap::new();
        let request = TemplateRequest {
            id: "ab",
            method: "POST",
            path: "/",
            headers: &empty,
            query: &empty,
            body: &LazyBody::new("", None),
            body_text: "",
            content_type: None,
            ip: "",
            size: 0,
            received_at: "",
            endpoint_slug: "s",
            endpoint_name: None,
            uuid: "",
            now: "",
            wholes: Wholes::default(),
        };
        let mut work = 2 * PLACEHOLDER_COST + 3;
        let mut run = |template: &str| render(template, &request, Mode::Text, 100, &mut work);
        assert_eq!(run("{{ id | upper }}"), "AB");
        assert_eq!(run("x{{ id | upper }}y"), "x");
        assert_eq!(run("x{{ json | lower }}y"), "x");
        // Every placeholder counts.
        let run = |count: usize| {
            let template = format!("{}end", "{{json}}".repeat(count));
            render(&template, &request, Mode::Text, 100, &mut work_for(100))
        };
        let most = (work_for(100) / PLACEHOLDER_COST) as usize;
        assert_eq!(run(most), "end");
        assert_eq!(run(most + 1), "");
    }

    #[test]
    fn shared_mode_vectors() {
        for vector in vectors().modes {
            assert_eq!(
                response_mode(&vector.body, &vector.headers),
                mode_of(&vector.expected),
                "{}",
                vector.name
            );
        }
    }
}
