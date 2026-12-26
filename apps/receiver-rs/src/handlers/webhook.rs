use axum::Router;
use axum::body::Body;
use axum::extract::{OriginalUri, Path, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::MethodRouter;
use chrono::{SecondsFormat, Utc};
use serde::Deserialize;
use sqlx::types::JsonRawValue;
use std::borrow::Cow;
use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::sync::OnceLock;
use std::time::Instant;

use tokio::sync::OwnedSemaphorePermit;

use super::answers::{self, Answer};
use super::bodies::Unread;
use super::capture_limiter::{CaptureLimiter, CapturePermit};
use super::held_answers::{HEADER, Mocked, head_bytes};
use super::log_throttle::LogThrottle;
use super::network_blocks;
use super::patterns::{Found, Searches};
use super::placeholders::{self, Mode, TemplateRequest};
use super::rules::{self, RequestContext, ResponseRule};
use super::values::LazyBody;
use crate::AppState; // ResponseRule needed for deserialization
use crate::metrics;

/// The capture routes, which `main.rs` mounts with the real handlers.
/// `{*path}` matches only a non-empty rest, so `/w/{slug}/` needs a route of
/// its own: without it a sender configured with a trailing slash got a 404
/// and nothing was kept. It is the same capture as `/w/{slug}`, path "/".
pub fn capture_routes<S>(with_path: MethodRouter<S>, no_path: MethodRouter<S>) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    Router::new()
        .route("/w/{slug}/{*path}", with_path)
        .route("/w/{slug}/", no_path.clone())
        .route("/w/{slug}", no_path)
}

const MAX_HEADER_KEY_LEN: usize = 256;
const MAX_HEADER_VALUE_LEN: usize = 8192;

/// Proxy/CDN/transport headers added by our infrastructure (Cloudflare + Caddy)
/// that should not be stored — they are not part of the original sender's request.
const PROXY_HEADERS: &[&str] = &[
    "accept-encoding",
    "cdn-loop",
    "cf-connecting-ip",
    "cf-ipcountry",
    "cf-ray",
    "cf-visitor",
    "via",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-real-ip",
    "true-client-ip",
    "x-webhooks-cc-test-send",
];

/// Whether `name` (lowercase) is one of the headers our proxies add.
pub(crate) fn is_proxy_header(name: &str) -> bool {
    PROXY_HEADERS.contains(&name)
}

/// Headers Cloudflare adds to a Worker's subrequest. They are the sender's
/// when someone else's Worker sends, so they are dropped only when the Worker
/// is our own ([`from_own_worker`]).
const WORKER_HEADERS: &[&str] = &["cf-worker", "cf-ew-via"];

/// Whether the request came from one of our own Workers: its `CF-Worker`
/// names a zone in `zones` (OWN_WORKER_ZONES, lowercase). An empty list
/// matches nothing.
pub(crate) fn from_own_worker(headers: &HeaderMap, zones: &[String]) -> bool {
    if zones.is_empty() {
        return false;
    }
    headers
        .get("cf-worker")
        .and_then(|value| value.to_str().ok())
        .map(|zone| zone.trim().trim_end_matches('.').to_ascii_lowercase())
        .is_some_and(|zone| zones.contains(&zone))
}

/// Whether `name` (lowercase) is ours rather than the sender's: a header our
/// proxies add, or, on a request from our own Worker, the Worker's marks.
pub(crate) fn is_added_header(name: &str, own_worker: bool) -> bool {
    is_proxy_header(name) || (own_worker && WORKER_HEADERS.contains(&name))
}

/// Blocked response headers that must not be forwarded from mock responses.
const BLOCKED_HEADERS: &[&str] = &[
    "set-cookie",
    "strict-transport-security",
    "content-security-policy",
    "x-frame-options",
    // How the answer is sent. The server sets these itself, and an answer that
    // says something else about its body cannot be read.
    "transfer-encoding",
    "content-length",
];

/// Validate slug: alphanumeric + hyphen + underscore, 1-50 chars.
/// Matches backend SLUG_REGEX = /^[a-zA-Z0-9_-]{1,50}$/.
pub fn is_valid_slug(slug: &str) -> bool {
    if slug.is_empty() || slug.len() > 50 {
        return false;
    }
    slug.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Extract the real client IP from proxy headers.
/// Sanitizes the value to contain only valid IP characters (digits, dots, colons, hex)
/// to prevent XSS via spoofed headers stored in the database.
pub(crate) fn real_ip(headers: &HeaderMap) -> String {
    let raw = if let Some(ip) = headers
        .get("cf-connecting-ip")
        .and_then(|v| v.to_str().ok())
    {
        ip.to_string()
    } else if let Some(ip) = headers.get("x-real-ip").and_then(|v| v.to_str().ok()) {
        ip.to_string()
    } else if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok())
        && let Some(first) = xff.split(',').next()
    {
        first.trim().to_string()
    } else {
        return String::new();
    };

    sanitize_ip(&raw)
}

/// Keep `raw` only when it looks like an IP address: at most 45 characters,
/// all valid in IPv4/IPv6 (digits, a-f, A-F, dots, colons, brackets, percent
/// for zone IDs). Anything else becomes "" so a spoofed value can never carry
/// markup into the database.
pub(crate) fn sanitize_ip(raw: &str) -> String {
    if raw.len() <= 45
        && raw.bytes().all(|b| {
            b.is_ascii_hexdigit() || b == b'.' || b == b':' || b == b'[' || b == b']' || b == b'%'
        })
    {
        raw.to_string()
    } else {
        String::new()
    }
}

/// True when the byte slice contains a NUL (0x00) byte.
///
/// Postgres rejects U+0000 in `text` and `jsonb` values ("invalid byte
/// sequence for encoding UTF8: 0x00"), so anything bound to those columns
/// must be checked and sanitized first.
fn contains_nul(bytes: &[u8]) -> bool {
    bytes.contains(&0)
}

/// Replace every NUL character with U+FFFD (replacement character).
/// Returns `Cow::Borrowed` when there is nothing to replace.
pub(crate) fn strip_nul(s: &str) -> Cow<'_, str> {
    if s.contains('\0') {
        Cow::Owned(s.replace('\0', "\u{FFFD}"))
    } else {
        Cow::Borrowed(s)
    }
}

/// Decode a header value losslessly for storage: hyper accepts obs-text
/// (bytes >= 0x80) in header values, which `HeaderValue::to_str` rejects,
/// so decode with `from_utf8_lossy` instead of dropping the header.
fn header_value_to_string(value: &HeaderValue) -> String {
    let lossy = String::from_utf8_lossy(value.as_bytes());
    strip_nul(&lossy).into_owned()
}

/// Filter request headers: remove proxy/CDN headers, collect into a HashMap.
///
/// Duplicate header names are joined with ", " in wire order (RFC 7230 list
/// semantics) instead of keeping only the last occurrence.
fn filter_headers(headers: &HeaderMap, own_worker: bool) -> HashMap<String, String> {
    let mut map: HashMap<String, String> = HashMap::new();
    for (key, value) in headers.iter() {
        let name = key.as_str();
        if is_added_header(name, own_worker) {
            continue;
        }
        let v = header_value_to_string(value);
        match map.entry(name.to_string()) {
            Entry::Occupied(mut existing) => {
                // RFC 7230 §3.2.2 comma folding, except `cookie`, whose
                // multiple field lines fold with "; " (RFC 6265 §5.4).
                let separator = if name == "cookie" { "; " } else { ", " };
                let joined = existing.get_mut();
                joined.push_str(separator);
                joined.push_str(&v);
            }
            Entry::Vacant(slot) => {
                slot.insert(v);
            }
        }
    }
    map
}

/// Split the request body into the text bound to `requests.body` and the
/// optional raw bytes bound to `p_body_raw`. Text is borrowed: a copy of
/// a 1 MB body costs about 250 page faults.
///
/// - Valid UTF-8 without NUL: text only, no raw bytes (the common case).
/// - Valid UTF-8 with NUL: raw bytes preserved, NUL replaced by U+FFFD in the
///   text copy so Postgres accepts it.
/// - Invalid UTF-8: raw bytes preserved, lossy text (with NUL also replaced).
pub(crate) fn classify_body(body: &[u8]) -> (Cow<'_, str>, Option<&[u8]>) {
    match std::str::from_utf8(body) {
        Ok(s) if !contains_nul(body) => (s.into(), None),
        Ok(s) => (strip_nul(s), Some(body)),
        Err(_) => {
            let lossy = String::from_utf8_lossy(body);
            (strip_nul(&lossy).into_owned().into(), Some(body))
        }
    }
}

/// After storing a request that takes more than this, its connection gives its
/// buffer back, which stays as large as its largest query otherwise.
const SHRINKS: usize = 64 * 1024;

/// The memory a body takes until it is stored, beyond the bytes that arrived:
/// the text [`classify_body`] makes of one that is not text, and what sqlx
/// copies text and bytes into for the insert.
///
/// The factors here and in [`head_takes`] are rounded up from measurements,
/// which the tests hold.
fn insert_takes(body: &[u8]) -> usize {
    let text_only = std::str::from_utf8(body).is_ok() && !contains_nul(body);
    body.len() * if text_only { 3 } else { 15 }
}

/// What the body takes read as JSON or as a form, which a rule or a mock
/// response may ask for: a value is 72 bytes, in lists that grow by doubling,
/// and an array, an object or a string has memory of its own. A form's fields are
/// listed twice while they are put in order. What starts like JSON and is not is
/// read as a form.
fn parsed_takes(body: &[u8]) -> usize {
    // Counting in a u8, for as many as it can hold, is many times faster.
    let of = |byte: u8| -> usize {
        let count = |part: &[u8]| part.iter().map(|b| u8::from(*b == byte)).sum::<u8>();
        body.chunks(255).map(|part| usize::from(count(part))).sum()
    };
    let json = match body.trim_ascii_start().first() {
        Some(b'{' | b'[') => 216 * of(b',') + 360 * (of(b'{') + of(b'[')) + 32 * of(b'"'),
        _ => 0,
    };
    json.max(272 * of(b'&'))
}

/// What waits of a request's path, query and headers: the buffer they arrived
/// in, which has grown by doubling, and what the headers are listed in.
fn waiting_head(uri: &Uri, headers: &HeaderMap) -> usize {
    3 * sent_head(uri, headers) + HEADER * headers.len()
}

fn sent_head(uri: &Uri, headers: &HeaderMap) -> usize {
    uri.path().len() + uri.query().map_or(0, str::len) + head_bytes(headers)
}

/// What the path, the query and the headers are copied into. Each header and
/// each pair in the query is an entry of its own in the maps they are read into
/// and in the JSON made of those, so entries count as well as bytes. A name
/// sent many times is one entry, but counted as many.
fn head_takes(path: &str, query: Option<&str>, headers: &HeaderMap) -> usize {
    const ENTRY: usize = 400;
    let query = query.map_or(0, |query| {
        let pairs = 1 + query.bytes().filter(|b| *b == b'&').count();
        ENTRY * pairs + 9 * query.len()
    });
    let headers: usize = headers
        .iter()
        .map(|(name, value)| {
            // Each byte that is not text is stored as a character of three.
            let copies = if value.to_str().is_ok() { 7 } else { 14 };
            ENTRY + 6 * name.as_str().len() + copies * value.len()
        })
        .sum();
    8 * path.len() + query + headers
}

/// The query as a map. A name sent many times keeps its last value.
fn query_params(query: &str) -> HashMap<String, String> {
    let pairs = url::form_urlencoded::parse(query.as_bytes());
    sanitize_query(pairs.into_owned().collect())
}

/// Replace NUL in query keys and values (decoded from `%00`), since
/// the map is bound as `jsonb`. Returns the map untouched when clean.
///
/// Two distinct keys can sanitise to the same key (`k\0ey` and `k\u{FFFD}ey`).
/// Rather than letting HashMap iteration order decide which value survives,
/// keys are visited in sorted order and colliding values are joined with ", "
/// (list semantics, like duplicate headers), so the result is deterministic
/// and nothing is dropped.
fn sanitize_query(params: HashMap<String, String>) -> HashMap<String, String> {
    if params
        .iter()
        .all(|(k, v)| !k.contains('\0') && !v.contains('\0'))
    {
        return params;
    }
    let mut sorted: Vec<(String, String)> = params.into_iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));

    let mut out: HashMap<String, String> = HashMap::with_capacity(sorted.len());
    for (k, v) in sorted {
        let key = strip_nul(&k).into_owned();
        let value = strip_nul(&v).into_owned();
        match out.entry(key) {
            Entry::Occupied(mut existing) => {
                let joined = existing.get_mut();
                joined.push_str(", ");
                joined.push_str(&value);
            }
            Entry::Vacant(slot) => {
                slot.insert(value);
            }
        }
    }
    out
}

/// Shape returned by the capture_webhook stored procedure.
#[derive(Debug, Deserialize)]
pub(crate) struct CaptureResult {
    pub(crate) status: String,
    /// UUID of the inserted request row (for post-capture verification UPDATE).
    pub(crate) request_id: Option<String>,
    /// Raw JSON, read on its own, so that a malformed stored mock cannot make
    /// the whole result unreadable (and skip the rules and signature checks).
    /// Never a `Value`, which takes up to 100 times the text, also of fields
    /// nobody reads.
    #[serde(default)]
    mock_response: Option<Box<JsonRawValue>>,
    /// Raw JSON so that malformed rules don't break mock_response deserialization.
    #[serde(default)]
    response_rules: Option<Box<JsonRawValue>>,
    retry_after: Option<i64>,
    /// Signing provider configured on the endpoint (e.g., "stripe", "github").
    signing_provider: Option<String>,
    /// Base64-encoded AES-256-GCM encrypted signing secret.
    signing_secret_encrypted: Option<String>,
    /// Custom header name for generic-hmac provider.
    signing_header: Option<String>,
    /// Quota row the capture billed ("user:<id>", "team:<id>", "endpoint:<id>").
    pub(crate) billing_key: Option<String>,
    /// The endpoint's name, for `{{ endpoint.name }}` in mock responses.
    #[serde(default)]
    endpoint_name: Option<String>,
    /// The endpoint's id, which the edge knows a live session by (00092).
    #[serde(default)]
    endpoint_id: Option<String>,
    /// Whether the endpoint has an open live session (`whk tunnel --live`,
    /// migration 00092): the capture is relayed to the app.
    #[serde(default)]
    live: bool,
}

struct WebhookTarget {
    slug: String,
    path: String,
    /// The path (`/w/<slug>...`) and the query as sent, still encoded and with
    /// any trailing slash, which URL-bound signatures cover.
    uri: Uri,
}

