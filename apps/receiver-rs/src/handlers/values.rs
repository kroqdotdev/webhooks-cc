//! What response rules and placeholders share: dot paths into the body, the
//! body read as JSON or form fields, values written as text the way
//! JavaScript writes them, and globs as regular expressions.
//!
//! The SDK's `rules.ts` is the reference (the forwarding worker and the
//! dashboard use it); the vectors in `packages/sdk/conformance/rules.json`
//! and `placeholders.json` pin both.

#[cfg(test)]
use super::patterns::Found;
use super::patterns::Searches;
use serde_json::{Map, Number, Value};
use std::borrow::Cow;
use std::cell::OnceCell;
use std::collections::HashMap;
use std::ops::Range;

/// Longest glob or regular expression a rule may use.
pub(crate) const MAX_PATTERN_CHARS: usize = 500;

/// Splits a dot path into keys: `data.items.0.id`, with `["odd.key"]` for a
/// key holding a dot and `[0]` for an index. Empty segments are skipped.
/// `None` when a bracket is malformed or, with `strict` (placeholders), a
/// character outside letters, digits, `_`, `-`, `$` and `@` appears outside
/// brackets.
pub(crate) fn parse_path(path: &str, strict: bool) -> Option<Vec<String>> {
    let chars: Vec<char> = path.chars().collect();
    let mut keys = Vec::new();
    let mut current = String::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '.' {
            if !current.is_empty() {
                keys.push(std::mem::take(&mut current));
            }
            i += 1;
            continue;
        }
        if ch == '[' {
            if !current.is_empty() {
                keys.push(std::mem::take(&mut current));
            }
            let (key, next) = read_bracket(&chars, i)?;
            keys.push(key);
            i = next;
            continue;
        }
        if strict && !(ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '$' | '@')) {
            return None;
        }
        current.push(ch);
        i += 1;
    }
    if !current.is_empty() {
        keys.push(current);
    }
    Some(keys)
}

/// `["key"]` (with `\"` and `\\` escapes) or `[123]` starting at `start`.
fn read_bracket(chars: &[char], start: usize) -> Option<(String, usize)> {
    let mut i = start + 1;
    if chars.get(i) == Some(&'"') {
        i += 1;
        let mut key = String::new();
        while i < chars.len() {
            let ch = chars[i];
            if ch == '\\' {
                let next = *chars.get(i + 1)?;
                if next != '"' && next != '\\' {
                    return None;
                }
                key.push(next);
                i += 2;
                continue;
            }
            if ch == '"' {
                if chars.get(i + 1) != Some(&']') {
                    return None;
                }
                return Some((key, i + 2));
            }
            key.push(ch);
            i += 1;
        }
        return None;
    }
    let mut digits = String::new();
    while i < chars.len() && chars[i].is_ascii_digit() {
        digits.push(chars[i]);
        i += 1;
    }
    if digits.is_empty() || chars.get(i) != Some(&']') {
        return None;
    }
    Some((digits, i + 1))
}

/// The value at `keys`, or `None`. A key indexes an array only when it is
/// all digits.
pub(crate) fn walk<'a>(root: &'a Value, keys: &[String]) -> Option<&'a Value> {
    let mut current = root;
    for key in keys {
        current = match current {
            Value::Object(map) => map.get(key.as_str())?,
            Value::Array(items) => {
                if key.is_empty() || !key.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                items.get(key.parse::<usize>().ok()?)?
            }
            _ => return None,
        };
    }
    Some(current)
}

/// The body as structured data: parsed JSON when it is JSON, form fields
/// when the content type is `application/x-www-form-urlencoded` (a repeated
/// name keeps its last value), otherwise `None`. Keys are in the order
/// JavaScript gives them.
pub(crate) fn structured_body(body: &str, content_type: Option<&str>) -> Option<Value> {
    let mut value = parse_body(body, content_type)?;
    order_keys(&mut value);
    Some(value)
}

fn parse_body(body: &str, content_type: Option<&str>) -> Option<Value> {
    if body.is_empty() {
        return None;
    }
    if let Ok(value) = serde_json::from_str(body) {
        return Some(value);
    }
    if let Some(value) = without_lone_surrogates(body).and_then(|b| serde_json::from_str(&b).ok()) {
        return Some(value);
    }
    let is_form = content_type.is_some_and(|ct| {
        ct.to_ascii_lowercase()
            .contains("application/x-www-form-urlencoded")
    });
    if !is_form {
        return None;
    }
    let mut fields = Map::new();
    for (name, value) in url::form_urlencoded::parse(body.as_bytes()) {
        fields.insert(name.into_owned(), Value::String(value.into_owned()));
    }
    Some(Value::Object(fields))
}

