//! Webhook signature verification for 31 providers.
//!
//! Mirrors the SDK's `verify.ts` but in Rust. Each provider has a dedicated
//! function that returns a [`VerificationResult`].

use crate::crypto::hmac_sha256;
use ring::hmac::{HMAC_SHA1_FOR_LEGACY_USE_ONLY, Key};
use ring::signature::{ED25519, RSA_PKCS1_2048_8192_SHA256, UnparsedPublicKey};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use subtle::ConstantTimeEq;

/// Bound on cached PayPal certificates. The cert URL path suffix is
/// sender-controlled, so an unbounded map keyed by it would be a
/// memory-growth vector. PayPal rotates through very few live certs.
const PAYPAL_CERT_CACHE_MAX: usize = 16;

static PAYPAL_CERT_CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
static PAYPAL_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn paypal_http_client() -> &'static reqwest::Client {
    PAYPAL_HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            // No redirects: the allowlist check applies to the original
            // cert URL only, and a redirect must not escape PayPal's hosts.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            // Build only fails when TLS or DNS setup is broken — an
            // unrecoverable environment problem, so fail loudly.
            .expect("failed to build PayPal HTTP client")
    })
}

/// Cache a fetched PayPal certificate. Refuses bodies that do not contain a
/// public key (error pages must not poison the cache) and refuses new keys
/// once the cache is full. Returns whether the certificate was stored.
pub(crate) fn cache_paypal_certificate(cert_url: &str, certificate_pem: &str) -> bool {
    if public_key_der_from_pem(certificate_pem).is_none() {
        return false;
    }
    let Ok(mut cache) = PAYPAL_CERT_CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
    else {
        return false;
    };
    if cache.len() >= PAYPAL_CERT_CACHE_MAX && !cache.contains_key(cert_url) {
        return false;
    }
    cache.insert(cert_url.to_string(), certificate_pem.to_string());
    true
}

/// Result of a signature verification attempt.
#[derive(Debug, Clone)]
pub enum VerificationResult {
    /// Signature is valid.
    Valid,
    /// Signature is invalid (wrong secret, tampered body, expired timestamp, etc.).
    Invalid(SignatureError),
    /// Verification was skipped (missing header, unsupported provider, etc.).
    Skipped(SignatureError),
}

/// Structured error for the `signature_error` column on the requests table.
/// Serialized to JSON and stored as TEXT.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SignatureError {
    /// Error code: mismatch, missing_header, invalid_encoding, timestamp_expired, unsupported.
    pub code: &'static str,
    /// Signature received from the header, truncated to 64 chars.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub received: Option<String>,
    /// Parsed timestamp from the signature header (epoch seconds).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<i64>,
    /// Which header was checked.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    /// Human-readable explanation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl SignatureError {
    fn missing_header(header: &str) -> Self {
        Self {
            code: "missing_header",
            received: None,
            timestamp: None,
            header: Some(header.to_string()),
            message: Some(format!("Missing required header: {header}")),
        }
    }

    /// A signature that does not match. Never carries the computed value: a
    /// captured request is readable by whoever reads the endpoint, so the
    /// signature our stored secret makes for a body they sent would let them
    /// sign any payload as the provider.
    fn mismatch(received: &str) -> Self {
        Self {
            code: "mismatch",
            received: Some(truncate(received, 64)),
            timestamp: None,
            header: None,
            message: Some(
                "The signature does not match the one the endpoint's secret makes for this request"
                    .to_string(),
            ),
        }
    }

    fn invalid_encoding(msg: &str) -> Self {
        Self {
            code: "invalid_encoding",
            received: None,
            timestamp: None,
            header: None,
            message: Some(msg.to_string()),
        }
    }
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max {
        s.to_string()
    } else {
        // Safe for multi-byte UTF-8: find a char boundary before the limit
        let end = s.floor_char_boundary(max.saturating_sub(3));
        format!("{}...", &s[..end])
    }
}

/// Case-insensitive header lookup.
fn get_header<'a>(headers: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
    let target = name.to_lowercase();
    for (key, value) in headers {
        if key.to_lowercase() == target {
            return Some(value.as_str());
        }
    }
    None
}

/// Constant-time byte comparison; values of different lengths are unequal.
fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.ct_eq(b).into()
}

/// `prefix` followed by the body's exact bytes: providers sign the bytes they
/// sent, so a body that is not UTF-8 must never be decoded first.
fn prefixed_body(prefix: &str, body: &[u8]) -> Vec<u8> {
    let mut payload = Vec::with_capacity(prefix.len() + body.len());
    payload.extend_from_slice(prefix.as_bytes());
    payload.extend_from_slice(body);
    payload
}

/// Constant-time string comparison.
fn ct_str_eq(a: &str, b: &str) -> bool {
    ct_eq(a.as_bytes(), b.as_bytes())
}

/// HMAC-SHA1 over the payload using the secret as a UTF-8 key. SHA-1 only
/// because the providers that use it still sign with it.
fn hmac_sha1(secret: &[u8], payload: &[u8]) -> Vec<u8> {
    let key = Key::new(HMAC_SHA1_FOR_LEGACY_USE_ONLY, secret);
    ring::hmac::sign(&key, payload).as_ref().to_vec()
}

fn hmac_sha256_hex_key(secret_hex: &[u8], payload: &[u8]) -> Result<Vec<u8>, Box<SignatureError>> {
    let key_hex = std::str::from_utf8(secret_hex).map_err(|_| {
        Box::new(SignatureError::invalid_encoding(
            "Adyen HMAC key must be UTF-8 hex",
        ))
    })?;
    let key = hex::decode(key_hex.js_trim()).map_err(|_| {
        Box::new(SignatureError::invalid_encoding(
            "Adyen HMAC key must be hex encoded",
        ))
    })?;
    // An empty key is one anybody can sign with.
    if key.is_empty() {
        return Err(Box::new(SignatureError::invalid_encoding(
            "Adyen HMAC key must be hex encoded",
        )));
    }
    Ok(hmac_sha256(&key, payload))
}

/// SHA-256 of `data` (a plain hash, as Twilio's `bodySHA256`, HubSpot v1 and
/// v2 and Standard Webhooks `v2a` use it).
fn sha256(data: &[u8]) -> Vec<u8> {
    ring::digest::digest(&ring::digest::SHA256, data)
        .as_ref()
        .to_vec()
}

/// Base64 as WHATWG's forgiving-base64 (`atob`, which the SDK uses) reads it:
/// ASCII whitespace is ignored, padding is optional, and bits past the last
/// whole byte are dropped. `None` where `atob` would throw.
fn forgiving_base64_decode(value: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
    const FORGIVING: GeneralPurpose = GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new()
            .with_decode_allow_trailing_bits(true)
            .with_decode_padding_mode(DecodePaddingMode::RequireNone),
    );
    let mut data: String = value
        .chars()
        .filter(|ch| !matches!(ch, '\t' | '\n' | '\x0c' | '\r' | ' '))
        .collect();
    if data.len().is_multiple_of(4) {
        if data.ends_with("==") {
            data.truncate(data.len() - 2);
        } else if data.ends_with('=') {
            data.truncate(data.len() - 1);
        }
    }
    if data.len() % 4 == 1
        || !data
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
    {
        return None;
    }
    FORGIVING.decode(data.as_bytes()).ok()
}

fn base64_decode(value: &str) -> Result<Vec<u8>, Box<SignatureError>> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(value)
        .map_err(|_| {
            Box::new(SignatureError::invalid_encoding(
                "Expected a base64-encoded value",
            ))
        })
}

fn pem_to_der(pem: &str, label: &str) -> Option<Vec<u8>> {
    let begin = format!("-----BEGIN {label}-----");
    let end = format!("-----END {label}-----");
    let start = pem.find(&begin)? + begin.len();
    let finish = pem[start..].find(&end)? + start;
    let body: String = pem[start..finish]
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect();
    base64_decode(&body).ok()
}

#[derive(Clone, Copy)]
struct DerTlv {
    tag: u8,
    start: usize,
    value_start: usize,
    value_end: usize,
    end: usize,
}

fn read_der_tlv(bytes: &[u8], offset: usize) -> Option<DerTlv> {
    if offset >= bytes.len() {
        return None;
    }
    let start = offset;
    let tag = bytes[offset];
    let mut cursor = offset + 1;
    if cursor >= bytes.len() {
        return None;
    }
    let mut length = bytes[cursor] as usize;
    cursor += 1;
    if length & 0x80 != 0 {
        let length_bytes = length & 0x7f;
        if length_bytes == 0 || length_bytes > 4 || cursor + length_bytes > bytes.len() {
            return None;
        }
        length = 0;
        for _ in 0..length_bytes {
            length = (length << 8) | bytes[cursor] as usize;
            cursor += 1;
        }
    }
    let value_start = cursor;
    let value_end = value_start.checked_add(length)?;
    if value_end > bytes.len() {
        return None;
    }
    Some(DerTlv {
        tag,
        start,
        value_start,
        value_end,
        end: value_end,
    })
}

fn subject_public_key_info_from_certificate(cert_der: &[u8]) -> Option<Vec<u8>> {
    let cert = read_der_tlv(cert_der, 0)?;
    if cert.tag != 0x30 {
        return None;
    }
    let tbs = read_der_tlv(cert_der, cert.value_start)?;
    if tbs.tag != 0x30 {
        return None;
    }

    let mut cursor = tbs.value_start;
    let first = read_der_tlv(cert_der, cursor)?;
    if first.tag == 0xa0 {
        cursor = first.end;
    }

    // serialNumber, signature, issuer, validity, subject
    for _ in 0..5 {
        let part = read_der_tlv(cert_der, cursor)?;
        cursor = part.end;
    }

    let spki = read_der_tlv(cert_der, cursor)?;
    if spki.tag != 0x30 {
        return None;
    }
    Some(cert_der[spki.start..spki.end].to_vec())
}

fn public_key_der_from_pem(pem: &str) -> Option<Vec<u8>> {
    if let Some(public_key) = pem_to_der(pem, "PUBLIC KEY") {
        return Some(public_key);
    }
    let cert = pem_to_der(pem, "CERTIFICATE")?;
    subject_public_key_info_from_certificate(&cert)
}

fn rsa_public_key_der_from_spki(spki_der: &[u8]) -> Option<Vec<u8>> {
    let spki = read_der_tlv(spki_der, 0)?;
    if spki.tag != 0x30 {
        return None;
    }
    let algorithm = read_der_tlv(spki_der, spki.value_start)?;
    let public_key = read_der_tlv(spki_der, algorithm.end)?;
    if public_key.tag != 0x03 || public_key.value_start >= public_key.value_end {
        return None;
    }
    // BIT STRING first byte is the unused-bit count. RSA public keys should be
    // byte-aligned, so strip that byte and return the inner RSAPublicKey DER.
    if spki_der[public_key.value_start] != 0 {
        return None;
    }
    Some(spki_der[public_key.value_start + 1..public_key.value_end].to_vec())
}