#[derive(Debug, Deserialize, Clone)]
pub struct MockResponse {
    pub status: i64,
    // Defaults, so a mock stored without them (an older partial PATCH) cannot
    // make the whole capture result unreadable.
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub delay: Option<u64>,
}

/// Maximum allowed mock response delay (30 seconds).
const MAX_DELAY_MS: u64 = 30_000;

/// One `quota exceeded` line per slug per window; the rest are counted in
/// `suppressed` on the next line and in the capture metrics.
const QUOTA_LOG_WINDOW: std::time::Duration = std::time::Duration::from_secs(300);
const QUOTA_LOG_MAX_SLUGS: usize = 10_000;

fn quota_log_throttle() -> &'static LogThrottle {
    static THROTTLE: OnceLock<LogThrottle> = OnceLock::new();
    THROTTLE.get_or_init(|| LogThrottle::new(QUOTA_LOG_WINDOW, QUOTA_LOG_MAX_SLUGS))
}

/// One line per window about templates whose filters read as much as they may.
const TEMPLATE_LOG_WINDOW: std::time::Duration = std::time::Duration::from_secs(60);

fn template_log_throttle() -> &'static LogThrottle {
    static THROTTLE: OnceLock<LogThrottle> = OnceLock::new();
    THROTTLE.get_or_init(|| LogThrottle::new(TEMPLATE_LOG_WINDOW, 1))
}

/// Largest mock response body placeholders may produce (the largest body
/// the receiver accepts, so `{{ body }}` fits).
const MAX_FILLED_BODY_BYTES: usize = 1024 * 1024;

/// The most a mock response's headers may take, with [`HEADER`] for each.
const MAX_MOCK_HEAD: usize = 64 * 1024;

/// The endpoint's own response, with its placeholders filled in from the
/// request: the body in the mode its Content-Type (or its first character)
/// calls for, header values in header mode (what a placeholder fills in is
/// percent-encoded where a header cannot carry it). It carries its delay and
/// whose it is for [`HeldAnswers::send`].
///
/// Oversized, blocked and CRLF-carrying headers are skipped, and so are all
/// after the one that no longer fits, by name.
fn mock_answer(
    mock: MockResponse,
    capture: &CaptureResult,
    request: &TemplateRequest<'_>,
) -> Response {
    // One limit for the body and the headers, spent in a fixed order.
    let mut work = placeholders::work_for(MAX_FILLED_BODY_BYTES);
    let status = requested_status(&mock);
    let mode = placeholders::response_mode(&mock.body, &mock.headers);
    let body = if placeholders::may_have_placeholders(&mock.body) {
        placeholders::render(&mock.body, request, mode, MAX_FILLED_BODY_BYTES, &mut work)
    } else {
        mock.body
    };
    let mut headers: Vec<_> = mock.headers.iter().collect();
    headers.sort_unstable();
    let mut answer = axum::http::Response::builder().status(status);
    let mut room = MAX_MOCK_HEAD;
    for (name, value) in headers {
        if !is_sendable_name(name) {
            continue;
        }
        let most = MAX_HEADER_VALUE_LEN + 1;
        let value = if placeholders::may_have_placeholders(value) {
            &placeholders::render(value, request, Mode::Header, most, &mut work)
        } else {
            value
        };
        // One that is too long to send was filled in all the same.
        let takes = HEADER + name.len() + value.len().min(most);
        if takes > room {
            metrics::answer("headers_cut");
            break;
        }
        room -= takes;
        if is_sendable_value(value) {
            answer = answer.header(name, value);
        }
    }
    if work < 0
        && let Some(suppressed) = template_log_throttle().check("", Instant::now())
    {
        tracing::info!(
            suppressed,
            "a mock response stopped at its template work limit"
        );
    }
    let mut answer = answer
        .body(axum::body::Body::from(body))
        .unwrap_or_else(|_| Response::new(axum::body::Body::from("OK")));
    let account = capture.billing_key.as_deref();
    answer.extensions_mut().insert(Mocked {
        account: account.unwrap_or(request.endpoint_slug).to_owned(),
        delay: std::time::Duration::from_millis(mock.delay.unwrap_or(0).min(MAX_DELAY_MS)),
    });
    answer
}

fn is_sendable_name(name: &str) -> bool {
    name.len() <= MAX_HEADER_KEY_LEN
        && !BLOCKED_HEADERS.contains(&name.to_lowercase().as_str())
        && !name.contains(['\r', '\n'])
}

fn is_sendable_value(value: &str) -> bool {
    value.len() <= MAX_HEADER_VALUE_LEN && !value.contains(['\r', '\n'])
}

/// The status line a mock asks for: its own when it is a valid HTTP status,
/// otherwise 200. A 1xx cannot end a response (hyper would send 500 for most
/// and a bare 101 Switching Protocols for 101), so it is sent as 500.
fn requested_status(mock: &MockResponse) -> StatusCode {
    let status = u16::try_from(mock.status)
        .ok()
        .and_then(|s| StatusCode::from_u16(s).ok())
        .unwrap_or(StatusCode::OK);
    if status.is_informational() {
        StatusCode::INTERNAL_SERVER_ERROR
    } else {
        status
    }
}

/// The status a sender gets for `mock`, as far as it can be told before its
/// placeholders are filled in: the one it asks for when every header that
/// [`mock_answer`] sends is a valid header, otherwise the plain 200.
pub(crate) fn mock_status(mock: &MockResponse) -> StatusCode {
    let headers_ok = (mock.headers.iter())
        .filter(|(name, value)| is_sendable_name(name) && is_sendable_value(value))
        .all(|(name, value)| {
            axum::http::HeaderName::from_bytes(name.as_bytes()).is_ok()
                && HeaderValue::from_str(value).is_ok()
        });
    if headers_ok {
        requested_status(mock)
    } else {
        StatusCode::OK
    }
}

/// The URL a sender signed, for the providers that sign it (Twilio, Square,
/// HubSpot): the public base, then the path and query exactly as received.
/// Percent-escapes stay as sent, the slug keeps its case and a trailing
/// slash stays (`/w/{slug}/` is not `/w/{slug}`), because the provider signs
/// the URL it was given character for character.
fn build_verification_request_url(base: &str, raw_path: &str, raw_query: Option<&str>) -> String {
    let mut url = format!("{}{raw_path}", base.trim_end_matches('/'));
    if let Some(query) = raw_query {
        url.push('?');
        url.push_str(query);
    }
    url
}

/// How a failed `capture_webhook` query should be surfaced to the sender.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DbFailure {
    /// Connection/pool/transaction-level failure that a retry can fix.
    /// The sender gets 503 + Retry-After so its retry mechanism stays armed.
    Transient,
    /// Data/schema/privilege failure (or unclassifiable) that a retry cannot
    /// fix. We fail open with 200 as a last resort, but log and count it.
    Permanent,
}

/// SQLSTATE classes that indicate a transient, retryable condition:
/// 08 connection exception, 28 refused login (our own password is out of
/// date, which says nothing about the capture), 40 transaction rollback
/// (serialization failure, deadlock), 53 insufficient resources, 57 operator
/// intervention (admin shutdown, crash shutdown), 58 system error.
fn sqlstate_is_transient(code: &str) -> bool {
    matches!(code.get(..2), Some("08" | "28" | "40" | "53" | "57" | "58"))
}

/// SQLSTATE of a database-reported error, if any.
pub(crate) fn sqlstate_of(e: &sqlx::Error) -> Option<String> {
    match e {
        sqlx::Error::Database(db) => db.code().map(|c| c.into_owned()),
        _ => None,
    }
}

/// Classify a sqlx error from the capture query as transient or permanent.
///
/// `Database` errors without a SQLSTATE are treated as permanent (unknown);
/// the caller logs the missing code.
pub(crate) fn classify_db_error(e: &sqlx::Error) -> DbFailure {
    match e {
        sqlx::Error::PoolTimedOut
        | sqlx::Error::PoolClosed
        | sqlx::Error::WorkerCrashed
        | sqlx::Error::Io(_)
        | sqlx::Error::Tls(_)
        | sqlx::Error::Protocol(_) => DbFailure::Transient,
        sqlx::Error::Database(db) => match db.code() {
            Some(code) if sqlstate_is_transient(&code) => DbFailure::Transient,
            _ => DbFailure::Permanent,
        },
        // Decode, ColumnNotFound, RowNotFound, TypeNotFound, ColumnDecode,
        // Configuration, Encode, ... and any future variant (#[non_exhaustive]).
        _ => DbFailure::Permanent,
    }
}

/// How long a stored request may wait until it was searched for patterns that
/// take long. Many senders give up after as long.
const SEARCH_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

/// Seconds advertised in Retry-After when the capture failed transiently.
const TRANSIENT_RETRY_AFTER_SECS: &str = "5";

/// Billing key for a slug the limiter has not cached: one indexed read that
/// waits on no row lock. Falls back to a per-slug key when the slug is unknown
/// or the lookup fails; the capture itself then reports the real outcome.
pub(crate) async fn resolve_billing_key(state: &AppState, slug: &str) -> String {
    match lookup_billing_key(state, slug).await {
        Ok(Some(key)) => key,
        Ok(None) | Err(()) => CaptureLimiter::slug_key(slug),
    }
}

/// The billing key `capture_billing_key()` answers for `slug` now, remembered
/// when there is one; `Ok(None)` for an unknown slug, `Err` when the lookup
/// failed.
async fn lookup_billing_key(state: &AppState, slug: &str) -> Result<Option<String>, ()> {
    let lookup: Result<Option<String>, sqlx::Error> =
        sqlx::query_scalar("SELECT capture_billing_key($1)")
            .bind(slug)
            .fetch_one(&state.pool)
            .await;
    match lookup {
        Ok(Some(key)) => {
            state.capture_limiter.remember(slug, &key);
            Ok(Some(key))
        }
        Ok(None) => Ok(None),
        Err(e) => {
            tracing::debug!(slug, error = %e, "billing key lookup failed");
            Err(())
        }
    }
}

/// 503 + Retry-After: the sender should redeliver.
fn retry_later_response() -> Response {
    let mut response = (StatusCode::SERVICE_UNAVAILABLE, "retry").into_response();
    response.headers_mut().insert(
        "retry-after",
        HeaderValue::from_static(TRANSIENT_RETRY_AFTER_SECS),
    );
    response
}

fn busy_log_throttle() -> &'static LogThrottle {
    static THROTTLE: OnceLock<LogThrottle> = OnceLock::new();
    THROTTLE.get_or_init(|| LogThrottle::new(QUOTA_LOG_WINDOW, QUOTA_LOG_MAX_SLUGS))
}

/// Logs why a request, or the answer to it, was turned away: one line per slug
/// per window, like the quota log.
pub fn log_busy(slug: &str, key: &str, kind: &'static str) {
    if let Some(suppressed) = busy_log_throttle().check(slug, Instant::now()) {
        tracing::warn!(slug, key, kind, suppressed, "no room for a request");
    }
}

/// Logs that not all patterns of the rules were tried on a request.
fn log_cut(slug: &str) {
    if let Some(suppressed) = busy_log_throttle().check(slug, Instant::now()) {
        tracing::warn!(
            slug,
            suppressed,
            "too much to search for an endpoint's rules"
        );
    }
}

/// The answer to a request there is no room or no turn for now, counted and
/// logged as `kind`.
fn busy_response(slug: &str, key: &str, kind: &'static str) -> Response {
    metrics::capture_failed(kind);
    log_busy(slug, key, kind);
    retry_later_response()
}

/// Map a failed `capture_webhook` query to an HTTP response, logging and
/// counting the failure. Request bodies are never logged.
fn capture_failure_response(slug: &str, e: &sqlx::Error) -> Response {
    let sqlstate = sqlstate_of(e);
    let sqlstate = sqlstate.as_deref().unwrap_or("none");
    match classify_db_error(e) {
        DbFailure::Transient => {
            metrics::capture_failed("transient");
            tracing::error!(
                slug,
                kind = "transient",
                sqlstate,
                error = %e,
                "capture_webhook query failed, asking sender to retry"
            );
            retry_later_response()
        }
        DbFailure::Permanent => {
            metrics::capture_failed("permanent");
            // Fail open: a sender retry cannot fix this, so return 200 to stop
            // redelivery storms, but make it loud and countable.
            tracing::error!(
                slug,
                kind = "permanent",
                sqlstate,
                error = %e,
                "capture_webhook query failed, failing open with 200"
            );
            (StatusCode::OK, "OK").into_response()
        }
    }
}

/// Records on the request row what it was answered with, when the answer the
/// insert recorded (predicted from cached rules) turned out different. In the
/// background: the sender's response never waits for it.
fn correct_answer(state: &AppState, request_id: &str, answer: Answer) {
    let pool = state.pool.clone();
    let request_id = request_id.to_string();
    tokio::spawn(async move {
        // Two tries a second apart: a correction runs outside the capture
        // slots, so a busy pool can time it out once.
        for attempt in 1..=2 {
            // The same bounds capture_webhook() applies (migration 00090).
            let result = sqlx::query(
                "UPDATE public.requests \
                 SET response_status = CASE WHEN $1 BETWEEN 100 AND 599 THEN $1::smallint END, \
                     response_rule = NULLIF(LEFT($2, 200), '') \
                 WHERE id = $3::uuid",
            )
            .bind(i32::from(answer.status))
            .bind(answer.rule.as_deref())
            .bind(&request_id)
            .execute(&pool)
            .await;
            match result {
                Ok(_) => {
                    metrics::answer("corrected");
                    return;
                }
                Err(e) if attempt == 2 => {
                    metrics::answer("failed");
                    tracing::warn!(request_id, error = %e, "failed to record the answer a request got");
                }
                Err(_) => tokio::time::sleep(std::time::Duration::from_secs(1)).await,
            }
        }
    });
}

/// What an endpoint answers with: its rules, which come first, and its own
/// response.
type Answers = (Vec<ResponseRule>, Option<MockResponse>);