/// The text with `\ufffd` for every surrogate escape without its other half,
/// or `None` when it has none. JavaScript writes such an escape for text cut
/// inside an emoji, and `JSON.parse` takes it; serde_json does not.
fn without_lone_surrogates(json: &str) -> Option<String> {
    let unit = |at: usize| {
        let hex = json.get(at..at + 6)?.strip_prefix("\\u")?;
        u16::from_str_radix(hex, 16).ok()
    };
    let mut fixed: Option<String> = None;
    let mut at = 0;
    while let Some(next) = json.get(at..).and_then(|rest| rest.find('\\')) {
        at += next;
        at += match unit(at) {
            Some(0xD800..=0xDBFF) if matches!(unit(at + 6), Some(0xDC00..=0xDFFF)) => 12,
            Some(0xD800..=0xDFFF) => {
                let text = fixed.get_or_insert_with(|| json.to_owned());
                text.replace_range(at..at + 6, "\\ufffd");
                6
            }
            _ => 2,
        };
    }
    fixed
}

/// Puts the keys of every object in JavaScript's order: array indices first,
/// ascending, then the rest as they came.
fn order_keys(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(order_keys),
        Value::Object(map) => {
            if map.keys().any(|key| array_index(key).is_some()) {
                let mut entries: Vec<_> = std::mem::take(map).into_iter().collect();
                entries.sort_by_cached_key(|(key, _)| array_index(key).unwrap_or(u32::MAX));
                map.extend(entries);
            }
            map.values_mut().for_each(order_keys);
        }
        _ => {}
    }
}

/// The key as an array index: a whole number below 2^32 - 1, written without
/// leading zeros.
fn array_index(key: &str) -> Option<u32> {
    let canonical = key == "0" || key.starts_with(|c| matches!(c, '1'..='9'));
    key.parse().ok().filter(|&i| canonical && i != u32::MAX)
}

/// The body parsed at most once per request, shared by the rules and the
/// placeholders.
pub(crate) struct LazyBody<'a> {
    body: &'a str,
    content_type: Option<&'a str>,
    parsed: OnceCell<Option<Value>>,
    json: OnceCell<BodyJson>,
    /// The searches for the patterns of the rules.
    pub(crate) searches: Searches,
}

/// The parsed body as JSON, and where in it each long array and object is
/// (by its address in the parsed body).
struct BodyJson {
    text: String,
    places: HashMap<usize, Range<usize>>,
}

/// Arrays and objects at least this long in JSON are written once per body.
const LONG_JSON_BYTES: usize = 4096;

impl<'a> LazyBody<'a> {
    #[cfg(test)]
    pub(crate) fn new(body: &'a str, content_type: Option<&'a str>) -> Self {
        Self::with(body, content_type, Searches::all(Found::new()))
    }

    pub(crate) fn with(body: &'a str, content_type: Option<&'a str>, searches: Searches) -> Self {
        Self {
            body,
            content_type,
            parsed: OnceCell::new(),
            json: OnceCell::new(),
            searches,
        }
    }

    pub(crate) fn get(&self) -> Option<&Value> {
        self.parsed
            .get_or_init(|| structured_body(self.body, self.content_type))
            .as_ref()
    }

    /// What `eq` and friends compare for a value of the parsed body: like
    /// `value_to_text`, but null reads "null". Long JSON is written once,
    /// however many conditions read it.
    pub(crate) fn comparable<'v>(&'v self, value: &'v Value) -> Cow<'v, str> {
        match value {
            Value::Null => Cow::Borrowed("null"),
            Value::String(s) => Cow::Borrowed(s),
            Value::Array(_) | Value::Object(_) => {
                let short = to_json_within(value, LONG_JSON_BYTES);
                if short.len() < LONG_JSON_BYTES {
                    return Cow::Owned(short);
                }
                let json = self.json.get_or_init(|| {
                    let mut text = String::new();
                    let mut places = HashMap::new();
                    if let Some(root) = self.get() {
                        write_json(root, usize::MAX, &mut text, &mut |value, place| {
                            if place.len() >= LONG_JSON_BYTES {
                                places.insert(std::ptr::from_ref(value) as usize, place);
                            }
                        });
                    }
                    BodyJson { text, places }
                });
                let place = json.places.get(&(std::ptr::from_ref(value) as usize));
                place.map_or_else(
                    || Cow::Owned(to_json(value)),
                    |place| Cow::Borrowed(&json.text[place.clone()]),
                )
            }
            other => Cow::Owned(value_to_text(other)),
        }
    }
}