pub(crate) fn build_paypal_transmission_message(
    body: &[u8],
    transmission_id: &str,
    transmission_time: &str,
    webhook_id: &str,
) -> String {
    let crc = crc32fast::hash(body);
    format!("{transmission_id}|{transmission_time}|{webhook_id}|{crc}")
}

fn is_allowed_paypal_cert_url(cert_url: &str) -> bool {
    let Ok(url) = url::Url::parse(cert_url) else {
        return false;
    };
    if url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    matches!(
        host,
        "api.paypal.com"
            | "api-m.paypal.com"
            | "api.sandbox.paypal.com"
            | "api-m.sandbox.paypal.com"
    ) && url.path().starts_with("/v1/notifications/certs/")
}

/// Verify a webhook signature for the given provider.
///
/// - `provider`: one of the supported provider names (e.g., "stripe", "github").
/// - `secret`: the decrypted signing secret (or public key for Discord).
/// - `headers`: the filtered request headers (lowercase keys from the webhook handler).
/// - `body`: the raw request body bytes.
/// - `signing_header`: custom header name (only used for "generic-hmac" provider).
/// - `request_url`: the full request URL as received (used by Twilio, Square, and HubSpot,
///   which bind the signature to the URL the webhook was delivered to).
/// - `method`: the HTTP method (used by HubSpot v3 and v2, which sign the method).
///
/// No provider's timestamp is checked for age except HubSpot v3's, as in the
/// SDK: a captured request is verified once, when it arrives.
pub fn verify_signature(
    provider: &str,
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
    signing_header: Option<&str>,
    request_url: Option<&str>,
    method: Option<&str>,
) -> VerificationResult {
    verify_signature_at(
        provider,
        secret,
        headers,
        body,
        signing_header,
        request_url,
        method,
        now_ms(),
    )
}

/// Milliseconds since the Unix epoch.
fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// An empty secret signs nothing anyone could not sign too (an HMAC with an
/// empty key, an empty token, or PayPal's verification with no webhook ID),
/// so it never verifies; the SDK refuses it outright.
fn empty_secret() -> VerificationResult {
    VerificationResult::Skipped(SignatureError {
        code: "missing_secret",
        received: None,
        timestamp: None,
        header: None,
        message: Some("The endpoint's signing secret is empty".to_string()),
    })
}

/// [`verify_signature`] with the clock given (milliseconds), which only
/// HubSpot v3's age limit reads; the SDK's conformance vectors freeze it.
#[allow(clippy::too_many_arguments)]
pub(crate) fn verify_signature_at(
    provider: &str,
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
    signing_header: Option<&str>,
    request_url: Option<&str>,
    method: Option<&str>,
    now_ms: i64,
) -> VerificationResult {
    if secret.is_empty() {
        return empty_secret();
    }
    match provider {
        "stripe" => verify_stripe(secret, headers, body),
        "github" => verify_github(secret, headers, body),
        "shopify" => verify_shopify(secret, headers, body),
        "twilio" => verify_twilio(secret, headers, body, request_url),
        "slack" => verify_slack(secret, headers, body),
        "paddle" => verify_paddle(secret, headers, body),
        "linear" => verify_linear(secret, headers, body),
        "vercel" => verify_vercel(secret, headers, body),
        "gitlab" => verify_gitlab(secret, headers, body),
        "typeform" => verify_typeform(secret, headers, body),
        "clerk" => verify_clerk(secret, headers, body),
        // Resend delivers through Svix: same svix-* headers and scheme as Clerk.
        "resend" => verify_clerk(secret, headers, body),
        "discord" => verify_discord(secret, headers, body),
        "standard-webhooks" => verify_standard_webhooks(secret, headers, body),
        // Meta (WhatsApp/Messenger/Instagram) reuses GitHub's `sha256=` HMAC-SHA256
        // scheme, keyed by the Meta app secret.
        "meta" => verify_github(secret, headers, body),
        "lemonsqueezy" => verify_hex_sha256(secret, headers, body, "x-signature"),
        "coinbase-commerce" => verify_hex_sha256(secret, headers, body, "x-cc-webhook-signature"),
        "razorpay" => verify_hex_sha256(secret, headers, body, "x-razorpay-signature"),
        "cal" => verify_hex_sha256(secret, headers, body, "x-cal-signature-256"),
        "intercom" => verify_intercom(secret, headers, body),
        "telegram" => verify_telegram(secret, headers),
        // ── Tier-2 ──
        "square" => verify_square(secret, headers, body, request_url),
        // The receiver records a result for the owner to read and decides
        // nothing on it, so HubSpot's v1 and v2 (workflow actions and CRM
        // cards send nothing else) are read too; the SDKs read them only
        // when asked, since without a timestamp they can be replayed.
        "hubspot" => verify_hubspot_at(
            secret,
            headers,
            body,
            request_url,
            method,
            now_ms,
            Some("any"),
        ),
        // Mailgun signs body fields (no header); it is owner-selected only and
        // is intentionally NOT auto-detected (no distinctive header to key on).
        "mailgun" => verify_mailgun(secret, headers, body),
        // Calendly: Stripe-style `t=,v1=` header, HMAC-SHA256 hex over `{t}.{body}`.
        "calendly" => verify_t_v1_header(secret, headers, body, "calendly-webhook-signature"),
        // Mux: same Stripe-style scheme as Calendly with the `mux-signature` header.
        "mux" => verify_t_v1_header(secret, headers, body, "mux-signature"),
        // Sentry: HMAC-SHA256 hex over the raw body in `sentry-hook-signature`.
        "sentry" => verify_hex_sha256(secret, headers, body, "sentry-hook-signature"),
        // Bitbucket: GitHub-style `sha256=` HMAC-SHA256 over the body, but on the
        // legacy `x-hub-signature` header (Intercom uses the same header with
        // `sha1=`; detection keys on the unique `x-event-key` header instead).
        "bitbucket" => verify_github_with_header(secret, headers, body, "x-hub-signature"),
        "docusign" => verify_docusign(secret, headers, body),
        // WorkOS: `t=<ms>, v1=<hex>` header, HMAC-SHA256 hex over `{t}.{body}`
        // keyed with the secret string as-is (the parser trims the space).
        "workos" => verify_t_v1_header(secret, headers, body, "workos-signature"),
        "adyen" => verify_adyen(secret, headers, body),
        "paypal" => VerificationResult::Skipped(SignatureError {
            code: "unsupported",
            received: None,
            timestamp: None,
            header: None,
            message: Some(
                "PayPal verification requires certificate fetching; use verify_signature_async."
                    .to_string(),
            ),
        }),
        "plaid" => VerificationResult::Skipped(SignatureError {
            code: "unsupported",
            received: None,
            timestamp: None,
            header: None,
            message: Some(
                "Plaid verification requires Plaid JWT/JWK lookup credentials and is not supported yet."
                    .to_string(),
            ),
        }),
        "generic-hmac" => verify_generic_hmac(secret, headers, body, signing_header),
        "sendgrid" => VerificationResult::Skipped(SignatureError {
            code: "unsupported",
            received: None,
            timestamp: None,
            header: None,
            message: Some(
                "SendGrid signs Event Webhooks with ECDSA (X-Twilio-Email-Event-Webhook-Signature), which webhooks.cc does not verify yet."
                    .to_string(),
            ),
        }),
        _ => VerificationResult::Skipped(SignatureError {
            code: "unsupported",
            received: None,
            timestamp: None,
            header: None,
            message: Some(format!("Unknown provider: {provider}")),
        }),
    }
}

async fn verify_paypal(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    let Some(cert_url) = get_header(headers, "paypal-cert-url") else {
        return VerificationResult::Skipped(SignatureError::missing_header("paypal-cert-url"));
    };
    if !is_allowed_paypal_cert_url(cert_url) {
        return VerificationResult::Skipped(SignatureError {
            code: "unsupported",
            received: Some(truncate(cert_url, 64)),
            timestamp: None,
            header: Some("paypal-cert-url".to_string()),
            message: Some("PayPal certificate URL must be an official PayPal cert URL".to_string()),
        });
    }

    let cached = PAYPAL_CERT_CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .ok()
        .and_then(|cache| cache.get(cert_url).cloned());

    let certificate = if let Some(cached) = cached {
        cached
    } else {
        let cert_fetch_failed = |message: String| {
            VerificationResult::Skipped(SignatureError {
                code: "cert_fetch_failed",
                received: None,
                timestamp: None,
                header: Some("paypal-cert-url".to_string()),
                message: Some(message),
            })
        };
        let response = match paypal_http_client().get(cert_url).send().await {
            Ok(response) => response,
            Err(e) => {
                return cert_fetch_failed(format!("Failed to fetch PayPal certificate: {e}"));
            }
        };
        if !response.status().is_success() {
            return cert_fetch_failed(format!(
                "PayPal certificate fetch returned HTTP {}",
                response.status()
            ));
        }
        let fetched = match response.text().await {
            Ok(text) => text,
            Err(e) => {
                return cert_fetch_failed(format!("Failed to read PayPal certificate: {e}"));
            }
        };
        // Only parseable certificates are cached, so a transient bad response
        // cannot permanently poison verification for this URL.
        cache_paypal_certificate(cert_url, &fetched);
        fetched
    };

    verify_paypal_with_certificate(secret, headers, body, &certificate)
}

