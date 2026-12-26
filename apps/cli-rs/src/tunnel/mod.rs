use anyhow::Result;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use std::collections::HashMap;
use std::time::Instant;

use crate::api::ApiClient;
use crate::types::{CapturedRequest, EmailFormat, ForwardResult, RenderedEmail};
use crate::util::body::resolve_body;

/// Headers that are always stripped from forwarded requests (security + hop-by-hop).
const SENSITIVE_HEADERS: &[&str] = &[
    "authorization",
    "content-length",
    "cookie",
    "set-cookie",
    "x-api-key",
    "proxy-authorization",
    "x-auth-token",
    "x-access-token",
];

/// Proxy/infrastructure headers stripped to avoid duplication.
const PROXY_HEADERS: &[&str] = &[
    "cdn-loop",
    "cf-connecting-ip",
    "cf-ipcountry",
    "cf-ray",
    "cf-visitor",
    "cf-warp-tag-id",
    "true-client-ip",
    "via",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-port",
    "x-forwarded-proto",
    "x-forwarded-scheme",
    "x-real-ip",
];

/// Shown when a captured email reaches a tunnel that skips emails (`--no-email`).
pub const EMAIL_SKIPPED: &str = "skipped (--no-email)";

/// How the tunnel delivers captured emails. An email is a message sent to an
/// address, not an HTTP request, so the API renders it first (as webhooks.cc's
/// email JSON or the way a mail provider posts it) and the tunnel posts that.
#[derive(Clone, Default)]
pub struct EmailOptions {
    pub format: EmailFormat,
    /// Appended to the target like a webhook's path; `None` posts to the target itself.
    pub path: Option<String>,
    /// Signs the Mailgun form; sent to the API only with `EmailFormat::Mailgun`.
    pub mailgun_signing_key: Option<String>,
}