/// Integers JavaScript holds exactly (2^53 - 1).
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// A number as JavaScript's `String(n)` writes it: integers without `.0`,
/// exponents from 1e21 up and below 1e-6, with a sign on positive exponents.
/// Integers beyond 2^53 are read as the double JavaScript's `JSON.parse`
/// makes of them, so `12345678901234567890` is written `12345678901234567000`.
pub(crate) fn format_number(n: &Number) -> String {
    if let Some(i) = n.as_i64().filter(|i| i.unsigned_abs() <= MAX_SAFE_INTEGER) {
        return i.to_string();
    }
    if let Some(u) = n.as_u64().filter(|u| *u <= MAX_SAFE_INTEGER) {
        return u.to_string();
    }
    let Some(f) = n.as_f64() else {
        return n.to_string();
    };
    format_f64(f)
}

fn format_f64(f: f64) -> String {
    if f == 0.0 {
        return "0".to_string();
    }
    if !f.is_finite() {
        return "null".to_string();
    }
    let abs = f.abs();
    if (1e-6..1e21).contains(&abs) {
        // Shortest round-trip digits, padded with zeros: JavaScript's digits.
        return format!("{f}");
    }
    // Shortest digits in exponent form, as JavaScript writes them (1e+22, 1.5e-7).
    let text = format!("{f:e}");
    match text.split_once('e') {
        Some((mantissa, exponent)) if !exponent.starts_with('-') => {
            format!("{mantissa}e+{exponent}")
        }
        _ => text,
    }
}

/// Compact JSON with keys in their own order and numbers written as
/// JavaScript writes them (what `JSON.stringify` gives).
pub(crate) fn to_json(value: &Value) -> String {
    to_json_within(value, usize::MAX)
}

/// `to_json`, but no more than the first `max` bytes have to be right: a
/// longer value is not written in full.
pub(crate) fn to_json_within(value: &Value, max: usize) -> String {
    let mut out = String::new();
    write_json(value, max, &mut out, &mut |_, _| {});
    out
}

/// Tells `written` where in `out` each array and object is.
fn write_json(
    value: &Value,
    max: usize,
    out: &mut String,
    written: &mut impl FnMut(&Value, Range<usize>),
) {
    let start = out.len();
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&format_number(n)),
        Value::String(s) => push_json_string(within(s, max), out),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if out.len() >= max {
                    break;
                }
                if index > 0 {
                    out.push(',');
                }
                write_json(item, max, out, written);
            }
            out.push(']');
            written(value, start..out.len());
        }
        Value::Object(map) => {
            out.push('{');
            for (index, (key, item)) in map.iter().enumerate() {
                if out.len() >= max {
                    break;
                }
                if index > 0 {
                    out.push(',');
                }
                push_json_string(within(key, max), out);
                out.push(':');
                write_json(item, max, out, written);
            }
            out.push('}');
            written(value, start..out.len());
        }
    }
}

/// At least the first `max` bytes of a text, cut at a character.
fn within(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    &text[..char_end(text, max)]
}

/// `at`, or the end of the character it is inside.
pub(crate) fn char_end(text: &str, at: usize) -> usize {
    (at..text.len())
        .find(|&i| text.is_char_boundary(i))
        .unwrap_or(text.len())
}

/// A string as a JSON string literal, quotes included.
pub(crate) fn json_string(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string())
}

/// `json_string` at the end of `out`; most strings need no escaping.
fn push_json_string(s: &str, out: &mut String) {
    if s.bytes().any(|b| b < 0x20 || b == b'"' || b == b'\\') {
        out.push_str(&json_string(s));
    } else {
        out.push('"');
        out.push_str(s);
        out.push('"');
    }
}

/// A value as text: strings as they are, numbers as JavaScript writes them,
/// objects and arrays as compact JSON; null is empty.
pub(crate) fn value_to_text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Number(n) => format_number(n),
        Value::Bool(b) => b.to_string(),
        other => to_json(other),
    }
}

/// The regular expression of a condition that has one: its own, or what its glob
/// becomes. `None` when it is too long.
pub(crate) fn pattern<'v>(op: &str, value: &'v str) -> Option<Cow<'v, str>> {
    let fits = value.chars().count() <= MAX_PATTERN_CHARS;
    fits.then(|| match op {
        "matches" => glob_to_regex(value).into(),
        _ => value.into(),
    })
}