pub(crate) fn verify_paypal_with_certificate(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
    certificate_pem: &str,
) -> VerificationResult {
    let webhook_id = match std::str::from_utf8(secret) {
        Ok(value) if !value.is_empty() => value,
        _ => {
            return VerificationResult::Skipped(SignatureError {
                code: "missing_secret",
                received: None,
                timestamp: None,
                header: None,
                message: Some("PayPal verification requires the webhook ID".to_string()),
            });
        }
    };
    let Some(transmission_id) = get_header(headers, "paypal-transmission-id") else {
        return VerificationResult::Skipped(SignatureError::missing_header(
            "paypal-transmission-id",
        ));
    };
    let Some(transmission_time) = get_header(headers, "paypal-transmission-time") else {
        return VerificationResult::Skipped(SignatureError::missing_header(
            "paypal-transmission-time",
        ));
    };
    let Some(cert_url) = get_header(headers, "paypal-cert-url") else {
        return VerificationResult::Skipped(SignatureError::missing_header("paypal-cert-url"));
    };
    let Some(signature_header) = get_header(headers, "paypal-transmission-sig") else {
        return VerificationResult::Skipped(SignatureError::missing_header(
            "paypal-transmission-sig",
        ));
    };
    if !is_allowed_paypal_cert_url(cert_url) {
        return VerificationResult::Skipped(SignatureError {
            code: "unsupported",
            received: Some(truncate(cert_url, 64)),
            timestamp: None,
            header: Some("paypal-cert-url".to_string()),
            message: Some("PayPal certificate URL must be an official PayPal cert URL".to_string()),
        });
    }
    if let Some(auth_algo) = get_header(headers, "paypal-auth-algo")
        && !auth_algo.eq_ignore_ascii_case("SHA256WITHRSA")
    {
        return VerificationResult::Invalid(SignatureError::invalid_encoding(
            "PayPal paypal-auth-algo must be SHA256withRSA",
        ));
    }

    let signature = match base64_decode(signature_header) {
        Ok(value) => value,
        Err(err) => return VerificationResult::Invalid(*err),
    };
    let Some(public_key_der) = public_key_der_from_pem(certificate_pem) else {
        return VerificationResult::Invalid(SignatureError::invalid_encoding(
            "PayPal certificate did not contain an RSA public key",
        ));
    };
    let message =
        build_paypal_transmission_message(body, transmission_id, transmission_time, webhook_id);
    let public_key = UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, public_key_der.as_slice());
    let valid = public_key.verify(message.as_bytes(), &signature).is_ok()
        || rsa_public_key_der_from_spki(&public_key_der)
            .map(|rsa_der| {
                UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, rsa_der)
                    .verify(message.as_bytes(), &signature)
                    .is_ok()
            })
            .unwrap_or(false);
    if valid {
        VerificationResult::Valid
    } else {
        VerificationResult::Invalid(SignatureError {
            code: "mismatch",
            received: Some(truncate(signature_header, 64)),
            timestamp: None,
            header: Some("paypal-transmission-sig".to_string()),
            message: Some(
                "The RSA-SHA256 signature does not match the PayPal transmission message"
                    .to_string(),
            ),
        })
    }
}

pub async fn verify_signature_async(
    provider: &str,
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
    signing_header: Option<&str>,
    request_url: Option<&str>,
    method: Option<&str>,
) -> VerificationResult {
    if secret.is_empty() {
        return empty_secret();
    }
    match provider {
        "paypal" => verify_paypal(secret, headers, body).await,
        _ => verify_signature(
            provider,
            secret,
            headers,
            body,
            signing_header,
            request_url,
            method,
        ),
    }
}

/// Auto-detect the webhook provider from request headers.
///
/// Returns the provider name if a known signature header is found.
pub fn detect_provider(headers: &HashMap<String, String>) -> Option<&'static str> {
    // Check in priority order (most specific first)
    if get_header(headers, "stripe-signature").is_some() {
        return Some("stripe");
    }
    if get_header(headers, "x-github-event").is_some()
        || get_header(headers, "x-hub-signature-256").is_some()
    {
        return Some("github");
    }
    if get_header(headers, "x-shopify-hmac-sha256").is_some()
        || get_header(headers, "x-shopify-topic").is_some()
    {
        return Some("shopify");
    }
    if get_header(headers, "x-twilio-signature").is_some() {
        return Some("twilio");
    }
    if get_header(headers, "x-slack-signature").is_some() {
        return Some("slack");
    }
    if get_header(headers, "paddle-signature").is_some() {
        return Some("paddle");
    }
    if get_header(headers, "linear-signature").is_some() {
        return Some("linear");
    }
    if get_header(headers, "x-docusign-signature-1").is_some() {
        return Some("docusign");
    }
    if get_header(headers, "paypal-transmission-id").is_some()
        && get_header(headers, "paypal-transmission-time").is_some()
        && get_header(headers, "paypal-transmission-sig").is_some()
        && get_header(headers, "paypal-cert-url").is_some()
    {
        return Some("paypal");
    }
    if get_header(headers, "plaid-verification").is_some() {
        return Some("plaid");
    }
    if get_header(headers, "x-vercel-signature").is_some() {
        return Some("vercel");
    }
    if get_header(headers, "x-gitlab-event").is_some()
        || get_header(headers, "x-gitlab-token").is_some()
    {
        return Some("gitlab");
    }
    if get_header(headers, "typeform-signature").is_some() {
        return Some("typeform");
    }
    // Clerk/Svix: check svix-id first (more specific), then webhook-id
    if get_header(headers, "svix-id").is_some() {
        return Some("clerk");
    }
    if get_header(headers, "x-signature-ed25519").is_some()
        && get_header(headers, "x-signature-timestamp").is_some()
    {
        return Some("discord");
    }
    // Standard Webhooks: webhook-id + webhook-signature (must have both)
    if get_header(headers, "webhook-id").is_some()
        && get_header(headers, "webhook-timestamp").is_some()
        && get_header(headers, "webhook-signature").is_some()
    {
        return Some("standard-webhooks");
    }
    // ── Tier-1 providers with distinctive headers ──
    if get_header(headers, "x-cc-webhook-signature").is_some() {
        return Some("coinbase-commerce");
    }
    if get_header(headers, "x-razorpay-signature").is_some() {
        return Some("razorpay");
    }
    if get_header(headers, "x-cal-signature-256").is_some() {
        return Some("cal");
    }
    if get_header(headers, "x-telegram-bot-api-secret-token").is_some() {
        return Some("telegram");
    }
    // ── Tier-2 providers with distinctive headers ──
    if get_header(headers, "x-square-hmacsha256-signature").is_some() {
        return Some("square");
    }
    // HubSpot: v3, or the older v1 and v2 in `x-hubspot-signature`.
    if get_header(headers, "x-hubspot-signature-v3").is_some()
        || get_header(headers, "x-hubspot-signature").is_some()
    {
        return Some("hubspot");
    }
    // Adyen's webhooks other than standard notifications (Balance Platform,
    // Management API) sign the raw body in `hmacsignature`. Standard
    // notifications carry their signatures in the body, which detection here
    // does not read.
    if get_header(headers, "hmacsignature").is_some() {
        return Some("adyen");
    }
    if get_header(headers, "calendly-webhook-signature").is_some() {
        return Some("calendly");
    }
    if get_header(headers, "mux-signature").is_some() {
        return Some("mux");
    }
    if get_header(headers, "workos-signature").is_some() {
        return Some("workos");
    }
    if get_header(headers, "sentry-hook-signature").is_some() {
        return Some("sentry");
    }
    // Bitbucket: shares the legacy `x-hub-signature` header with Intercom but
    // uses the GitHub-style `sha256=` scheme. It carries a unique `x-event-key`
    // header, so we detect on that and MUST check it BEFORE Intercom to avoid the
    // shared-header collision.
    if get_header(headers, "x-event-key").is_some() {
        return Some("bitbucket");
    }
    // Intercom: legacy `x-hub-signature` with a `sha1=` prefix. Checked AFTER
    // GitHub (which sends the same header alongside x-hub-signature-256 +
    // x-github-event) so GitHub webhooks never mis-detect as Intercom, and after
    // Bitbucket (x-event-key + sha256=); the sha1= prefix disambiguates from
    // Bitbucket's sha256= form.
    if get_header(headers, "x-hub-signature")
        .map(|v| v.js_trim().to_lowercase().starts_with("sha1="))
        .unwrap_or(false)
    {
        return Some("intercom");
    }
    // Note: Meta (shares x-hub-signature-256 with GitHub), Lemon Squeezy
    // (generic x-signature), Resend (same svix-* headers as Clerk, told apart
    // only by body shape) and Mailgun (signature fields in the body, JSON or a
    // form, and no header of its own) are owner-selected only: they are
    // intentionally not auto-detected here, which reads headers alone. A
    // GitLab signing token's request carries webhook-* headers beside
    // x-gitlab-event, which is checked first, and verification then picks the
    // scheme from the secret.
    None
}

// ─── Provider-specific verification functions ────────────────────────────

