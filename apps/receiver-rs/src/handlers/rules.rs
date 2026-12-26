//! Conditional response rule evaluation engine.
//!
//! Evaluates an ordered list of rules against an incoming request. First
//! matching rule wins. Returns `None` if no rules match (caller falls back to
//! the default mock_response or 200 OK).
//!
//! The condition language is shared with forwarding filters, which the web
//! app evaluates with the SDK (`packages/sdk/src/rules.ts`). Both run the
//! vectors in `packages/sdk/conformance/rules.json`; change them together.
//! Response rules read the HTTP request only: fields that need the email or
//! the signature check (kind, email, email_field, spam_score, email_auth,
//! signature) never hold here.

use serde::Deserialize;
use serde_json::Value;
use std::borrow::Cow;
use std::collections::HashMap;

use super::patterns::{MAX_PATTERNS, Wanted};
use super::values::{self, LazyBody};
use super::webhook::MockResponse;

/// A single condition within a response rule.
#[derive(Debug, Default, Deserialize, Clone, PartialEq, Eq, Hash)]
pub struct RuleCondition {
    /// Field to match against: method, path, header, query, body,
    /// body_contains, body_path, content_type, size
    pub field: String,
    /// Operator: eq, neq, contains, not_contains, starts_with, ends_with,
    /// matches, regex, exists, not_exists, gt, gte, lt, lte
    pub op: String,
    /// Value to compare against (not required for exists and not_exists)
    #[serde(default)]
    pub value: Option<String>,
    /// Header name or query param name
    #[serde(default)]
    pub name: Option<String>,
    /// JSON dot-notation path for body_path conditions
    #[serde(default)]
    pub path: Option<String>,
}

/// A conditional response rule with conditions and a response to return on match.
#[derive(Debug, Deserialize, Clone)]
pub struct ResponseRule {
    /// Unique identifier for UI reference
    #[serde(default)]
    #[allow(dead_code)]
    pub id: Option<String>,
    /// Human-readable name
    #[serde(default)]
    #[allow(dead_code)]
    pub name: Option<String>,
    /// Whether this rule is active (default: true)
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// How to combine conditions: "and" (default) or "or"
    #[serde(default = "default_and")]
    pub logic: String,
    /// Conditions to evaluate
    pub conditions: Vec<RuleCondition>,
    /// Response to return when conditions match
    pub response: MockResponse,
    /// Where the rule sits in the endpoint's stored list, counting rules that
    /// could not be read: the "Rule N" the dashboard shows. Set by the capture
    /// handler as it reads the list.
    #[serde(skip)]
    pub position: usize,
}

fn default_true() -> bool {
    true
}

fn default_and() -> String {
    "and".to_string()
}

/// Request context passed to the rule evaluator.
pub struct RequestContext<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub headers: &'a HashMap<String, String>,
    pub body: &'a str,
    pub query: &'a HashMap<String, String>,
    pub content_type: Option<&'a str>,
    pub size: Option<u64>,
}

/// Evaluate rules in order. Returns the response from the first matching rule,
/// or `None` if no rules match.
#[cfg(test)]
pub fn evaluate_rules(rules: &[ResponseRule], ctx: &RequestContext<'_>) -> Option<MockResponse> {
    let body = LazyBody::new(ctx.body, ctx.content_type);
    evaluate_rules_with(rules, ctx, &body)
}

/// `evaluate_rules` with a body the caller parses at most once (the
/// placeholders of the chosen response read it too).
#[cfg(test)]
pub(crate) fn evaluate_rules_with(
    rules: &[ResponseRule],
    ctx: &RequestContext<'_>,
    body: &LazyBody<'_>,
) -> Option<MockResponse> {
    matching_rule(rules, ctx, body).map(|index| rules[index].response.clone())
}

/// The index of the first enabled rule whose conditions hold, if any.
pub(crate) fn matching_rule(
    rules: &[ResponseRule],
    ctx: &RequestContext<'_>,
    body: &LazyBody<'_>,
) -> Option<usize> {
    rules.iter().position(|rule| {
        rule.enabled
            && !rule.conditions.is_empty()
            && conditions_hold(&rule.logic, &rule.conditions, ctx, body)
    })
}