/// A glob as a regular expression: `*` is anything but `/`, `**` is anything
/// (and takes a following `/` with it), `?` is one character other than `/`.
pub(crate) fn glob_to_regex(pattern: &str) -> String {
    let chars: Vec<char> = pattern.chars().collect();
    let mut regex = String::from("(?s)^");
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '*' && chars.get(i + 1) == Some(&'*') {
            regex.push_str(".*");
            i += 2;
            if chars.get(i) == Some(&'/') {
                i += 1;
            }
        } else if ch == '*' {
            regex.push_str("[^/]*");
            i += 1;
        } else if ch == '?' {
            regex.push_str("[^/]");
            i += 1;
        } else {
            regex.push_str(&regex_syntax::escape(&ch.to_string()));
            i += 1;
        }
    }
    regex.push('$');
    regex
}

#[cfg(test)]
pub(crate) fn glob_match(pattern: &str, input: &str) -> bool {
    let pattern = self::pattern("matches", pattern);
    pattern.is_some_and(|pattern| Searches::all(Found::new()).search(&pattern, input))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn num(text: &str) -> String {
        let value: Value = serde_json::from_str(text).unwrap();
        value_to_text(&value)
    }

    #[test]
    fn comparable_reads_long_json_at_its_place() {
        let rows: Vec<Value> = (0..1000)
            .map(|i| serde_json::json!({"id": i, "n": "é \"x\"", "e": [], "o": {}}))
            .collect();
        let text = serde_json::json!({
            "first": rows, "deep": {"a": {"b": rows, "s": "text"}}, "short": [1, null],
        })
        .to_string();
        let body = LazyBody::new(&text, None);
        let root = body.get().unwrap();
        let paths = [
            "", "first", "first.7", "deep", "deep.a", "deep.a.b", "short",
        ];
        for path in paths.iter().chain(&paths) {
            let value = walk(root, &parse_path(path, false).unwrap()).unwrap();
            assert_eq!(body.comparable(value), to_json(value), "{path}");
        }
        let long = &root["deep"]["a"]["b"];
        assert!(matches!(body.comparable(long), Cow::Borrowed(_)));
        assert_eq!(body.comparable(&root["deep"]["a"]["s"]), "text");
        assert_eq!(body.comparable(&root["short"][1]), "null");
    }

    #[test]
    fn numbers_read_like_javascript() {
        assert_eq!(num("1.5e-7"), "1.5e-7");
        assert_eq!(num("0.000001"), "0.000001");
        assert_eq!(num("1e20"), "100000000000000000000");
        assert_eq!(num("-0.0"), "0");
    }

    #[test]
    fn paths() {
        assert_eq!(
            parse_path(r#"a.b[0]["c.d"]"#, false).unwrap(),
            vec!["a", "b", "0", "c.d"]
        );
        assert_eq!(parse_path("a..b", false).unwrap(), vec!["a", "b"]);
        assert!(parse_path("a b", true).is_none());
        assert_eq!(parse_path("a b", false).unwrap(), vec!["a b"]);
        assert!(parse_path("a[x]", false).is_none());
        assert!(parse_path(r#"a["x"#, false).is_none());
    }

    #[test]
    fn form_bodies() {
        let body = structured_body(
            "a=1&b=x+y&b=z%21",
            Some("application/x-www-form-urlencoded; charset=utf-8"),
        )
        .unwrap();
        assert_eq!(body, serde_json::json!({"a": "1", "b": "z!"}));
        assert!(structured_body("a=1", Some("text/plain")).is_none());
        assert!(structured_body("", None).is_none());
    }

    #[test]
    fn globs() {
        assert!(glob_match("/a/*/c", "/a/b/c"));
        assert!(!glob_match("/a/*", "/a/b/c"));
        assert!(glob_match("/a/**", "/a/b/c"));
        assert!(glob_match("/a/**/c", "/a/c"));
        assert!(glob_match("/a?c", "/abc"));
        assert!(!glob_match("/a?c", "/a/c"));
        assert!(glob_match("/a.(b)+", "/a.(b)+"));
        assert!(!glob_match("/a.b", "/axb"));
        // A glob at the length limit matches though its regex is longer.
        let long = format!("{}{}", "-*".repeat(65), "-".repeat(370));
        assert_eq!(long.len(), MAX_PATTERN_CHARS);
        assert!(glob_to_regex(&long).chars().count() > MAX_PATTERN_CHARS);
        assert!(glob_match(&long, &"-".repeat(435)));
        assert!(!glob_match(&format!("{long}-"), &"-".repeat(436)));
    }

    #[test]
    fn bad_patterns_never_match() {
        let searches = Searches::all(Found::new());
        assert!(!searches.search("(", "("));
        assert!(searches.search("(?i)ABC", "xabcx"));
        assert!(pattern("regex", &"a".repeat(MAX_PATTERN_CHARS)).is_some());
        assert!(pattern("regex", &"a".repeat(MAX_PATTERN_CHARS + 1)).is_none());
    }
}