/// Reads them one by one: a stored mock or rule that cannot be read is logged
/// and left out, the rest stay.
fn read_answers(
    slug: &str,
    rules: Option<Box<JsonRawValue>>,
    mock: Option<Box<JsonRawValue>>,
) -> Answers {
    let mock = mock.and_then(|mock| {
        serde_json::from_str(mock.get())
            .inspect_err(|e| tracing::error!(slug, error = %e, "skipping malformed mock response"))
            .ok()
    });
    let items = rules.as_deref().map_or("[]", JsonRawValue::get);
    let items: Vec<&JsonRawValue> = serde_json::from_str(items)
        .inspect_err(|e| tracing::error!(slug, error = %e, "response_rules is not an array"))
        .unwrap_or_default();
    let mut rules = Vec::with_capacity(items.len());
    for (idx, item) in items.into_iter().enumerate() {
        match serde_json::from_str::<ResponseRule>(item.get()) {
            Ok(rule) => rules.push(ResponseRule {
                position: idx,
                ..rule
            }),
            Err(e) => {
                tracing::error!(slug, index = idx, error = %e, "skipping malformed response rule");
            }
        }
    }
    if rules::limit_patterns(&mut rules) {
        metrics::answer("patterns_cut");
        log_cut(slug);
    }
    (rules, mock)
}

/// The same from the database, as `capture_webhook()` gives them, for a request
/// that did not hold them while it waited for something else.
async fn stored_answers(state: &AppState, slug: &str) -> Result<Answers, sqlx::Error> {
    let stored: Option<Box<JsonRawValue>> = sqlx::query_scalar(
        "SELECT jsonb_build_object('status', 'ok', 'response_rules', response_rules, \
             'mock_response', CASE WHEN mock_response ? 'status' THEN mock_response END) \
         FROM public.endpoints WHERE slug = $1",
    )
    .bind(slug)
    .fetch_optional(&state.pool)
    .await?;
    let Some(stored) = stored else {
        return Ok(Answers::default());
    };
    let stored: CaptureResult =
        serde_json::from_str(stored.get()).map_err(|e| sqlx::Error::Decode(e.into()))?;
    Ok(read_answers(
        slug,
        stored.response_rules,
        stored.mock_response,
    ))
}

/// What answering takes once more, for a request that let go of all of it while
/// it waited for something else.
async fn read_again(
    state: &AppState,
    slug: &str,
    account: &str,
    takes: usize,
    wait: std::time::Duration,
) -> Option<((CapturePermit, Option<OwnedSemaphorePermit>), Answers)> {
    let share = state.bodies.share(account, takes, wait).await?;
    let turn = state.bodies.turn(takes, wait).await.ok()?;
    let stored = stored_answers(state, slug).await.inspect_err(
        |e| tracing::warn!(slug, error = %e, "reading an endpoint's rules again failed"),
    );
    Some(((share, turn), stored.ok()?))
}