/// Whether the conditions hold together: every one ("and") or any ("or").
/// No conditions hold.
pub(crate) fn conditions_hold(
    logic: &str,
    conditions: &[RuleCondition],
    ctx: &RequestContext<'_>,
    body: &LazyBody<'_>,
) -> bool {
    if conditions.is_empty() {
        return true;
    }
    if logic == "or" {
        conditions.iter().any(|c| evaluate_condition(c, ctx, body))
    } else {
        conditions.iter().all(|c| evaluate_condition(c, ctx, body))
    }
}

fn has_pattern(condition: &RuleCondition) -> bool {
    matches!(condition.op.as_str(), "regex" | "matches")
}

/// Makes those with a pattern past the first [`MAX_PATTERNS`] never hold.
/// Whether there were any: the web app saves no such rules.
pub(crate) fn limit_patterns(rules: &mut [ResponseRule]) -> bool {
    let conditions = rules.iter_mut().flat_map(|rule| &mut rule.conditions);
    let past = conditions.filter(|c| has_pattern(c)).skip(MAX_PATTERNS);
    past.map(|condition| condition.op.clear()).count() > 0
}

/// What has to be searched for so that all conditions with a pattern are known.
pub(crate) fn wanted(
    rules: &[ResponseRule],
    ctx: &RequestContext<'_>,
    body: &LazyBody<'_>,
) -> Wanted {
    let mut wanted = Wanted::default();
    let conditions = rules.iter().filter(|rule| rule.enabled);
    let conditions = conditions.flat_map(|rule| &rule.conditions);
    for condition in conditions.filter(|c| has_pattern(c) && op_allowed(&c.field, &c.op)) {
        let pattern = condition.value.as_deref();
        let pattern = pattern.and_then(|value| values::pattern(&condition.op, value));
        let resolved = resolve(condition, ctx, body);
        if let (Some(pattern), Some(text)) = (pattern, comparable(&resolved, body)) {
            let text = (condition.field != "body").then_some(&*text);
            wanted.add(condition, pattern.into_owned(), text);
        }
    }
    wanted
}

/// What a condition reads: a value, or nothing when it is absent.
enum Resolved<'v> {
    Text(&'v str),
    Json(&'v Value),
    Number(u64),
    Absent,
}

const STRING_OPS: &[&str] = &[
    "eq",
    "neq",
    "contains",
    "not_contains",
    "starts_with",
    "ends_with",
    "matches",
    "regex",
];
const PRESENCE_OPS: &[&str] = &["exists", "not_exists"];
const NUMBER_OPS: &[&str] = &["gt", "gte", "lt", "lte"];

/// Whether `field` takes `op` (the SDK's CONDITION_FIELDS, response fields only).
fn op_allowed(field: &str, op: &str) -> bool {
    let any = |lists: &[&[&str]]| lists.iter().any(|list| list.contains(&op));
    match field {
        "method" => matches!(op, "eq" | "neq"),
        "path" => STRING_OPS.contains(&op),
        "header" | "query" | "body_path" => any(&[PRESENCE_OPS, STRING_OPS, NUMBER_OPS]),
        "body" => matches!(op, "contains" | "not_contains" | "regex"),
        "body_contains" => op == "contains",
        "content_type" => matches!(
            op,
            "eq" | "neq" | "contains" | "not_contains" | "starts_with" | "regex"
        ),
        "size" => matches!(op, "eq" | "neq") || NUMBER_OPS.contains(&op),
        _ => false,
    }
}

fn resolve<'v>(
    condition: &RuleCondition,
    ctx: &RequestContext<'v>,
    body: &'v LazyBody<'_>,
) -> Resolved<'v> {
    let text = Resolved::Text;
    match condition.field.as_str() {
        "method" => text(ctx.method),
        "path" => text(ctx.path),
        "header" => {
            let Some(name) = condition.name.as_deref() else {
                return Resolved::Absent;
            };
            let name = name.to_lowercase();
            ctx.headers
                .iter()
                .find(|(key, _)| key.to_lowercase() == name)
                .map_or(Resolved::Absent, |(_, value)| text(value))
        }
        "query" => condition
            .name
            .as_deref()
            .and_then(|name| ctx.query.get(name))
            .map_or(Resolved::Absent, |value| text(value)),
        "body" | "body_contains" => text(ctx.body),
        "body_path" => {
            let Some(keys) = condition
                .path
                .as_deref()
                .and_then(|path| values::parse_path(path, false))
            else {
                return Resolved::Absent;
            };
            body.get()
                .and_then(|root| values::walk(root, &keys))
                .map_or(Resolved::Absent, Resolved::Json)
        }
        "content_type" => ctx.content_type.map_or(Resolved::Absent, text),
        "size" => ctx.size.map_or(Resolved::Absent, Resolved::Number),
        _ => Resolved::Absent,
    }
}