/// Stripe: parse `t=...,v1=...` header, HMAC-SHA256 over `{timestamp}.{body}`.
fn verify_stripe(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    let header_name = "stripe-signature";
    let Some(sig_header) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    let (timestamp, signatures) = match parse_stripe_header(sig_header) {
        Some(v) => v,
        None => {
            return VerificationResult::Invalid(SignatureError::invalid_encoding(
                "Could not parse stripe-signature header (expected t=...,v1=...)",
            ));
        }
    };

    let payload = prefixed_body(&format!("{timestamp}."), body);
    let expected = hex::encode(hmac_sha256(secret, &payload));

    if signatures
        .iter()
        .any(|sig| ct_str_eq(&sig.to_lowercase(), &expected))
    {
        VerificationResult::Valid
    } else {
        let received = signatures.first().map(|s| s.as_str()).unwrap_or("");
        let mut err = SignatureError::mismatch(received);
        err.timestamp = timestamp.parse::<i64>().ok();
        err.header = Some(header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

fn parse_stripe_header(header: &str) -> Option<(String, Vec<String>)> {
    let mut timestamp = None;
    let mut signatures = Vec::new();

    for part in header.split(',') {
        let trimmed = part.js_trim();
        if let Some((key, value)) = trimmed.split_once('=') {
            let key = key.js_trim();
            let value = value.js_trim();
            if value.is_empty() {
                continue;
            }
            match key {
                "t" => timestamp = Some(value.to_string()),
                "v1" => signatures.push(value.to_lowercase()),
                _ => {}
            }
        }
    }

    let ts = timestamp?;
    if signatures.is_empty() {
        return None;
    }
    Some((ts, signatures))
}

/// GitHub: HMAC-SHA256, header is `sha256={hex}`.
fn verify_github(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    verify_github_with_header(secret, headers, body, "x-hub-signature-256")
}

/// GitHub-style `sha256={hex}` HMAC-SHA256 over the raw body, reading an
/// arbitrary header. GitHub/Meta use `x-hub-signature-256`; Bitbucket uses the
/// legacy `x-hub-signature` header with the same `sha256=` scheme (a `sha1=`
/// Intercom signature on the same header lacks the prefix and is rejected).
fn verify_github_with_header(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
    header_name: &str,
) -> VerificationResult {
    let Some(sig_header) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    let received = sig_header.js_trim();
    let hex_sig = match received.strip_prefix("sha256=") {
        Some(h) => h,
        None => {
            return VerificationResult::Invalid(SignatureError::invalid_encoding(&format!(
                "Expected sha256= prefix on {header_name}"
            )));
        }
    };

    let expected = hex::encode(hmac_sha256(secret, body));
    if ct_str_eq(&hex_sig.to_lowercase(), &expected) {
        VerificationResult::Valid
    } else {
        let mut err = SignatureError::mismatch(&hex_sig.to_lowercase());
        err.header = Some(header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

/// Every non-empty signature in the `x-docusign-signature-<n>` headers (n
/// from 1 to 100), in the order of n, as (n, trimmed value). A header sent
/// more than once arrives folded as "a, b", and each of its values counts:
/// base64 has no commas.
fn docusign_signature_headers(headers: &HashMap<String, String>) -> Vec<(u32, &str)> {
    const PREFIX: &str = "x-docusign-signature-";
    let mut found: Vec<(u32, &str)> = headers
        .iter()
        .filter_map(|(name, value)| {
            let suffix = name
                .get(..PREFIX.len())
                .filter(|head| head.eq_ignore_ascii_case(PREFIX))
                .map(|_| &name[PREFIX.len()..])?;
            if suffix.is_empty() || suffix.len() > 3 || !suffix.bytes().all(|b| b.is_ascii_digit())
            {
                return None;
            }
            let index: u32 = suffix.parse().ok()?;
            (1..=100).contains(&index).then_some((index, value))
        })
        .flat_map(|(index, value)| {
            value
                .split(',')
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(move |value| (index, value))
        })
        .collect();
    found.sort_by_key(|(index, _)| *index);
    found
}

/// Docusign Connect: HMAC-SHA256 over the raw body, base64 encoded. Docusign
/// signs with each HMAC key the Connect configuration has (up to 100) and
/// sends the results in `x-docusign-signature-1`, `-2` and so on, in no fixed
/// order, so any of them matching is enough.
fn verify_docusign(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    use base64::Engine;
    let received = docusign_signature_headers(headers);
    let Some(&(first_index, first_value)) = received.first() else {
        return VerificationResult::Skipped(SignatureError::missing_header(
            "x-docusign-signature-1",
        ));
    };
    let expected = base64::engine::general_purpose::STANDARD.encode(hmac_sha256(secret, body));
    let mut valid = false;
    for (_, value) in &received {
        if ct_str_eq(value, &expected) {
            valid = true;
        }
    }
    if valid {
        VerificationResult::Valid
    } else {
        let mut err = SignatureError::mismatch(first_value);
        err.header = Some(format!("x-docusign-signature-{first_index}"));
        VerificationResult::Invalid(err)
    }
}

/// Shopify: HMAC-SHA256, base64 encoded.
fn verify_shopify(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    use base64::Engine;
    let header_name = "x-shopify-hmac-sha256";
    let Some(sig_header) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    let expected = base64::engine::general_purpose::STANDARD.encode(hmac_sha256(secret, body));
    let received = sig_header.js_trim();

    if ct_str_eq(received, &expected) {
        VerificationResult::Valid
    } else {
        let mut err = SignatureError::mismatch(received);
        err.header = Some(header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

/// The algorithm Twilio names in `x-twilio-webhooks-signature-settings`
/// (`key=<id>,algorithm=<ALG>`), read as twilio-node reads it: the first
/// `algorithm=` part with a value, both sides trimmed. `HMAC_SHA1` when the
/// header or the part is missing.
fn twilio_signature_algorithm(settings: Option<&str>) -> &str {
    for part in settings.unwrap_or("").split(',') {
        if let Some((key, value)) = part.split_once('=')
            && key.js_trim() == "algorithm"
        {
            let value = value.js_trim();
            if !value.is_empty() {
                return value;
            }
        }
    }
    "HMAC_SHA1"
}

/// The signed URL as given, then with its port removed, or with the default
/// port added (`:443` on https, `:80` on http) when it has none, as
/// twilio-node tries them: Twilio may sign any of these forms. Split as text, never reparsed, so the rest of the URL keeps the
/// exact characters Twilio signed.
fn twilio_url_candidates(url: &str) -> Vec<String> {
    let as_given = vec![url.to_string()];
    let Some(scheme_end) = url.find("://") else {
        return as_given;
    };
    let scheme = &url[..scheme_end];
    let mut scheme_chars = scheme.chars();
    let valid_scheme = scheme_chars
        .next()
        .is_some_and(|ch| ch.is_ascii_alphabetic())
        && scheme_chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '.' | '-'));
    let default_port = match scheme.to_ascii_lowercase().as_str() {
        "https" if valid_scheme => "443",
        "http" if valid_scheme => "80",
        _ => return as_given,
    };
    let prefix = &url[..scheme_end + 3];
    let after = &url[scheme_end + 3..];
    let authority_end = after.find(['/', '?', '#']).unwrap_or(after.len());
    let (authority, rest) = after.split_at(authority_end);
    let (user_info, host_and_port) = match authority.rfind('@') {
        Some(at) => authority.split_at(at + 1),
        None => ("", authority),
    };
    // A colon only starts the port after the closing bracket of an IPv6 literal.
    let search_from = host_and_port.rfind(']').map_or(0, |bracket| bracket + 1);
    let (host, port) = match host_and_port[search_from..].find(':') {
        Some(colon) => (
            &host_and_port[..search_from + colon],
            &host_and_port[search_from + colon + 1..],
        ),
        None => (host_and_port, ""),
    };
    if port.is_empty() {
        vec![
            url.to_string(),
            format!("{prefix}{user_info}{host}:{default_port}{rest}"),
        ]
    } else {
        vec![url.to_string(), format!("{prefix}{user_info}{host}{rest}")]
    }
}

/// The `bodySHA256` query parameter of a signed URL, when it has one.
fn twilio_body_hash(url: &str) -> Option<String> {
    let query_start = url.find('?')?;
    let after = &url[query_start + 1..];
    let query = after.split('#').next().unwrap_or("");
    url::form_urlencoded::parse(form_body(query.as_bytes()))
        .find(|(name, _)| name == "bodySHA256")
        .map(|(_, value)| value.into_owned())
}

/// The parameters of a Twilio form post, sorted by name and then value as
/// the SDKs sort them: by UTF-16 code units, as JavaScript compares strings,
/// which puts a character outside the Basic Multilingual Plane before U+E000
/// to U+FFFF (byte order would put it after). A repeated name and value is
/// kept once, as twilio-node signs it.
fn twilio_sorted_params(body: &[u8]) -> Vec<(String, String)> {
    let mut params: Vec<(String, String)> = url::form_urlencoded::parse(form_body(body))
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    params.sort_by(|a, b| {
        a.0.encode_utf16()
            .cmp(b.0.encode_utf16())
            .then_with(|| a.1.encode_utf16().cmp(b.1.encode_utf16()))
    });
    params.dedup();
    params
}

/// JavaScript's `String.prototype.trim`, which the SDKs follow: it removes
/// U+FEFF, which Rust's `trim` keeps, and keeps U+0085, which Rust's removes.
trait JsTrim {
    fn js_trim(&self) -> &str;
}

impl JsTrim for str {
    fn js_trim(&self) -> &str {
        self.trim_matches(|ch: char| ch == '\u{FEFF}' || (ch.is_whitespace() && ch != '\u{0085}'))
    }
}

/// A form body without one leading `?`, which the SDKs' URLSearchParams
/// reading skips.
fn form_body(body: &[u8]) -> &[u8] {
    body.strip_prefix(b"?").unwrap_or(body)
}

/// Twilio: base64 HMAC over the URL and the body, keyed by the Auth Token (or
/// the SharedKey secret), HMAC-SHA1 unless `x-twilio-webhooks-signature-settings`
/// names HMAC_SHA256. A form post signs the URL followed by every form
/// parameter, sorted by name and then value. A JSON post signs the URL alone,
/// whose `bodySHA256` query parameter is the hex SHA-256 of the raw body,
/// which must match too. The URL is tried as given and with its default port
/// removed or added.
fn verify_twilio(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
    request_url: Option<&str>,
) -> VerificationResult {
    use base64::Engine;
    let header_name = "x-twilio-signature";
    let settings_header = "x-twilio-webhooks-signature-settings";
    let Some(sig_header) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    let Some(url) = request_url else {
        return VerificationResult::Skipped(SignatureError {
            code: "missing_header",
            received: None,
            timestamp: None,
            header: None,
            message: Some("Twilio verification requires the request URL".to_string()),
        });
    };

    let algorithm = twilio_signature_algorithm(get_header(headers, settings_header));
    let use_sha256 = match algorithm.to_ascii_uppercase().as_str() {
        "HMAC_SHA1" => false,
        "HMAC_SHA256" => true,
        _ => {
            return VerificationResult::Invalid(SignatureError {
                code: "unsupported",
                received: Some(truncate(algorithm, 64)),
                timestamp: None,
                header: Some(settings_header.to_string()),
                message: Some(format!(
                    "Unsupported Twilio signature algorithm {:?}: Twilio signs with HMAC_SHA1 or HMAC_SHA256",
                    truncate(algorithm, 64)
                )),
            });
        }
    };

    let params: Vec<(String, String)> = if let Some(body_hash) = twilio_body_hash(url) {
        // A JSON post: the URL alone is signed, and the body is checked by its hash.
        let actual = hex::encode(sha256(body));
        if !ct_str_eq(&body_hash.js_trim().to_lowercase(), &actual) {
            return VerificationResult::Invalid(SignatureError {
                code: "mismatch",
                received: Some(truncate(&body_hash, 64)),
                timestamp: None,
                header: Some("bodySHA256".to_string()),
                message: Some(
                    "The SHA-256 of the body does not match the bodySHA256 parameter of the URL"
                        .to_string(),
                ),
            });
        }
        Vec::new()
    } else {
        twilio_sorted_params(body)
    };

    let received = sig_header.js_trim();
    let mut valid = false;
    for candidate in twilio_url_candidates(url) {
        let mut payload = candidate;
        for (key, value) in &params {
            payload.push_str(key);
            payload.push_str(value);
        }
        let mac = if use_sha256 {
            hmac_sha256(secret, payload.as_bytes())
        } else {
            hmac_sha1(secret, payload.as_bytes())
        };
        if ct_str_eq(
            received,
            &base64::engine::general_purpose::STANDARD.encode(mac),
        ) {
            valid = true;
        }
    }

    if valid {
        VerificationResult::Valid
    } else {
        let mut err = SignatureError::mismatch(received);
        err.header = Some(header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

/// Slack: HMAC-SHA256 over `v0:{timestamp}:{body}`, header is `v0={hex}`.
fn verify_slack(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    let sig_header_name = "x-slack-signature";
    let ts_header_name = "x-slack-request-timestamp";
    let Some(sig_header) = get_header(headers, sig_header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(sig_header_name));
    };
    let Some(timestamp) = get_header(headers, ts_header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(ts_header_name));
    };

    let received = sig_header.js_trim();
    let hex_sig = match received.strip_prefix("v0=") {
        Some(h) => h,
        None => {
            return VerificationResult::Invalid(SignatureError::invalid_encoding(
                "Expected v0= prefix on x-slack-signature",
            ));
        }
    };

    let payload = prefixed_body(&format!("v0:{timestamp}:"), body);
    let expected = hex::encode(hmac_sha256(secret, &payload));

    if ct_str_eq(&hex_sig.to_lowercase(), &expected) {
        VerificationResult::Valid
    } else {
        let mut err = SignatureError::mismatch(&hex_sig.to_lowercase());
        err.timestamp = timestamp.parse::<i64>().ok();
        err.header = Some(sig_header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

/// Paddle: parse `ts=...,h1=...` or `ts=...;h1=...` header, HMAC-SHA256 over `{ts}:{body}`.
fn verify_paddle(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    let header_name = "paddle-signature";
    let Some(sig_header) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    let (timestamp, signatures) = match parse_paddle_header(sig_header) {
        Some(v) => v,
        None => {
            return VerificationResult::Invalid(SignatureError::invalid_encoding(
                "Could not parse paddle-signature header (expected ts=...,h1=...)",
            ));
        }
    };

    let payload = prefixed_body(&format!("{timestamp}:"), body);
    let expected = hex::encode(hmac_sha256(secret, &payload));

    if signatures
        .iter()
        .any(|sig| ct_str_eq(&sig.to_lowercase(), &expected))
    {
        VerificationResult::Valid
    } else {
        let received = signatures.first().map(|s| s.as_str()).unwrap_or("");
        let mut err = SignatureError::mismatch(received);
        err.timestamp = timestamp.parse::<i64>().ok();
        err.header = Some(header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

fn parse_paddle_header(header: &str) -> Option<(String, Vec<String>)> {
    let mut timestamp = None;
    let mut signatures = Vec::new();

    // Paddle uses semicolons or commas as separators
    for part in header.split([';', ',']) {
        let trimmed = part.js_trim();
        if let Some((key, value)) = trimmed.split_once('=') {
            let key = key.js_trim().to_lowercase();
            let value = value.js_trim();
            if value.is_empty() {
                continue;
            }
            match key.as_str() {
                "ts" => timestamp = Some(value.to_string()),
                "h1" => signatures.push(value.to_lowercase()),
                _ => {}
            }
        }
    }

    let ts = timestamp?;
    if signatures.is_empty() {
        return None;
    }
    Some((ts, signatures))
}

/// Linear: HMAC-SHA256, header may have optional `sha256=` prefix.
fn verify_linear(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    let header_name = "linear-signature";
    let Some(sig_header) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    let received = sig_header.js_trim();
    // Strip optional sha256= prefix
    let hex_sig = received.strip_prefix("sha256=").unwrap_or(received);

    let expected = hex::encode(hmac_sha256(secret, body));
    if ct_str_eq(&hex_sig.to_lowercase(), &expected) {
        VerificationResult::Valid
    } else {
        let mut err = SignatureError::mismatch(&hex_sig.to_lowercase());
        err.header = Some(header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

/// Vercel: HMAC-SHA1, hex encoded.
fn verify_vercel(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    let header_name = "x-vercel-signature";
    let Some(sig_header) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    let expected = hex::encode(hmac_sha1(secret, body));
    let received = sig_header.js_trim().to_lowercase();

    if ct_str_eq(&received, &expected) {
        VerificationResult::Valid
    } else {
        let mut err = SignatureError::mismatch(&received);
        err.header = Some(header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

/// GitLab: a secret token is sent as it is in `x-gitlab-token` and compared in
/// constant time (no HMAC). A signing token (GitLab 19.0 and later,
/// generally available in 19.1; a `whsec_` secret) signs with Standard Webhooks headers instead, so the
/// secret picks the scheme; with one, a missing `webhook-signature` is a
/// missing signature even when `x-gitlab-token` is sent.
fn verify_gitlab(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    if secret.starts_with(b"whsec_") {
        return verify_standard_webhooks(secret, headers, body);
    }
    let header_name = "x-gitlab-token";
    let Some(token) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    if ct_eq(token.as_bytes(), secret) {
        VerificationResult::Valid
    } else {
        let mut err = SignatureError {
            code: "mismatch",
            received: None,
            timestamp: None,
            header: Some(header_name.to_string()),
            message: Some("Token does not match".to_string()),
        };
        err.received = Some(truncate(token, 8)); // Show first 8 chars only
        VerificationResult::Invalid(err)
    }
}

/// Typeform: HMAC-SHA256 over the raw JSON body, base64 encoded with sha256= prefix.
fn verify_typeform(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    use base64::Engine;
    let header_name = "typeform-signature";
    let Some(sig_header) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    let received = sig_header
        .js_trim()
        .strip_prefix("sha256=")
        .unwrap_or(sig_header.js_trim());

    if received.is_empty() {
        return VerificationResult::Invalid(SignatureError::invalid_encoding(
            "Expected sha256={base64} in typeform-signature",
        ));
    }

    let expected = base64::engine::general_purpose::STANDARD.encode(hmac_sha256(secret, body));

    if ct_str_eq(received, &expected) {
        VerificationResult::Valid
    } else {
        let mut err = SignatureError::mismatch(received);
        err.header = Some(header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

/// Svix (Clerk, Resend): normalize svix-* headers to webhook-*, delegate to
/// Standard Webhooks.
fn verify_clerk(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    let mut normalized = headers.clone();
    // Map svix-* to webhook-* if webhook-* is not already present
    if let Some(id) = get_header(headers, "svix-id")
        && get_header(headers, "webhook-id").is_none()
    {
        normalized.insert("webhook-id".to_string(), id.to_string());
    }
    if let Some(ts) = get_header(headers, "svix-timestamp")
        && get_header(headers, "webhook-timestamp").is_none()
    {
        normalized.insert("webhook-timestamp".to_string(), ts.to_string());
    }
    if let Some(sig) = get_header(headers, "svix-signature")
        && get_header(headers, "webhook-signature").is_none()
    {
        normalized.insert("webhook-signature".to_string(), sig.to_string());
    }
    verify_standard_webhooks(secret, &normalized, body)
}

/// Discord: Ed25519 signature verification using the application's public key.
fn verify_discord(
    public_key_bytes: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    let sig_header_name = "x-signature-ed25519";
    let ts_header_name = "x-signature-timestamp";
    let Some(sig_header) = get_header(headers, sig_header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(sig_header_name));
    };
    let Some(timestamp) = get_header(headers, ts_header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(ts_header_name));
    };

    // Decode hex public key
    let pk_bytes = match hex::decode(public_key_bytes) {
        Ok(b) => b,
        Err(_) => {
            return VerificationResult::Invalid(SignatureError::invalid_encoding(
                "Could not decode public key as hex",
            ));
        }
    };

    let pk_array: [u8; 32] = match pk_bytes.as_slice().try_into() {
        Ok(a) => a,
        Err(_) => {
            return VerificationResult::Invalid(SignatureError::invalid_encoding(&format!(
                "Ed25519 public key must be 32 bytes, got {}",
                pk_bytes.len()
            )));
        }
    };
    // ring checks the key when it verifies, so a 32-byte value that is not
    // a curve point reads as a failed signature below.
    let verifying_key = UnparsedPublicKey::new(&ED25519, pk_array);

    // Decode hex signature
    let sig_bytes = match hex::decode(sig_header.js_trim()) {
        Ok(b) => b,
        Err(_) => {
            return VerificationResult::Invalid(SignatureError::invalid_encoding(
                "Could not decode signature as hex",
            ));
        }
    };

    let sig_array: [u8; 64] = match sig_bytes.as_slice().try_into() {
        Ok(a) => a,
        Err(_) => {
            return VerificationResult::Invalid(SignatureError::invalid_encoding(
                "Invalid Ed25519 signature length (expected 64 bytes)",
            ));
        }
    };
    // Message = timestamp + body
    let mut message = timestamp.as_bytes().to_vec();
    message.extend_from_slice(body);

    match verifying_key.verify(&message, &sig_array) {
        Ok(()) => VerificationResult::Valid,
        Err(_) => {
            let mut err = SignatureError {
                code: "mismatch",
                received: Some(truncate(sig_header.js_trim(), 64)),
                timestamp: None,
                header: Some(sig_header_name.to_string()),
                message: Some("Ed25519 signature verification failed".to_string()),
            };
            err.timestamp = timestamp.parse::<i64>().ok();
            VerificationResult::Invalid(err)
        }
    }
}

/// The key a Standard Webhooks secret names.
enum StandardWebhookKey {
    /// A `whsec_` (or bare) secret: the HMAC key for `v1` signatures.
    Symmetric(Vec<u8>),
    /// A `whpk_` Ed25519 public key for `v1a` and `v2a` signatures, with the
    /// endpoint ID written after it (`whpk_<key>:<endpoint id>`), which `v2a`
    /// needs.
    Asymmetric {
        public_key: [u8; 32],
        endpoint_id: Option<String>,
    },
}

/// Read a Standard Webhooks secret as the SDK does. `whpk_<base64>` (padded
/// standard base64 of 32 bytes), optionally followed by `:<endpoint id>`, is
/// a public key. Anything else is symmetric: the base64 after an optional
/// `whsec_`, or the secret's own bytes (prefix included) when that is not
/// base64. A key that decodes to nothing is refused, since anybody can sign
/// with an empty HMAC key, and so is a secret that holds `whpk_` in any other
/// form, since a public key is no HMAC key.
///
/// A public key that cannot be used is a failed check rather than a skipped
/// one, so that the request shows the reason.
fn standard_webhook_key(secret: &[u8]) -> Result<StandardWebhookKey, VerificationResult> {
    let secret_str = String::from_utf8_lossy(secret);
    if let Some(rest) = secret_str.strip_prefix("whpk_") {
        let (encoded, endpoint_id) = match rest.split_once(':') {
            Some((encoded, endpoint_id)) => (encoded, Some(endpoint_id)),
            None => (rest, None),
        };
        let body = encoded.trim_end_matches('=');
        let well_formed = encoded.len().is_multiple_of(4)
            && encoded.len() - body.len() <= 2
            && !body.is_empty()
            && body
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/');
        let public_key: Option<[u8; 32]> = well_formed
            .then(|| forgiving_base64_decode(encoded))
            .flatten()
            .and_then(|bytes| bytes.try_into().ok());
        let Some(public_key) = public_key else {
            return Err(VerificationResult::Invalid(
                SignatureError::invalid_encoding(
                    "A whpk_ public key must be the base64 of a 32-byte Ed25519 key",
                ),
            ));
        };
        return Ok(StandardWebhookKey::Asymmetric {
            public_key,
            endpoint_id: endpoint_id.filter(|id| !id.is_empty()).map(str::to_string),
        });
    }
    let raw_secret = secret_str.strip_prefix("whsec_").unwrap_or(&secret_str);
    let key = match forgiving_base64_decode(raw_secret) {
        Some(key) => key,
        None if secret_str.to_ascii_lowercase().contains("whpk_") => {
            return Err(VerificationResult::Invalid(
                SignatureError::invalid_encoding(
                    "To check Standard Webhooks signatures, pass the key exactly as whpk_<key>",
                ),
            ));
        }
        None => secret.to_vec(),
    };
    if key.is_empty() {
        return Err(VerificationResult::Skipped(SignatureError {
            code: "missing_secret",
            received: None,
            timestamp: None,
            header: None,
            message: Some("The signing secret decodes to an empty key".to_string()),
        }));
    }
    Ok(StandardWebhookKey::Symmetric(key))
}

/// At most this many asymmetric signatures (`v1a`, `v2a`) of a request are
/// checked: each costs an Ed25519 verify, `v1a` over the whole body.
const MAX_ASYMMETRIC_SIGNATURES: usize = 8;

/// At most this many `v1` signatures of a `webhook-signature` header are
/// compared, so a header listing thousands costs no more than a few.
const MAX_STANDARD_SIGNATURES: usize = 32;

/// The signatures in a `webhook-signature` header with exactly the given
/// version (`v1a`, `v2a`), in order.
fn standard_signatures_of<'a>(header: &'a str, version: &str) -> Vec<&'a str> {
    standard_entries(header)
        .filter_map(|(entry_version, signature)| (entry_version == version).then_some(signature))
        .collect()
}

/// The `(version, signature)` entries of a `webhook-signature` header, in
/// order, those with an empty signature left out.
fn standard_entries(header: &str) -> impl Iterator<Item = (&str, &str)> {
    header.split_whitespace().filter_map(|entry| {
        // Repeated headers folded with ", " leave a trailing comma on every
        // entry but the last.
        let (version, signature) = entry.trim_end_matches(',').split_once(',')?;
        (!signature.is_empty()).then_some((version, signature))
    })
}

/// Whether `signature` (base64 of 64 bytes) is an Ed25519 signature of `message`.
fn ed25519_verifies(public_key: &[u8; 32], signature: &str, message: &[u8]) -> bool {
    let Some(signature) = forgiving_base64_decode(signature).filter(|sig| sig.len() == 64) else {
        return false;
    };
    UnparsedPublicKey::new(&ED25519, public_key)
        .verify(message, &signature)
        .is_ok()
}

/// Standard Webhooks. A `whsec_` (or bare base64) secret checks the `v1`
/// signatures, base64 HMAC-SHA256 over `{msg_id}.{timestamp}.{body}`. A
/// `whpk_` public key checks the asymmetric ones: `v2a`, Ed25519 over the
/// SHA-256 of `{endpoint_id}.{msg_id}.{timestamp}.{body}` (only with an
/// endpoint ID, `whpk_<key>:<endpoint id>`), and the deprecated `v1a`,
/// Ed25519 over `{msg_id}.{timestamp}.{body}`. Signatures of the other kind
/// are ignored; any applicable one matching is enough, and only the first 8
/// applicable `v1a`/`v2a` signatures (each an Ed25519 verify) or 32 `v1` ones
/// are checked, in header order. The body is signed as its exact bytes.
fn verify_standard_webhooks(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    use base64::Engine;

    // Read first, so a secret with no usable key is reported whatever the
    // request carries.
    let key = match standard_webhook_key(secret) {
        Ok(key) => key,
        Err(result) => return result,
    };
    let Some(msg_id) = get_header(headers, "webhook-id") else {
        return VerificationResult::Skipped(SignatureError::missing_header("webhook-id"));
    };
    let Some(timestamp) = get_header(headers, "webhook-timestamp") else {
        return VerificationResult::Skipped(SignatureError::missing_header("webhook-timestamp"));
    };
    let Some(sig_header) = get_header(headers, "webhook-signature") else {
        return VerificationResult::Skipped(SignatureError::missing_header("webhook-signature"));
    };

    let content = prefixed_body(&format!("{msg_id}.{timestamp}."), body);
    let mismatch = |received: &str, message: Option<&str>| {
        let mut err = SignatureError::mismatch(received);
        err.timestamp = timestamp.parse::<i64>().ok();
        err.header = Some("webhook-signature".to_string());
        if let Some(message) = message {
            err.message = Some(message.to_string());
        }
        VerificationResult::Invalid(err)
    };

    let (public_key, endpoint_id) = match key {
        StandardWebhookKey::Symmetric(key_bytes) => {
            let expected =
                base64::engine::general_purpose::STANDARD.encode(hmac_sha256(&key_bytes, &content));
            // Format is "v1,{base64}", possibly several separated by spaces.
            let signatures = parse_standard_signatures(sig_header);
            if signatures.is_empty() {
                return VerificationResult::Invalid(SignatureError::invalid_encoding(
                    "Could not parse webhook-signature header",
                ));
            }
            if signatures.iter().any(|sig| ct_str_eq(sig, &expected)) {
                return VerificationResult::Valid;
            }
            return mismatch(&signatures[0], None);
        }
        StandardWebhookKey::Asymmetric {
            public_key,
            endpoint_id,
        } => (public_key, endpoint_id),
    };

    // The first MAX_ASYMMETRIC_SIGNATURES that apply, in header order: v2a
    // only with an endpoint ID to check it with.
    let digest = endpoint_id
        .as_ref()
        .map(|endpoint_id| sha256(&prefixed_body(&format!("{endpoint_id}."), &content)));
    let valid = standard_entries(sig_header)
        .filter_map(|(version, signature)| match version {
            "v2a" => digest.as_deref().map(|digest| (signature, digest)),
            "v1a" => Some((signature, content.as_slice())),
            _ => None,
        })
        .take(MAX_ASYMMETRIC_SIGNATURES)
        .any(|(signature, message)| ed25519_verifies(&public_key, signature, message));
    if valid {
        return VerificationResult::Valid;
    }
    let v2a = standard_signatures_of(sig_header, "v2a");
    let v1a = standard_signatures_of(sig_header, "v1a");
    let received = v2a.first().or(v1a.first()).copied().unwrap_or("");
    if v2a.is_empty() && v1a.is_empty() {
        return mismatch(
            sig_header.js_trim(),
            Some(
                "A whpk_ public key checks v2a and v1a signatures, and webhook-signature has neither",
            ),
        );
    }
    if endpoint_id.is_none() && v1a.is_empty() {
        return mismatch(
            received,
            Some("v2a signatures need the endpoint ID: save the key as whpk_<key>:<endpoint id>"),
        );
    }
    mismatch(received, None)
}

/// Parse Standard Webhooks signature header: `v1,{base64}` possibly with
/// multiple entries, read as the SDK reads it (every `v1,` followed by
/// base64 characters, else a single `v1,<signature>`).
fn parse_standard_signatures(header: &str) -> Vec<String> {
    let mut signatures = Vec::new();

    let mut rest = header;
    while let Some(index) = rest.find("v1,") {
        let after = &rest[index + 3..];
        let len = after
            .find(|ch: char| !(ch.is_ascii_alphanumeric() || matches!(ch, '+' | '/' | '=')))
            .unwrap_or(after.len());
        if len > 0 {
            signatures.push(after[..len].to_string());
            if signatures.len() == MAX_STANDARD_SIGNATURES {
                break;
            }
        }
        rest = &after[len..];
    }

    if !signatures.is_empty() {
        return signatures;
    }

    // Fallback: the version before the first comma, the signature up to the
    // next one, as the SDKs read it.
    let mut parts = header.split(',');
    if let (Some(version), Some(signature)) = (parts.next(), parts.next())
        && version.js_trim() == "v1"
        && !signature.js_trim().is_empty()
    {
        signatures.push(signature.js_trim().to_string());
    }

    signatures
}

/// Generic HMAC-SHA256: verify against a user-specified header.
fn verify_generic_hmac(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
    header_name: Option<&str>,
) -> VerificationResult {
    let header_name = match header_name {
        Some(h) if !h.is_empty() => h,
        _ => {
            return VerificationResult::Skipped(SignatureError {
                code: "missing_header",
                received: None,
                timestamp: None,
                header: None,
                message: Some("Generic HMAC requires a signing_header configuration".to_string()),
            });
        }
    };

    let Some(sig_header) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    let expected_hex = hex::encode(hmac_sha256(secret, body));
    let received = sig_header.js_trim();

    // Try hex comparison first, then base64
    if ct_str_eq(&received.to_lowercase(), &expected_hex) {
        return VerificationResult::Valid;
    }

    use base64::Engine;
    let expected_b64 = base64::engine::general_purpose::STANDARD.encode(hmac_sha256(secret, body));
    if ct_str_eq(received, &expected_b64) {
        return VerificationResult::Valid;
    }

    // Also try stripping common prefixes like sha256=
    let stripped = received
        .strip_prefix("sha256=")
        .or_else(|| received.strip_prefix("SHA256="))
        .unwrap_or(received);
    if ct_str_eq(&stripped.to_lowercase(), &expected_hex) {
        return VerificationResult::Valid;
    }

    let mut err = SignatureError::mismatch(&received.to_lowercase());
    err.header = Some(header_name.to_string());
    VerificationResult::Invalid(err)
}

/// Raw hex HMAC-SHA256 over the body, sent in a provider-specific header.
/// Accepts an optional `prefix=` form (e.g. `sha256=...`) for parity with the
/// SDK helper. Shared by Lemon Squeezy, Coinbase Commerce, Razorpay, and Cal.com.
fn verify_hex_sha256(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
    header_name: &'static str,
) -> VerificationResult {
    let Some(sig_header) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    let received = sig_header.js_trim();
    // Take the part after the first `=` when a `prefix=` form is used; otherwise
    // treat the entire value as the hex signature.
    let hex_sig = match received.split_once('=') {
        Some((_, rest)) => rest,
        None => received,
    };
    if hex_sig.is_empty() {
        return VerificationResult::Invalid(SignatureError::invalid_encoding(&format!(
            "Empty signature in {header_name}"
        )));
    }

    let expected = hex::encode(hmac_sha256(secret, body));
    if ct_str_eq(&hex_sig.to_lowercase(), &expected) {
        VerificationResult::Valid
    } else {
        let mut err = SignatureError::mismatch(&hex_sig.to_lowercase());
        err.header = Some(header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

/// Intercom: HMAC-SHA1 over the body, header is `sha1={hex}`.
fn verify_intercom(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    let header_name = "x-hub-signature";
    let Some(sig_header) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    let received = sig_header.js_trim();
    let hex_sig = match received.strip_prefix("sha1=") {
        Some(h) => h,
        None => {
            return VerificationResult::Invalid(SignatureError::invalid_encoding(
                "Expected sha1= prefix on x-hub-signature",
            ));
        }
    };

    let expected = hex::encode(hmac_sha1(secret, body));
    if ct_str_eq(&hex_sig.to_lowercase(), &expected) {
        VerificationResult::Valid
    } else {
        let mut err = SignatureError::mismatch(&hex_sig.to_lowercase());
        err.header = Some(header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

/// Telegram: constant-time comparison of the secret token (no HMAC).
fn verify_telegram(secret: &[u8], headers: &HashMap<String, String>) -> VerificationResult {
    let header_name = "x-telegram-bot-api-secret-token";
    let Some(token) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    if ct_eq(token.as_bytes(), secret) {
        VerificationResult::Valid
    } else {
        let err = SignatureError {
            code: "mismatch",
            received: Some(truncate(token, 8)), // Show first 8 chars only
            timestamp: None,
            header: Some(header_name.to_string()),
            message: Some("Token does not match".to_string()),
        };
        VerificationResult::Invalid(err)
    }
}

/// Square: HMAC-SHA256 over `notificationURL + rawBody`, base64 encoded, sent in
/// `x-square-hmacsha256-signature`. The signature is bound to the exact
/// notification URL, so the request URL must be available.
fn verify_square(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
    request_url: Option<&str>,
) -> VerificationResult {
    use base64::Engine;
    let header_name = "x-square-hmacsha256-signature";
    let Some(sig_header) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    let Some(url) = request_url else {
        return VerificationResult::Skipped(SignatureError {
            code: "missing_header",
            received: None,
            timestamp: None,
            header: None,
            message: Some("Square verification requires the request URL".to_string()),
        });
    };

    // Payload is the notification URL concatenated with the raw body bytes.
    let mut payload = url.as_bytes().to_vec();
    payload.extend_from_slice(body);

    let expected = base64::engine::general_purpose::STANDARD.encode(hmac_sha256(secret, &payload));
    let received = sig_header.js_trim();

    if ct_str_eq(received, &expected) {
        VerificationResult::Valid
    } else {
        let mut err = SignatureError::mismatch(received);
        err.header = Some(header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

/// Maximum age of a HubSpot v3 timestamp before the request is rejected (replay
/// protection). HubSpot recommends 5 minutes.
const HUBSPOT_MAX_AGE_MS: i64 = 5 * 60 * 1000;

/// The method HubSpot signs, upper case: POST when none is given or it is
/// empty, as the SDKs default it.
fn hubspot_method(method: Option<&str>) -> String {
    match method {
        Some(method) if !method.is_empty() => method.to_uppercase(),
        _ => "POST".to_string(),
    }
}

/// JavaScript's `Number(text)` for a string, as the SDKs read HubSpot's
/// timestamp: NaN when it is not a number, 0 when blank.
fn js_to_number(text: &str) -> f64 {
    let text = text.js_trim();
    if text.is_empty() {
        return 0.0;
    }
    let radix = |digits: &str, base: u32| -> f64 {
        if digits.is_empty() || !digits.chars().all(|ch| ch.is_digit(base)) {
            return f64::NAN;
        }
        digits.chars().fold(0.0, |value, ch| {
            value * f64::from(base) + f64::from(ch.to_digit(base).unwrap_or(0))
        })
    };
    match text
        .get(..2)
        .map(|prefix| prefix.to_ascii_lowercase())
        .as_deref()
    {
        Some("0x") => return radix(&text[2..], 16),
        Some("0o") => return radix(&text[2..], 8),
        Some("0b") => return radix(&text[2..], 2),
        _ => {}
    }
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    if unsigned == "Infinity" {
        return if text.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        };
    }
    // Rust's parser also reads "inf" and "nan", which JavaScript does not.
    if !unsigned
        .chars()
        .all(|ch| ch.is_ascii_digit() || matches!(ch, '.' | 'e' | 'E' | '+' | '-'))
    {
        return f64::NAN;
    }
    text.parse::<f64>().unwrap_or(f64::NAN)
}

/// HubSpot v3: base64 HMAC-SHA256 over `requestMethod + requestUri + rawBody +
/// timestamp`, sent in `x-hubspot-signature-v3` with the request timestamp (in
/// milliseconds) in `x-hubspot-request-timestamp`. The signature is bound to the
/// exact method and URI, so both must be available. Timestamps older than
/// `HUBSPOT_MAX_AGE_MS` are rejected to defeat replay attacks.
#[cfg(test)]
fn verify_hubspot(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
    request_url: Option<&str>,
    method: Option<&str>,
) -> VerificationResult {
    verify_hubspot_at(
        secret,
        headers,
        body,
        request_url,
        method,
        now_ms(),
        Some("any"),
    )
}

/// HubSpot at the given clock (milliseconds). With `legacy` (`v1`, `v2` or
/// `any`, as the SDKs' `hubspotLegacy`), a request without
/// `x-hubspot-signature-v3` but with `x-hubspot-signature` of that version is
/// checked as v1 or v2 (see [`verify_hubspot_legacy`]); another version is
/// refused.
pub(crate) fn verify_hubspot_at(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
    request_url: Option<&str>,
    method: Option<&str>,
    now_ms: i64,
    legacy: Option<&str>,
) -> VerificationResult {
    use base64::Engine;
    let sig_header_name = "x-hubspot-signature-v3";
    if let Some(mode) = legacy
        && get_header(headers, sig_header_name).is_none()
        && let Some(legacy_header) = get_header(headers, "x-hubspot-signature")
    {
        let version_header = "x-hubspot-signature-version";
        let version = get_header(headers, version_header)
            .unwrap_or("")
            .js_trim()
            .to_lowercase();
        let version = if version.is_empty() {
            "v1".to_string()
        } else {
            version
        };
        if mode != "any" && version != mode {
            return VerificationResult::Invalid(SignatureError {
                code: "unsupported",
                received: Some(truncate(&version, 64)),
                timestamp: None,
                header: Some(version_header.to_string()),
                message: Some(format!(
                    "HubSpot {} signatures are not accepted here, only {mode}",
                    truncate(&version, 64)
                )),
            });
        }
        return verify_hubspot_legacy(secret, headers, body, legacy_header, request_url, method);
    }
    let ts_header_name = "x-hubspot-request-timestamp";

    let Some(sig_header) = get_header(headers, sig_header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(sig_header_name));
    };
    let Some(timestamp) = get_header(headers, ts_header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(ts_header_name));
    };
    let Some(url) = request_url else {
        return VerificationResult::Skipped(SignatureError {
            code: "missing_header",
            received: None,
            timestamp: None,
            header: None,
            message: Some("HubSpot verification requires the request URL".to_string()),
        });
    };
    let method = hubspot_method(method);

    // The timestamp (epoch milliseconds) is read as JavaScript's Number()
    // reads it, as the SDKs read it, so `1767225600000.0` is a timestamp too.
    let ts = js_to_number(timestamp);
    if !ts.is_finite() {
        return VerificationResult::Invalid(SignatureError::invalid_encoding(
            "x-hubspot-request-timestamp is not a number",
        ));
    }
    // Whole milliseconds for the error report; the age check uses the value.
    let ts_ms = ts as i64;

    // Reject stale timestamps (replay protection).
    if (now_ms as f64 - ts).abs() > HUBSPOT_MAX_AGE_MS as f64 {
        let mut err = SignatureError {
            code: "timestamp_expired",
            received: None,
            timestamp: Some(ts_ms),
            header: Some(ts_header_name.to_string()),
            message: Some("HubSpot timestamp is outside the 5-minute freshness window".to_string()),
        };
        err.received = Some(truncate(sig_header.js_trim(), 64));
        return VerificationResult::Invalid(err);
    }

    // Signed payload: method + uri + raw body + timestamp. HubSpot decodes a
    // documented set of reserved percent-encoded characters in the URI before
    // signing, so apply the same map to match signatures for URLs containing them.
    let decoded_uri = decode_hubspot_uri(url);
    let mut payload = Vec::new();
    payload.extend_from_slice(method.as_bytes());
    payload.extend_from_slice(decoded_uri.as_bytes());
    payload.extend_from_slice(body);
    payload.extend_from_slice(timestamp.as_bytes());

    let expected = base64::engine::general_purpose::STANDARD.encode(hmac_sha256(secret, &payload));
    let received = sig_header.js_trim();

    if ct_str_eq(received, &expected) {
        VerificationResult::Valid
    } else {
        let mut err = SignatureError::mismatch(received);
        err.timestamp = Some(ts_ms);
        err.header = Some(sig_header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

/// HubSpot v1 and v2: the hex SHA-256 (a plain hash, not an HMAC) of
/// `clientSecret + rawBody` (v1) or `clientSecret + method + url + rawBody`
/// (v2, the URL exactly as given, not decoded as v3 decodes it), sent in
/// `x-hubspot-signature` with the version in `x-hubspot-signature-version`
/// (`v1` when absent, in any case). Neither carries a timestamp, so neither
/// has an age limit; any other version fails.
fn verify_hubspot_legacy(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
    sig_header: &str,
    request_url: Option<&str>,
    method: Option<&str>,
) -> VerificationResult {
    let header_name = "x-hubspot-signature";
    let version_header = "x-hubspot-signature-version";
    let version = get_header(headers, version_header)
        .unwrap_or("")
        .js_trim()
        .to_lowercase();
    let mut source = secret.to_vec();
    match version.as_str() {
        "" | "v1" => {}
        "v2" => {
            let Some(url) = request_url else {
                return VerificationResult::Skipped(SignatureError {
                    code: "missing_header",
                    received: None,
                    timestamp: None,
                    header: None,
                    message: Some("HubSpot v2 verification requires the request URL".to_string()),
                });
            };
            source.extend_from_slice(hubspot_method(method).as_bytes());
            source.extend_from_slice(url.as_bytes());
        }
        other => {
            return VerificationResult::Invalid(SignatureError {
                code: "unsupported",
                received: Some(truncate(other, 64)),
                timestamp: None,
                header: Some(version_header.to_string()),
                message: Some(format!(
                    "Unsupported HubSpot signature version {:?}: x-hubspot-signature is v1 or v2",
                    truncate(other, 64)
                )),
            });
        }
    }
    source.extend_from_slice(body);
    let expected = hex::encode(sha256(&source));
    let received = sig_header.js_trim().to_lowercase();
    if ct_str_eq(&received, &expected) {
        VerificationResult::Valid
    } else {
        let mut err = SignatureError::mismatch(&received);
        err.header = Some(header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

/// Decode the reserved percent-encoded characters that HubSpot v3 normalizes in
/// the request URI before signing (`method + uri + body + timestamp`). The `?`
/// query separator is intentionally left untouched, and none of the decoded
/// characters is `%`, so a single left-to-right replacement pass cannot create a
/// new escape sequence. Matching is case-sensitive on the uppercase encodings
/// HubSpot emits (RFC 3986 recommends uppercase hex).
///
/// See: https://developers.hubspot.com/docs/apps/legacy-apps/authentication/validating-requests
fn decode_hubspot_uri(uri: &str) -> String {
    const REPLACEMENTS: &[(&str, &str)] = &[
        ("%3A", ":"),
        ("%2F", "/"),
        ("%3F", "?"),
        ("%40", "@"),
        ("%21", "!"),
        ("%24", "$"),
        ("%27", "'"),
        ("%28", "("),
        ("%29", ")"),
        ("%2A", "*"),
        ("%2C", ","),
        ("%3B", ";"),
    ];
    let mut decoded = uri.to_string();
    for (encoded, plain) in REPLACEMENTS {
        if decoded.contains(encoded) {
            decoded = decoded.replace(encoded, plain);
        }
    }
    decoded
}

fn adyen_field(value: Option<&serde_json::Value>) -> String {
    match value {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Number(n)) => n.to_string(),
        Some(serde_json::Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn adyen_data_to_sign(item: &serde_json::Value) -> String {
    [
        adyen_field(item.get("pspReference")),
        adyen_field(item.get("originalReference")),
        adyen_field(item.get("merchantAccountCode")),
        adyen_field(item.get("merchantReference")),
        adyen_field(item.get("amount").and_then(|amount| amount.get("value"))),
        adyen_field(item.get("amount").and_then(|amount| amount.get("currency"))),
        adyen_field(item.get("eventCode")),
        adyen_field(item.get("success")),
    ]
    .join(":")
}

/// Adyen, keyed by the hex HMAC key. A standard notification (a JSON object
/// with `notificationItems`) carries base64(HMAC-SHA256(key, signed fields))
/// at `additionalData.hmacSignature` inside each notification item, and every
/// item must verify. Other webhooks (Balance Platform, Management API) carry
/// the base64 HMAC-SHA256 of the raw body in the `hmacsignature` header, with
/// `protocol: HmacSHA256` beside it, and are always JSON objects.
fn verify_adyen(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    use base64::Engine;
    let parsed: Option<serde_json::Value> = serde_json::from_slice(body).ok();
    let notification_items = parsed
        .as_ref()
        .and_then(|value| value.as_object())
        .and_then(|object| object.get("notificationItems"));

    let Some(notification_items) = notification_items else {
        // Not a standard notification: the header carries an HMAC of the raw body.
        let header_name = "hmacsignature";
        let Some(sig_header) = get_header(headers, header_name) else {
            return VerificationResult::Skipped(SignatureError::missing_header(header_name));
        };
        // Adyen's header-signed webhooks are always JSON objects. Anything
        // else (one item's colon-joined fields, say, which its own
        // hmacSignature signs) is not such a webhook, so the signature that
        // came with it does not verify.
        if !parsed.as_ref().is_some_and(serde_json::Value::is_object) {
            let mut err = SignatureError::mismatch(sig_header.js_trim());
            err.header = Some(header_name.to_string());
            return VerificationResult::Invalid(err);
        }
        if let Some(protocol) = get_header(headers, "protocol")
            && !protocol.js_trim().eq_ignore_ascii_case("HmacSHA256")
        {
            return VerificationResult::Invalid(SignatureError {
                code: "unsupported",
                received: Some(truncate(protocol, 64)),
                timestamp: None,
                header: Some("protocol".to_string()),
                message: Some(
                    "Adyen's protocol header must be HmacSHA256 for an hmacsignature".to_string(),
                ),
            });
        }
        let expected = match hmac_sha256_hex_key(secret, body) {
            Ok(mac) => base64::engine::general_purpose::STANDARD.encode(mac),
            Err(err) => return VerificationResult::Invalid(*err),
        };
        let received = sig_header.js_trim();
        if ct_str_eq(received, &expected) {
            return VerificationResult::Valid;
        }
        let mut err = SignatureError::mismatch(received);
        err.header = Some(header_name.to_string());
        return VerificationResult::Invalid(err);
    };

    let Some(items) = notification_items.as_array() else {
        return VerificationResult::Skipped(SignatureError {
            code: "missing_header",
            received: None,
            timestamp: None,
            header: Some("notificationItems".to_string()),
            message: Some("Adyen notificationItems is not a list".to_string()),
        });
    };

    // Every notification item must carry its own valid signature: one genuine
    // item must not vouch for forged or unsigned siblings in the same batch.
    let mut signed_items = 0usize;
    let mut unsigned_items = 0usize;
    for notification in items {
        let Some(item) = notification.get("NotificationRequestItem") else {
            continue;
        };
        let Some(signature) = item
            .get("additionalData")
            .and_then(|data| data.get("hmacSignature"))
            .and_then(|sig| sig.as_str())
        else {
            unsigned_items += 1;
            continue;
        };
        signed_items += 1;
        let payload = adyen_data_to_sign(item);
        let expected = match hmac_sha256_hex_key(secret, payload.as_bytes()) {
            Ok(mac) => base64::engine::general_purpose::STANDARD.encode(mac),
            Err(err) => return VerificationResult::Invalid(*err),
        };
        if !ct_str_eq(signature, &expected) {
            let mut err = SignatureError::mismatch(signature);
            err.header = Some("additionalData.hmacSignature".to_string());
            return VerificationResult::Invalid(err);
        }
    }

    if signed_items == 0 {
        return VerificationResult::Skipped(SignatureError {
            code: "missing_header",
            received: None,
            timestamp: None,
            header: Some("additionalData.hmacSignature".to_string()),
            message: Some("Adyen body is missing additionalData.hmacSignature".to_string()),
        });
    }

    if unsigned_items > 0 {
        return VerificationResult::Invalid(SignatureError {
            code: "mismatch",
            received: None,
            timestamp: None,
            header: Some("additionalData.hmacSignature".to_string()),
            message: Some(format!(
                "Adyen batch contains {unsigned_items} notification item(s) without an hmacSignature"
            )),
        });
    }

    VerificationResult::Valid
}

/// What one set of Mailgun signature fields says.
enum MailgunCheck {
    /// The fields are missing or empty.
    Missing,
    Valid,
    Mismatch(SignatureError),
}

/// The hex HMAC-SHA256 of `timestamp + token` compared with `signature`.
fn mailgun_fields_check(
    secret: &[u8],
    timestamp: Option<&str>,
    token: Option<&str>,
    signature: Option<&str>,
    field: &str,
) -> MailgunCheck {
    let (Some(timestamp), Some(token), Some(signature)) = (timestamp, token, signature) else {
        return MailgunCheck::Missing;
    };
    if timestamp.is_empty() || token.is_empty() || signature.is_empty() {
        return MailgunCheck::Missing;
    }
    let expected = hex::encode(hmac_sha256(
        secret,
        format!("{timestamp}{token}").as_bytes(),
    ));
    let received = signature.to_lowercase();
    if ct_str_eq(&received, &expected) {
        MailgunCheck::Valid
    } else {
        let mut err = SignatureError::mismatch(&received);
        err.timestamp = timestamp.parse::<i64>().ok();
        err.header = Some(field.to_string());
        MailgunCheck::Mismatch(err)
    }
}

/// The signature fields of a JSON object (`signature`, `parent-signature`).
fn mailgun_json_check(secret: &[u8], fields: &serde_json::Value, field: &str) -> MailgunCheck {
    mailgun_fields_check(
        secret,
        fields["timestamp"].as_str(),
        fields["token"].as_str(),
        fields["signature"].as_str(),
        field,
    )
}

/// Mailgun: HMAC-SHA256 hex over `timestamp + token`. Unlike every other
/// provider, Mailgun does not send a signature header: the `timestamp`,
/// `token` and `signature` fields travel in the body. A JSON body (event
/// webhooks) carries them in `signature`, and one for a subaccount also in
/// `parent-signature`, made with the parent account's key; either verifying
/// is enough. A body that is not JSON is read as a urlencoded form (Routes
/// forward and store posts of messages without attachments), with the three
/// as top-level fields; multipart Routes posts (messages with attachments)
/// and JSON forwards with `X-Mailgun-Signature` headers are not checked.
/// Bodies missing the
/// fields are `Skipped` (this function never panics on bad input).
fn verify_mailgun(
    secret: &[u8],
    _headers: &HashMap<String, String>,
    body: &[u8],
) -> VerificationResult {
    let checks = match serde_json::from_slice::<serde_json::Value>(body) {
        // A JSON value that is not an object has no fields: indexing it is Null.
        Ok(parsed) => vec![
            mailgun_json_check(secret, &parsed["signature"], "signature"),
            mailgun_json_check(secret, &parsed["parent-signature"], "parent-signature"),
        ],
        Err(_) => {
            let first = |name: &str| {
                url::form_urlencoded::parse(form_body(body))
                    .find(|(key, _)| key == name)
                    .map(|(_, value)| value.into_owned())
            };
            let (timestamp, token, signature) =
                (first("timestamp"), first("token"), first("signature"));
            vec![mailgun_fields_check(
                secret,
                timestamp.as_deref(),
                token.as_deref(),
                signature.as_deref(),
                "signature",
            )]
        }
    };

    let mut mismatch = None;
    for check in checks {
        match check {
            MailgunCheck::Valid => return VerificationResult::Valid,
            MailgunCheck::Mismatch(err) => {
                mismatch.get_or_insert(err);
            }
            MailgunCheck::Missing => {}
        }
    }
    match mismatch {
        Some(err) => VerificationResult::Invalid(err),
        None => VerificationResult::Skipped(SignatureError {
            code: "missing_header",
            received: None,
            timestamp: None,
            header: Some("signature".to_string()),
            message: Some(
                "Mailgun body is missing its timestamp, token and signature fields".to_string(),
            ),
        }),
    }
}

/// Stripe-style `t=<timestamp>,v1=<hex>` header (Calendly, Mux, WorkOS):
/// HMAC-SHA256 hex over `{t}.{body}`, keyed with the secret bytes as-is. Any of
/// the `v1` entries may match.
fn verify_t_v1_header(
    secret: &[u8],
    headers: &HashMap<String, String>,
    body: &[u8],
    header_name: &'static str,
) -> VerificationResult {
    let Some(sig_header) = get_header(headers, header_name) else {
        return VerificationResult::Skipped(SignatureError::missing_header(header_name));
    };

    let Some((timestamp, signatures)) = parse_stripe_header(sig_header) else {
        return VerificationResult::Invalid(SignatureError::invalid_encoding(&format!(
            "Could not parse {header_name} header (expected t=...,v1=...)"
        )));
    };

    let payload = prefixed_body(&format!("{timestamp}."), body);
    let expected = hex::encode(hmac_sha256(secret, &payload));

    if signatures
        .iter()
        .any(|sig| ct_str_eq(&sig.to_lowercase(), &expected))
    {
        VerificationResult::Valid
    } else {
        let received = signatures.first().map(|s| s.as_str()).unwrap_or("");
        let mut err = SignatureError::mismatch(received);
        err.timestamp = timestamp.parse::<i64>().ok();
        err.header = Some(header_name.to_string());
        VerificationResult::Invalid(err)
    }
}

#[cfg(test)]
#[path = "tests/verification_tests.rs"]
mod tests;