/// The main webhook handler: any method at /w/{slug}/{*path}
pub async fn handle_webhook(
    State(state): State<AppState>,
    method: Method,
    OriginalUri(uri): OriginalUri,
    Path((slug, path)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    handle_webhook_inner(
        state,
        method,
        WebhookTarget { slug, path, uri },
        headers,
        body,
    )
    .await
}

/// Handle the case where no trailing path is provided: /w/{slug} and /w/{slug}/
pub async fn handle_webhook_no_path(
    State(state): State<AppState>,
    method: Method,
    OriginalUri(uri): OriginalUri,
    Path(slug): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    handle_webhook_inner(
        state,
        method,
        WebhookTarget {
            slug,
            path: String::new(),
            uri,
        },
        headers,
        body,
    )
    .await
}

async fn handle_webhook_inner(
    state: AppState,
    method: Method,
    target: WebhookTarget,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let held = state.held_answers.clone();
    let head = sent_head(&target.uri, &headers);
    held.send(
        head,
        Box::pin(capture(state, method, target, headers, body)),
    )
    .await
}

async fn capture(
    state: AppState,
    method: Method,
    target: WebhookTarget,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let mut body = body.into_data_stream();
    // 1. Validate and normalize slug to lowercase (case-insensitive matching)
    let slug = target.slug.to_ascii_lowercase();
    let (path, uri) = (target.path, target.uri);
    if !is_valid_slug(&slug) {
        state.bodies.discard(body, (uri, headers)).await;
        return (
            StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"error": "invalid_slug"})),
        )
            .into_response();
    }

    // 2. Normalize path (axum percent-decodes %00, so strip NUL for Postgres)
    let req_path = if path.is_empty() {
        "/".to_string()
    } else if path.starts_with('/') {
        path
    } else {
        format!("/{path}")
    };
    let req_path = strip_nul(&req_path).into_owned();

    // 3. Extract request data
    let head = waiting_head(&uri, &headers);
    let ip = real_ip(&headers);
    let (mut limit_key, looked_up) = match state.capture_limiter.cached_key(&slug) {
        Some(key) => (key, false),
        None => {
            let Some(_place) = state.bodies.lookup(&ip, head) else {
                state.bodies.discard(body, (uri, headers)).await;
                return busy_response(&slug, "lookup", "no_room");
            };
            (resolve_billing_key(&state, &slug).await, true)
        }
    };
    // 3a. A guest endpoint or an unclaimed agent sandbox refuses senders on
    //     a network staff blocked (migration 00119): an in-memory check on
    //     the billing key step 4 uses anyway, before any work on the body or
    //     the capture is written or its quota spent. A refusal on a cached
    //     key looks the key up first, because a claim into an account does
    //     not reach this cache and an account's endpoint is never refused.
    //     One such lookup per endpoint per GUEST_CONFIRM_WINDOW at most (the
    //     rest refuse on its answer), so a flood from a blocked network costs
    //     the pool almost nothing; a lookup that fails, or that there is no
    //     room to wait for, keeps the refusal.
    //     Captures from other networks never make it.
    let mut block = None;
    if network_blocks::guest_billing_key(&limit_key) {
        block = state.network_blocks.blocked(&ip);
        if block.is_some()
            && !looked_up
            && let Some(_place) = state.bodies.lookup(&ip, head)
            && state.network_blocks.confirm_guest(&slug)
        {
            match lookup_billing_key(&state, &slug).await {
                Ok(Some(key)) if network_blocks::guest_billing_key(&key) => limit_key = key,
                Ok(Some(key)) => {
                    state.network_blocks.forget_guest(&slug);
                    limit_key = key;
                    block = None;
                }
                // Gone meanwhile: the capture answers for it. The stamp stays,
                // so a flood at a deleted slug still looks it up once a second.
                Ok(None) => {
                    limit_key = CaptureLimiter::slug_key(&slug);
                    block = None;
                }
                Err(()) => {}
            }
        }
    }
    if let Some(block_id) = block {
        state.network_blocks.count(&block_id);
        metrics::capture_result("network_blocked");
        state.bodies.discard(body, (uri, headers)).await;
        return (
            StatusCode::FORBIDDEN,
            axum::Json(serde_json::json!({
                "error": "network_blocked",
                "code": "network_blocked",
                "message": "Requests from your network can't be captured by guest endpoints. \
                            Sign in to webhooks.cc and send to an endpoint of your own, or \
                            write to support@webhooks.cc if you think this is a mistake."
            })),
        )
            .into_response();
    }

    // 3b. The body, now that it is known whose it is. All slugs nobody has
    //     share one place, or made-up ones would each have their own.
    let account = match limit_key.starts_with(CaptureLimiter::SLUG_KEY) {
        true => CaptureLimiter::SLUG_KEY,
        false => &limit_key,
    };
    let (body, place) = match state.bodies.read(account, head, &mut body).await {
        Ok((body, place)) => (body, std::sync::Arc::new(place)),
        Err(Unread::Refused(response)) => {
            state.bodies.discard(body, (uri, headers)).await;
            return response;
        }
        Err(Unread::Later(kind)) => {
            state.bodies.discard(body, (uri, headers)).await;
            return busy_response(&slug, &limit_key, kind);
        }
    };
    let received_at = Utc::now();

    // 3c. One of the account's capture slots, a turn when the request takes
    //     much, and a connection, in that order: what waits for them holds
    //     only what arrived. The account's share of the turns comes before its
    //     slots, or its large bodies would keep its small ones waiting. Slot
    //     and connection are held for the query only, never across a mock
    //     response delay. The first three together take no longer than a
    //     connection may: many senders give up after 5 to 10 seconds.
    let wait = std::time::Duration::from_secs(state.config.pg_acquire_timeout_secs);
    let until = Instant::now() + wait;
    let left = || until.saturating_duration_since(Instant::now());
    let may_parse = state.capture_limiter.parses(&slug);
    let mut takes = head_takes(uri.path(), uri.query(), &headers) + insert_takes(&body);
    if may_parse {
        takes += parsed_takes(&body);
    }
    let Some(mut _share) = state.bodies.share(account, takes, left()).await else {
        return busy_response(&slug, &limit_key, "no_turn");
    };
    let Some(permit) = state.capture_limiter.acquire(&limit_key, left()).await else {
        return busy_response(&slug, &limit_key, "account_busy");
    };
    let Ok(mut _turn) = state.bodies.turn(takes, left()).await else {
        return busy_response(&slug, &limit_key, "no_turn");
    };
    // Boxed, or every request that waits before this would hold the 13 KB that
    // this takes.
    let mut connection = match Box::pin(state.pool.acquire()).await {
        Ok(connection) => connection,
        Err(e) => return capture_failure_response(&slug, &e),
    };

    let own_worker = from_own_worker(&headers, &state.config.own_worker_zones);
    // Not before it has its turn: a query can take 40 times its size as a map.
    let read = || {
        (
            filter_headers(&headers, own_worker),
            query_params(uri.query().unwrap_or_default()),
            // Text for `requests.body`; raw bytes only when the text is lossy
            // (invalid UTF-8 or NUL bytes, which Postgres text columns reject).
            classify_body(&body),
        )
    };
    let (mut filtered_headers, mut query_params, (mut body_str, body_raw)) = read();
    let content_type = headers
        .get("content-type")
        .map(header_value_to_string)
        .unwrap_or_default();

    // Serialize headers and query params as JSON values
    let headers_json = serde_json::to_value(&filtered_headers)
        .unwrap_or(serde_json::Value::Object(serde_json::Map::new()));
    let query_json = serde_json::to_value(&query_params)
        .unwrap_or(serde_json::Value::Object(serde_json::Map::new()));

    // 3d. The answer, as the rules this slug's last capture returned would
    //     give it (handlers/answers.rs; the plain 200 when none are kept), so
    //     the insert records it in the same write. The body is parsed here and
    //     dropped before the query: it cannot be held across an await. Rules
    //     that read it and came while it waited are left to step 5, which
    //     asks for a turn that covers that.
    //     `None` when the patterns of the rules take longer: then the answer is
    //     recorded once it is known.
    let predicted: Option<Answer> = if !may_parse && state.capture_limiter.parses(&slug) {
        Some(Answer::plain_ok())
    } else {
        let content_type = (!content_type.is_empty()).then_some(content_type.as_str());
        let searches = Searches::brief(Found::new());
        let lazy_body = LazyBody::with(&body_str, content_type, searches);
        let answer = state.answers.predict(
            &slug,
            &RequestContext {
                method: method.as_str(),
                path: &req_path,
                headers: &filtered_headers,
                body: &body_str,
                query: &query_params,
                content_type,
                size: Some(body.len() as u64),
            },
            &lazy_body,
        );
        (!lazy_body.searches.is_cut()).then_some(answer)
    };

    // 4. Call the stored procedure. p_query_raw by name (migration 00058): the
    //    email parameters between keep their defaults. The answer by name too
    //    (migration 00090).
    let result: Result<Box<JsonRawValue>, sqlx::Error> = sqlx::query_scalar(
        "SELECT capture_webhook($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, p_query_raw => $11, \
             p_response_status => $12, p_response_rule => $13)",
    )
    .bind(&slug)
    .bind(method.as_str())
    .bind(&req_path)
    .bind(&headers_json)
    .bind(&*body_str)
    .bind(&query_json)
    .bind(&content_type)
    .bind(&ip)
    .bind(received_at)
    .bind(body_raw)
    .bind(uri.query())
    .bind(predicted.as_ref().map(|answer| i32::from(answer.status)))
    .bind(predicted.as_ref().and_then(|answer| answer.rule.as_deref()))
    .fetch_one(&mut *connection)
    .await;
    if takes > SHRINKS {
        sqlx::Connection::shrink_buffers(&mut *connection);
    }
    drop((permit, connection, headers_json, query_json));

    // 5. Map result to HTTP response. The rules and the mock may take several
    //    MB, which nothing counts: they are never held across an await, so
    //    there are only as many as there are threads.
    match result {
        Ok(json) => {
            let mut capture: CaptureResult = match serde_json::from_str(json.get()) {
                Ok(c) => c,
                Err(e) => {
                    let fields: HashMap<&str, &JsonRawValue> =
                        serde_json::from_str(json.get()).unwrap_or_default();
                    let inserted_id: Option<String> = fields
                        .get("request_id")
                        .and_then(|id| serde_json::from_str(id.get()).ok());
                    // The row was inserted but we cannot read the outcome; fail open
                    // (the sender must not retry), but count and log it loudly.
                    metrics::capture_failed("parse");
                    tracing::error!(slug, kind = "parse", error = %e, "failed to parse capture_webhook result");
                    // The sender gets the plain 200, whatever was predicted.
                    if let Some(ref request_id) = inserted_id
                        && predicted != Some(Answer::plain_ok())
                    {
                        correct_answer(&state, request_id, Answer::plain_ok());
                    }
                    return (StatusCode::OK, "OK").into_response();
                }
            };

            drop(json);

            if let Some(ref billing_key) = capture.billing_key {
                state.capture_limiter.remember(&slug, billing_key);
            }

            match capture.status.as_str() {
                "ok" => {
                    metrics::capture_result("ok");

                    // Fire-and-forget signature verification if configured
                    if let Some(ref provider) = capture.signing_provider
                        && let Some(ref encrypted_b64) = capture.signing_secret_encrypted
                        && let Some(ref request_id) = capture.request_id
                    {
                        if let Some(ref encryption_key) = state.config.signing_secret_key {
                            let pool = state.pool.clone();
                            let request_id = request_id.clone();
                            let provider = provider.clone();
                            let encryption_key = *encryption_key;
                            let encrypted_b64 = encrypted_b64.clone();
                            let signing_header = capture.signing_header.clone();
                            let verify_headers = filtered_headers.clone();
                            let verify_body = body.clone();
                            let held = place.clone();
                            // HTTP method is needed by HubSpot (signs method + uri + body + ts).
                            let verify_method = method.as_str().to_string();
                            // The URL as received, for the providers that sign it
                            // (Twilio, Square, HubSpot).
                            let request_url = state.config.webhook_base_url.as_ref().map(|base| {
                                build_verification_request_url(base, uri.path(), uri.query())
                            });

                            tokio::spawn(async move {
                                let _held = held;
                                let secret = match crate::crypto::decrypt_secret_b64(
                                    &encrypted_b64,
                                    &encryption_key,
                                ) {
                                    Ok(s) => s,
                                    Err(e) => {
                                        tracing::error!(request_id, error = %e, "failed to decrypt signing secret");
                                        // Write the error to the request row so the user sees it in the dashboard
                                        let error_json = serde_json::json!({
                                        "code": "decryption_failed",
                                        "message": "Failed to decrypt signing secret. The encryption key may have changed."
                                    }).to_string();
                                        if let Err(db_err) = sqlx::query(
                                        "UPDATE public.requests SET signature_verified = $1, signature_error = $2, signing_provider = $3 WHERE id = $4::uuid"
                                    )
                                    .bind(Some(false))
                                    .bind(Some(&error_json))
                                    .bind(provider.as_str())
                                    .bind(&request_id)
                                    .execute(&pool)
                                    .await {
                                        tracing::error!(request_id, error = %db_err, "failed to persist decryption error to request row");
                                    }
                                        return;
                                    }
                                };

                                let result = if provider == "paypal" {
                                    // PayPal fetches its certificate: async I/O.
                                    crate::verification::verify_signature_async(
                                        &provider,
                                        &secret,
                                        &verify_headers,
                                        &verify_body,
                                        signing_header.as_deref(),
                                        request_url.as_deref(),
                                        Some(verify_method.as_str()),
                                    )
                                    .await
                                } else {
                                    // The rest is CPU only (HMACs over the body, up
                                    // to 8 Ed25519 verifies), kept off the async
                                    // workers that serve captures.
                                    let blocking_provider = provider.clone();
                                    let verified = tokio::task::spawn_blocking(move || {
                                        crate::verification::verify_signature(
                                            &blocking_provider,
                                            &secret,
                                            &verify_headers,
                                            &verify_body,
                                            signing_header.as_deref(),
                                            request_url.as_deref(),
                                            Some(verify_method.as_str()),
                                        )
                                    })
                                    .await;
                                    match verified {
                                        Ok(result) => result,
                                        Err(e) => {
                                            tracing::error!(request_id, error = %e, "signature verification task failed");
                                            // Still record a result, so the row never
                                            // reads as waiting for one.
                                            crate::verification::VerificationResult::Invalid(
                                                crate::verification::SignatureError {
                                                    code: "internal_error",
                                                    received: None,
                                                    timestamp: None,
                                                    header: None,
                                                    message: Some(
                                                        "Signature verification failed on the server."
                                                            .to_string(),
                                                    ),
                                                },
                                            )
                                        }
                                    }
                                };

                                let (verified, error_json, error_provider) = match &result {
                                    crate::verification::VerificationResult::Valid => {
                                        (Some(true), None, Some(provider.as_str()))
                                    }
                                    crate::verification::VerificationResult::Invalid(err) => {
                                        let json = serde_json::to_string(err).unwrap_or_else(|_| {
                                        r#"{"code":"serialization_error","message":"Verification failed but error details could not be serialized"}"#.to_string()
                                    });
                                        (Some(false), Some(json), Some(provider.as_str()))
                                    }
                                    crate::verification::VerificationResult::Skipped(err) => {
                                        let json = serde_json::to_string(err).unwrap_or_else(|_| {
                                        r#"{"code":"serialization_error","message":"Verification skipped but error details could not be serialized"}"#.to_string()
                                    });
                                        (None, Some(json), Some(provider.as_str()))
                                    }
                                };

                                if let Err(e) = sqlx::query(
                                "UPDATE public.requests SET signature_verified = $1, signature_error = $2, signing_provider = $3 WHERE id = $4::uuid"
                            )
                            .bind(verified)
                            .bind(&error_json)
                            .bind(error_provider)
                            .bind(&request_id)
                            .execute(&pool)
                            .await {
                                tracing::error!(request_id, error = %e, "failed to update verification result");
                            }
                            });
                        } else {
                            // Server missing SIGNING_SECRET_KEY — write error so user sees feedback
                            let pool = state.pool.clone();
                            let request_id = request_id.clone();
                            let provider = provider.clone();
                            tokio::spawn(async move {
                                let error_json = serde_json::json!({
                                    "code": "server_not_configured",
                                    "message": "Signature verification is configured but the server encryption key is missing."
                                }).to_string();
                                if let Err(e) = sqlx::query(
                                    "UPDATE public.requests SET signature_verified = $1, signature_error = $2, signing_provider = $3 WHERE id = $4::uuid"
                                )
                                .bind(Some(false))
                                .bind(Some(&error_json))
                                .bind(provider.as_str())
                                .bind(&request_id)
                                .execute(&pool)
                                .await {
                                    tracing::error!(request_id, error = %e, "failed to write server-not-configured error");
                                }
                            });
                        }
                    }

                    let (mut rules, mut mock_response) = read_answers(
                        &slug,
                        capture.response_rules.take(),
                        capture.mock_response.take(),
                    );
                    let parses = answers::parses_body(&rules, mock_response.as_ref());
                    state.capture_limiter.set_parses(&slug, parses);

                    // The next capture of this slug predicts from these rules.
                    state
                        .answers
                        .remember(&slug, Some(&rules), mock_response.as_ref());

                    // A live endpoint: the app answers, not the mock or the
                    // rules, and the row records what it said.
                    if capture.live && state.live.is_none() {
                        super::live::not_configured();
                    }
                    // Unless the edge has been gone for this endpoint past
                    // the grace: then it is answered like any capture
                    // (live.rs, EdgeHealth).
                    let mut relayed = false;
                    if capture.live
                        && let Some(ref live) = state.live
                        && let Some(ref endpoint_id) = capture.endpoint_id
                        && live.relays(endpoint_id)
                    {
                        let limit_key = capture
                            .billing_key
                            .clone()
                            .unwrap_or_else(|| CaptureLimiter::slug_key(&slug));
                        // In a task of its own, so a sender that hangs up
                        // does not stop the row getting the app's answer.
                        let pool = state.pool.clone();
                        let request_id = capture.request_id.clone();
                        // For a relay task that fails before it records.
                        let failed_record = (state.pool.clone(), request_id.clone());
                        let relay_started = std::time::Instant::now();
                        let held = place.clone();
                        // The app may take a while: of the request only what
                        // arrived is kept meanwhile. The rules are read again
                        // if they are needed after all.
                        drop(std::mem::take(&mut body_str));
                        drop(std::mem::take(&mut filtered_headers));
                        drop(std::mem::take(&mut query_params));
                        drop((std::mem::take(&mut _share), _turn.take()));
                        drop((std::mem::take(&mut rules), mock_response.take()));
                        let relay = super::live::spawn_relay(
                            live.clone(),
                            super::live::OwnedLiveRequest {
                                endpoint_id: endpoint_id.clone(),
                                slug: slug.clone(),
                                limit_key,
                                method: method.clone(),
                                rest: super::live::path_after_slug(uri.path()).to_string(),
                                raw_query: uri.query().map(str::to_string),
                                headers: headers.clone(),
                                body: body.clone(),
                                request_id: request_id.clone(),
                                own_worker,
                            },
                            move |record| {
                                drop(held);
                                if let Some(request_id) = request_id {
                                    super::live::record(&pool, &request_id, record);
                                }
                            },
                        );
                        match crate::serve::for_the_sender(relay).await {
                            Ok(Some(response)) => return response,
                            // The edge is gone past the grace: answered and
                            // recorded below, as if not live.
                            Ok(None) => relayed = true,
                            Err(e) => {
                                tracing::error!(error = %e, "live relay task failed");
                                // A 503 with the reason, as every live stand-in
                                // (Cloudflare replaces a 502 with its own page),
                                // recorded on the row, since the task never did.
                                let (response, record) = super::live::relay_failed(relay_started);
                                let (pool, request_id) = failed_record;
                                if let Some(request_id) = request_id {
                                    super::live::record(&pool, &request_id, record);
                                }
                                return response;
                            }
                        }
                    }

                    // It is stored: the plain 200, as before the rules were
                    // saved.
                    let missed = || {
                        metrics::answer("rules_missed");
                        log_busy(&slug, &limit_key, "rules_missed");
                        if let Some(ref request_id) = capture.request_id
                            && predicted != Some(Answer::plain_ok())
                        {
                            correct_answer(&state, request_id, Answer::plain_ok());
                        }
                        (StatusCode::OK, "OK").into_response()
                    };
                    // It needs a turn after a relay, and another one when its
                    // own did not cover that the rules read the body.
                    if relayed || parses && !may_parse {
                        if !may_parse {
                            takes += parsed_takes(&body);
                        }
                        drop(std::mem::take(&mut body_str));
                        drop(std::mem::take(&mut filtered_headers));
                        drop(std::mem::take(&mut query_params));
                        drop((std::mem::take(&mut _share), _turn.take()));
                        let mut turn = state.bodies.try_turn(takes).ok();
                        // Nothing that is not counted is held while it waits:
                        // the rules are dropped, and read again.
                        if relayed || turn.is_none() {
                            drop((std::mem::take(&mut rules), mock_response.take()));
                            // The time of a relay is the app's.
                            let until = if relayed {
                                Instant::now() + wait
                            } else {
                                until
                            };
                            drop(turn.take());
                            let again = read_again(&state, &slug, account, takes, wait);
                            if let Ok(Some((held, stored))) =
                                tokio::time::timeout_at(until.into(), again).await
                            {
                                turn = Some(held.1);
                                _share = held.0;
                                (rules, mock_response) = stored;
                            }
                        }
                        let Some(turn) = turn else {
                            return missed();
                        };
                        _turn = turn;
                        (filtered_headers, query_params, (body_str, _)) = read();
                    }

                    // `Err` when the patterns of the rules take longer.
                    let content_type = (!content_type.is_empty()).then_some(content_type.as_str());
                    let decide = |(mut rules, mock_response): Answers,
                                  headers: &HashMap<String, String>,
                                  query: &HashMap<String, String>,
                                  body_str: &str,
                                  searches: Searches| {
                        let lazy_body = LazyBody::with(body_str, content_type, searches);
                        let ctx = RequestContext {
                            method: method.as_str(),
                            path: &req_path,
                            headers,
                            body: body_str,
                            query,
                            content_type,
                            size: Some(body.len() as u64),
                        };
                        let (decided, rule_index) =
                            answers::decide(&rules, mock_response.as_ref(), &ctx, &lazy_body);
                        if lazy_body.searches.is_cut() {
                            return Err(rules::wanted(&rules, &ctx, &lazy_body));
                        }
                        let mock = match rule_index {
                            Some(index) => Some(rules.swap_remove(index).response),
                            None => mock_response,
                        };
                        let answer = match mock {
                            Some(mock) => mock_answer(
                                mock,
                                &capture,
                                &TemplateRequest {
                                    id: capture.request_id.as_deref().unwrap_or_default(),
                                    method: method.as_str(),
                                    path: &req_path,
                                    headers,
                                    query,
                                    body: &lazy_body,
                                    body_text: body_str,
                                    content_type,
                                    ip: &ip,
                                    size: body.len() as u64,
                                    received_at: &received_at
                                        .to_rfc3339_opts(SecondsFormat::Millis, true),
                                    endpoint_slug: &slug,
                                    endpoint_name: capture.endpoint_name.as_deref(),
                                    uuid: &uuid::Uuid::new_v4().to_string(),
                                    now: &Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
                                    wholes: Default::default(),
                                },
                            ),
                            None => (StatusCode::OK, "OK").into_response(),
                        };
                        Ok((answer, decided))
                    };
                    let searches = Searches::brief(Found::new());
                    if predicted.is_none() {
                        // They did before.
                        searches.end();
                    }
                    let answers = (std::mem::take(&mut rules), mock_response.take());
                    let answered = decide(
                        answers,
                        &filtered_headers,
                        &query_params,
                        &body_str,
                        searches,
                    );
                    let answered = match answered {
                        Ok(answered) => Ok(answered),
                        // Searched for apart from the request, of which only
                        // what arrived and the texts to search are kept.
                        Err(wanted) => {
                            drop(std::mem::take(&mut body_str));
                            drop(std::mem::take(&mut filtered_headers));
                            drop(std::mem::take(&mut query_params));
                            drop((std::mem::take(&mut _share), _turn.take()));
                            let keeps = head + body.len() + wanted.bytes();
                            let searching = state.bodies.searching(account, keeps);
                            drop(place);
                            let until = Instant::now() + SEARCH_WAIT;
                            let again = async {
                                let searching = searching?;
                                let turn = state.bodies.search_turn(account, SEARCH_WAIT).await?;
                                let body = body.clone();
                                let search = tokio::task::spawn_blocking(move || {
                                    let _turn = turn;
                                    wanted.search(&classify_body(&body).0)
                                });
                                let found = search.await.ok()?;
                                let wait = SEARCH_WAIT;
                                let again = read_again(&state, &slug, account, takes, wait).await?;
                                Some((searching, found, again))
                            };
                            let again = tokio::time::timeout_at(until.into(), again);
                            let again = crate::serve::for_the_sender(again).await;
                            let Ok(Some((_searching, (found, cut), (_held, answers)))) = again
                            else {
                                return missed();
                            };
                            let covers = may_parse || relayed || parses;
                            if !covers && answers::parses_body(&answers.0, answers.1.as_ref()) {
                                return missed();
                            }
                            if cut {
                                metrics::answer("patterns_cut");
                                log_cut(&slug);
                            }
                            let (headers, query, (body_str, _)) = read();
                            let searches = Searches::brief(found);
                            decide(answers, &headers, &query, &body_str, searches)
                        }
                    };
                    // Only with rules that were saved meanwhile.
                    let Ok((answer, decided)) = answered else {
                        return missed();
                    };

                    // The row records the status that goes out: a response that
                    // cannot be built is a plain 200, and a 1xx a 500. It is
                    // corrected only when the prediction missed.
                    let sent = Answer {
                        status: answer.status().as_u16(),
                        ..decided
                    };
                    if predicted.as_ref() != Some(&sent)
                        && let Some(ref request_id) = capture.request_id
                    {
                        correct_answer(&state, request_id, sent);
                    }
                    answer
                }
                "not_found" => {
                    state.answers.forget(&slug);
                    metrics::capture_result("not_found");
                    (
                        StatusCode::NOT_FOUND,
                        axum::Json(serde_json::json!({"error": "not_found"})),
                    )
                        .into_response()
                }
                "expired" => {
                    state.answers.forget(&slug);
                    metrics::capture_result("expired");
                    (
                        StatusCode::GONE,
                        axum::Json(serde_json::json!({"error": "expired"})),
                    )
                        .into_response()
                }
                "disabled" => {
                    state.answers.forget(&slug);
                    metrics::capture_result("disabled");
                    disabled_response()
                }
                "quota_exceeded" => {
                    metrics::capture_result("quota_exceeded");
                    if let Some(suppressed) = quota_log_throttle().check(&slug, Instant::now()) {
                        tracing::info!(slug, ip = %ip, suppressed, "quota exceeded");
                    }
                    quota_exceeded_response(
                        capture.billing_key.as_deref(),
                        capture.retry_after,
                        Utc::now(),
                    )
                }
                unknown => {
                    metrics::capture_result("unknown");
                    metrics::capture_failed("unknown_status");
                    tracing::warn!(slug, status = unknown, "unexpected capture_webhook status");
                    (StatusCode::OK, "OK").into_response()
                }
            }
        }
        // Transient DB failures become 503 + Retry-After (sender retries);
        // permanent ones fail open with 200 but are logged and counted.
        Err(e) => capture_failure_response(&slug, &e),
    }
}