fn to_number(text: &str) -> Option<f64> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    // JavaScript's Number(): decimal and exponent forms (hex and the like
    // never come up in rule values, which validation keeps to numbers).
    let n: f64 = trimmed.parse().ok()?;
    n.is_finite().then_some(n)
}

/// The value as text.
fn comparable<'v>(actual: &Resolved<'v>, body: &'v LazyBody<'_>) -> Option<Cow<'v, str>> {
    Some(match actual {
        Resolved::Text(s) => Cow::Borrowed(*s),
        Resolved::Json(value) => body.comparable(value),
        Resolved::Number(n) => Cow::Owned(n.to_string()),
        Resolved::Absent => return None,
    })
}

/// A positive comparison against one present value.
fn compare(
    op: &str,
    field: &str,
    actual: &Resolved<'_>,
    expected: &str,
    body: &LazyBody<'_>,
) -> bool {
    if matches!(op, "gt" | "gte" | "lt" | "lte") {
        let number = match actual {
            Resolved::Text(s) => to_number(s),
            Resolved::Json(Value::Number(n)) => n.as_f64(),
            Resolved::Json(Value::String(s)) => to_number(s),
            Resolved::Number(n) => Some(*n as f64),
            _ => None,
        };
        let (Some(a), Some(b)) = (number, to_number(expected)) else {
            return false;
        };
        return match op {
            "gt" => a > b,
            "gte" => a >= b,
            "lt" => a < b,
            _ => a <= b,
        };
    }
    let Some(comparable) = comparable(actual, body) else {
        return false;
    };
    let caseless = matches!(field, "method" | "content_type");
    let (text, target) = if caseless {
        (
            Cow::Owned(comparable.to_lowercase()),
            Cow::Owned(expected.to_lowercase()),
        )
    } else {
        (Cow::Borrowed(&*comparable), Cow::Borrowed(expected))
    };
    match op {
        "eq" => text == target,
        "contains" => text.contains(&*target),
        "starts_with" => text.starts_with(&*target),
        "ends_with" => text.ends_with(&*target),
        "matches" | "regex" => values::pattern(op, expected)
            .is_some_and(|pattern| body.searches.search(&pattern, &comparable)),
        _ => false,
    }
}