impl std::fmt::Debug for EmailOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EmailOptions")
            .field("format", &self.format)
            .field("path", &self.path)
            .field(
                "mailgun_signing_key",
                &self.mailgun_signing_key.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

impl EmailOptions {
    /// The key to render with: only a Mailgun form is signed.
    pub fn signing_key(&self) -> Option<&str> {
        self.mailgun_signing_key
            .as_deref()
            .filter(|key| self.format == EmailFormat::Mailgun && !key.is_empty())
    }
}

pub struct Tunnel {
    http: reqwest::Client,
    target_base: String,
    extra_headers: HashMap<String, String>,
    /// The client that renders emails and how to post them; `None` skips emails.
    emails: Option<(ApiClient, EmailOptions)>,
}

impl Tunnel {
    pub fn new(
        target_base: String,
        extra_headers: HashMap<String, String>,
    ) -> anyhow::Result<Self> {
        let http = crate::tls::http_client()
            .timeout(std::time::Duration::from_secs(30))
            .build()?;

        Ok(Self {
            http,
            target_base,
            extra_headers,
            emails: None,
        })
    }

    /// Deliver captured emails too, rendered through `client` as `options`
    /// say. Without this the tunnel skips them.
    pub fn with_emails(mut self, client: ApiClient, options: EmailOptions) -> Self {
        self.emails = Some((client, options));
        self
    }

    /// Forward a captured request to the local target. Returns the result.
    pub async fn forward(&self, req: &CapturedRequest) -> ForwardResult {
        if req.is_email() {
            return self.forward_email(req).await;
        }

        let start = Instant::now();
        let target_url = build_target_url(&self.target_base, req);

        let method: reqwest::Method = req.method.parse().unwrap_or(reqwest::Method::GET);

        let mut headers = HeaderMap::new();
        for (key, value) in &req.headers {
            let lower = key.to_lowercase();
            if should_filter_header(&lower) {
                continue;
            }
            insert_header(&mut headers, key, value);
        }

        // Add extra user-specified headers
        for (key, value) in &self.extra_headers {
            insert_header(&mut headers, key, value);
        }

        // Inject signature verification headers when verification was performed
        if let Some(verified) = req.signature_verified {
            if let Ok(val) = HeaderValue::from_str(if verified { "true" } else { "false" }) {
                headers.insert(HeaderName::from_static("x-signature-verified"), val);
            }
            if let Some(ref provider) = req.signing_provider
                && let Ok(val) = HeaderValue::from_str(provider)
            {
                headers.insert(HeaderName::from_static("x-signature-provider"), val);
            }
            if !verified && let Some(ref error) = req.signature_error {
                // Extract just the error code from JSON (e.g., "mismatch") since
                // full JSON contains chars invalid in HTTP header values
                let code = serde_json::from_str::<serde_json::Value>(error)
                    .ok()
                    .and_then(|v| v.get("code").and_then(|c| c.as_str().map(String::from)))
                    .unwrap_or_else(|| "unknown".to_string());
                if let Ok(val) = HeaderValue::from_str(&code) {
                    headers.insert(HeaderName::from_static("x-signature-error"), val);
                }
            }
        }

        let mut builder = self.http.request(method, &target_url).headers(headers);

        if let Some(bytes) = resolve_body(req.body_raw.as_deref(), req.body.as_deref()) {
            builder = builder.body(bytes);
        }

        finish(start, builder.send().await).await
    }

    /// Render a captured email through the API and post it to the target.
    async fn forward_email(&self, req: &CapturedRequest) -> ForwardResult {
        let Some((client, options)) = &self.emails else {
            return failed(Instant::now(), EMAIL_SKIPPED.to_string());
        };
        let start = Instant::now();
        let rendered = match client
            .render_email(&req.id, options.format, options.signing_key())
            .await
        {
            Ok(rendered) => rendered,
            Err(e) => return failed(start, format!("could not render the email: {e:#}")),
        };
        // The duration shown is the local server's, as for HTTP requests.
        let start = Instant::now();
        match self.email_request(options, &rendered) {
            Ok(request) => finish(start, self.http.execute(request).await).await,
            Err(e) => failed(start, format!("{e:#}")),
        }
    }

    /// The request that posts a rendered email: its method and body, the
    /// content type and user agent the API gave, then the `-H` headers, which
    /// win as they do for HTTP requests.
    pub fn email_request(
        &self,
        options: &EmailOptions,
        rendered: &RenderedEmail,
    ) -> anyhow::Result<reqwest::Request> {
        let body = rendered.body_bytes()?;
        let method = rendered.method.parse().unwrap_or(reqwest::Method::POST);
        let mut headers = HeaderMap::new();
        for (key, value) in &rendered.headers {
            if !should_filter_header(&key.to_lowercase()) {
                insert_header(&mut headers, key, value);
            }
        }
        for (key, value) in &self.extra_headers {
            insert_header(&mut headers, key, value);
        }
        let url = email_target_url(&self.target_base, options.path.as_deref());
        Ok(self
            .http
            .request(method, url)
            .headers(headers)
            .body(body)
            .build()?)
    }
}

/// Where emails go: the target itself, or `path` appended to it like a
/// webhook's path. An email has no path of its own (its `path` is the
/// recipient address).
pub fn email_target_url(base: &str, path: Option<&str>) -> String {
    match path {
        Some(path) => join_path(base, path),
        None => base.to_string(),
    }
}

fn insert_header(headers: &mut HeaderMap, key: &str, value: &str) {
    if let (Ok(name), Ok(val)) = (
        HeaderName::from_bytes(key.as_bytes()),
        HeaderValue::from_str(value),
    ) {
        headers.insert(name, val);
    }
}

fn failed(start: Instant, error: String) -> ForwardResult {
    ForwardResult {
        success: false,
        status_code: None,
        duration: start.elapsed(),
        error: Some(error),
    }
}

async fn finish(start: Instant, response: reqwest::Result<reqwest::Response>) -> ForwardResult {
    match response {
        Ok(resp) => {
            let status_code = resp.status().as_u16();
            let _ = resp.bytes().await; // consume body
            ForwardResult {
                success: true,
                status_code: Some(status_code),
                duration: start.elapsed(),
                error: None,
            }
        }
        Err(e) => failed(start, e.to_string()),
    }
}

fn should_filter_header(lower: &str) -> bool {
    if SENSITIVE_HEADERS.contains(&lower) {
        return true;
    }
    for prefix in PROXY_HEADERS {
        if lower == *prefix || lower.starts_with(&format!("{prefix}-")) {
            return true;
        }
    }
    // Also filter cf-* headers
    lower.starts_with("cf-")
}

/// The captured path and query added to `base`. The query is stored apart from
/// the path: as it was sent when the server says so, otherwise from its parameters,
/// which hold one value a name.
pub fn build_target_url(base: &str, req: &CapturedRequest) -> String {
    let mut url = join_path(base, &crate::util::url::encode_path(&req.path));
    if let Some(raw) = &req.query_raw {
        url.push('?');
        url.push_str(raw);
    } else if !req.query_params.is_empty() {
        let qs: Vec<String> = req
            .query_params
            .iter()
            .map(|(k, v)| {
                format!(
                    "{}={}",
                    crate::util::url::encode(k),
                    crate::util::url::encode(v)
                )
            })
            .collect();
        url.push('?');
        url.push_str(&qs.join("&"));
    }
    url
}

/// Appends a captured path to the target base. A path without a leading slash
/// gets one, so it can never become part of the host: `http://localhost:8080`
/// followed by `user@example.com` would otherwise send the request to
/// example.com.
pub fn join_path(base: &str, path: &str) -> String {
    let base = base.trim_end_matches('/');
    if path.is_empty() || path.starts_with('/') {
        format!("{base}{path}")
    } else {
        format!("{base}/{path}")
    }
}

/// Parse a target ("8080", "8080/api/webhooks", "localhost:8080",
/// "127.0.0.1:8080/api" or "http://localhost:8080/api") into the URL that
/// captures are posted to.
pub fn parse_target(target: &str) -> Result<String> {
    let (local, path) = crate::share::parse_local_target(target)?;
    Ok(format!("{}{path}", local.http_base()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_target_with_path() {
        assert_eq!(
            parse_target("3000/api/webhooks").unwrap(),
            "http://localhost:3000/api/webhooks"
        );
    }

    #[test]
    fn test_parse_target_takes_hosts_on_this_machine() {
        assert_eq!(
            parse_target("localhost:3000").unwrap(),
            "http://localhost:3000"
        );
        assert_eq!(
            parse_target("127.0.0.1:3000/api").unwrap(),
            "http://127.0.0.1:3000/api"
        );
        assert_eq!(
            parse_target("http://localhost:3000/hooks").unwrap(),
            "http://localhost:3000/hooks"
        );
        assert_eq!(parse_target("[::1]:3000").unwrap(), "http://[::1]:3000");
        assert!(parse_target("https://localhost:3000").is_err());
        assert!(parse_target("example.com:80").is_err());
    }

    fn captured(path: &str) -> CapturedRequest {
        serde_json::from_value(serde_json::json!({
            "id": "r1", "endpointId": "e1", "method": "GET", "path": path, "receivedAt": 0
        }))
        .unwrap()
    }

    #[test]
    fn test_build_target_url_keeps_the_host_for_paths_without_a_slash() {
        let url = build_target_url("http://localhost:8080", &captured("acme+run@mailhooks.cc"));
        assert_eq!(url, "http://localhost:8080/acme+run@mailhooks.cc");
        assert_eq!(
            reqwest::Url::parse(&url).unwrap().host_str(),
            Some("localhost")
        );
        assert_eq!(
            join_path("http://localhost:8080/", ""),
            "http://localhost:8080"
        );
        assert_eq!(
            join_path("http://localhost:8080/api", "/hook"),
            "http://localhost:8080/api/hook"
        );
    }

    #[test]
    fn the_target_url_encodes_the_path_and_never_leaves_the_base() {
        for (path, url) in [
            ("/a#b", "/base/a%23b?x=1"),
            ("/a?b", "/base/a%3Fb?x=1"),
            ("/a b", "/base/a%20b?x=1"),
            ("/100%", "/base/100%25?x=1"),
            ("/\u{e6}/v1:run@x", "/base/%C3%A6/v1:run@x?x=1"),
            ("/../admin", "/base/admin?x=1"),
            ("/a/./../../b/", "/base/a/b/?x=1"),
            ("/..\\admin", "/base/..%5Cadmin?x=1"),
            ("/%2e%2e/admin", "/base/%252e%252e/admin?x=1"),
            ("/..", "/base?x=1"),
            ("/", "/base/?x=1"),
        ] {
            let mut request = captured(path);
            request.query_raw = Some("x=1".into());
            let built = build_target_url("http://localhost:3000/base", &request);
            assert_eq!(built, format!("http://localhost:3000{url}"), "{path}");
            // The URL parser changes nothing, so this is what is requested.
            assert_eq!(reqwest::Url::parse(&built).unwrap().as_str(), built);
        }
    }

    #[test]
    fn the_target_url_has_the_query_as_sent_or_rebuilt_in_a_stable_order() {
        let mut request = captured("/hook");
        request.query_params = [("b", "1"), ("c", ""), ("a", "x y&z")]
            .map(|(k, v)| (k.into(), v.into()))
            .into();
        request.query_raw = Some("b=1&a=x+y&a=2&c".into());
        let url = build_target_url("http://localhost:8080", &request);
        assert_eq!(url, "http://localhost:8080/hook?b=1&a=x+y&a=2&c");
        request.query_raw = None;
        let url = build_target_url("http://localhost:8080", &request);
        assert_eq!(url, "http://localhost:8080/hook?a=x%20y%26z&b=1&c=");
    }

    #[test]
    fn test_parse_target_large_port() {
        assert_eq!(parse_target("65535").unwrap(), "http://localhost:65535");
        assert!(parse_target("65536").is_err());
    }

    #[test]
    fn test_filter_all_sensitive_headers() {
        for h in &[
            "authorization",
            "cookie",
            "set-cookie",
            "x-api-key",
            "proxy-authorization",
            "x-auth-token",
            "x-access-token",
        ] {
            assert!(should_filter_header(h), "should filter: {h}");
        }
    }

    #[test]
    fn test_filter_all_proxy_headers() {
        for h in &[
            "cdn-loop",
            "cf-connecting-ip",
            "cf-ray",
            "x-forwarded-for",
            "x-forwarded-proto",
            "x-real-ip",
            "via",
            "true-client-ip",
        ] {
            assert!(should_filter_header(h), "should filter: {h}");
        }
    }

    #[test]
    fn test_passthrough_normal_headers() {
        for h in &[
            "content-type",
            "accept",
            "x-custom-header",
            "user-agent",
            "x-request-id",
        ] {
            assert!(!should_filter_header(h), "should pass through: {h}");
        }
    }
}

#[cfg(test)]
mod email_tests {
    use super::*;

    fn rendered(content_type: &str, body: &str) -> RenderedEmail {
        let mut headers = HashMap::new();
        headers.insert("content-type".into(), content_type.into());
        headers.insert(
            "user-agent".into(),
            "webhooks.cc (+https://webhooks.cc/docs/forwarding)".into(),
        );
        RenderedEmail {
            format: "json".into(),
            method: "POST".into(),
            headers,
            body: body.into(),
            body_encoding: None,
        }
    }

    #[test]
    fn email_request_posts_the_rendered_body_to_the_target_itself() {
        let tunnel = Tunnel::new("http://localhost:3000/api/email".into(), HashMap::new()).unwrap();
        let rendered = rendered("application/json", r#"{"type":"email.received"}"#);
        let request = tunnel
            .email_request(&EmailOptions::default(), &rendered)
            .unwrap();
        assert_eq!(request.method(), reqwest::Method::POST);
        assert_eq!(request.url().as_str(), "http://localhost:3000/api/email");
        assert_eq!(request.headers()["content-type"], "application/json");
        assert_eq!(
            request.headers()["user-agent"],
            "webhooks.cc (+https://webhooks.cc/docs/forwarding)"
        );
        assert_eq!(
            request.body().and_then(|b| b.as_bytes()),
            Some(rendered.body.as_bytes())
        );
    }

    #[test]
    fn email_request_keeps_the_boundary_and_lets_extra_headers_win() {
        let mut extra = HashMap::new();
        extra.insert("X-Acme-Env".into(), "dev".into());
        extra.insert("User-Agent".into(), "acme-tests".into());
        let tunnel = Tunnel::new("http://localhost:3000".into(), extra).unwrap();
        let mut rendered = rendered("multipart/form-data; boundary=acme42", "--acme42\r\n");
        rendered.method = String::new();
        rendered
            .headers
            .insert("authorization".into(), "Bearer x".into());
        let options = EmailOptions {
            format: EmailFormat::Sendgrid,
            path: Some("inbound/sendgrid".into()),
            mailgun_signing_key: None,
        };
        let request = tunnel.email_request(&options, &rendered).unwrap();
        assert_eq!(
            request.method(),
            reqwest::Method::POST,
            "no method means POST"
        );
        assert_eq!(
            request.url().as_str(),
            "http://localhost:3000/inbound/sendgrid"
        );
        assert_eq!(
            request.headers()["content-type"],
            "multipart/form-data; boundary=acme42"
        );
        assert_eq!(request.headers()["user-agent"], "acme-tests");
        assert_eq!(request.headers()["x-acme-env"], "dev");
        assert!(request.headers().get("authorization").is_none());
    }

    #[test]
    fn only_a_mailgun_form_is_signed() {
        let mut options = EmailOptions {
            format: EmailFormat::Mailgun,
            path: None,
            mailgun_signing_key: Some("key-acme".into()),
        };
        assert_eq!(options.signing_key(), Some("key-acme"));
        options.format = EmailFormat::Postmark;
        assert_eq!(options.signing_key(), None);
        options.format = EmailFormat::Mailgun;
        options.mailgun_signing_key = Some(String::new());
        assert_eq!(options.signing_key(), None);
    }

    #[test]
    fn email_options_debug_redacts_the_signing_key() {
        let options = EmailOptions {
            format: EmailFormat::Mailgun,
            path: None,
            mailgun_signing_key: Some("key-acme-secret".into()),
        };
        let debug = format!("{options:?}");
        assert!(!debug.contains("key-acme-secret"), "{debug}");
        assert!(debug.contains("[REDACTED]"));
    }
}

/// End-to-end: a fake API renders the email, a fake local server receives it.
#[cfg(test)]
mod email_live_tests {
    use super::*;
    use axum::Json;
    use axum::Router;
    use axum::extract::{Path, Request, State};
    use axum::http::StatusCode;
    use axum::response::{IntoResponse, Response};
    use axum::routing::post;
    use std::sync::{Arc, Mutex};

    struct Delivery {
        method: String,
        path: String,
        headers: axum::http::HeaderMap,
        body: Vec<u8>,
    }

    #[derive(Default)]
    struct Seen {
        /// Each render call: the request id, its Authorization header and its body.
        renders: Vec<(String, Option<String>, serde_json::Value)>,
        deliveries: Vec<Delivery>,
    }

    type Shared = Arc<Mutex<Seen>>;

    async fn render(
        State(seen): State<Shared>,
        Path(id): Path<String>,
        headers: axum::http::HeaderMap,
        Json(body): Json<serde_json::Value>,
    ) -> Response {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .map(String::from);
        seen.lock()
            .unwrap()
            .renders
            .push((id.clone(), auth, body.clone()));
        if id == "gone" {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "not_found" })),
            )
                .into_response();
        }
        let format = body["format"].as_str().unwrap_or("").to_string();
        let content_type = match format.as_str() {
            "mailgun" => "application/x-www-form-urlencoded",
            "sendgrid" => "multipart/form-data; boundary=acme42",
            _ => "application/json",
        };
        let mut answer = serde_json::json!({
            "format": format,
            "method": "POST",
            "headers": {
                "content-type": content_type,
                "user-agent": "webhooks.cc (+https://webhooks.cc/docs/forwarding)",
            },
            "body": format!("{id} as {format}"),
        });
        // A server that knows bodyEncoding answers the exact bytes, a binary
        // file part among them; one from before it ("old-*") ignores it.
        if body["bodyEncoding"] == "base64" && !id.starts_with("old") {
            use base64::Engine;
            answer["body"] = base64::engine::general_purpose::STANDARD
                .encode(binary_form(&id, &format))
                .into();
            answer["bodyEncoding"] = "base64".into();
        }
        Json(answer).into_response()
    }

    /// A form whose file part is a PNG header: bytes that are not UTF-8.
    fn binary_form(id: &str, format: &str) -> Vec<u8> {
        let mut bytes = format!("{id} as {format}\r\n").into_bytes();
        bytes.extend_from_slice(b"\x89PNG\r\n\x1a\n\x00\xff\xfe");
        bytes
    }

    async fn local_target(State(seen): State<Shared>, request: Request) -> StatusCode {
        let (parts, body) = request.into_parts();
        let bytes = axum::body::to_bytes(body, 1024 * 1024).await.unwrap();
        seen.lock().unwrap().deliveries.push(Delivery {
            method: parts.method.to_string(),
            path: parts.uri.to_string(),
            headers: parts.headers,
            body: bytes.to_vec(),
        });
        StatusCode::ACCEPTED
    }

    /// One server for both: the API under /api, the local target everywhere else.
    async fn start_server() -> (String, Shared) {
        let seen = Shared::default();
        let app = Router::new()
            .route("/api/requests/{id}/render", post(render))
            .fallback(local_target)
            .with_state(seen.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://127.0.0.1:{}", addr.port()), seen)
    }

    fn client(base: &str) -> ApiClient {
        let mut client = ApiClient::new(Some(base), Some(base)).unwrap();
        client.set_token("test-token".into());
        client
    }

    /// As the stream delivers an email: kind set, the recipient as the path.
    fn email(id: &str) -> CapturedRequest {
        let json = format!(
            r#"{{"_id":"{id}","endpointId":"ep","method":"EMAIL","path":"acme+run@mailhooks.cc","headers":{{"subject":"Your code"}},"body":"Subject: Your code\r\n\r\nYour code is 482913","queryParams":{{}},"ip":"192.0.2.1","size":48,"receivedAt":1,"kind":"email"}}"#
        );
        serde_json::from_str(&json).unwrap()
    }

    #[tokio::test]
    async fn sends_a_request_to_its_path_and_query_under_the_target() {
        let (base, seen) = start_server().await;
        let mut request = email("r1");
        request.kind = None;
        request.path = "/../a b#c".into();
        request.query_params = [("q".to_string(), "1&2".to_string())].into();
        let tunnel = Tunnel::new(format!("{base}/base"), HashMap::new()).unwrap();
        assert!(tunnel.forward(&request).await.success);
        assert_eq!(
            seen.lock().unwrap().deliveries[0].path,
            "/base/a%20b%23c?q=1%262"
        );
    }

    #[tokio::test]
    async fn posts_an_email_as_json_to_the_target_by_default() {
        let (base, seen) = start_server().await;
        let mut extra = HashMap::new();
        extra.insert("X-Acme-Env".into(), "dev".into());
        let tunnel = Tunnel::new(format!("{base}/hooks/email"), extra)
            .unwrap()
            .with_emails(client(&base), EmailOptions::default());

        let result = tunnel.forward(&email("e1")).await;
        assert!(result.success, "{:?}", result.error);
        assert_eq!(result.status_code, Some(202));

        let seen = seen.lock().unwrap();
        let (id, auth, body) = &seen.renders[0];
        assert_eq!(id, "e1");
        assert_eq!(auth.as_deref(), Some("Bearer test-token"));
        assert_eq!(body, &serde_json::json!({ "format": "json" }));

        let delivery = &seen.deliveries[0];
        assert_eq!(delivery.method, "POST");
        assert_eq!(delivery.path, "/hooks/email");
        assert_eq!(delivery.headers["content-type"], "application/json");
        assert_eq!(delivery.headers["x-acme-env"], "dev");
        assert_eq!(delivery.body, b"e1 as json");
    }

    #[tokio::test]
    async fn sends_the_mailgun_key_only_for_mailgun() {
        let (base, seen) = start_server().await;
        let options = EmailOptions {
            format: EmailFormat::Mailgun,
            path: Some("/inbound/mailgun".into()),
            mailgun_signing_key: Some("key-acme".into()),
        };
        let tunnel = Tunnel::new(base.clone(), HashMap::new())
            .unwrap()
            .with_emails(client(&base), options.clone());
        assert!(tunnel.forward(&email("e2")).await.success);

        let postmark = Tunnel::new(base.clone(), HashMap::new())
            .unwrap()
            .with_emails(
                client(&base),
                EmailOptions {
                    format: EmailFormat::Postmark,
                    ..options
                },
            );
        assert!(postmark.forward(&email("e3")).await.success);

        let seen = seen.lock().unwrap();
        assert_eq!(
            seen.renders[0].2,
            serde_json::json!({
                "format": "mailgun", "mailgunSigningKey": "key-acme", "bodyEncoding": "base64"
            })
        );
        assert_eq!(
            seen.renders[1].2,
            serde_json::json!({ "format": "postmark" })
        );
        assert_eq!(seen.deliveries[0].path, "/inbound/mailgun");
        assert_eq!(
            seen.deliveries[0].headers["content-type"],
            "application/x-www-form-urlencoded"
        );
    }

    #[tokio::test]
    async fn a_form_posts_the_exact_bytes_binary_files_included() {
        let (base, seen) = start_server().await;
        let options = EmailOptions {
            format: EmailFormat::Sendgrid,
            path: None,
            mailgun_signing_key: None,
        };
        let tunnel = Tunnel::new(base.clone(), HashMap::new())
            .unwrap()
            .with_emails(client(&base), options);
        let result = tunnel.forward(&email("e5")).await;
        assert!(result.success, "{:?}", result.error);

        let seen = seen.lock().unwrap();
        assert_eq!(
            seen.renders[0].2,
            serde_json::json!({ "format": "sendgrid", "bodyEncoding": "base64" })
        );
        assert_eq!(seen.deliveries[0].body, binary_form("e5", "sendgrid"));
        assert_eq!(
            seen.deliveries[0].headers["content-type"],
            "multipart/form-data; boundary=acme42"
        );
    }

    #[tokio::test]
    async fn an_older_server_answering_text_is_posted_as_text() {
        let (base, seen) = start_server().await;
        let options = EmailOptions {
            format: EmailFormat::Mailgun,
            path: None,
            mailgun_signing_key: None,
        };
        let tunnel = Tunnel::new(base.clone(), HashMap::new())
            .unwrap()
            .with_emails(client(&base), options);
        let result = tunnel.forward(&email("old-1")).await;
        assert!(result.success, "{:?}", result.error);

        let seen = seen.lock().unwrap();
        assert_eq!(seen.renders[0].2["bodyEncoding"], "base64");
        assert_eq!(seen.deliveries[0].body, b"old-1 as mailgun");
    }

    #[tokio::test]
    async fn json_formats_are_not_asked_for_bytes() {
        let (base, seen) = start_server().await;
        let tunnel = Tunnel::new(base.clone(), HashMap::new())
            .unwrap()
            .with_emails(
                client(&base),
                EmailOptions {
                    format: EmailFormat::Cloudmailin,
                    path: None,
                    mailgun_signing_key: None,
                },
            );
        assert!(tunnel.forward(&email("e6")).await.success);
        let seen = seen.lock().unwrap();
        assert_eq!(
            seen.renders[0].2,
            serde_json::json!({ "format": "cloudmailin" })
        );
        assert_eq!(seen.deliveries[0].body, b"e6 as cloudmailin");
    }

    #[tokio::test]
    async fn a_render_failure_is_reported_and_nothing_is_posted() {
        let (base, seen) = start_server().await;
        let tunnel = Tunnel::new(base.clone(), HashMap::new())
            .unwrap()
            .with_emails(client(&base), EmailOptions::default());

        let result = tunnel.forward(&email("gone")).await;
        assert!(!result.success);
        let error = result.error.unwrap();
        assert!(error.starts_with("could not render the email"), "{error}");
        assert!(error.contains("Not found"), "{error}");
        assert!(seen.lock().unwrap().deliveries.is_empty());
    }

    #[tokio::test]
    async fn without_email_options_emails_are_skipped() {
        let (base, seen) = start_server().await;
        let tunnel = Tunnel::new(base, HashMap::new()).unwrap();
        let result = tunnel.forward(&email("e4")).await;
        assert!(!result.success);
        assert_eq!(result.error.as_deref(), Some(EMAIL_SKIPPED));
        let seen = seen.lock().unwrap();
        assert!(seen.renders.is_empty() && seen.deliveries.is_empty());
    }
}