/// The 410 a sender gets from an endpoint staff turned off (after a report,
/// or with its account suspended). Gone for good from the sender's side: the
/// endpoint captures nothing more, so a retry would only repeat this.
fn disabled_response() -> Response {
    (
        StatusCode::GONE,
        axum::Json(serde_json::json!({
            "error": "disabled",
            "message": "This endpoint was turned off by webhooks.cc and no longer captures \
                        requests.",
        })),
    )
        .into_response()
}

/// How long a sender is asked to wait when nothing will free a request: a
/// guest endpoint's or an agent sandbox's requests never reset, so this only
/// keeps a sender from retrying in a tight loop.
const QUOTA_BACKOFF_SECS: i64 = 3600;

/// How long an account or team is asked to wait when the database gave no
/// reset time: its period has ended and the reset job has not run yet, which
/// is minutes away, not an hour.
const QUOTA_RESET_PENDING_SECS: i64 = 120;

/// The 429 a sender gets when the quota the capture bills is used up. The
/// `error` code stays `quota_exceeded` for clients that match on it; the
/// message says whose requests ran out (by kind only, never naming the
/// account) and when they come back, and `Retry-After` is always set.
fn quota_exceeded_response(
    billing_key: Option<&str>,
    retry_after_ms: Option<i64>,
    now: chrono::DateTime<Utc>,
) -> Response {
    let kind = billing_key
        .and_then(|key| key.split_once(':'))
        .map(|(kind, _)| kind)
        .unwrap_or("");
    // Zero is a reset under half a second away (the database rounds to whole
    // seconds), not a missing one.
    let retry_after_ms = retry_after_ms.filter(|ms| *ms >= 0);
    let resets_at = retry_after_ms.map(|ms| {
        (now + chrono::TimeDelta::milliseconds(ms)).to_rfc3339_opts(SecondsFormat::Secs, true)
    });
    let resets = resets_at
        .as_ref()
        .map(|at| format!(" They reset at {at}."))
        .unwrap_or_default();
    let message = match kind {
        "team" => format!(
            "The team this endpoint is shared with has used all of its requests for this \
             period, so this request was not captured.{resets} The team's owner can see \
             usage and add requests on the team's page at webhooks.cc."
        ),
        "endpoint" => "This guest endpoint has used all of its requests, so this request was \
                       not captured. A guest endpoint's requests do not reset; a free \
                       account at webhooks.cc gets endpoints whose requests reset every day."
            .to_string(),
        "agent" => "This sandbox endpoint cannot capture more requests: its requests are \
                    used up, or its agent registration has ended. Sandbox requests do not \
                    reset."
            .to_string(),
        _ => format!(
            "The account that owns this endpoint has used all of its requests for this \
             period, so this request was not captured.{resets} The account's owner can \
             see usage, and upgrade or add requests, at webhooks.cc/account/plan."
        ),
    };
    // Rounded up, plus a second: the database rounds the time left to whole
    // seconds, so the sum keeps a sender from coming back before the reset.
    let fallback = match kind {
        "endpoint" | "agent" => QUOTA_BACKOFF_SECS,
        _ => QUOTA_RESET_PENDING_SECS,
    };
    let retry_after_secs = retry_after_ms.map_or(fallback, |ms| (ms + 999) / 1000 + 1);
    let mut body = serde_json::json!({ "error": "quota_exceeded", "message": message });
    if let Some(at) = resets_at {
        body["resetsAt"] = serde_json::Value::String(at);
    }
    let mut response = (StatusCode::TOO_MANY_REQUESTS, axum::Json(body)).into_response();
    if let Ok(val) = axum::http::HeaderValue::from_str(&retry_after_secs.to_string()) {
        response.headers_mut().insert("retry-after", val);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::SocketAddr;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    async fn quota_body(response: Response) -> serde_json::Value {
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    fn retry_after(response: &Response) -> Option<&str> {
        response
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
    }

    #[tokio::test]
    async fn a_turned_off_endpoint_is_gone_and_says_why() {
        let response = disabled_response();
        assert_eq!(response.status(), StatusCode::GONE);
        assert_eq!(retry_after(&response), None);
        let body = quota_body(response).await;
        assert_eq!(body["error"], "disabled");
        let message = body["message"].as_str().unwrap();
        assert!(message.contains("turned off"), "{message}");
        assert!(!message.contains("  "), "{message}");
        assert!(message.is_ascii());
    }

    #[tokio::test]
    async fn an_account_over_quota_hears_when_it_resets_and_where_to_look() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-16T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let response = quota_exceeded_response(Some("user:abc"), Some(90_500), now);
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(retry_after(&response), Some("92"));
        let body = quota_body(response).await;
        assert_eq!(body["error"], "quota_exceeded");
        assert_eq!(body["resetsAt"], "2026-11-16T10:01:30Z");
        let message = body["message"].as_str().unwrap();
        assert!(message.contains("2026-11-16T10:01:30Z"), "{message}");
        assert!(message.contains("webhooks.cc/account/plan"), "{message}");
        assert!(!message.contains("abc"), "{message}");
        assert!(message.is_ascii());
    }

    #[tokio::test]
    async fn a_team_over_quota_points_at_the_team() {
        let now = Utc::now();
        let response = quota_exceeded_response(Some("team:t1"), Some(5_000), now);
        assert_eq!(retry_after(&response), Some("6"));
        let body = quota_body(response).await;
        assert!(body["message"].as_str().unwrap().contains("team's owner"));
        assert!(body["resetsAt"].is_string());
    }

    #[tokio::test]
    async fn a_reset_about_to_happen_is_not_mistaken_for_a_missing_one() {
        let response = quota_exceeded_response(Some("user:u1"), Some(0), Utc::now());
        assert_eq!(retry_after(&response), Some("1"));
        assert!(quota_body(response).await["resetsAt"].is_string());
    }

    #[tokio::test]
    async fn an_account_waiting_for_its_reset_job_retries_in_minutes() {
        for key in ["user:u1", "team:t1"] {
            let response = quota_exceeded_response(Some(key), None, Utc::now());
            assert_eq!(retry_after(&response), Some("120"), "{key}");
        }
    }

    #[tokio::test]
    async fn a_guest_or_sandbox_over_quota_still_gets_retry_after() {
        for key in ["endpoint:e1", "agent:a1"] {
            let response = quota_exceeded_response(Some(key), None, Utc::now());
            assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
            assert_eq!(retry_after(&response), Some("3600"), "{key}");
            let body = quota_body(response).await;
            assert_eq!(body["error"], "quota_exceeded");
            assert!(body.get("resetsAt").is_none(), "{key}");
            assert!(body["message"].as_str().unwrap().contains("do not reset"));
        }
    }

    #[tokio::test]
    async fn every_capture_url_reaches_a_handler() {
        use axum::body::Body;
        use axum::http::Request;
        use axum::routing::any;
        use tower::ServiceExt;

        // The route table main.rs mounts, each handler answering its name.
        let app = capture_routes(any(|| async { "with_path" }), any(|| async { "no_path" }));
        for (uri, expected) in [
            ("/w/acme", "no_path"),
            ("/w/acme/", "no_path"),
            ("/w/acme/?a=1", "no_path"),
            ("/w/acme/hooks/stripe", "with_path"),
            ("/w/acme/hooks/", "with_path"),
        ] {
            let response = app
                .clone()
                .oneshot(Request::post(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{uri}");
            let body = axum::body::to_bytes(response.into_body(), 64)
                .await
                .unwrap();
            assert_eq!(body, expected, "{uri}");
        }
    }

    #[test]
    fn a_mock_whose_response_cannot_be_built_goes_out_as_a_plain_200() {
        // The row records response.status(), so it must say what this sends.
        let mock = MockResponse {
            status: 402,
            body: "no".to_string(),
            headers: HashMap::from([("X Foo".to_string(), "a".to_string())]),
            delay: None,
        };
        assert_eq!(filled(mock.clone(), "", None).status(), StatusCode::OK);
        assert_eq!(mock_status(&mock), StatusCode::OK);
        let fine = MockResponse {
            headers: HashMap::from([("x-ok".to_string(), "a".to_string())]),
            ..mock
        };
        assert_eq!(
            filled(fine.clone(), "", None).status(),
            StatusCode::PAYMENT_REQUIRED
        );
        assert_eq!(mock_status(&fine), StatusCode::PAYMENT_REQUIRED);
        // Headers the builder skips cannot make it fall back.
        let skipped = MockResponse {
            headers: HashMap::from([("bad\nname".to_string(), "a".to_string())]),
            ..fine
        };
        assert_eq!(
            filled(skipped.clone(), "", None).status(),
            StatusCode::PAYMENT_REQUIRED
        );
        assert_eq!(mock_status(&skipped), StatusCode::PAYMENT_REQUIRED);
        // A 1xx cannot end a response: every one goes out as 500, 101 included.
        for status in [100, 101, 102, 103, 199] {
            let informational = MockResponse {
                status,
                ..skipped.clone()
            };
            assert_eq!(
                filled(informational.clone(), "", None).status(),
                StatusCode::INTERNAL_SERVER_ERROR
            );
            assert_eq!(
                mock_status(&informational),
                StatusCode::INTERNAL_SERVER_ERROR
            );
        }
    }

    /// What `mock` answers a request with this body, for the account "user:a".
    fn filled(mock: MockResponse, body: &str, content_type: Option<&str>) -> Response {
        let headers = HashMap::from([("x-event".to_string(), "order.paid".to_string())]);
        let query = HashMap::from([("page".to_string(), "2".to_string())]);
        let lazy = LazyBody::new(body, content_type);
        let capture = serde_json::json!({"status": "ok", "billing_key": "user:a"});
        mock_answer(
            mock,
            &serde_json::from_str(&capture.to_string()).unwrap(),
            &TemplateRequest {
                id: "req_1",
                method: "POST",
                path: "/orders",
                headers: &headers,
                query: &query,
                body: &lazy,
                body_text: body,
                content_type,
                ip: "203.0.113.7",
                size: body.len() as u64,
                received_at: "2026-01-01T00:00:00.000Z",
                endpoint_slug: "acme",
                endpoint_name: None,
                uuid: "u",
                now: "n",
                wholes: Default::default(),
            },
        )
    }

    async fn text_of(answer: Response) -> String {
        let body = axum::body::to_bytes(answer.into_body(), usize::MAX).await;
        String::from_utf8(body.unwrap().to_vec()).unwrap()
    }

    #[tokio::test]
    async fn mock_response_placeholders_are_filled_in() {
        let mock = MockResponse {
            status: 201,
            body: r#"{"id": "{{ json.id }}", "echo": {{ json }}, "page": "{{ query.page }}"}"#
                .to_string(),
            headers: HashMap::from([
                ("x-request-id".to_string(), "{{ id }}".to_string()),
                (
                    "x-event".to_string(),
                    "{{ headers.X-Event | upper }}".to_string(),
                ),
            ]),
            delay: None,
        };
        let out = filled(mock, r#"{"id":"o\"1","n":1.0}"#, Some("application/json"));
        assert_eq!(out.headers()["x-request-id"], "req_1");
        assert_eq!(out.headers()["x-event"], "ORDER.PAID");
        assert_eq!(out.status(), 201);
        assert_eq!(
            text_of(out).await,
            r#"{"id": "o\"1", "echo": {"id":"o\"1","n":1}, "page": "2"}"#
        );
    }

    #[tokio::test]
    async fn mock_response_without_placeholders_is_unchanged() {
        let mock = MockResponse {
            status: 200,
            body: "{{ name }} and {{ }}".to_string(),
            headers: HashMap::new(),
            delay: None,
        };
        let out = filled(mock, "", None);
        assert_eq!(text_of(out).await, "{{ name }} and {{ }}");
    }

    #[test]
    fn an_answer_says_whose_it_is_and_how_long_it_waits() {
        for (delay, millis) in [(None, 0), (Some(5), 5), (Some(MAX_DELAY_MS + 1), 30_000)] {
            let mock = MockResponse {
                status: 200,
                body: String::new(),
                headers: HashMap::new(),
                delay,
            };
            let out = filled(mock, "", None);
            let mocked = out.extensions().get::<Mocked>().unwrap();
            assert_eq!(mocked.account, "user:a");
            assert_eq!(mocked.delay.as_millis(), millis);
        }
    }

    #[test]
    fn the_headers_of_an_answer_have_a_limit_together() {
        let of = |many: usize, value: &str| {
            let header = |n: usize| (format!("x-{n:05}"), value.to_string());
            let mock = MockResponse {
                status: 201,
                body: "a".to_string(),
                headers: (0..many).map(header).collect(),
                delay: None,
            };
            let out = filled(mock, &"b".repeat(8000), None);
            assert_eq!(out.status(), 201);
            assert!(head_bytes(out.headers()) < MAX_MOCK_HEAD);
            out.headers().len()
        };
        assert_eq!(of(7, "{{ body }}"), 7);
        assert_eq!(metrics::counted_here(), "");
        assert_eq!(of(1000, "{{ body }}"), 7);
        assert_eq!(metrics::counted_here(), "answer.headers_cut=1");
        // Empty ones take memory too.
        assert_eq!(of(200, ""), 200);
        assert_eq!(of(40_000, ""), MAX_MOCK_HEAD / (HEADER + 7));
        // One that is not sent, but was filled in, counts.
        assert_eq!(of(1000, "{{ body }}{{ body }}"), 0);
        assert_eq!(metrics::counted_here(), "answer.headers_cut=2");
    }

    #[test]
    fn a_filled_in_header_with_a_line_break_cannot_add_a_header() {
        let mock = MockResponse {
            status: 200,
            body: String::new(),
            headers: HashMap::from([("x-echo".to_string(), "{{ body }}".to_string())]),
            delay: None,
        };
        let response = filled(mock, "a\r\nset-cookie: x=1", Some("text/plain"));
        assert_eq!(response.headers()["x-echo"], "a%0D%0Aset-cookie: x=1");
        assert!(response.headers().get("set-cookie").is_none());
    }

    #[test]
    fn filled_in_header_values_stay_ascii() {
        // A non-ASCII header value fails the whole mock (a plain 200), so
        // truncate ends with dots and other characters are percent-encoded.
        let mock = MockResponse {
            status: 201,
            body: String::new(),
            headers: HashMap::from([
                (
                    "x-short".to_string(),
                    "{{ json.name | truncate: 6 }}".to_string(),
                ),
                ("x-name".to_string(), "{{ json.name }}".to_string()),
            ]),
            delay: None,
        };
        let response = filled(
            mock,
            r#"{"name":"Zo\u00eb Lindqvist"}"#,
            Some("application/json"),
        );
        assert_eq!(response.status(), StatusCode::CREATED);
        assert_eq!(response.headers()["x-short"], "Zo%C3%AB...");
        assert_eq!(response.headers()["x-name"], "Zo%C3%AB Lindqvist");
    }

    #[test]
    fn valid_slugs() {
        assert!(is_valid_slug("abc"));
        assert!(is_valid_slug("my-endpoint"));
        assert!(is_valid_slug("test_123"));
        assert!(is_valid_slug("A"));
        assert!(is_valid_slug(&"a".repeat(50)));
    }

    #[test]
    fn invalid_slugs() {
        assert!(!is_valid_slug(""));
        assert!(!is_valid_slug(&"a".repeat(51)));
        assert!(!is_valid_slug("has space"));
        assert!(!is_valid_slug("has/slash"));
        assert!(!is_valid_slug("has.dot"));
    }

    #[test]
    fn real_ip_extraction() {
        use axum::http::HeaderValue;

        // cf-connecting-ip takes priority
        let mut headers = HeaderMap::new();
        headers.insert("cf-connecting-ip", HeaderValue::from_static("1.2.3.4"));
        headers.insert("x-real-ip", HeaderValue::from_static("5.6.7.8"));
        assert_eq!(real_ip(&headers), "1.2.3.4");

        // Falls back to x-real-ip
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", HeaderValue::from_static("5.6.7.8"));
        assert_eq!(real_ip(&headers), "5.6.7.8");

        // Falls back to x-forwarded-for (first IP)
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("9.10.11.12, 13.14.15.16"),
        );
        assert_eq!(real_ip(&headers), "9.10.11.12");

        // Empty when no headers
        let headers = HeaderMap::new();
        assert_eq!(real_ip(&headers), "");

        // Rejects malicious IP values
        let mut headers = HeaderMap::new();
        headers.insert(
            "cf-connecting-ip",
            HeaderValue::from_static("<script>alert(1)</script>"),
        );
        assert_eq!(real_ip(&headers), "");
    }

    #[test]
    fn worker_marks_are_stripped_only_for_our_own_zones() {
        let mut headers = HeaderMap::new();
        headers.insert("cf-worker", HeaderValue::from_static("Proxy.Example.com"));
        headers.insert("cf-ew-via", HeaderValue::from_static("15"));
        headers.insert("x-custom", HeaderValue::from_static("hello"));
        let ours = vec!["proxy.example.com".to_string()];

        // The zone matches: the marks are ours.
        let own = from_own_worker(&headers, &ours);
        assert!(own);
        let filtered = filter_headers(&headers, own);
        assert!(!filtered.contains_key("cf-worker"));
        assert!(!filtered.contains_key("cf-ew-via"));
        assert_eq!(filtered.get("x-custom").unwrap(), "hello");

        // Another zone's Worker: the sender's own headers, kept.
        let other = vec!["acme.example".to_string()];
        let own = from_own_worker(&headers, &other);
        assert!(!own);
        let filtered = filter_headers(&headers, own);
        assert_eq!(filtered.get("cf-worker").unwrap(), "Proxy.Example.com");
        assert_eq!(filtered.get("cf-ew-via").unwrap(), "15");

        // No zones configured: nothing matches.
        assert!(!from_own_worker(&headers, &[]));
        // No CF-Worker at all: not ours either.
        assert!(!from_own_worker(&HeaderMap::new(), &ours));
    }

    #[test]
    fn header_filtering_keeps_non_ascii_values_via_lossy_decoding() {
        let mut headers = HeaderMap::new();
        // Valid UTF-8 but not visible ASCII: HeaderValue::to_str() rejects it.
        headers.insert(
            "x-utf8",
            HeaderValue::from_bytes("caf\u{e9}".as_bytes()).unwrap(),
        );
        // Invalid UTF-8 obs-text byte: must be kept with U+FFFD, not dropped.
        headers.insert("x-latin1", HeaderValue::from_bytes(b"caf\xe9").unwrap());
        // Proxy headers are still filtered even with odd bytes.
        headers.insert("cf-ray", HeaderValue::from_bytes(b"\xff").unwrap());

        let filtered = filter_headers(&headers, false);
        assert_eq!(filtered.get("x-utf8").unwrap(), "caf\u{e9}");
        assert_eq!(filtered.get("x-latin1").unwrap(), "caf\u{FFFD}");
        assert!(!filtered.contains_key("cf-ray"));
    }

    #[test]
    fn header_filtering_joins_duplicates_in_wire_order() {
        let mut headers = HeaderMap::new();
        headers.append("x-dup", HeaderValue::from_static("first"));
        headers.append("x-dup", HeaderValue::from_static("second"));
        headers.append("x-dup", HeaderValue::from_static("third"));
        headers.append("x-single", HeaderValue::from_static("only"));
        // Cookie is the RFC exception: multiple Cookie lines fold with "; ".
        headers.append("cookie", HeaderValue::from_static("a=1"));
        headers.append("cookie", HeaderValue::from_static("b=2"));
        // Duplicate proxy headers are filtered entirely.
        headers.append("x-forwarded-for", HeaderValue::from_static("1.1.1.1"));
        headers.append("x-forwarded-for", HeaderValue::from_static("2.2.2.2"));

        let filtered = filter_headers(&headers, false);
        assert_eq!(filtered.get("x-dup").unwrap(), "first, second, third");
        assert_eq!(filtered.get("x-single").unwrap(), "only");
        assert_eq!(filtered.get("cookie").unwrap(), "a=1; b=2");
        assert!(!filtered.contains_key("x-forwarded-for"));
    }

    #[test]
    fn strip_nul_borrows_when_clean() {
        let clean = "no nul here";
        match strip_nul(clean) {
            Cow::Borrowed(s) => assert_eq!(s, clean),
            Cow::Owned(_) => panic!("expected Borrowed for a clean string"),
        }
        assert!(matches!(strip_nul(""), Cow::Borrowed("")));
    }

    #[test]
    fn strip_nul_replaces_every_nul_with_replacement_char() {
        match strip_nul("a\0b") {
            Cow::Owned(s) => assert_eq!(s, "a\u{FFFD}b"),
            Cow::Borrowed(_) => panic!("expected Owned when a NUL is present"),
        }
        assert_eq!(
            strip_nul("\0start\0middle\0end\0").as_ref(),
            "\u{FFFD}start\u{FFFD}middle\u{FFFD}end\u{FFFD}"
        );
        assert_eq!(strip_nul("\0\0\0").as_ref(), "\u{FFFD}\u{FFFD}\u{FFFD}");
        // Result never contains a NUL
        assert!(!strip_nul("x\0y\0z").contains('\0'));
    }

    /// `taken` is what was measured, or up to half as much again.
    #[track_caller]
    fn covers(taken: usize, measured_kb: usize) {
        assert!(taken >= measured_kb * 1024, "{taken} < {measured_kb} KB");
        assert!(taken <= measured_kb * 1536, "{taken}, {measured_kb} KB");
    }

    #[test]
    fn insert_takes_covers_what_was_measured() {
        // Measured with bodies of 1 MB, in KB.
        const MB: usize = 1024 * 1024;
        covers(insert_takes(&[b'q'; MB]), 2_456);
        covers(insert_takes("\"\\\n\u{1}".repeat(MB / 4).as_bytes()), 2_456);
        covers(insert_takes(&[0; MB]), 11_256);
        covers(insert_takes(&[0xFF; MB]), 15_356);
        let every_byte: Vec<u8> = (0..MB).map(|i| i as u8).collect();
        assert!(insert_takes(&every_byte) >= 10_236 * 1024);
        // The same with what serde_json takes for it, in a rule.
        let list = |item: &str| format!("[{}0]", item.repeat(MB / item.len()));
        let insert_takes = |body: &[u8]| insert_takes(body) + parsed_takes(body);
        covers(insert_takes(list("0,").as_bytes()), 113_076);
        covers(insert_takes(list("[0],").as_bytes()), 135_576);
        covers(insert_takes(list("[[[0]]],").as_bytes()), 146_876);
        covers(insert_takes(list("{\"a\":0},").as_bytes()), 83_376);
        covers(insert_takes(list("\"a\",").as_bytes()), 65_976);
        // A form may start like JSON.
        let form = parsed_takes("a&".repeat(1_000).as_bytes());
        assert_eq!(
            parsed_takes(format!("[{}", "a&".repeat(1_000)).as_bytes()),
            form
        );
    }

    /// The capture routes on a server of their own, and a database that never
    /// answers. The slug "known" is the account "user:1"'s.
    async fn served() -> (SocketAddr, AppState, TcpListener) {
        let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let database = format!("postgres://a@{}/a", silent.local_addr().unwrap());
        let mut state = crate::mail::handlers::tests::test_state(false);
        state.pool = sqlx::PgPool::connect_lazy(&database).unwrap();
        state.capture_limiter.remember("known", "user:1");
        let routes = axum::routing::any(handle_webhook_no_path);
        let app = capture_routes(routes.clone(), routes);
        let app = crate::handlers::bodies::limited(app, state.bodies.clone(), 1 << 20)
            .with_state(state.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(crate::serve::serve(listener, app, std::future::pending()));
        (address, state, silent)
    }

    async fn send(address: SocketAddr, request: &str) -> TcpStream {
        let mut sender = TcpStream::connect(address).await.unwrap();
        sender.write_all(request.as_bytes()).await.unwrap();
        sender
    }

    /// What the sender reads until the server closes the connection.
    async fn answer(sender: &mut TcpStream) -> String {
        let mut answer = String::new();
        let read = sender.read_to_string(&mut answer);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), read).await;
        answer.to_lowercase()
    }

    #[tokio::test]
    async fn a_sender_hears_to_come_again_while_it_still_sends() {
        const HEAD: &str = "POST /w/known HTTP/1.1\r\ncontent-length: 1000000\r\n";
        let (address, state, _silent) = served().await;
        let full = state.bodies.fill("user:1");
        // One that has sent some of its body, and one that asks first.
        let mut sender = send(address, &format!("{HEAD}\r\n{}", "a".repeat(10_000))).await;
        for _ in 0..99 {
            let more = sender.write_all(&[b'a'; 10_000]).await;
            more.expect("the connection was closed too early");
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }
        let mut asks = send(address, &format!("{HEAD}expect: 100-continue\r\n\r\n")).await;
        for sender in [&mut sender, &mut asks] {
            sender.shutdown().await.unwrap();
            let answer = answer(sender).await;
            assert!(answer.contains("http/1.1 503"), "{answer}");
            assert!(answer.contains("retry-after: 5"), "{answer}");
        }
        assert_eq!(metrics::counted_here(), "capture_failed.no_room=2");
        // Another account's is taken.
        state.capture_limiter.remember("other", "user:2");
        let other = "POST /w/other HTTP/1.1\r\ncontent-length: 2\r\n\r\n{}";
        let before = state.bodies.arrived();
        let _other = send(address, other).await;
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(state.bodies.arrived() > before);
        assert_eq!(metrics::counted_here(), "");
        drop(full);
    }

    #[tokio::test]
    async fn a_request_counts_while_its_account_is_looked_up() {
        let (address, state, _silent) = served().await;
        let pairs = "a&".repeat(8_000);
        let made_up = format!("POST /w/made-up?{pairs} HTTP/1.1\r\ncontent-length: 2\r\n\r\n{{}}");
        let _waits = send(address, &made_up).await;
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        // For what arrived, not for the map it becomes.
        let arrived = state.bodies.arrived();
        assert!((48_000..120_000).contains(&arrived), "{arrived}");
        let _full = state.bodies.fill_lookups("");
        let mut sender = send(address, &made_up).await;
        sender.shutdown().await.unwrap();
        assert!(answer(&mut sender).await.contains("503"));
        assert_eq!(metrics::counted_here(), "capture_failed.no_room=1");
        // Another sender's still waits.
        let other = made_up.replacen("\r\n", "\r\ncf-connecting-ip: 192.0.2.1\r\n", 1);
        let before = state.bodies.arrived();
        let _waits_too = send(address, &other).await;
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(state.bodies.arrived() > before);
    }

    thread_local! {
        /// How many requests were stored without an answer.
        static STORED_WITHOUT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    /// A database that answers every query with `result`, a `jsonb`.
    async fn answering(result: serde_json::Value) -> sqlx::PgPool {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let database = format!("postgres://a@{}/a", listener.local_addr().unwrap());
        fn message(kind: u8, parts: &[&[u8]]) -> Vec<u8> {
            let part = parts.concat();
            let length = (part.len() as i32 + 4).to_be_bytes();
            [&[kind], &length[..], &part].concat()
        }
        async fn body(client: &mut TcpStream) -> Option<Vec<u8>> {
            let length = client.read_i32().await.ok()?;
            let mut body = vec![0; length as usize - 4];
            client.read_exact(&mut body).await.ok().map(|_| body)
        }
        async fn serve(mut client: TcpStream, row: Vec<u8>) -> Option<()> {
            let ready = message(b'Z', &[b"I"]);
            body(&mut client).await?;
            let hello = [message(b'R', &[&[0; 4]]), ready.clone()].concat();
            client.write_all(&hello).await.ok()?;
            let mut parameters = Vec::new();
            loop {
                let kind = client.read_u8().await.ok()?;
                let sent = body(&mut client).await?;
                let answer = match kind {
                    b'P' => {
                        // After the statement's name and its text.
                        let types = sent.splitn(3, |b| *b == 0).nth(2)?;
                        parameters = types.to_vec();
                        message(b'1', &[])
                    }
                    b'D' => {
                        let column = [&b"a\0"[..], &[0; 6], &3802_i32.to_be_bytes()];
                        let column = [&column.concat()[..], &[0xFF; 6], &[0, 1]].concat();
                        let row = message(b'T', &[&[0, 1], &column]);
                        [message(b't', &[&parameters]), row].concat()
                    }
                    b'B' => {
                        // Neither a status nor a rule, before the format of
                        // what is asked for.
                        if sent.ends_with(&[&[0xFF; 8][..], &[0, 1, 0, 1]].concat()) {
                            STORED_WITHOUT.set(STORED_WITHOUT.get() + 1);
                        }
                        message(b'2', &[])
                    }
                    b'E' => [row.clone(), message(b'C', &[b"SELECT 1\0"])].concat(),
                    b'S' => ready.clone(),
                    b'Q' => [message(b'I', &[]), ready.clone()].concat(),
                    b'C' => message(b'3', &[]),
                    _ => Vec::new(),
                };
                client.write_all(&answer).await.ok()?;
            }
        }
        let value = format!("\u{1}{result}");
        let length = (value.len() as i32).to_be_bytes();
        let row = message(b'D', &[&[0, 1], &length, value.as_bytes()]);
        tokio::spawn(async move {
            while let Ok((client, _)) = listener.accept().await {
                tokio::spawn(serve(client, row.clone()));
            }
        });
        let options = sqlx::postgres::PgPoolOptions::new().max_connections(1);
        options
            .connect_lazy(&format!("{database}?sslmode=disable"))
            .unwrap()
    }

    #[test]
    fn a_stored_mock_or_rule_that_cannot_be_read_is_left_out() {
        let raw = |json: serde_json::Value| JsonRawValue::from_string(json.to_string()).ok();
        let rule = serde_json::json!({
            "conditions": [{ "field": "method", "op": "eq", "value": "POST" }],
            "response": { "status": 201, "unknown": [[], {}] },
        });
        let rules = serde_json::json!([{ "conditions": 1 }, rule, 7]);
        let (rules, mock) = read_answers("a", raw(rules), raw(serde_json::json!({ "body": 1 })));
        assert!(mock.is_none());
        let read: Vec<_> = rules
            .iter()
            .map(|r| (r.position, r.response.status))
            .collect();
        assert_eq!(read, [(1, 201)]);
        let (rules, mock) = read_answers("a", raw(rule), raw(serde_json::json!({ "status": 204 })));
        assert_eq!((rules.len(), mock.unwrap().status), (0, 204));
        assert!(read_answers("a", None, None).0.is_empty());
    }

    /// A receiver whose database says that `known` is live or not, and that a
    /// rule reads its bodies, which no capture has told yet.
    async fn with_new_rules(live: bool) -> AppState {
        let condition =
            serde_json::json!({ "field": "body_path", "op": "eq", "path": "a", "value": "1" });
        with_rule(live, "and", vec![condition]).await
    }

    /// The same for a rule with these conditions.
    async fn with_rule(live: bool, logic: &str, conditions: Vec<serde_json::Value>) -> AppState {
        let mut state = crate::mail::handlers::tests::test_state(false);
        state.capture_limiter.remember("known", "user:1");
        state.capture_limiter.set_parses("known", false);
        state.pool = answering(serde_json::json!({
            "status": "ok",
            "billing_key": "user:1",
            "endpoint_id": "ep_1",
            "live": live,
            "response_rules": [{
                "name": "Paid",
                "enabled": true,
                "logic": logic,
                "conditions": conditions,
                "response": { "status": 418, "body": "short", "headers": {} },
            }],
        }))
        .await;
        state
    }

    /// Posts what those rules need a turn for. It has to be answered soon.
    async fn answer_by_rules(state: &AppState) -> (StatusCode, String) {
        let filler = "0,".repeat(60_000);
        let body = format!("{{\"a\":1,\"b\":[{filler}0]}}");
        let target = WebhookTarget {
            slug: "known".into(),
            path: String::new(),
            uri: "/w/known".parse().unwrap(),
        };
        let headers = HeaderMap::new();
        let request = capture(state.clone(), Method::POST, target, headers, body.into());
        let soon = std::time::Duration::from_secs(8);
        let answer = tokio::time::timeout(soon, request).await.unwrap();
        (answer.status(), text_of(answer).await)
    }

    #[tokio::test]
    async fn a_body_is_parsed_in_a_turn_that_covers_it_when_the_rules_are_new() {
        let state = with_new_rules(false).await;
        let by_the_rule = (StatusCode::IM_A_TEAPOT, "short".to_string());
        // The second time they are in the cache, but not yet when the turn is
        // counted.
        for _ in 0..2 {
            state.capture_limiter.set_parses("known", false);
            assert_eq!(answer_by_rules(&state).await, by_the_rule);
        }
        assert_eq!(metrics::counted_here(), "capture.ok=2");
        // It waits for one, without the rules.
        state.capture_limiter.set_parses("known", false);
        let others = state.bodies.fill_turns();
        let pause = std::time::Duration::from_millis(500);
        let (answered, ()) = tokio::join!(answer_by_rules(&state), async {
            tokio::time::sleep(pause).await;
            drop(others);
        });
        assert_eq!(answered, by_the_rule);
        assert_eq!(metrics::counted_here(), "capture.ok=1");
        // Not longer than a request may wait for all of this together, which
        // is a second here.
        state.capture_limiter.set_parses("known", false);
        let others = state.bodies.fill_turns();
        let slots = state.capture_limiter.acquire_many("user:1", 4, pause);
        let slots = slots.await.unwrap();
        let began = Instant::now();
        let (answered, ()) = tokio::join!(answer_by_rules(&state), async {
            tokio::time::sleep(pause).await;
            drop(slots);
        });
        let waited = began.elapsed().as_millis();
        assert!((900..1400).contains(&waited), "{waited}");
        assert_eq!(answered, (StatusCode::OK, "OK".to_string()));
        let counted = metrics::counted_here();
        assert_eq!(counted, "answer.rules_missed=1 capture.ok=1");
        // The next one is counted before.
        drop(others);
        assert_eq!(answer_by_rules(&state).await, by_the_rule);
        assert_eq!(state.bodies.at_work(), 0);
    }

    /// Conditions that take longer than a brief search, of which the last holds.
    fn long_patterns() -> Vec<serde_json::Value> {
        let patterns = (2..=20).map(|i| format!("(?:[0-9]|,0){{{i}}}[^0]*[1-9]x"));
        let body = patterns.chain(["(?s)^.*0]}$".to_string()]);
        let body =
            body.map(|value| serde_json::json!({ "field": "body", "op": "regex", "value": value }));
        body.collect()
    }

    #[tokio::test]
    async fn patterns_that_take_long_are_searched_in_a_turn_of_their_own() {
        let mut conditions = long_patterns();
        let last = conditions.last_mut().unwrap();
        *last = serde_json::json!(
            { "field": "body_path", "op": "regex", "path": "b", "value": r"^\[(0,)+0\]$" }
        );
        let state = with_rule(false, "or", conditions).await;
        let by_the_rule = (StatusCode::IM_A_TEAPOT, "short".to_string());
        assert_eq!(answer_by_rules(&state).await, by_the_rule);
        // While another request of the account's is searched it waits, and
        // holds nothing that requests need to be stored.
        let second = std::time::Duration::from_secs(1);
        let turn = state.bodies.search_turn("user:1", second).await;
        assert!(turn.is_some());
        let mut answer = std::pin::pin!(answer_by_rules(&state));
        let early = tokio::time::timeout(second * 3 / 2, &mut answer).await;
        assert!(early.is_err());
        assert_eq!((state.bodies.at_work(), state.bodies.arrived()), (0, 0));
        drop(turn);
        assert_eq!(answer.await, by_the_rule);
        assert_eq!(metrics::counted_here(), "capture.ok=2");
        // The rules were known for the second, so it was stored without a guess.
        assert_eq!(STORED_WITHOUT.get(), 1);
        // Two at a time, and one for an account.
        let short = second / 10;
        let search_turn = |account| state.bodies.search_turn(account, short);
        let _one = search_turn("user:1").await.unwrap();
        assert!(search_turn("user:1").await.is_none());
        let _two = search_turn("user:2").await.unwrap();
        assert!(search_turn("user:3").await.is_none());
        // Without room to wait it is answered as if there were no rules.
        let room = std::iter::from_fn(|| state.bodies.searching("user:1", 64 * 1024));
        let _full: Vec<_> = room.collect();
        let plain = (StatusCode::OK, "OK".to_string());
        assert_eq!(answer_by_rules(&state).await, plain);
        assert_eq!(
            metrics::counted_here(),
            "answer.rules_missed=1 capture.ok=1"
        );
    }

    #[test]
    fn patterns_past_what_an_endpoint_may_have_never_match() {
        let any = serde_json::json!({ "field": "body", "op": "regex", "value": "" });
        let post = serde_json::json!({ "field": "method", "op": "eq", "value": "POST" });
        let response = serde_json::json!({ "status": 201, "body": "", "headers": {} });
        let rule = |conditions: &[&serde_json::Value]| serde_json::json!({ "logic": "and", "conditions": conditions, "response": response });
        let mut rules = vec![rule(&[&any; 10]); 5];
        rules.extend([rule(&[&any]), rule(&[&post])]);
        let rules = serde_json::value::to_raw_value(&rules).unwrap();
        let (rules, _) = read_answers("known", Some(rules), None);
        let none = HashMap::new();
        let ctx = RequestContext {
            method: "POST",
            path: "/",
            headers: &none,
            body: "",
            query: &none,
            content_type: None,
            size: Some(0),
        };
        let body = LazyBody::new("", None);
        assert_eq!(rules::matching_rule(&rules, &ctx, &body), Some(0));
        assert_eq!(rules::matching_rule(&rules[4..], &ctx, &body), Some(0));
        assert_eq!(rules::matching_rule(&rules[5..], &ctx, &body), Some(1));
        assert_eq!(metrics::counted_here(), "answer.patterns_cut=1");
    }

    #[tokio::test]
    async fn rules_are_read_again_when_a_live_relay_finds_no_edge() {
        use super::super::live::{EdgeHealth, LiveConfig, LiveRelay};
        let mut state = with_new_rules(true).await;
        let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay = LiveRelay::new(LiveConfig {
            relay_url: format!("http://{}", closed.local_addr().unwrap()),
            secret: "s3cret".into(),
            max_inflight_per_account: 16,
            max_inflight_total: 256,
            public_host: None,
            public_https: true,
        });
        drop(closed);
        let zero = std::time::Duration::ZERO;
        state.live = Some(relay.with_health(EdgeHealth::new(zero, zero, 16)).into());
        for _ in 0..2 {
            let (status, body) = answer_by_rules(&state).await;
            assert_eq!((status.as_u16(), &*body), (418, "short"));
        }
        // The time that the relay took does not count when it waits for a turn.
        state.capture_limiter.set_parses("known", false);
        let others = state.bodies.fill_turns();
        let (answered, ()) = tokio::join!(answer_by_rules(&state), async {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            drop(others);
        });
        assert_eq!(answered.0, StatusCode::IM_A_TEAPOT);
        assert_eq!(state.bodies.at_work(), 0);
    }

    #[tokio::test]
    async fn slugs_nobody_has_share_one_place() {
        let (address, state, _silent) = served().await;
        // Its lookup fails at once.
        state.pool.close().await;
        let _full = state.bodies.fill("slug:");
        let made_up = "POST /w/made-up HTTP/1.1\r\ncontent-length: 2\r\n\r\n{}";
        let mut sender = send(address, made_up).await;
        sender.shutdown().await.unwrap();
        assert!(answer(&mut sender).await.contains("503"));
        assert_eq!(metrics::counted_here(), "capture_failed.no_room=1");
    }

    #[tokio::test]
    async fn bodies_wait_for_their_turn_as_they_arrived() {
        let (address, state, _silent) = served().await;
        let body = "\u{1}".repeat(1_000_000);
        let request = format!("POST /w/known HTTP/1.1\r\ncontent-length: 1000000\r\n\r\n{body}");
        let mut senders = Vec::new();
        for _ in 0..8 {
            senders.push(send(address, &request).await);
        }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        // All of them are here, and four may be stored at once. They stay
        // when their senders leave, and take no less.
        for _ in 0..2 {
            let arrived = state.bodies.arrived();
            assert!((8_000_000..8_400_000).contains(&arrived), "{arrived}");
            let each = insert_takes(body.as_bytes()) + parsed_takes(body.as_bytes());
            let at_work = state.bodies.at_work();
            assert!((4 * each..4 * each + 4_000).contains(&at_work), "{at_work}");
            senders.clear();
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    }

    #[tokio::test]
    async fn large_bodies_leave_turns_to_others_and_slots_to_small_ones() {
        let (address, state, _silent) = served().await;
        state.capture_limiter.remember("other", "user:2");
        let post = async |slug: &str, body: &[u8]| {
            let length = body.len();
            let head = format!("POST /w/{slug} HTTP/1.1\r\ncontent-length: {length}\r\n\r\n");
            let mut sender = send(address, &head).await;
            sender.write_all(body).await.unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            (sender, state.bodies.at_work())
        };
        let binary = vec![0xFF; 1_000_000];
        let mut senders = Vec::new();
        for _ in 0..5 {
            senders.push(post("known", &binary).await);
        }
        let three = senders[4].1;
        assert_eq!(three / insert_takes(&binary), 3);
        // The fourth slot is still free.
        let slot = std::time::Duration::ZERO;
        assert!(
            state
                .capture_limiter
                .acquire("user:1", slot)
                .await
                .is_some()
        );
        let (_other, all) = post("other", &binary).await;
        assert_eq!(all / insert_takes(&binary), 4);
    }

    #[tokio::test]
    async fn a_request_counts_for_its_head_and_only_while_it_can_arrive() {
        let (address, state, _silent) = served().await;
        let pairs = "a&".repeat(30_000);
        let request = format!("POST /w/known?{pairs} HTTP/1.1\r\ncontent-length: 9\r\n\r\nhalf");
        let sender = send(address, &request).await;
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(state.bodies.arrived() > 180_000);
        drop(sender);
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert_eq!(state.bodies.arrived(), 0);
    }

    #[tokio::test]
    async fn a_body_over_the_limit_gets_a_413_however_it_is_sent() {
        let (address, state, _silent) = served().await;
        let body = "a".repeat(3 << 20);
        let post = "POST /w/known HTTP/1.1\r\nhost: a\r\n";
        let chunked = "transfer-encoding: chunked";
        for request in [
            format!("{post}content-length: {}\r\n\r\n{body}", body.len()),
            format!(
                "{post}{chunked}\r\n\r\n{:x}\r\n{body}\r\n0\r\n\r\n",
                body.len()
            ),
        ] {
            // The second is only answered when all of the first was read.
            let mut sender = send(address, &request.repeat(2)).await;
            sender
                .write_all(b"GET /w/not.a.slug HTTP/1.1\r\nconnection: close\r\n\r\n")
                .await
                .unwrap();
            assert_eq!(answer(&mut sender).await.matches("http/1.1 413").count(), 2);
        }
        assert_eq!(state.bodies.arrived(), 0);
    }

    #[tokio::test]
    async fn a_request_with_a_large_head_ends_its_connection() {
        use tower::ServiceExt;
        let state = crate::mail::handlers::tests::test_state(false);
        let routes = axum::routing::any(handle_webhook_no_path);
        let app = capture_routes(routes.clone(), routes).with_state(state);
        for (query, header, ends) in [
            (30_000, 0, false),
            (33_000, 0, true),
            (0, 30_000, false),
            (0, 33_000, true),
            (17_000, 17_000, true),
        ] {
            let uri = format!("/w/not.a.slug?{}", "q".repeat(query));
            let request = axum::http::Request::get(uri).header("x-a", "a".repeat(header));
            let request = request.body(axum::body::Body::empty()).unwrap();
            let answer = app.clone().oneshot(request).await.unwrap();
            assert_eq!(answer.status(), StatusCode::BAD_REQUEST);
            assert_eq!(answer.headers().contains_key("connection"), ends);
        }
    }

    #[test]
    fn head_takes_covers_what_was_measured() {
        // Measured, in KB.
        let headers = |count: usize, value: &[u8]| {
            let mut headers = HeaderMap::new();
            for i in 0..count {
                let name = axum::http::HeaderName::try_from(format!("x-h{i}")).unwrap();
                headers.insert(name, HeaderValue::from_bytes(value).unwrap());
            }
            headers
        };
        let none = HeaderMap::new();
        covers(head_takes("/", None, &headers(12, &[b'"'; 30_000])), 2_310);
        covers(head_takes("/", None, &headers(12, &[0xFF; 30_000])), 4_350);
        covers(head_takes("/", None, &headers(90, &[0xFF; 1_000])), 1_170);
        let pairs: Vec<String> = (0..5_500).map(|i| format!("k{i}=%FF")).collect();
        covers(head_takes("/", Some(&pairs.join("&")), &none), 2_020);
        let short: Vec<String> = (0..9_000).map(|i| format!("{i:x}")).collect();
        covers(head_takes("/", Some(&short.join("&")), &none), 2_700);
        // Just past a doubling of the map.
        let doubled: Vec<String> = (0..7_300).map(|i| format!("{i:x}")).collect();
        covers(head_takes("/", Some(&doubled.join("&")), &none), 2_380);
        let nuls: Vec<String> = (0..4_500).map(|i| format!("{i:x}%00=%00")).collect();
        covers(head_takes("/", Some(&nuls.join("&")), &none), 1_770);
        covers(head_takes("/", Some(&"%01".repeat(20_000)), &none), 510);
        covers(head_takes(&"p".repeat(60_000), None, &none), 430);
    }

    #[test]
    fn a_query_is_read_as_a_map() {
        let read = query_params("a=1&b=%20x+y&a=2&c&&%00=%FF&d=e=f");
        let expected = [
            ("a", "2"),
            ("b", " x y"),
            ("c", ""),
            ("\u{FFFD}", "\u{FFFD}"),
            ("d", "e=f"),
        ];
        assert_eq!(read, expected.map(|(k, v)| (k.into(), v.into())).into());
        assert!(query_params("").is_empty());
    }

    #[test]
    fn classify_body_valid_utf8_without_nul_has_no_raw_copy() {
        let (text, raw) = classify_body(b"{\"hello\":\"world\"}");
        assert_eq!(text, "{\"hello\":\"world\"}");
        assert!(raw.is_none());

        let (text, raw) = classify_body("caf\u{e9} \u{1F389}".as_bytes());
        assert_eq!(text, "caf\u{e9} \u{1F389}");
        assert!(raw.is_none());

        let (text, raw) = classify_body(b"");
        assert_eq!(text, "");
        assert!(raw.is_none());
    }

    #[test]
    fn classify_body_valid_utf8_with_nul_keeps_raw_and_replaces_nul() {
        let input = b"abc\0def\0";
        let (text, raw) = classify_body(input);
        assert_eq!(text, "abc\u{FFFD}def\u{FFFD}");
        assert!(!text.contains('\0'));
        assert_eq!(raw, Some(&input[..]));
    }

    #[test]
    fn classify_body_invalid_utf8_keeps_raw_and_lossy_text() {
        let input = b"\xff\xfe binary \0 payload";
        let (text, raw) = classify_body(input);
        assert_eq!(raw, Some(&input[..]));
        assert!(text.contains('\u{FFFD}'));
        assert!(text.contains("binary"));
        assert!(text.contains("payload"));
        // NUL inside an invalid-UTF-8 body is also replaced (lossy alone keeps it)
        assert!(!text.contains('\0'));
    }

    #[test]
    fn sanitize_query_strips_nul_from_keys_and_values() {
        let clean: HashMap<String, String> = HashMap::from([("a".to_string(), "1".to_string())]);
        assert_eq!(sanitize_query(clean.clone()), clean);

        let dirty: HashMap<String, String> = HashMap::from([
            ("k\0ey".to_string(), "v\0al".to_string()),
            ("plain".to_string(), "ok".to_string()),
        ]);
        let cleaned = sanitize_query(dirty);
        assert_eq!(cleaned.get("k\u{FFFD}ey").unwrap(), "v\u{FFFD}al");
        assert_eq!(cleaned.get("plain").unwrap(), "ok");
        assert!(
            cleaned
                .iter()
                .all(|(k, v)| !k.contains('\0') && !v.contains('\0'))
        );
    }

    #[test]
    fn sanitize_query_joins_values_when_sanitized_keys_collide() {
        // "k\0ey" and "k\u{FFFD}ey" both sanitise to "k\u{FFFD}ey": neither value
        // may be dropped, and the order is by original key ("\0" sorts first),
        // so the result does not depend on HashMap iteration order.
        let dirty: HashMap<String, String> = HashMap::from([
            ("k\u{FFFD}ey".to_string(), "second".to_string()),
            ("k\0ey".to_string(), "first".to_string()),
        ]);
        let cleaned = sanitize_query(dirty);
        assert_eq!(cleaned.len(), 1);
        assert_eq!(cleaned.get("k\u{FFFD}ey").unwrap(), "first, second");
    }

    #[test]
    fn sqlstate_transient_classes() {
        // Transient: connection, transaction rollback, resources, operator intervention, system
        assert!(sqlstate_is_transient("08006")); // connection_failure
        assert!(sqlstate_is_transient("08003")); // connection_does_not_exist
        assert!(sqlstate_is_transient("28P01")); // invalid_password
        assert!(sqlstate_is_transient("40001")); // serialization_failure
        assert!(sqlstate_is_transient("40P01")); // deadlock_detected
        assert!(sqlstate_is_transient("53300")); // too_many_connections
        assert!(sqlstate_is_transient("53200")); // out_of_memory
        assert!(sqlstate_is_transient("57P01")); // admin_shutdown
        assert!(sqlstate_is_transient("57014")); // query_canceled (statement_timeout)
        assert!(sqlstate_is_transient("58030")); // io_error

        // Permanent: data, integrity, syntax/privilege, and anything unexpected
        assert!(!sqlstate_is_transient("22021")); // character_not_in_repertoire (NUL byte)
        assert!(!sqlstate_is_transient("22P05")); // untranslatable_character
        assert!(!sqlstate_is_transient("23505")); // unique_violation
        assert!(!sqlstate_is_transient("42501")); // insufficient_privilege
        assert!(!sqlstate_is_transient("42883")); // undefined_function
        assert!(!sqlstate_is_transient("P0001")); // raise_exception
        assert!(!sqlstate_is_transient("XX000")); // internal_error
        assert!(!sqlstate_is_transient(""));
        assert!(!sqlstate_is_transient("4"));
    }

    #[test]
    fn classify_db_error_transient_variants() {
        assert_eq!(
            classify_db_error(&sqlx::Error::PoolTimedOut),
            DbFailure::Transient
        );
        assert_eq!(
            classify_db_error(&sqlx::Error::PoolClosed),
            DbFailure::Transient
        );
        assert_eq!(
            classify_db_error(&sqlx::Error::WorkerCrashed),
            DbFailure::Transient
        );
        let io = std::io::Error::new(std::io::ErrorKind::ConnectionReset, "reset by peer");
        assert_eq!(
            classify_db_error(&sqlx::Error::Io(io)),
            DbFailure::Transient
        );
        assert_eq!(
            classify_db_error(&sqlx::Error::Protocol("unexpected message".into())),
            DbFailure::Transient
        );
        let tls: Box<dyn std::error::Error + Send + Sync> = Box::new(std::io::Error::other("tls"));
        assert_eq!(
            classify_db_error(&sqlx::Error::Tls(tls)),
            DbFailure::Transient
        );
    }

    #[test]
    fn classify_db_error_permanent_variants() {
        assert_eq!(
            classify_db_error(&sqlx::Error::RowNotFound),
            DbFailure::Permanent
        );
        assert_eq!(
            classify_db_error(&sqlx::Error::ColumnNotFound("status".into())),
            DbFailure::Permanent
        );
        let decode: Box<dyn std::error::Error + Send + Sync> =
            Box::new(std::io::Error::other("bad json"));
        assert_eq!(
            classify_db_error(&sqlx::Error::Decode(decode)),
            DbFailure::Permanent
        );
        assert_eq!(
            classify_db_error(&sqlx::Error::TypeNotFound {
                type_name: "jsonb".into()
            }),
            DbFailure::Permanent
        );
        assert_eq!(
            sqlstate_of(&sqlx::Error::PoolTimedOut),
            None,
            "non-database errors carry no SQLSTATE"
        );
    }

    #[test]
    fn capture_failure_response_transient_is_503_with_retry_after() {
        let response = capture_failure_response("abc", &sqlx::Error::PoolTimedOut);
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            response.headers().get("retry-after").unwrap(),
            TRANSIENT_RETRY_AFTER_SECS
        );
    }

    #[test]
    fn capture_failure_response_permanent_fails_open_with_200() {
        let response = capture_failure_response("abc", &sqlx::Error::RowNotFound);
        assert_eq!(response.status(), StatusCode::OK);
        assert!(response.headers().get("retry-after").is_none());
    }

    #[test]
    fn mock_response_blocks_security_headers() {
        let mock = MockResponse {
            status: 200,
            body: "test".to_string(),
            headers: HashMap::from([
                ("content-type".to_string(), "text/plain".to_string()),
                (
                    "set-cookie".to_string(),
                    "session=abc; HttpOnly".to_string(),
                ),
                (
                    "strict-transport-security".to_string(),
                    "max-age=31536000".to_string(),
                ),
                (
                    "content-security-policy".to_string(),
                    "default-src 'self'".to_string(),
                ),
                ("Transfer-Encoding".to_string(), "chunked".to_string()),
                ("Content-Length".to_string(), "9".to_string()),
                ("x-custom".to_string(), "allowed".to_string()),
            ]),
            delay: None,
        };

        let response = filled(mock.clone(), "", None);
        let headers = response.headers();
        assert!(headers.get("content-type").is_some());
        assert!(headers.get("x-custom").is_some());
        assert!(headers.get("set-cookie").is_none());
        assert!(headers.get("strict-transport-security").is_none());
        assert!(headers.get("content-security-policy").is_none());
        assert!(headers.get("transfer-encoding").is_none());
        assert!(headers.get("content-length").is_none());
    }

    #[test]
    fn mock_response_blocks_crlf_injection() {
        let mock = MockResponse {
            status: 200,
            body: "test".to_string(),
            headers: HashMap::from([
                ("good-header".to_string(), "safe-value".to_string()),
                (
                    "bad-header".to_string(),
                    "value\r\nInjected: header".to_string(),
                ),
                ("bad\r\nkey".to_string(), "value".to_string()),
            ]),
            delay: None,
        };

        let response = filled(mock.clone(), "", None);
        let headers = response.headers();
        assert!(headers.get("good-header").is_some());
        assert!(headers.get("bad-header").is_none());
    }

    #[test]
    fn verification_url_is_the_path_as_received() {
        // No trailing slash, no query: nothing is added.
        assert_eq!(
            build_verification_request_url("https://go.webhooks.cc", "/w/abc123", None),
            "https://go.webhooks.cc/w/abc123"
        );
        // A trailing slash is part of the URL the provider signed.
        assert_eq!(
            build_verification_request_url("https://go.webhooks.cc", "/w/abc123/", None),
            "https://go.webhooks.cc/w/abc123/"
        );
        assert_eq!(
            build_verification_request_url("https://go.webhooks.cc", "/w/abc123/hooks/", None),
            "https://go.webhooks.cc/w/abc123/hooks/"
        );
        // Percent-escapes and the slug's case stay as sent.
        assert_eq!(
            build_verification_request_url(
                "https://go.webhooks.cc/",
                "/w/Abc123/hub%3Aspot/a%20b",
                Some("next=%2Fdone")
            ),
            "https://go.webhooks.cc/w/Abc123/hub%3Aspot/a%20b?next=%2Fdone"
        );
        // A bare `?` was sent, so it was signed.
        assert_eq!(
            build_verification_request_url("https://go.webhooks.cc", "/w/abc123", Some("")),
            "https://go.webhooks.cc/w/abc123?"
        );
    }

    #[tokio::test]
    async fn the_handlers_see_the_raw_path_for_the_verification_url() {
        use axum::body::Body;
        use axum::http::Request;
        use axum::routing::any;
        use tower::ServiceExt;

        // What handle_webhook and handle_webhook_no_path build the URL from.
        async fn echo(OriginalUri(uri): OriginalUri) -> String {
            build_verification_request_url("https://go.webhooks.cc", uri.path(), uri.query())
        }
        let app = capture_routes(any(echo), any(echo));
        for uri in [
            "/w/acme",
            "/w/acme/",
            "/w/acme/?a=1",
            "/w/acme/hooks/a%20b/",
            "/w/acme/hub%3Aspot?next=%2Fdone",
        ] {
            let response = app
                .clone()
                .oneshot(Request::post(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            let body = axum::body::to_bytes(response.into_body(), 256)
                .await
                .unwrap();
            assert_eq!(body, format!("https://go.webhooks.cc{uri}"), "{uri}");
        }
    }
}