/// Evaluate a single condition against the request context. Unknown fields
/// and operators a field does not take never hold.
fn evaluate_condition(
    condition: &RuleCondition,
    ctx: &RequestContext<'_>,
    body: &LazyBody<'_>,
) -> bool {
    let field = condition.field.as_str();
    let op = condition.op.as_str();
    if !op_allowed(field, op) {
        return false;
    }
    if let Some(holds) = body.searches.known(condition) {
        return holds;
    }
    let resolved = resolve(condition, ctx, body);
    if op == "exists" || op == "not_exists" {
        let present = !matches!(resolved, Resolved::Absent);
        return (op == "exists") == present;
    }
    let Some(expected) = condition.value.as_deref() else {
        return false;
    };
    let (positive, negate) = match op {
        "neq" => ("eq", true),
        "not_contains" => ("contains", true),
        other => (other, false),
    };
    compare(positive, field, &resolved, expected, body) != negate
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::values::glob_match;

    fn walk_json_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
        values::walk(root, &values::parse_path(path, false)?)
    }

    fn make_ctx<'a>(
        method: &'a str,
        path: &'a str,
        headers: &'a HashMap<String, String>,
        body: &'a str,
        query: &'a HashMap<String, String>,
    ) -> RequestContext<'a> {
        RequestContext {
            method,
            path,
            headers,
            body,
            query,
            content_type: None,
            size: None,
        }
    }

    fn make_rule(
        conditions: Vec<RuleCondition>,
        status: i64,
        body: &str,
        logic: &str,
    ) -> ResponseRule {
        ResponseRule {
            id: None,
            name: None,
            enabled: true,
            logic: logic.to_string(),
            conditions,
            position: 0,
            response: MockResponse {
                status,
                body: body.to_string(),
                headers: HashMap::new(),
                delay: None,
            },
        }
    }

    fn cond(field: &str, op: &str, value: Option<&str>) -> RuleCondition {
        RuleCondition {
            field: field.to_string(),
            op: op.to_string(),
            value: value.map(|v| v.to_string()),
            name: None,
            path: None,
        }
    }

    fn cond_with_name(field: &str, op: &str, name: &str, value: Option<&str>) -> RuleCondition {
        RuleCondition {
            field: field.to_string(),
            op: op.to_string(),
            value: value.map(|v| v.to_string()),
            name: Some(name.to_string()),
            path: None,
        }
    }

    fn cond_body_path(op: &str, path: &str, value: Option<&str>) -> RuleCondition {
        RuleCondition {
            field: "body_path".to_string(),
            op: op.to_string(),
            value: value.map(|v| v.to_string()),
            name: None,
            path: Some(path.to_string()),
        }
    }

    // ── Method matching ──────────────────────────────────────────────

    // ── Path matching ────────────────────────────────────────────────

    #[test]
    fn path_glob_double_star() {
        let headers = HashMap::new();
        let query = HashMap::new();
        let ctx = make_ctx(
            "POST",
            "/api/v1/webhooks/stripe/events",
            &headers,
            "",
            &query,
        );

        let rules = vec![make_rule(
            vec![cond("path", "matches", Some("/api/**/events"))],
            200,
            "deep",
            "and",
        )];
        assert!(evaluate_rules(&rules, &ctx).is_some());
    }

    // ── Header matching ──────────────────────────────────────────────

    // ── Body contains ────────────────────────────────────────────────

    // ── Body JSON path ───────────────────────────────────────────────

    // ── Query param matching ─────────────────────────────────────────

    #[test]
    fn query_exists() {
        let headers = HashMap::new();
        let query = HashMap::from([("source".to_string(), "test".to_string())]);
        let ctx = make_ctx("POST", "/", &headers, "", &query);

        let rules = vec![make_rule(
            vec![cond_with_name("query", "exists", "source", None)],
            200,
            "has source",
            "and",
        )];
        assert!(evaluate_rules(&rules, &ctx).is_some());
    }

    // ── Logic combinators ────────────────────────────────────────────

    #[test]
    fn and_logic_all_match() {
        let headers = HashMap::from([("content-type".to_string(), "application/json".to_string())]);
        let query = HashMap::new();
        let body = r#"{"type": "invoice.paid"}"#;
        let ctx = make_ctx("POST", "/webhooks", &headers, body, &query);

        let rules = vec![make_rule(
            vec![
                cond("method", "eq", Some("POST")),
                cond("path", "eq", Some("/webhooks")),
                cond_body_path("eq", "type", Some("invoice.paid")),
            ],
            201,
            "all match",
            "and",
        )];
        assert_eq!(evaluate_rules(&rules, &ctx).unwrap().status, 201);
    }

    #[test]
    fn or_logic_none_match() {
        let headers = HashMap::new();
        let query = HashMap::new();
        let ctx = make_ctx("DELETE", "/", &headers, "", &query);

        let rules = vec![make_rule(
            vec![
                cond("method", "eq", Some("POST")),
                cond("method", "eq", Some("GET")),
            ],
            200,
            "neither",
            "or",
        )];
        assert!(evaluate_rules(&rules, &ctx).is_none());
    }

    // ── Rule ordering & control ──────────────────────────────────────

    #[test]
    fn first_match_wins() {
        let headers = HashMap::new();
        let query = HashMap::new();
        let ctx = make_ctx("POST", "/", &headers, "", &query);

        let rules = vec![
            make_rule(
                vec![cond("method", "eq", Some("POST"))],
                201,
                "first",
                "and",
            ),
            make_rule(
                vec![cond("method", "eq", Some("POST"))],
                202,
                "second",
                "and",
            ),
        ];
        assert_eq!(evaluate_rules(&rules, &ctx).unwrap().status, 201);
    }

    #[test]
    fn disabled_rules_skipped() {
        let headers = HashMap::new();
        let query = HashMap::new();
        let ctx = make_ctx("POST", "/", &headers, "", &query);

        let mut rule1 = make_rule(
            vec![cond("method", "eq", Some("POST"))],
            201,
            "disabled",
            "and",
        );
        rule1.enabled = false;
        let rule2 = make_rule(
            vec![cond("method", "eq", Some("POST"))],
            202,
            "enabled",
            "and",
        );

        let rules = vec![rule1, rule2];
        assert_eq!(evaluate_rules(&rules, &ctx).unwrap().status, 202);
    }

    #[test]
    fn empty_rules_returns_none() {
        let headers = HashMap::new();
        let query = HashMap::new();
        let ctx = make_ctx("POST", "/", &headers, "", &query);

        assert!(evaluate_rules(&[], &ctx).is_none());
    }

    #[test]
    fn rule_with_empty_conditions_skipped() {
        let headers = HashMap::new();
        let query = HashMap::new();
        let ctx = make_ctx("POST", "/", &headers, "", &query);

        let rules = vec![
            make_rule(vec![], 201, "empty conds", "and"),
            make_rule(vec![cond("method", "eq", Some("POST"))], 202, "real", "and"),
        ];
        assert_eq!(evaluate_rules(&rules, &ctx).unwrap().status, 202);
    }

    // ── Glob pattern tests ───────────────────────────────────────────

    #[test]
    fn glob_question_mark() {
        assert!(glob_match("/api/v?/hook", "/api/v1/hook"));
        assert!(glob_match("/api/v?/hook", "/api/v2/hook"));
        assert!(!glob_match("/api/v?/hook", "/api/v10/hook"));
    }

    // ── JSON path edge cases ─────────────────────────────────────────

    #[test]
    fn walk_json_path_through_non_object() {
        let val: serde_json::Value = serde_json::json!({"a": "string"});
        assert!(walk_json_path(&val, "a.b").is_none());
    }

    // ── Integration-style tests ──────────────────────────────────────

    // ── Shared vectors (packages/sdk/conformance/rules.json) ─────────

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
    struct VectorGroup {
        #[serde(default = "default_and")]
        logic: String,
        conditions: Vec<RuleCondition>,
    }

    #[derive(Deserialize)]
    struct Vector {
        name: String,
        request: String,
        group: VectorGroup,
        expected: bool,
    }

    #[derive(Deserialize)]
    struct Vectors {
        requests: HashMap<String, VectorRequest>,
        vectors: Vec<Vector>,
    }

    #[test]
    fn shared_vectors() {
        let file: Vectors = serde_json::from_str(include_str!(
            "../../../../packages/sdk/conformance/rules.json"
        ))
        .unwrap();
        assert!(file.vectors.len() > 50);
        for vector in &file.vectors {
            let request = &file.requests[&vector.request];
            let ctx = RequestContext {
                method: &request.method,
                path: &request.path,
                headers: &request.headers,
                body: &request.body,
                query: &request.query,
                content_type: request.content_type.as_deref(),
                size: Some(request.size),
            };
            let body = LazyBody::new(ctx.body, ctx.content_type);
            assert_eq!(
                conditions_hold(&vector.group.logic, &vector.group.conditions, &ctx, &body),
                vector.expected,
                "{}",
                vector.name
            );
        }
    }
}
