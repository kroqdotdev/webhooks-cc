use super::*;
use base64::Engine;

fn headers(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

fn make_hmac_sha256(secret: &str, payload: &str) -> String {
    hex::encode(hmac_sha256(secret.as_bytes(), payload.as_bytes()))
}

fn make_hmac_sha256_b64(secret: &[u8], payload: &str) -> String {
    base64::engine::general_purpose::STANDARD.encode(hmac_sha256(secret, payload.as_bytes()))
}

fn make_hmac_sha1_b64(secret: &str, payload: &str) -> String {
    base64::engine::general_purpose::STANDARD
        .encode(hmac_sha1(secret.as_bytes(), payload.as_bytes()))
}

fn make_hmac_sha1(secret: &str, payload: &str) -> String {
    hex::encode(hmac_sha1(secret.as_bytes(), payload.as_bytes()))
}

// ── Auto-detection ──

#[test]
fn detect_stripe() {
    let h = headers(&[("stripe-signature", "t=123,v1=abc")]);
    assert_eq!(detect_provider(&h), Some("stripe"));
}

#[test]
fn detect_github() {
    let h = headers(&[("x-hub-signature-256", "sha256=abc")]);
    assert_eq!(detect_provider(&h), Some("github"));
}

#[test]
fn detect_shopify() {
    let h = headers(&[("x-shopify-hmac-sha256", "abc")]);
    assert_eq!(detect_provider(&h), Some("shopify"));
}

#[test]
fn detect_twilio() {
    let h = headers(&[("x-twilio-signature", "abc")]);
    assert_eq!(detect_provider(&h), Some("twilio"));
}

#[test]
fn detect_slack() {
    let h = headers(&[
        ("x-slack-signature", "v0=abc"),
        ("x-slack-request-timestamp", "123"),
    ]);
    assert_eq!(detect_provider(&h), Some("slack"));
}

#[test]
fn detect_paddle() {
    let h = headers(&[("paddle-signature", "ts=123;h1=abc")]);
    assert_eq!(detect_provider(&h), Some("paddle"));
}

#[test]
fn detect_linear() {
    let h = headers(&[("linear-signature", "abc")]);
    assert_eq!(detect_provider(&h), Some("linear"));
}

#[test]
fn detect_docusign() {
    let h = headers(&[("x-docusign-signature-1", "abc")]);
    assert_eq!(detect_provider(&h), Some("docusign"));
}

#[test]
fn detect_paypal() {
    let h = headers(&[
        ("paypal-transmission-id", "id"),
        ("paypal-transmission-time", "2024-05-16T05:19:23Z"),
        ("paypal-transmission-sig", "sig"),
        (
            "paypal-cert-url",
            "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-test",
        ),
    ]);
    assert_eq!(detect_provider(&h), Some("paypal"));
}

#[test]
fn detect_plaid() {
    let h = headers(&[(
        "plaid-verification",
        "eyJhbGciOiJFUzI1NiJ9.eyJpYXQiOjF9.sig",
    )]);
    assert_eq!(detect_provider(&h), Some("plaid"));
}

#[test]
fn detect_vercel() {
    let h = headers(&[("x-vercel-signature", "abc")]);
    assert_eq!(detect_provider(&h), Some("vercel"));
}

#[test]
fn detect_gitlab() {
    let h = headers(&[("x-gitlab-token", "abc")]);
    assert_eq!(detect_provider(&h), Some("gitlab"));
}

#[test]
fn detect_gitlab_unsigned_event_header() {
    let h = headers(&[("x-gitlab-event", "Push Hook")]);
    assert_eq!(detect_provider(&h), Some("gitlab"));
}

#[test]
fn detect_typeform() {
    let h = headers(&[("typeform-signature", "sha256=abc")]);
    assert_eq!(detect_provider(&h), Some("typeform"));
}

#[test]
fn detect_github_unsigned_event_header() {
    let h = headers(&[("x-github-event", "push")]);
    assert_eq!(detect_provider(&h), Some("github"));
}

#[test]
fn detect_shopify_unsigned_topic_header() {
    let h = headers(&[("x-shopify-topic", "orders/create")]);
    assert_eq!(detect_provider(&h), Some("shopify"));
}

#[test]
fn detect_clerk() {
    let h = headers(&[
        ("svix-id", "msg_123"),
        ("svix-timestamp", "123"),
        ("svix-signature", "v1,abc"),
    ]);
    assert_eq!(detect_provider(&h), Some("clerk"));
}

#[test]
fn detect_discord() {
    let h = headers(&[
        ("x-signature-ed25519", "abc"),
        ("x-signature-timestamp", "123"),
    ]);
    assert_eq!(detect_provider(&h), Some("discord"));
}

#[test]
fn detect_standard_webhooks() {
    let h = headers(&[
        ("webhook-id", "msg_123"),
        ("webhook-signature", "v1,abc"),
        ("webhook-timestamp", "123"),
    ]);
    assert_eq!(detect_provider(&h), Some("standard-webhooks"));
}

#[test]
fn does_not_detect_standard_webhooks_without_timestamp() {
    let h = headers(&[("webhook-id", "msg_123"), ("webhook-signature", "v1,abc")]);
    assert_eq!(detect_provider(&h), None);
}

#[test]
fn detect_none() {
    let h = headers(&[("content-type", "application/json")]);
    assert_eq!(detect_provider(&h), None);
}

// ── Stripe ──

#[test]
fn stripe_valid() {
    let secret = "whsec_test_secret";
    let body = b"{\"type\":\"invoice.paid\"}";
    let ts = "1712764800";
    let payload = format!("{ts}.{}", std::str::from_utf8(body).unwrap());
    let sig = make_hmac_sha256(secret, &payload);
    let h = headers(&[("stripe-signature", &format!("t={ts},v1={sig}"))]);

    assert!(matches!(
        verify_stripe(secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

#[test]
fn stripe_wrong_secret() {
    let body = b"{}";
    let ts = "1712764800";
    let payload = format!("{ts}.{{}}",);
    let sig = make_hmac_sha256("wrong_secret", &payload);
    let h = headers(&[("stripe-signature", &format!("t={ts},v1={sig}"))]);

    assert!(matches!(
        verify_stripe(b"correct_secret", &h, body),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn stripe_missing_header() {
    let h = headers(&[]);
    assert!(matches!(
        verify_stripe(b"secret", &h, b""),
        VerificationResult::Skipped(_)
    ));
}

#[test]
fn stripe_malformed_header() {
    let h = headers(&[("stripe-signature", "garbage")]);
    assert!(matches!(
        verify_stripe(b"secret", &h, b""),
        VerificationResult::Invalid(_)
    ));
}

// ── GitHub ──

#[test]
fn github_valid() {
    let secret = "my_github_secret";
    let body = b"{\"action\":\"opened\"}";
    let sig = make_hmac_sha256(secret, std::str::from_utf8(body).unwrap());
    let h = headers(&[("x-hub-signature-256", &format!("sha256={sig}"))]);

    assert!(matches!(
        verify_github(secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

#[test]
fn github_wrong_secret() {
    let body = b"{}";
    let sig = make_hmac_sha256("wrong", "{}");
    let h = headers(&[("x-hub-signature-256", &format!("sha256={sig}"))]);

    assert!(matches!(
        verify_github(b"correct", &h, body),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn github_missing_header() {
    assert!(matches!(
        verify_github(b"secret", &headers(&[]), b""),
        VerificationResult::Skipped(_)
    ));
}

#[test]
fn github_no_prefix() {
    let h = headers(&[("x-hub-signature-256", "deadbeef")]);
    assert!(matches!(
        verify_github(b"secret", &h, b""),
        VerificationResult::Invalid(_)
    ));
}

// ── Shopify ──

#[test]
fn shopify_valid() {
    let secret = "shopify_secret";
    let body = b"{\"topic\":\"orders/create\"}";
    let sig = make_hmac_sha256_b64(secret.as_bytes(), std::str::from_utf8(body).unwrap());
    let h = headers(&[("x-shopify-hmac-sha256", &sig)]);

    assert!(matches!(
        verify_shopify(secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

#[test]
fn shopify_wrong_secret() {
    let body = b"{}";
    let sig = make_hmac_sha256_b64(b"wrong", "{}");
    let h = headers(&[("x-shopify-hmac-sha256", &sig)]);

    assert!(matches!(
        verify_shopify(b"correct", &h, body),
        VerificationResult::Invalid(_)
    ));
}

// ── Twilio ──

#[test]
fn twilio_valid() {
    let secret = "twilio_auth_token";
    let url = "https://example.com/webhook";
    let body = b"From=%2B1234&Body=hello";
    // Build expected payload the same way the verification function does:
    // parse form body, sort by key then value, concatenate url+key+value pairs
    let mut params: Vec<(String, String)> = url::form_urlencoded::parse(body)
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    params.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    let mut payload = url.to_string();
    for (k, v) in &params {
        payload.push_str(k);
        payload.push_str(v);
    }
    let sig = make_hmac_sha1_b64(secret, &payload);
    let h = headers(&[("x-twilio-signature", &sig)]);

    assert!(matches!(
        verify_twilio(secret.as_bytes(), &h, body, Some(url)),
        VerificationResult::Valid
    ));
}

#[test]
fn twilio_missing_url() {
    let h = headers(&[("x-twilio-signature", "abc")]);
    assert!(matches!(
        verify_twilio(b"secret", &h, b"", None),
        VerificationResult::Skipped(_)
    ));
}

#[test]
fn twilio_params_sort_by_utf16_code_units() {
    // U+1F600 is D83D DE00 in UTF-16, before U+FF41; in UTF-8 bytes it is after.
    let body = b"a=%EF%BD%81&a=%F0%9F%98%80";
    let sorted: Vec<(String, String)> = twilio_sorted_params(body);
    assert_eq!(
        sorted,
        vec![
            ("a".to_string(), "\u{1F600}".to_string()),
            ("a".to_string(), "\u{FF41}".to_string()),
        ]
    );

    let secret = "twilio_auth_token";
    let url = "https://example.com/webhook";
    let sig = make_hmac_sha1_b64(secret, &format!("{url}a\u{1F600}a\u{FF41}"));
    let h = headers(&[("x-twilio-signature", &sig)]);
    assert!(matches!(
        verify_twilio(
            secret.as_bytes(),
            &h,
            b"a=%F0%9F%98%80&a=%EF%BD%81",
            Some(url)
        ),
        VerificationResult::Valid
    ));
}

// ── DocuSign ──

#[test]
fn docusign_repeated_signature_headers_are_split() {
    let secret = "docusign_secret";
    let body = r#"{"event":"envelope-sent"}"#;
    let good = make_hmac_sha256_b64(secret.as_bytes(), body);
    let other = make_hmac_sha256_b64(b"another_key", body);
    // A header sent twice arrives folded as "a, b".
    for folded in [format!("{other}, {good}"), format!("{good}, {other}")] {
        let h = headers(&[("x-docusign-signature-1", &folded)]);
        assert_eq!(
            docusign_signature_headers(&h),
            folded
                .split(", ")
                .map(|value| (1, value))
                .collect::<Vec<_>>()
        );
        assert!(matches!(
            verify_docusign(secret.as_bytes(), &h, body.as_bytes()),
            VerificationResult::Valid
        ));
    }
    let h = headers(&[("x-docusign-signature-2", &format!("{other}, {other}"))]);
    assert!(matches!(
        verify_docusign(secret.as_bytes(), &h, body.as_bytes()),
        VerificationResult::Invalid(_)
    ));
}

// ── Slack ──

#[test]
fn slack_valid() {
    let secret = "slack_signing_secret";
    let body = b"token=abc&command=/test";
    let ts = "1712764800";
    let body_str = std::str::from_utf8(body).unwrap();
    let payload = format!("v0:{ts}:{body_str}");
    let sig = make_hmac_sha256(secret, &payload);
    let h = headers(&[
        ("x-slack-signature", &format!("v0={sig}")),
        ("x-slack-request-timestamp", ts),
    ]);

    assert!(matches!(
        verify_slack(secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

#[test]
fn slack_missing_timestamp() {
    let h = headers(&[("x-slack-signature", "v0=abc")]);
    assert!(matches!(
        verify_slack(b"secret", &h, b""),
        VerificationResult::Skipped(_)
    ));
}

// ── Paddle ──

#[test]
fn paddle_valid() {
    let secret = "paddle_webhook_secret";
    let body = b"{\"event_type\":\"subscription.activated\"}";
    let ts = "1712764800";
    let body_str = std::str::from_utf8(body).unwrap();
    let payload = format!("{ts}:{body_str}");
    let sig = make_hmac_sha256(secret, &payload);
    let h = headers(&[("paddle-signature", &format!("ts={ts};h1={sig}"))]);

    assert!(matches!(
        verify_paddle(secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

#[test]
fn paddle_comma_separator() {
    let secret = "secret";
    let body = b"{}";
    let ts = "123";
    let sig = make_hmac_sha256(secret, &format!("{ts}:{{}}"));
    let h = headers(&[("paddle-signature", &format!("ts={ts},h1={sig}"))]);

    assert!(matches!(
        verify_paddle(secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

// ── Linear ──

#[test]
fn linear_valid_no_prefix() {
    let secret = "linear_secret";
    let body = b"{\"action\":\"create\"}";
    let sig = make_hmac_sha256(secret, std::str::from_utf8(body).unwrap());
    let h = headers(&[("linear-signature", &sig)]);

    assert!(matches!(
        verify_linear(secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

#[test]
fn linear_valid_with_prefix() {
    let secret = "linear_secret";
    let body = b"{\"action\":\"create\"}";
    let sig = make_hmac_sha256(secret, std::str::from_utf8(body).unwrap());
    let h = headers(&[("linear-signature", &format!("sha256={sig}"))]);

    assert!(matches!(
        verify_linear(secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

// ── Vercel ──

#[test]
fn vercel_valid() {
    let secret = "vercel_secret";
    let body = b"{\"type\":\"deployment.created\"}";
    let sig = hex::encode(hmac_sha1(secret.as_bytes(), body));
    let h = headers(&[("x-vercel-signature", &sig)]);

    assert!(matches!(
        verify_vercel(secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

// ── GitLab ──

#[test]
fn gitlab_valid() {
    let secret = "my_gitlab_token";
    let h = headers(&[("x-gitlab-token", secret)]);

    assert!(matches!(
        verify_gitlab(secret.as_bytes(), &h, b""),
        VerificationResult::Valid
    ));
}

#[test]
fn gitlab_wrong_token() {
    let h = headers(&[("x-gitlab-token", "wrong_token")]);
    assert!(matches!(
        verify_gitlab(b"correct_token", &h, b""),
        VerificationResult::Invalid(_)
    ));
}

// ── Standard Webhooks ──

#[test]
fn standard_webhooks_valid() {
    let raw_secret = b"test_secret_bytes_here_1234";
    let b64_secret = format!(
        "whsec_{}",
        base64::engine::general_purpose::STANDARD.encode(raw_secret)
    );
    let body = b"{\"type\":\"test\"}";
    let msg_id = "msg_abc123";
    let ts = "1712764800";
    let body_str = std::str::from_utf8(body).unwrap();
    let payload = format!("{msg_id}.{ts}.{body_str}");
    let sig = make_hmac_sha256_b64(raw_secret, &payload);

    let h = headers(&[
        ("webhook-id", msg_id),
        ("webhook-timestamp", ts),
        ("webhook-signature", &format!("v1,{sig}")),
    ]);

    assert!(matches!(
        verify_standard_webhooks(b64_secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

#[test]
fn standard_webhooks_missing_id() {
    let h = headers(&[
        ("webhook-timestamp", "123"),
        ("webhook-signature", "v1,abc"),
    ]);
    assert!(matches!(
        verify_standard_webhooks(b"secret", &h, b""),
        VerificationResult::Skipped(_)
    ));
}

// ── Clerk ──

#[test]
fn clerk_normalizes_svix_headers() {
    // Clerk sends svix-* headers; verify_clerk should normalize to webhook-*
    let raw_secret = b"clerk_secret_bytes";
    let b64_secret = format!(
        "whsec_{}",
        base64::engine::general_purpose::STANDARD.encode(raw_secret)
    );
    let body = b"{\"type\":\"user.created\"}";
    let msg_id = "msg_clerk";
    let ts = "1712764800";
    let body_str = std::str::from_utf8(body).unwrap();
    let payload = format!("{msg_id}.{ts}.{body_str}");
    let sig = make_hmac_sha256_b64(raw_secret, &payload);

    let h = headers(&[
        ("svix-id", msg_id),
        ("svix-timestamp", ts),
        ("svix-signature", &format!("v1,{sig}")),
    ]);

    assert!(matches!(
        verify_clerk(b64_secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

// ── Discord ──

#[test]
fn discord_valid() {
    use ring::signature::{Ed25519KeyPair, KeyPair};

    // Generate a test keypair
    let signing_key = Ed25519KeyPair::from_seed_unchecked(&[42u8; 32]).unwrap();
    let public_key_hex = hex::encode(signing_key.public_key().as_ref());

    let body = b"{\"type\":1}";
    let timestamp = "1712764800";
    let mut message = timestamp.as_bytes().to_vec();
    message.extend_from_slice(body);
    let signature = signing_key.sign(&message);
    let sig_hex = hex::encode(signature.as_ref());

    let h = headers(&[
        ("x-signature-ed25519", &sig_hex),
        ("x-signature-timestamp", timestamp),
    ]);

    assert!(matches!(
        verify_discord(public_key_hex.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

#[test]
fn discord_wrong_key() {
    use ring::signature::{Ed25519KeyPair, KeyPair};

    let signing_key = Ed25519KeyPair::from_seed_unchecked(&[42u8; 32]).unwrap();
    let wrong_key = Ed25519KeyPair::from_seed_unchecked(&[99u8; 32]).unwrap();
    let wrong_pk_hex = hex::encode(wrong_key.public_key().as_ref());

    let body = b"{}";
    let ts = "123";
    let mut msg = ts.as_bytes().to_vec();
    msg.extend_from_slice(body);
    let sig = signing_key.sign(&msg);

    let h = headers(&[
        ("x-signature-ed25519", &hex::encode(sig.as_ref())),
        ("x-signature-timestamp", ts),
    ]);

    assert!(matches!(
        verify_discord(wrong_pk_hex.as_bytes(), &h, body),
        VerificationResult::Invalid(_)
    ));
}

/// Every vector in `packages/sdk/conformance/verify.json`, the checks the
/// SDK and every port agree on, through the receiver's own entry points:
/// `verify_signature_at` with the vector's secret, headers, body, URL, method
/// and frozen clock (`now`, which only HubSpot v3 reads); Discord's
/// `publicKey` is the secret, as the receiver stores it; PayPal goes through
/// `verify_paypal_with_certificate` with the vector's certificate, in place
/// of the download. A vector that expects `true` must be `Valid`; one that
/// expects `false` may be `Invalid` or `Skipped` (a request without a
/// signature is skipped, one with a wrong signature invalid, and the SDK
/// answers `false` for both). The file has no vectors for SendGrid or Plaid,
/// which nothing verifies; they would be skipped if it did.
#[test]
fn matches_the_sdk_verify_vectors() {
    let file: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../packages/sdk/conformance/verify.json"
    ))
    .unwrap();
    let vectors = file["vectors"].as_array().unwrap();
    let mut failures = Vec::new();
    let mut checked = 0usize;
    let mut providers = std::collections::BTreeSet::new();
    for vector in vectors {
        let provider = vector["provider"].as_str().unwrap();
        let name = vector["name"].as_str().unwrap();
        let expected = vector["expected"].as_bool().unwrap();
        // The receiver records whether a signature matched, however old it is.
        if !vector["toleranceSeconds"].is_null() {
            continue;
        }
        let h: HashMap<String, String> = vector["headers"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string()))
            .collect();
        let body = vector["body"].as_str().unwrap_or("").as_bytes();
        let secret = vector["secret"].as_str().unwrap_or("").as_bytes();
        let result = match provider {
            "sendgrid" | "plaid" => continue,
            "paypal" => verify_paypal_with_certificate(
                secret,
                &h,
                body,
                vector["certificate"].as_str().unwrap(),
            ),
            // The receiver reads HubSpot's v1 and v2 always; the vectors say
            // when the SDKs are told to.
            "hubspot" => verify_hubspot_at(
                secret,
                &h,
                body,
                vector["url"].as_str(),
                vector["method"].as_str(),
                vector["now"].as_i64().unwrap(),
                vector["hubspotLegacy"].as_str(),
            ),
            "discord" => verify_signature_at(
                provider,
                vector["publicKey"].as_str().unwrap().as_bytes(),
                &h,
                body,
                None,
                vector["url"].as_str(),
                vector["method"].as_str(),
                vector["now"].as_i64().unwrap(),
            ),
            _ => verify_signature_at(
                provider,
                secret,
                &h,
                body,
                None,
                vector["url"].as_str(),
                vector["method"].as_str(),
                vector["now"].as_i64().unwrap(),
            ),
        };
        let agrees = match &result {
            VerificationResult::Valid => expected,
            VerificationResult::Invalid(_) | VerificationResult::Skipped(_) => !expected,
        };
        if !agrees {
            failures.push(format!("{name}: expected {expected}, got {result:?}"));
        }
        checked += 1;
        providers.insert(provider.to_string());
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
    // The file covers every provider the receiver verifies (all but
    // generic-hmac, which has no fixed scheme, SendGrid and Plaid).
    assert_eq!(providers.len(), 32, "{providers:?}");
    assert!(checked >= 190, "only {checked} vectors ran");
}

// ── Typeform ──

#[test]
fn typeform_valid() {
    let secret = "typeform_secret";
    let body = br#"{"event_type":"form_response","form_response":{"token":"abc"}}"#;
    let sig = make_hmac_sha256_b64(secret.as_bytes(), std::str::from_utf8(body).unwrap());
    let h = headers(&[("typeform-signature", &format!("sha256={sig}"))]);

    assert!(matches!(
        verify_typeform(secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

#[test]
fn typeform_wrong_secret() {
    let secret = "typeform_secret";
    let body = br#"{"event_type":"form_response"}"#;
    let sig = make_hmac_sha256_b64(secret.as_bytes(), std::str::from_utf8(body).unwrap());
    let h = headers(&[("typeform-signature", &format!("sha256={sig}"))]);

    assert!(matches!(
        verify_typeform(b"wrong_secret", &h, body),
        VerificationResult::Invalid(_)
    ));
}

// ── Generic HMAC ──

#[test]
fn generic_hmac_hex() {
    let secret = "my_custom_secret";
    let body = b"payload";
    let sig = make_hmac_sha256(secret, "payload");
    let h = headers(&[("x-my-signature", &sig)]);

    assert!(matches!(
        verify_generic_hmac(secret.as_bytes(), &h, body, Some("x-my-signature")),
        VerificationResult::Valid
    ));
}

#[test]
fn generic_hmac_base64() {
    let secret = "my_custom_secret";
    let body = b"payload";
    let sig = make_hmac_sha256_b64(secret.as_bytes(), "payload");
    let h = headers(&[("x-my-signature", &sig)]);

    assert!(matches!(
        verify_generic_hmac(secret.as_bytes(), &h, body, Some("x-my-signature")),
        VerificationResult::Valid
    ));
}

#[test]
fn generic_hmac_sha256_prefix() {
    let secret = "my_custom_secret";
    let body = b"payload";
    let sig = make_hmac_sha256(secret, "payload");
    let h = headers(&[("x-my-signature", &format!("sha256={sig}"))]);

    assert!(matches!(
        verify_generic_hmac(secret.as_bytes(), &h, body, Some("x-my-signature")),
        VerificationResult::Valid
    ));
}

#[test]
fn generic_hmac_no_header_name() {
    assert!(matches!(
        verify_generic_hmac(b"secret", &headers(&[]), b"", None),
        VerificationResult::Skipped(_)
    ));
}

// ── Sendgrid ──

#[test]
fn sendgrid_skipped() {
    assert!(matches!(
        verify_signature("sendgrid", b"", &headers(&[]), b"", None, None, None),
        VerificationResult::Skipped(_)
    ));
}

// ── Unknown provider ──

#[test]
fn unknown_provider_skipped() {
    assert!(matches!(
        verify_signature(
            "unknown_provider",
            b"",
            &headers(&[]),
            b"",
            None,
            None,
            None
        ),
        VerificationResult::Skipped(_)
    ));
}

// ── Edge cases ──

#[test]
fn empty_body_github() {
    let secret = "secret";
    let body = b"";
    let sig = make_hmac_sha256(secret, "");
    let h = headers(&[("x-hub-signature-256", &format!("sha256={sig}"))]);

    assert!(matches!(
        verify_github(secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

#[test]
fn case_insensitive_headers() {
    let secret = "secret";
    let body = b"{}";
    let sig = make_hmac_sha256(secret, "{}");
    // Header key in mixed case
    let h = headers(&[("X-Hub-Signature-256", &format!("sha256={sig}"))]);

    assert!(matches!(
        verify_github(secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

#[test]
fn stripe_multiple_v1_signatures() {
    let secret = "whsec_test";
    let body = b"{}";
    let ts = "123";
    let payload = format!("{ts}.{{}}");
    let correct_sig = make_hmac_sha256(secret, &payload);
    // Multiple v1 values; one correct, one wrong
    let header = format!("t={ts},v1=wrong_sig,v1={correct_sig}");
    let h = headers(&[("stripe-signature", &header)]);

    assert!(matches!(
        verify_stripe(secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

#[test]
fn signature_error_serializes_to_json() {
    let err = SignatureError::mismatch("received_xyz");
    let json = serde_json::to_string(&err).unwrap();
    assert!(json.contains("\"code\":\"mismatch\""));
    assert!(json.contains("\"received\":\"received_xyz\""));
    assert!(!json.contains("expected"));
}

/// A mismatch never stores the signature the endpoint's secret makes for the
/// body: whoever can send to the endpoint and read its captures would get a
/// signing oracle for the stored provider secret.
#[test]
fn mismatch_never_carries_the_computed_signature() {
    let secret = "whsec_oracle_test";
    let body = br#"{"id":"evt_1"}"#;
    let computed = make_hmac_sha256(secret, std::str::from_utf8(body).unwrap());
    let h = headers(&[("x-hub-signature-256", "sha256=00ff")]);
    match verify_github(secret.as_bytes(), &h, body) {
        VerificationResult::Invalid(err) => {
            let json = serde_json::to_string(&err).unwrap();
            assert!(!json.contains(&computed[..16]), "{json}");
            assert!(!json.contains("expected"), "{json}");
            assert_eq!(err.code, "mismatch");
            assert!(err.message.is_some());
        }
        other => panic!("expected Invalid(mismatch), got {other:?}"),
    }
}

// ── Tier-1 providers ──

#[test]
fn detect_coinbase_commerce() {
    let h = headers(&[("x-cc-webhook-signature", "abc")]);
    assert_eq!(detect_provider(&h), Some("coinbase-commerce"));
}

#[test]
fn detect_razorpay() {
    let h = headers(&[("x-razorpay-signature", "abc")]);
    assert_eq!(detect_provider(&h), Some("razorpay"));
}

#[test]
fn detect_cal() {
    let h = headers(&[("x-cal-signature-256", "abc")]);
    assert_eq!(detect_provider(&h), Some("cal"));
}

#[test]
fn detect_telegram() {
    let h = headers(&[("x-telegram-bot-api-secret-token", "secret")]);
    assert_eq!(detect_provider(&h), Some("telegram"));
}

#[test]
fn detect_intercom_sha1() {
    let h = headers(&[("x-hub-signature", "sha1=deadbeef")]);
    assert_eq!(detect_provider(&h), Some("intercom"));
}

#[test]
fn github_with_legacy_sha1_still_detects_as_github_not_intercom() {
    // GitHub sends x-hub-signature (sha1) alongside x-hub-signature-256 + x-github-event.
    // GitHub must win — Intercom is checked only after GitHub.
    let h = headers(&[
        ("x-github-event", "push"),
        ("x-hub-signature", "sha1=deadbeef"),
        ("x-hub-signature-256", "sha256=cafef00d"),
    ]);
    assert_eq!(detect_provider(&h), Some("github"));
}

#[test]
fn verify_meta_reuses_github() {
    let secret = "app_secret";
    let body = br#"{"object":"whatsapp_business_account"}"#;
    let sig = format!(
        "sha256={}",
        make_hmac_sha256(secret, std::str::from_utf8(body).unwrap())
    );
    let h = headers(&[("x-hub-signature-256", &sig)]);
    assert!(matches!(
        verify_signature("meta", secret.as_bytes(), &h, body, None, None, None),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_meta_wrong_secret() {
    let body = br#"{"object":"page"}"#;
    let sig = format!(
        "sha256={}",
        make_hmac_sha256("wrong", std::str::from_utf8(body).unwrap())
    );
    let h = headers(&[("x-hub-signature-256", &sig)]);
    assert!(matches!(
        verify_signature("meta", b"app_secret", &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_lemonsqueezy_valid() {
    let secret = "ls_secret";
    let body = br#"{"meta":{"event_name":"order_created"}}"#;
    let sig = make_hmac_sha256(secret, std::str::from_utf8(body).unwrap());
    let h = headers(&[("x-signature", &sig)]);
    assert!(matches!(
        verify_signature(
            "lemonsqueezy",
            secret.as_bytes(),
            &h,
            body,
            None,
            None,
            None
        ),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_lemonsqueezy_wrong_secret() {
    let body = br#"{"meta":{"event_name":"order_created"}}"#;
    let sig = make_hmac_sha256("wrong", std::str::from_utf8(body).unwrap());
    let h = headers(&[("x-signature", &sig)]);
    assert!(matches!(
        verify_signature("lemonsqueezy", b"ls_secret", &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_coinbase_commerce_valid() {
    let secret = "cb_secret";
    let body = br#"{"event":{"type":"charge:confirmed"}}"#;
    let sig = make_hmac_sha256(secret, std::str::from_utf8(body).unwrap());
    let h = headers(&[("x-cc-webhook-signature", &sig)]);
    assert!(matches!(
        verify_signature(
            "coinbase-commerce",
            secret.as_bytes(),
            &h,
            body,
            None,
            None,
            None
        ),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_coinbase_commerce_wrong_secret() {
    let body = br#"{"event":{"type":"charge:confirmed"}}"#;
    let sig = make_hmac_sha256("wrong", std::str::from_utf8(body).unwrap());
    let h = headers(&[("x-cc-webhook-signature", &sig)]);
    assert!(matches!(
        verify_signature(
            "coinbase-commerce",
            b"cb_secret",
            &h,
            body,
            None,
            None,
            None
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_razorpay_valid() {
    let secret = "rp_secret";
    let body = br#"{"event":"payment.captured"}"#;
    let sig = make_hmac_sha256(secret, std::str::from_utf8(body).unwrap());
    let h = headers(&[("x-razorpay-signature", &sig)]);
    assert!(matches!(
        verify_signature("razorpay", secret.as_bytes(), &h, body, None, None, None),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_razorpay_wrong_secret() {
    let body = br#"{"event":"payment.captured"}"#;
    let sig = make_hmac_sha256("wrong", std::str::from_utf8(body).unwrap());
    let h = headers(&[("x-razorpay-signature", &sig)]);
    assert!(matches!(
        verify_signature("razorpay", b"rp_secret", &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_cal_valid() {
    let secret = "cal_secret";
    let body = br#"{"triggerEvent":"BOOKING_CREATED"}"#;
    let sig = make_hmac_sha256(secret, std::str::from_utf8(body).unwrap());
    let h = headers(&[("x-cal-signature-256", &sig)]);
    assert!(matches!(
        verify_signature("cal", secret.as_bytes(), &h, body, None, None, None),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_cal_wrong_secret() {
    let body = br#"{"triggerEvent":"BOOKING_CREATED"}"#;
    let sig = make_hmac_sha256("wrong", std::str::from_utf8(body).unwrap());
    let h = headers(&[("x-cal-signature-256", &sig)]);
    assert!(matches!(
        verify_signature("cal", b"cal_secret", &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_hex_provider_accepts_optional_prefix() {
    // The shared hex verifier also accepts a `sha256=` prefixed form.
    let secret = "rp_secret";
    let body = br#"{"event":"payment.captured"}"#;
    let sig = format!(
        "sha256={}",
        make_hmac_sha256(secret, std::str::from_utf8(body).unwrap())
    );
    let h = headers(&[("x-razorpay-signature", &sig)]);
    assert!(matches!(
        verify_signature("razorpay", secret.as_bytes(), &h, body, None, None, None),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_intercom_valid() {
    let secret = "ic_secret";
    let body = br#"{"type":"notification_event","topic":"conversation.user.created"}"#;
    let sig = format!(
        "sha1={}",
        make_hmac_sha1(secret, std::str::from_utf8(body).unwrap())
    );
    let h = headers(&[("x-hub-signature", &sig)]);
    assert!(matches!(
        verify_signature("intercom", secret.as_bytes(), &h, body, None, None, None),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_intercom_wrong_secret() {
    let body = br#"{"type":"notification_event"}"#;
    let sig = format!(
        "sha1={}",
        make_hmac_sha1("wrong", std::str::from_utf8(body).unwrap())
    );
    let h = headers(&[("x-hub-signature", &sig)]);
    assert!(matches!(
        verify_signature("intercom", b"ic_secret", &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_intercom_rejects_sha256_prefix() {
    // Intercom uses sha1=; a sha256= prefixed signature must be rejected.
    let secret = "ic_secret";
    let body = br#"{"type":"notification_event"}"#;
    let sig = format!(
        "sha256={}",
        make_hmac_sha256(secret, std::str::from_utf8(body).unwrap())
    );
    let h = headers(&[("x-hub-signature", &sig)]);
    assert!(matches!(
        verify_signature("intercom", secret.as_bytes(), &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_telegram_valid() {
    let secret = "tg_secret_token";
    let h = headers(&[("x-telegram-bot-api-secret-token", secret)]);
    assert!(matches!(
        verify_signature("telegram", secret.as_bytes(), &h, b"{}", None, None, None),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_telegram_wrong_token() {
    let h = headers(&[("x-telegram-bot-api-secret-token", "wrong_token")]);
    assert!(matches!(
        verify_signature("telegram", b"correct_token", &h, b"{}", None, None, None),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_telegram_missing_header() {
    assert!(matches!(
        verify_signature(
            "telegram",
            b"secret",
            &headers(&[]),
            b"{}",
            None,
            None,
            None
        ),
        VerificationResult::Skipped(_)
    ));
}

// ── Tier-2: Square (URL + body HMAC, base64) ──

#[test]
fn detect_square() {
    let h = headers(&[("x-square-hmacsha256-signature", "abc")]);
    assert_eq!(detect_provider(&h), Some("square"));
}

#[test]
fn verify_square_url_plus_body() {
    let url = "https://go.webhooks.cc/w/demo";
    let body = br#"{"type":"payment.created"}"#;
    let payload = format!("{url}{}", std::str::from_utf8(body).unwrap());
    let sig = make_hmac_sha256_b64(b"sq_key", &payload);
    let h = headers(&[("x-square-hmacsha256-signature", &sig)]);
    assert!(matches!(
        verify_signature("square", b"sq_key", &h, body, None, Some(url), None),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_square_wrong_secret() {
    let url = "https://go.webhooks.cc/w/demo";
    let body = br#"{"type":"payment.created"}"#;
    let payload = format!("{url}{}", std::str::from_utf8(body).unwrap());
    let sig = make_hmac_sha256_b64(b"sq_key", &payload);
    let h = headers(&[("x-square-hmacsha256-signature", &sig)]);
    assert!(matches!(
        verify_signature("square", b"wrong_key", &h, body, None, Some(url), None),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_square_wrong_url() {
    let url = "https://go.webhooks.cc/w/demo";
    let body = br#"{"type":"payment.created"}"#;
    // Sign over the real URL, but verify against a different URL → mismatch.
    let payload = format!("{url}{}", std::str::from_utf8(body).unwrap());
    let sig = make_hmac_sha256_b64(b"sq_key", &payload);
    let h = headers(&[("x-square-hmacsha256-signature", &sig)]);
    assert!(matches!(
        verify_signature(
            "square",
            b"sq_key",
            &h,
            body,
            None,
            Some("https://go.webhooks.cc/w/other"),
            None,
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_square_missing_header() {
    assert!(matches!(
        verify_signature(
            "square",
            b"sq_key",
            &headers(&[]),
            b"{}",
            None,
            Some("https://go.webhooks.cc/w/demo"),
            None,
        ),
        VerificationResult::Skipped(_)
    ));
}

#[test]
fn verify_square_missing_url() {
    let h = headers(&[("x-square-hmacsha256-signature", "abc")]);
    assert!(matches!(
        verify_signature("square", b"sq_key", &h, b"{}", None, None, None),
        VerificationResult::Skipped(_)
    ));
}

// ── Tier-2: HubSpot (method + URI + body + timestamp HMAC, base64) ──

/// Current epoch milliseconds, for building fresh HubSpot timestamps in tests.
fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

/// Build a valid HubSpot v3 signature over `method + url + body + timestamp(ms)`.
fn make_hubspot_sig(secret: &[u8], method: &str, url: &str, body: &[u8], ts_ms: i64) -> String {
    let mut payload = Vec::new();
    payload.extend_from_slice(method.as_bytes());
    payload.extend_from_slice(url.as_bytes());
    payload.extend_from_slice(body);
    payload.extend_from_slice(ts_ms.to_string().as_bytes());
    base64::engine::general_purpose::STANDARD.encode(hmac_sha256(secret, &payload))
}

#[test]
fn detect_hubspot() {
    let h = headers(&[("x-hubspot-signature-v3", "abc")]);
    assert_eq!(detect_provider(&h), Some("hubspot"));
}

#[test]
fn verify_hubspot_valid() {
    let url = "https://go.webhooks.cc/w/demo";
    let body = br#"[{"subscriptionType":"contact.creation"}]"#;
    let ts = now_ms();
    let sig = make_hubspot_sig(b"hs_secret", "POST", url, body, ts);
    let h = headers(&[
        ("x-hubspot-signature-v3", &sig),
        ("x-hubspot-request-timestamp", &ts.to_string()),
    ]);
    assert!(matches!(
        verify_signature(
            "hubspot",
            b"hs_secret",
            &h,
            body,
            None,
            Some(url),
            Some("POST")
        ),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_hubspot_decodes_reserved_uri_chars() {
    // HubSpot signs over the URI with its reserved percent-encoded chars decoded.
    // Sign over the DECODED url, but deliver the request to the ENCODED url: the
    // verifier must normalize it back and still match.
    let encoded_url = "https://go.webhooks.cc/w/demo%2Fteam%40acme?ids=1%2C2%3B3";
    let decoded_url = "https://go.webhooks.cc/w/demo/team@acme?ids=1,2;3";
    let body = br#"[{"subscriptionType":"contact.creation"}]"#;
    let ts = now_ms();
    let sig = make_hubspot_sig(b"hs_secret", "POST", decoded_url, body, ts);
    let h = headers(&[
        ("x-hubspot-signature-v3", &sig),
        ("x-hubspot-request-timestamp", &ts.to_string()),
    ]);
    assert!(matches!(
        verify_signature(
            "hubspot",
            b"hs_secret",
            &h,
            body,
            None,
            Some(encoded_url),
            Some("POST")
        ),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_hubspot_wrong_secret() {
    let url = "https://go.webhooks.cc/w/demo";
    let body = br#"[{"subscriptionType":"contact.creation"}]"#;
    let ts = now_ms();
    let sig = make_hubspot_sig(b"hs_secret", "POST", url, body, ts);
    let h = headers(&[
        ("x-hubspot-signature-v3", &sig),
        ("x-hubspot-request-timestamp", &ts.to_string()),
    ]);
    assert!(matches!(
        verify_signature(
            "hubspot",
            b"wrong_secret",
            &h,
            body,
            None,
            Some(url),
            Some("POST")
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_hubspot_wrong_method() {
    let url = "https://go.webhooks.cc/w/demo";
    let body = br#"[{"subscriptionType":"contact.creation"}]"#;
    let ts = now_ms();
    // Signature computed for POST, but the request was a GET → mismatch.
    let sig = make_hubspot_sig(b"hs_secret", "POST", url, body, ts);
    let h = headers(&[
        ("x-hubspot-signature-v3", &sig),
        ("x-hubspot-request-timestamp", &ts.to_string()),
    ]);
    assert!(matches!(
        verify_signature(
            "hubspot",
            b"hs_secret",
            &h,
            body,
            None,
            Some(url),
            Some("GET")
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_hubspot_expired_timestamp() {
    let url = "https://go.webhooks.cc/w/demo";
    let body = br#"[{"subscriptionType":"contact.creation"}]"#;
    // Timestamp 10 minutes in the past — outside the 5-minute window.
    let ts = now_ms() - 10 * 60 * 1000;
    let sig = make_hubspot_sig(b"hs_secret", "POST", url, body, ts);
    let h = headers(&[
        ("x-hubspot-signature-v3", &sig),
        ("x-hubspot-request-timestamp", &ts.to_string()),
    ]);
    // Even though the signature itself is correct, the stale timestamp is rejected.
    match verify_signature(
        "hubspot",
        b"hs_secret",
        &h,
        body,
        None,
        Some(url),
        Some("POST"),
    ) {
        VerificationResult::Invalid(err) => assert_eq!(err.code, "timestamp_expired"),
        other => panic!("expected Invalid(timestamp_expired), got {other:?}"),
    }
}

#[test]
fn verify_hubspot_missing_url() {
    let url = "https://go.webhooks.cc/w/demo";
    let body = br#"[{"subscriptionType":"contact.creation"}]"#;
    let ts = now_ms();
    let sig = make_hubspot_sig(b"hs_secret", "POST", url, body, ts);
    let h = headers(&[
        ("x-hubspot-signature-v3", &sig),
        ("x-hubspot-request-timestamp", &ts.to_string()),
    ]);
    assert!(matches!(
        verify_signature("hubspot", b"hs_secret", &h, body, None, None, Some("POST")),
        VerificationResult::Skipped(_)
    ));
}

#[test]
fn verify_hubspot_missing_header() {
    assert!(matches!(
        verify_signature(
            "hubspot",
            b"hs_secret",
            &headers(&[]),
            b"[]",
            None,
            Some("https://go.webhooks.cc/w/demo"),
            Some("POST"),
        ),
        VerificationResult::Skipped(_)
    ));
}

// ── Tier-2: Mailgun (body-embedded HMAC-SHA256 over timestamp + token) ──

/// Build a Mailgun-style JSON body whose `signature.signature` is the hex
/// HMAC-SHA256 of `timestamp + token` keyed by `secret`.
fn make_mailgun_body(secret: &str, timestamp: &str, token: &str, event: &str) -> String {
    let sig = make_hmac_sha256(secret, &format!("{timestamp}{token}"));
    format!(
        r#"{{"signature":{{"timestamp":"{timestamp}","token":"{token}","signature":"{sig}"}},"event-data":{{"event":"{event}"}}}}"#
    )
}

#[test]
fn verify_mailgun_valid() {
    let secret = "mg_signing_key";
    let body = make_mailgun_body(secret, "1700000000", "deadbeefcafe", "delivered");
    assert!(matches!(
        verify_signature(
            "mailgun",
            secret.as_bytes(),
            &headers(&[]),
            body.as_bytes(),
            None,
            None,
            None
        ),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_mailgun_wrong_secret() {
    let body = make_mailgun_body("mg_signing_key", "1700000000", "deadbeefcafe", "delivered");
    assert!(matches!(
        verify_signature(
            "mailgun",
            b"wrong_secret",
            &headers(&[]),
            body.as_bytes(),
            None,
            None,
            None
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_mailgun_tampered_token() {
    let secret = "mg_signing_key";
    // Signature computed for one token, but the body carries a different token.
    let sig = make_hmac_sha256(secret, "1700000000deadbeefcafe");
    let body = format!(
        r#"{{"signature":{{"timestamp":"1700000000","token":"OTHERTOKEN","signature":"{sig}"}},"event-data":{{"event":"delivered"}}}}"#
    );
    assert!(matches!(
        verify_signature(
            "mailgun",
            secret.as_bytes(),
            &headers(&[]),
            body.as_bytes(),
            None,
            None,
            None
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_mailgun_malformed_body_is_skipped_not_panic() {
    let secret = "mg_signing_key";
    // Non-JSON body → Skipped (never panics).
    assert!(matches!(
        verify_signature(
            "mailgun",
            secret.as_bytes(),
            &headers(&[]),
            b"not json at all",
            None,
            None,
            None
        ),
        VerificationResult::Skipped(_)
    ));
    // Truncated JSON → Skipped.
    assert!(matches!(
        verify_signature(
            "mailgun",
            secret.as_bytes(),
            &headers(&[]),
            b"{",
            None,
            None,
            None
        ),
        VerificationResult::Skipped(_)
    ));
    // Missing signature fields → Skipped.
    assert!(matches!(
        verify_signature(
            "mailgun",
            secret.as_bytes(),
            &headers(&[]),
            br#"{"event-data":{}}"#,
            None,
            None,
            None
        ),
        VerificationResult::Skipped(_)
    ));
    // Empty body → Skipped.
    assert!(matches!(
        verify_signature(
            "mailgun",
            secret.as_bytes(),
            &headers(&[]),
            b"",
            None,
            None,
            None
        ),
        VerificationResult::Skipped(_)
    ));
}

#[test]
fn mailgun_is_not_auto_detected() {
    // Mailgun has no distinctive header, so detect_provider must not key on the
    // body — owner-selected only.
    let body = make_mailgun_body("mg_signing_key", "1700000000", "deadbeefcafe", "delivered");
    let h = headers(&[]);
    // No header present means detection returns None even though the body is a
    // valid Mailgun payload.
    assert_eq!(detect_provider(&h), None);
    // Sanity: the body itself still verifies via the explicit provider path.
    assert!(matches!(
        verify_signature(
            "mailgun",
            b"mg_signing_key",
            &h,
            body.as_bytes(),
            None,
            None,
            None
        ),
        VerificationResult::Valid
    ));
}

// ── Tier-2: Calendly (Stripe-style t=,v1= HMAC-SHA256 hex) ──

/// Build a Calendly-style `t=<ts>,v1=<hex>` header signing `{ts}.{body}`.
fn make_calendly_header(secret: &str, ts: &str, body: &str) -> String {
    let sig = make_hmac_sha256(secret, &format!("{ts}.{body}"));
    format!("t={ts},v1={sig}")
}

#[test]
fn detect_calendly() {
    let h = headers(&[("calendly-webhook-signature", "t=123,v1=abc")]);
    assert_eq!(detect_provider(&h), Some("calendly"));
}

#[test]
fn verify_calendly_valid() {
    let secret = "cal_signing_key";
    let body = br#"{"event":"invitee.created"}"#;
    let sig = make_calendly_header(secret, "1700000000", std::str::from_utf8(body).unwrap());
    let h = headers(&[("calendly-webhook-signature", &sig)]);
    assert!(matches!(
        verify_signature("calendly", secret.as_bytes(), &h, body, None, None, None),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_calendly_wrong_secret() {
    let body = br#"{"event":"invitee.created"}"#;
    let sig = make_calendly_header(
        "cal_signing_key",
        "1700000000",
        std::str::from_utf8(body).unwrap(),
    );
    let h = headers(&[("calendly-webhook-signature", &sig)]);
    assert!(matches!(
        verify_signature("calendly", b"wrong_secret", &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_calendly_tampered_body() {
    let secret = "cal_signing_key";
    // Sign over one body, verify against a tampered body → mismatch.
    let sig = make_calendly_header(secret, "1700000000", r#"{"event":"invitee.created"}"#);
    let h = headers(&[("calendly-webhook-signature", &sig)]);
    assert!(matches!(
        verify_signature(
            "calendly",
            secret.as_bytes(),
            &h,
            br#"{"event":"invitee.canceled"}"#,
            None,
            None,
            None,
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_calendly_missing_header() {
    let body = br#"{"event":"invitee.created"}"#;
    assert!(matches!(
        verify_signature(
            "calendly",
            b"cal_signing_key",
            &headers(&[]),
            body,
            None,
            None,
            None
        ),
        VerificationResult::Skipped(_)
    ));
}

#[test]
fn verify_calendly_malformed_header() {
    let body = br#"{"event":"invitee.created"}"#;
    let h = headers(&[("calendly-webhook-signature", "garbage")]);
    assert!(matches!(
        verify_signature("calendly", b"cal_signing_key", &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
}

// ── Tier-2: Mux (Stripe-style t=,v1= HMAC-SHA256 hex, mux-signature) ──

/// Build a Mux-style `t=<ts>,v1=<hex>` header signing `{ts}.{body}`.
fn make_mux_header(secret: &str, ts: &str, body: &str) -> String {
    let sig = make_hmac_sha256(secret, &format!("{ts}.{body}"));
    format!("t={ts},v1={sig}")
}

#[test]
fn detect_mux() {
    let h = headers(&[("mux-signature", "t=123,v1=abc")]);
    assert_eq!(detect_provider(&h), Some("mux"));
}

#[test]
fn verify_mux_valid() {
    let secret = "mux_signing_secret";
    let body = br#"{"type":"video.asset.created"}"#;
    let sig = make_mux_header(secret, "1700000000", std::str::from_utf8(body).unwrap());
    let h = headers(&[("mux-signature", &sig)]);
    assert!(matches!(
        verify_signature("mux", secret.as_bytes(), &h, body, None, None, None),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_mux_wrong_secret() {
    let body = br#"{"type":"video.asset.created"}"#;
    let sig = make_mux_header(
        "mux_signing_secret",
        "1700000000",
        std::str::from_utf8(body).unwrap(),
    );
    let h = headers(&[("mux-signature", &sig)]);
    assert!(matches!(
        verify_signature("mux", b"wrong_secret", &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_mux_tampered_body() {
    let secret = "mux_signing_secret";
    // Sign over one body, verify against a tampered body → mismatch.
    let sig = make_mux_header(secret, "1700000000", r#"{"type":"video.asset.created"}"#);
    let h = headers(&[("mux-signature", &sig)]);
    assert!(matches!(
        verify_signature(
            "mux",
            secret.as_bytes(),
            &h,
            br#"{"type":"video.asset.ready"}"#,
            None,
            None,
            None,
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_mux_missing_header() {
    let body = br#"{"type":"video.asset.created"}"#;
    assert!(matches!(
        verify_signature(
            "mux",
            b"mux_signing_secret",
            &headers(&[]),
            body,
            None,
            None,
            None
        ),
        VerificationResult::Skipped(_)
    ));
}

#[test]
fn verify_mux_malformed_header() {
    let body = br#"{"type":"video.asset.created"}"#;
    let h = headers(&[("mux-signature", "garbage")]);
    assert!(matches!(
        verify_signature("mux", b"mux_signing_secret", &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
}

// ── Tier-2: Sentry (HMAC-SHA256 hex over body, sentry-hook-signature) ──

#[test]
fn detect_sentry() {
    let h = headers(&[("sentry-hook-signature", "deadbeef")]);
    assert_eq!(detect_provider(&h), Some("sentry"));
}

#[test]
fn verify_sentry_valid() {
    let secret = "sentry_client_secret";
    let body = br#"{"action":"created","data":{"issue":{"id":"1"}}}"#;
    let sig = make_hmac_sha256(secret, std::str::from_utf8(body).unwrap());
    let h = headers(&[
        ("sentry-hook-signature", &sig),
        ("sentry-hook-resource", "issue"),
    ]);
    assert!(matches!(
        verify_signature("sentry", secret.as_bytes(), &h, body, None, None, None),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_sentry_wrong_secret() {
    let body = br#"{"action":"created","data":{"issue":{"id":"1"}}}"#;
    let sig = make_hmac_sha256("wrong", std::str::from_utf8(body).unwrap());
    let h = headers(&[("sentry-hook-signature", &sig)]);
    assert!(matches!(
        verify_signature(
            "sentry",
            b"sentry_client_secret",
            &h,
            body,
            None,
            None,
            None
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_sentry_tampered_body() {
    let secret = "sentry_client_secret";
    let sig = make_hmac_sha256(secret, r#"{"action":"created"}"#);
    let h = headers(&[("sentry-hook-signature", &sig)]);
    assert!(matches!(
        verify_signature(
            "sentry",
            secret.as_bytes(),
            &h,
            br#"{"action":"resolved"}"#,
            None,
            None,
            None
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_sentry_missing_header() {
    let body = br#"{"action":"created"}"#;
    assert!(matches!(
        verify_signature(
            "sentry",
            b"sentry_client_secret",
            &headers(&[]),
            body,
            None,
            None,
            None
        ),
        VerificationResult::Skipped(_)
    ));
}

// ── Tier-2: Bitbucket (GitHub-style sha256= hex over body, x-hub-signature) ──

#[test]
fn detect_bitbucket() {
    // Bitbucket is detected on its unique x-event-key header.
    let h = headers(&[
        ("x-event-key", "repo:push"),
        ("x-hub-signature", "sha256=deadbeef"),
    ]);
    assert_eq!(detect_provider(&h), Some("bitbucket"));
}

#[test]
fn bitbucket_with_sha256_detects_bitbucket_not_intercom() {
    // Both providers send x-hub-signature; Bitbucket's unique x-event-key + the
    // bitbucket-before-intercom ordering must win.
    let h = headers(&[
        ("x-event-key", "repo:push"),
        ("x-hub-signature", "sha256=cafef00d"),
    ]);
    assert_eq!(detect_provider(&h), Some("bitbucket"));
}

#[test]
fn intercom_sha1_without_event_key_detects_intercom_not_bitbucket() {
    // Intercom (sha1=, no x-event-key) must stay intercom.
    let h = headers(&[("x-hub-signature", "sha1=deadbeef")]);
    assert_eq!(detect_provider(&h), Some("intercom"));
}

#[test]
fn verify_bitbucket_valid() {
    let secret = "bitbucket_webhook_secret";
    let body = br#"{"push":{"changes":[]},"repository":{"name":"demo-repo"}}"#;
    let sig = format!(
        "sha256={}",
        make_hmac_sha256(secret, std::str::from_utf8(body).unwrap())
    );
    let h = headers(&[("x-event-key", "repo:push"), ("x-hub-signature", &sig)]);
    assert!(matches!(
        verify_signature("bitbucket", secret.as_bytes(), &h, body, None, None, None),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_bitbucket_wrong_secret() {
    let body = br#"{"push":{"changes":[]}}"#;
    let sig = format!(
        "sha256={}",
        make_hmac_sha256("wrong", std::str::from_utf8(body).unwrap())
    );
    let h = headers(&[("x-event-key", "repo:push"), ("x-hub-signature", &sig)]);
    assert!(matches!(
        verify_signature(
            "bitbucket",
            b"bitbucket_webhook_secret",
            &h,
            body,
            None,
            None,
            None
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_bitbucket_tampered_body() {
    let secret = "bitbucket_webhook_secret";
    let sig = format!(
        "sha256={}",
        make_hmac_sha256(secret, r#"{"push":{"changes":[]}}"#)
    );
    let h = headers(&[("x-event-key", "repo:push"), ("x-hub-signature", &sig)]);
    assert!(matches!(
        verify_signature(
            "bitbucket",
            secret.as_bytes(),
            &h,
            br#"{"push":{"changes":[{}]}}"#,
            None,
            None,
            None
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_bitbucket_rejects_sha1_prefix() {
    // Bitbucket uses sha256=; a sha1= prefixed signature (Intercom-style) must be rejected.
    let secret = "bitbucket_webhook_secret";
    let body = br#"{"push":{"changes":[]}}"#;
    let sig = format!(
        "sha1={}",
        make_hmac_sha1(secret, std::str::from_utf8(body).unwrap())
    );
    let h = headers(&[("x-event-key", "repo:push"), ("x-hub-signature", &sig)]);
    assert!(matches!(
        verify_signature("bitbucket", secret.as_bytes(), &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_bitbucket_missing_header() {
    let body = br#"{"push":{"changes":[]}}"#;
    assert!(matches!(
        verify_signature(
            "bitbucket",
            b"bitbucket_webhook_secret",
            &headers(&[]),
            body,
            None,
            None,
            None
        ),
        VerificationResult::Skipped(_)
    ));
}

// ── Tier-3: Docusign, Adyen, PayPal, Plaid ──

#[test]
fn verify_docusign_valid() {
    let secret = "docusign_hmac_secret";
    let body = br#"{"event":"envelope-completed","data":{"envelopeId":"env_123"}}"#;
    let sig = make_hmac_sha256_b64(secret.as_bytes(), std::str::from_utf8(body).unwrap());
    let h = headers(&[("x-docusign-signature-1", &sig)]);
    assert!(matches!(
        verify_signature("docusign", secret.as_bytes(), &h, body, None, None, None),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_docusign_wrong_secret() {
    let body = br#"{"event":"envelope-completed"}"#;
    let sig = make_hmac_sha256_b64(b"docusign_hmac_secret", std::str::from_utf8(body).unwrap());
    let h = headers(&[("x-docusign-signature-1", &sig)]);
    assert!(matches!(
        verify_signature("docusign", b"wrong_secret", &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_adyen_valid_official_vector() {
    let hmac_key = "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056";
    let body = br#"{"live":"false","notificationItems":[{"NotificationRequestItem":{"additionalData":{"hmacSignature":"coqCmt/IZ4E3CzPvMY8zTjQVL5hYJUiBRg8UU+iCWo0="},"amount":{"value":1130,"currency":"EUR"},"pspReference":"7914073381342284","eventCode":"AUTHORISATION","eventDate":"2019-05-06T17:15:34.121+02:00","merchantAccountCode":"TestMerchant","operations":["CANCEL","CAPTURE","REFUND"],"merchantReference":"TestPayment-1407325143704","paymentMethod":"visa","success":"true"}}]}"#;
    assert!(matches!(
        verify_signature(
            "adyen",
            hmac_key.as_bytes(),
            &headers(&[]),
            body,
            None,
            None,
            None
        ),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_adyen_rejects_batch_with_any_forged_item() {
    // First item is the official valid vector; second item reuses the same
    // signature over different data, so it is forged. The whole batch must be
    // rejected — a single valid item must not vouch for the others.
    let hmac_key = "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056";
    let body = br#"{"live":"false","notificationItems":[{"NotificationRequestItem":{"additionalData":{"hmacSignature":"coqCmt/IZ4E3CzPvMY8zTjQVL5hYJUiBRg8UU+iCWo0="},"amount":{"value":1130,"currency":"EUR"},"pspReference":"7914073381342284","eventCode":"AUTHORISATION","merchantAccountCode":"TestMerchant","merchantReference":"TestPayment-1407325143704","success":"true"}},{"NotificationRequestItem":{"additionalData":{"hmacSignature":"coqCmt/IZ4E3CzPvMY8zTjQVL5hYJUiBRg8UU+iCWo0="},"amount":{"value":999999,"currency":"EUR"},"pspReference":"0000000000000000","eventCode":"AUTHORISATION","merchantAccountCode":"TestMerchant","merchantReference":"Forged-Item","success":"true"}}]}"#;
    assert!(matches!(
        verify_signature(
            "adyen",
            hmac_key.as_bytes(),
            &headers(&[]),
            body,
            None,
            None,
            None
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_adyen_rejects_batch_with_unsigned_item() {
    // One validly signed item plus one item with no hmacSignature at all:
    // the unsigned item is unverifiable, so the batch must not report Valid.
    let hmac_key = "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056";
    let body = br#"{"live":"false","notificationItems":[{"NotificationRequestItem":{"additionalData":{"hmacSignature":"coqCmt/IZ4E3CzPvMY8zTjQVL5hYJUiBRg8UU+iCWo0="},"amount":{"value":1130,"currency":"EUR"},"pspReference":"7914073381342284","eventCode":"AUTHORISATION","merchantAccountCode":"TestMerchant","merchantReference":"TestPayment-1407325143704","success":"true"}},{"NotificationRequestItem":{"amount":{"value":999999,"currency":"EUR"},"pspReference":"0000000000000000","eventCode":"AUTHORISATION","merchantAccountCode":"TestMerchant","merchantReference":"Unsigned-Item","success":"true"}}]}"#;
    assert!(matches!(
        verify_signature(
            "adyen",
            hmac_key.as_bytes(),
            &headers(&[]),
            body,
            None,
            None,
            None
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_adyen_all_items_valid_in_batch() {
    // Two items, each carrying its own correct signature → Valid.
    let hmac_key = "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056";
    let body = br#"{"live":"false","notificationItems":[{"NotificationRequestItem":{"additionalData":{"hmacSignature":"coqCmt/IZ4E3CzPvMY8zTjQVL5hYJUiBRg8UU+iCWo0="},"amount":{"value":1130,"currency":"EUR"},"pspReference":"7914073381342284","eventCode":"AUTHORISATION","merchantAccountCode":"TestMerchant","merchantReference":"TestPayment-1407325143704","success":"true"}},{"NotificationRequestItem":{"additionalData":{"hmacSignature":"coqCmt/IZ4E3CzPvMY8zTjQVL5hYJUiBRg8UU+iCWo0="},"amount":{"value":1130,"currency":"EUR"},"pspReference":"7914073381342284","eventCode":"AUTHORISATION","merchantAccountCode":"TestMerchant","merchantReference":"TestPayment-1407325143704","success":"true"}}]}"#;
    assert!(matches!(
        verify_signature(
            "adyen",
            hmac_key.as_bytes(),
            &headers(&[]),
            body,
            None,
            None,
            None
        ),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_adyen_wrong_key() {
    let body = br#"{"notificationItems":[{"NotificationRequestItem":{"additionalData":{"hmacSignature":"coqCmt/IZ4E3CzPvMY8zTjQVL5hYJUiBRg8UU+iCWo0="},"amount":{"value":1130,"currency":"EUR"},"pspReference":"7914073381342284","eventCode":"AUTHORISATION","merchantAccountCode":"TestMerchant","merchantReference":"TestPayment-1407325143704","success":"true"}}]}"#;
    assert!(matches!(
        verify_signature(
            "adyen",
            b"04782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056",
            &headers(&[]),
            body,
            None,
            None,
            None
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn paypal_transmission_message_uses_crc32_decimal() {
    let body = br#"{"id":"WH-123","event_type":"PAYMENT.CAPTURE.COMPLETED"}"#;
    assert_eq!(
        build_paypal_transmission_message(
            body,
            "db49fb10-1343-11ef-ac58-e32457403f67",
            "2024-05-16T05:19:23Z",
            "WEBHOOK_ID"
        ),
        "db49fb10-1343-11ef-ac58-e32457403f67|2024-05-16T05:19:23Z|WEBHOOK_ID|864276219"
    );
}

#[test]
fn verify_paypal_with_public_key_pem_valid() {
    let body = br#"{"id":"WH-123","event_type":"PAYMENT.CAPTURE.COMPLETED"}"#;
    let public_key = r#"-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA0E6+8ieSIupdb0jF/8lE
f6XatWzm7yId5Auo5rn/cYd8ka5Iv5zMeG8VKOvvlnE8lJzgbeJJS14Jv5Rzjher
nZA6BkWQOeZPh3IYqryJQ3hAIIf3mtbEb0rnDKyEsziuDe2Qm5c7vCsBglkWnK+J
AuwZR16o1fSCObasvxHdsljizWCxVw8gFxUFuwLrVi/Sn0ypW/L0bJ1fq9x/YHkJ
vQ8ek33OBP7K3MWuEp9MaVNFVQO1eDMM+PtZ0wGcyOfLizgEmRORtIWA6yIJVmDq
AC6IFvEpfhZy2uaS3d5gZFrCIS5TmxWEl29uJnJw+fGKno+FaW+CPaQcZNfydWkD
NwIDAQAB
-----END PUBLIC KEY-----"#;
    let h = headers(&[
        (
            "paypal-transmission-id",
            "db49fb10-1343-11ef-ac58-e32457403f67",
        ),
        ("paypal-transmission-time", "2024-05-16T05:19:23Z"),
        ("paypal-auth-algo", "SHA256withRSA"),
        (
            "paypal-cert-url",
            "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-test",
        ),
        (
            "paypal-transmission-sig",
            "Rjjq7TsIBjZIoDxof57b6Ib0n4Js8qp5jx8ZnSd32XlGImpF7P5EDeNm7MrQapPA+rTRXF3kO/vwlQoE3NRMHUERGUCHyHh6qBz/ngsBZokiH8TDxHxlWdxgaZidUT5xF8mn9TSXXgbMUASYmqPw7sNEKEukKXo52aUeHGMtxR/UqxgjrJTJ6nR56ejR/fSLptHWTypdixoWN651oj4ZiL5yR9Mczlz46Falvosk89udsawevIkRLk+YiJYnQ2squLksyQ+IQVUdVza8TRDMh8Gbt7QsVtrHnor+LKL5K/dvUBjoJAXiKLcfIFEXOTPLs3HlJu3Dper9vwASsDxaXQ==",
        ),
    ]);
    assert!(matches!(
        verify_paypal_with_certificate(b"WEBHOOK_ID", &h, body, public_key),
        VerificationResult::Valid
    ));
}

#[test]
fn paypal_cert_cache_only_stores_parseable_certs_and_is_bounded() {
    let pem = r#"-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA0E6+8ieSIupdb0jF/8lE
f6XatWzm7yId5Auo5rn/cYd8ka5Iv5zMeG8VKOvvlnE8lJzgbeJJS14Jv5Rzjher
nZA6BkWQOeZPh3IYqryJQ3hAIIf3mtbEb0rnDKyEsziuDe2Qm5c7vCsBglkWnK+J
AuwZR16o1fSCObasvxHdsljizWCxVw8gFxUFuwLrVi/Sn0ypW/L0bJ1fq9x/YHkJ
vQ8ek33OBP7K3MWuEp9MaVNFVQO1eDMM+PtZ0wGcyOfLizgEmRORtIWA6yIJVmDq
AC6IFvEpfhZy2uaS3d5gZFrCIS5TmxWEl29uJnJw+fGKno+FaW+CPaQcZNfydWkD
NwIDAQAB
-----END PUBLIC KEY-----"#;

    // Responses that do not contain a public key (error pages, truncated
    // bodies) are never cached — a transient failure must not poison the
    // cache permanently.
    assert!(!cache_paypal_certificate(
        "https://api.paypal.com/v1/notifications/certs/CERT-garbage",
        "<html>404 Not Found</html>"
    ));

    // Valid certificates cache fine.
    assert!(cache_paypal_certificate(
        "https://api.paypal.com/v1/notifications/certs/CERT-bounded-0",
        pem
    ));

    // The cache is bounded: the URL suffix is sender-controlled, so it must
    // not grow without limit. Once full, new keys are rejected while known
    // keys can still be refreshed.
    for i in 0..64 {
        cache_paypal_certificate(
            &format!("https://api.paypal.com/v1/notifications/certs/CERT-bounded-{i}"),
            pem,
        );
    }
    assert!(!cache_paypal_certificate(
        "https://api.paypal.com/v1/notifications/certs/CERT-bounded-overflow",
        pem
    ));
    assert!(cache_paypal_certificate(
        "https://api.paypal.com/v1/notifications/certs/CERT-bounded-0",
        pem
    ));
}

#[test]
fn verify_paypal_rejects_non_paypal_cert_url() {
    let body = br#"{}"#;
    let h = headers(&[
        ("paypal-transmission-id", "id"),
        ("paypal-transmission-time", "2024-05-16T05:19:23Z"),
        ("paypal-auth-algo", "SHA256withRSA"),
        ("paypal-cert-url", "https://example.com/cert.pem"),
        ("paypal-transmission-sig", "invalid"),
    ]);
    assert!(matches!(
        verify_paypal_with_certificate(b"WEBHOOK_ID", &h, body, ""),
        VerificationResult::Skipped(_)
    ));
}

#[test]
fn verify_plaid_is_unsupported() {
    assert!(matches!(
        verify_signature("plaid", b"", &headers(&[]), b"{}", None, None, None),
        VerificationResult::Skipped(_)
    ));
}

// ── Resend (Svix) ──

#[test]
fn verify_resend_matches_the_svix_test_vector() {
    // Published test vector from the svix-webhooks Rust library.
    let body = br#"{"email":"test@example.com","username":"test_user"}"#;
    let h = headers(&[
        ("svix-id", "msg_27UH4WbU6Z5A5EzD8u03UvzRbpk"),
        ("svix-timestamp", "1649367553"),
        (
            "svix-signature",
            "v1,tZ1I4/hDygAJgO5TYxiSd6Sd0kDW6hPenDe+bTa3Kkw=",
        ),
    ]);
    assert!(matches!(
        verify_signature(
            "resend",
            b"whsec_C2FVsBQIhrscChlQIMV+b5sSYspob7oD",
            &h,
            body,
            None,
            None,
            None
        ),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_resend_accepts_any_signature_during_rotation() {
    // For 24 hours after a secret rotation Resend signs with both secrets.
    let body = br#"{"email":"test@example.com","username":"test_user"}"#;
    let h = headers(&[
        ("svix-id", "msg_27UH4WbU6Z5A5EzD8u03UvzRbpk"),
        ("svix-timestamp", "1649367553"),
        (
            "svix-signature",
            "v1,c3RhbGUtc2lnbmF0dXJlLWZyb20tb2xkLXNlY3JldA== v1,tZ1I4/hDygAJgO5TYxiSd6Sd0kDW6hPenDe+bTa3Kkw=",
        ),
    ]);
    assert!(matches!(
        verify_signature(
            "resend",
            b"whsec_C2FVsBQIhrscChlQIMV+b5sSYspob7oD",
            &h,
            body,
            None,
            None,
            None
        ),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_resend_rejects_tampered_body_and_wrong_secret() {
    let h = headers(&[
        ("svix-id", "msg_27UH4WbU6Z5A5EzD8u03UvzRbpk"),
        ("svix-timestamp", "1649367553"),
        (
            "svix-signature",
            "v1,tZ1I4/hDygAJgO5TYxiSd6Sd0kDW6hPenDe+bTa3Kkw=",
        ),
    ]);
    let secret = b"whsec_C2FVsBQIhrscChlQIMV+b5sSYspob7oD";
    assert!(matches!(
        verify_signature(
            "resend",
            secret,
            &h,
            br#"{"email":"test@example.com","username":"other"}"#,
            None,
            None,
            None
        ),
        VerificationResult::Invalid(_)
    ));
    assert!(matches!(
        verify_signature(
            "resend",
            b"whsec_plJ3nmyCDGBKInavdOK15jsl",
            &h,
            br#"{"email":"test@example.com","username":"test_user"}"#,
            None,
            None,
            None
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn resend_is_not_auto_detected_apart_from_clerk() {
    // Same svix-* headers as Clerk; Resend is owner-selected on the endpoint.
    let h = headers(&[
        ("svix-id", "msg_1"),
        ("svix-timestamp", "1649367553"),
        ("svix-signature", "v1,abc"),
    ]);
    assert_eq!(detect_provider(&h), Some("clerk"));
}

// ── WorkOS (t=<ms>, v1=<hex>) ──

/// Build a WorkOS `t=<ms>, v1=<hex>` header (note the space after the comma).
fn make_workos_header(secret: &str, ts_ms: &str, body: &str) -> String {
    let sig = make_hmac_sha256(secret, &format!("{ts_ms}.{body}"));
    format!("t={ts_ms}, v1={sig}")
}

#[test]
fn detect_workos() {
    let h = headers(&[("workos-signature", "t=1700000000000, v1=abc")]);
    assert_eq!(detect_provider(&h), Some("workos"));
}

#[test]
fn verify_workos_valid() {
    let body = br#"{"event":"user.created","id":"event_01","data":{},"created_at":"2026-10-02T00:00:00.000Z"}"#;
    let secret = "whsec_0FWAiVGkEfGBqqsJH4aNAGBJ4";
    let sig = make_workos_header(secret, "1700000000000", std::str::from_utf8(body).unwrap());
    let h = headers(&[("workos-signature", &sig)]);
    assert!(matches!(
        verify_signature("workos", secret.as_bytes(), &h, body, None, None, None),
        VerificationResult::Valid
    ));
}

#[test]
fn verify_workos_uses_the_secret_string_as_the_key() {
    // Unlike Svix, a whsec_ prefix is part of the key and nothing is
    // base64-decoded: signing with the decoded bytes must not verify.
    let body = br#"{"event":"user.created"}"#;
    let secret = "whsec_0FWAiVGkEfGBqqsJH4aNAGBJ4";
    let decoded = base64::engine::general_purpose::STANDARD
        .decode("0FWAiVGkEfGBqqsJH4aNAGBJ4")
        .unwrap_or_default();
    let payload = format!("1700000000000.{}", std::str::from_utf8(body).unwrap());
    let wrong = hex::encode(hmac_sha256(&decoded, payload.as_bytes()));
    let h = headers(&[("workos-signature", &format!("t=1700000000000, v1={wrong}"))]);
    assert!(matches!(
        verify_signature("workos", secret.as_bytes(), &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_workos_rejects_wrong_secret_and_tampered_body() {
    let body = br#"{"event":"user.created"}"#;
    let sig = make_workos_header(
        "workos_secret",
        "1700000000000",
        std::str::from_utf8(body).unwrap(),
    );
    let h = headers(&[("workos-signature", &sig)]);
    assert!(matches!(
        verify_signature("workos", b"other_secret", &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
    assert!(matches!(
        verify_signature(
            "workos",
            b"workos_secret",
            &h,
            br#"{"event":"user.deleted"}"#,
            None,
            None,
            None
        ),
        VerificationResult::Invalid(_)
    ));
}

#[test]
fn verify_workos_missing_and_malformed_header() {
    let body = br#"{"event":"user.created"}"#;
    assert!(matches!(
        verify_signature(
            "workos",
            b"workos_secret",
            &headers(&[]),
            body,
            None,
            None,
            None
        ),
        VerificationResult::Skipped(_)
    ));
    let h = headers(&[("workos-signature", "garbage")]);
    assert!(matches!(
        verify_signature("workos", b"workos_secret", &h, body, None, None, None),
        VerificationResult::Invalid(_)
    ));
}

// ── Provider drift fixes (2026-12): what the shared vectors cannot express ──

fn standard_signature(key: &[u8], msg_id: &str, timestamp: &str, body: &[u8]) -> String {
    let payload = prefixed_body(&format!("{msg_id}.{timestamp}."), body);
    format!(
        "v1,{}",
        base64::engine::general_purpose::STANDARD.encode(hmac_sha256(key, &payload))
    )
}

fn skipped_code(result: &VerificationResult) -> Option<&'static str> {
    match result {
        VerificationResult::Skipped(err) => Some(err.code),
        _ => None,
    }
}

#[test]
fn an_empty_secret_never_verifies() {
    // An HMAC with an empty key is one anybody can make.
    let body = b"{}";
    let github_sig = format!("sha256={}", hex::encode(hmac_sha256(b"", body)));
    let h = headers(&[
        ("x-hub-signature-256", &github_sig),
        ("x-gitlab-token", ""),
        ("x-telegram-bot-api-secret-token", ""),
    ]);
    for provider in [
        "github",
        "gitlab",
        "telegram",
        "standard-webhooks",
        "generic-hmac",
    ] {
        let result = verify_signature(
            provider,
            b"",
            &h,
            body,
            Some("x-hub-signature-256"),
            None,
            None,
        );
        assert_eq!(skipped_code(&result), Some("missing_secret"), "{provider}");
    }
}

#[tokio::test]
async fn an_empty_secret_never_verifies_paypal() {
    // PayPal goes through the async path; an empty webhook ID is refused
    // before any certificate is fetched.
    let h = headers(&[
        (
            "paypal-cert-url",
            "https://api.paypal.com/v1/notifications/certs/CERT-1",
        ),
        ("paypal-transmission-id", "tx-1"),
        ("paypal-transmission-time", "2026-01-01T00:00:00Z"),
        ("paypal-transmission-sig", "c2lnbmF0dXJl"),
        ("paypal-auth-algo", "SHA256withRSA"),
    ]);
    let result = verify_signature_async("paypal", b"", &h, b"{}", None, None, None).await;
    assert_eq!(skipped_code(&result), Some("missing_secret"));
}

#[test]
fn a_whsec_secret_with_no_key_never_verifies() {
    // "whsec_" decodes to zero bytes; signing with the empty key must not pass.
    let body = br#"{"type":"user.created"}"#;
    let sig = standard_signature(b"", "msg_1", "1767225600", body);
    let standard = headers(&[
        ("webhook-id", "msg_1"),
        ("webhook-timestamp", "1767225600"),
        ("webhook-signature", &sig),
    ]);
    let svix = headers(&[
        ("svix-id", "msg_1"),
        ("svix-timestamp", "1767225600"),
        ("svix-signature", &sig),
    ]);
    for (provider, h) in [
        ("standard-webhooks", &standard),
        ("clerk", &svix),
        ("resend", &svix),
        ("gitlab", &standard),
    ] {
        let result = verify_signature(provider, b"whsec_", h, body, None, None, None);
        assert_eq!(skipped_code(&result), Some("missing_secret"), "{provider}");
    }
}

#[test]
fn standard_webhooks_sign_the_raw_body_bytes() {
    // A body that is not UTF-8 (a forwarded form with a binary file).
    let key = b"conformance-key-0123456789";
    let secret = format!(
        "whsec_{}",
        base64::engine::general_purpose::STANDARD.encode(key)
    );
    let body: &[u8] = b"file=\xff\xfe\x00binary";
    let h = headers(&[
        ("webhook-id", "msg_raw"),
        ("webhook-timestamp", "1767225600"),
        (
            "webhook-signature",
            &standard_signature(key, "msg_raw", "1767225600", body),
        ),
    ]);
    assert!(matches!(
        verify_standard_webhooks(secret.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
}

#[test]
fn t_v1_providers_sign_the_raw_body_bytes() {
    let body: &[u8] = b"\xff\xfe not utf-8";
    let secret = b"raw_bytes_secret";
    let sig = hex::encode(hmac_sha256(secret, &prefixed_body("1767225600.", body)));
    let header = format!("t=1767225600,v1={sig}");
    for (provider, name) in [
        ("stripe", "stripe-signature"),
        ("workos", "workos-signature"),
        ("calendly", "calendly-webhook-signature"),
        ("mux", "mux-signature"),
    ] {
        let h = headers(&[(name, &header)]);
        assert!(
            matches!(
                verify_signature(provider, secret, &h, body, None, None, None),
                VerificationResult::Valid
            ),
            "{provider}"
        );
    }
    let slack_sig = hex::encode(hmac_sha256(secret, &prefixed_body("v0:1767225600:", body)));
    let h = headers(&[
        ("x-slack-signature", &format!("v0={slack_sig}")),
        ("x-slack-request-timestamp", "1767225600"),
    ]);
    assert!(matches!(
        verify_slack(secret, &h, body),
        VerificationResult::Valid
    ));
    let paddle_sig = hex::encode(hmac_sha256(secret, &prefixed_body("1767225600:", body)));
    let h = headers(&[(
        "paddle-signature",
        &format!("ts=1767225600;h1={paddle_sig}"),
    )]);
    assert!(matches!(
        verify_paddle(secret, &h, body),
        VerificationResult::Valid
    ));
}

#[test]
fn a_whpk_key_that_is_not_32_bytes_fails_with_the_reason() {
    let h = headers(&[
        ("webhook-id", "msg_1"),
        ("webhook-timestamp", "1767225600"),
        ("webhook-signature", "v1a,AAAA"),
    ]);
    for secret in [
        "whpk_",
        "whpk_AAAA",
        "whpk_not base64!",
        // 32 bytes, but without its padding.
        "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w",
    ] {
        let result = verify_standard_webhooks(secret.as_bytes(), &h, b"{}");
        match result {
            VerificationResult::Invalid(err) => {
                assert_eq!(err.code, "invalid_encoding", "{secret}");
                assert!(err.message.unwrap().contains("32-byte"), "{secret}");
            }
            other => panic!("{secret}: {other:?}"),
        }
    }
}

#[test]
fn a_public_key_written_another_way_fails_with_the_reason() {
    let key = "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=";
    let body = b"{}";
    for secret in [
        format!(" {key}"),
        key.replace("whpk_", "WHPK_"),
        format!("whsec_{key}"),
    ] {
        let sig = base64::engine::general_purpose::STANDARD.encode(hmac_sha256(
            secret.as_bytes(),
            &prefixed_body("msg_1.1767225600.", body),
        ));
        let sig = format!("v1,{sig}");
        let standard = headers(&[
            ("webhook-id", "msg_1"),
            ("webhook-timestamp", "1767225600"),
            ("webhook-signature", &sig),
        ]);
        let svix = headers(&[
            ("svix-id", "msg_1"),
            ("svix-timestamp", "1767225600"),
            ("svix-signature", &sig),
        ]);
        for (provider, h) in [
            ("standard-webhooks", &standard),
            ("clerk", &svix),
            ("resend", &svix),
        ] {
            let result = verify_signature(provider, secret.as_bytes(), h, body, None, None, None);
            match result {
                VerificationResult::Invalid(err) => {
                    assert_eq!(err.code, "invalid_encoding", "{provider} {secret}");
                    assert!(
                        err.message.unwrap().contains("exactly as whpk_<key>"),
                        "{provider} {secret}"
                    );
                }
                other => panic!("{provider} {secret}: {other:?}"),
            }
        }
    }
}

#[test]
fn a_whpk_key_checks_v1a_and_says_why_v2a_was_not_checked() {
    use ring::signature::{Ed25519KeyPair, KeyPair};
    let pair = Ed25519KeyPair::from_seed_unchecked(&[7u8; 32]).unwrap();
    let public = base64::engine::general_purpose::STANDARD.encode(pair.public_key().as_ref());
    let body = br#"{"type":"invoice.paid"}"#;
    let content = prefixed_body("msg_a.1767225600.", body);
    let v1a = base64::engine::general_purpose::STANDARD.encode(pair.sign(&content).as_ref());
    let digest = sha256(&prefixed_body("ep_acme.", &content));
    let v2a = base64::engine::general_purpose::STANDARD.encode(pair.sign(&digest).as_ref());
    let with = |signature: &str| {
        headers(&[
            ("webhook-id", "msg_a"),
            ("webhook-timestamp", "1767225600"),
            ("webhook-signature", signature),
        ])
    };

    let bare = format!("whpk_{public}");
    let with_endpoint = format!("whpk_{public}:ep_acme");
    assert!(matches!(
        verify_standard_webhooks(bare.as_bytes(), &with(&format!("v1a,{v1a}")), body),
        VerificationResult::Valid
    ));
    assert!(matches!(
        verify_standard_webhooks(with_endpoint.as_bytes(), &with(&format!("v2a,{v2a}")), body),
        VerificationResult::Valid
    ));
    // The same v2a signature without the endpoint ID cannot be checked.
    match verify_standard_webhooks(bare.as_bytes(), &with(&format!("v2a,{v2a}")), body) {
        VerificationResult::Invalid(err) => {
            assert!(err.message.unwrap().contains("endpoint ID"));
        }
        other => panic!("{other:?}"),
    }
    // An endpoint ID may hold a colon after the first one.
    let colon_digest = sha256(&prefixed_body("ep:acme.", &content));
    let colon_sig =
        base64::engine::general_purpose::STANDARD.encode(pair.sign(&colon_digest).as_ref());
    assert!(matches!(
        verify_standard_webhooks(
            format!("whpk_{public}:ep:acme").as_bytes(),
            &with(&format!("v2a,{colon_sig}")),
            body
        ),
        VerificationResult::Valid
    ));
}

#[test]
fn gitlab_picks_the_scheme_from_the_secret() {
    let key = b"gitlab-signing-key-0123456789";
    let secret = format!(
        "whsec_{}",
        base64::engine::general_purpose::STANDARD.encode(key)
    );
    let body = br#"{"object_kind":"push"}"#;
    let signed = headers(&[
        ("x-gitlab-event", "Push Hook"),
        ("webhook-id", "msg_g"),
        ("webhook-timestamp", "1767225600"),
        (
            "webhook-signature",
            &standard_signature(key, "msg_g", "1767225600", body),
        ),
    ]);
    assert_eq!(detect_provider(&signed), Some("gitlab"));
    assert!(matches!(
        verify_gitlab(secret.as_bytes(), &signed, body),
        VerificationResult::Valid
    ));
    // A signing token sent as a secret token is not a signature.
    let token_only = headers(&[("x-gitlab-token", &secret)]);
    match verify_gitlab(secret.as_bytes(), &token_only, body) {
        VerificationResult::Skipped(err) => {
            assert_eq!(err.header.as_deref(), Some("webhook-id"));
        }
        other => panic!("{other:?}"),
    }
    // A secret token keeps the plain comparison.
    assert!(matches!(
        verify_gitlab(
            b"plain-token",
            &headers(&[("x-gitlab-token", "plain-token")]),
            body
        ),
        VerificationResult::Valid
    ));
}

#[test]
fn js_to_number_reads_as_javascript_does() {
    assert_eq!(js_to_number(" 1767225600000.0 "), 1_767_225_600_000.0);
    assert_eq!(js_to_number("1.5e3"), 1500.0);
    assert_eq!(js_to_number("0x10"), 16.0);
    assert_eq!(js_to_number(""), 0.0);
    assert_eq!(js_to_number("-Infinity"), f64::NEG_INFINITY);
    for text in ["inf", "NaN", "12abc", "-0x10", "0x", "1e"] {
        assert!(js_to_number(text).is_nan(), "{text}");
    }
}

#[test]
fn js_trim_trims_as_javascript_does() {
    assert_eq!("\u{FEFF} \t\u{3000}v1\u{2028}\n".js_trim(), "v1");
    // U+0085 is white space to Rust but not to JavaScript.
    assert_eq!("\u{0085}v1\u{0085}".js_trim(), "\u{0085}v1\u{0085}");
}

#[test]
fn twilio_url_candidates_add_the_default_port_or_drop_any() {
    assert_eq!(
        twilio_url_candidates("https://example.com/a?b=1"),
        ["https://example.com/a?b=1", "https://example.com:443/a?b=1"]
    );
    assert_eq!(
        twilio_url_candidates("HTTP://user:pw@example.com:80"),
        [
            "HTTP://user:pw@example.com:80",
            "HTTP://user:pw@example.com"
        ]
    );
    assert_eq!(
        twilio_url_candidates("https://[::1]/hook"),
        ["https://[::1]/hook", "https://[::1]:443/hook"]
    );
    assert_eq!(
        twilio_url_candidates("https://[::1]:443/hook"),
        ["https://[::1]:443/hook", "https://[::1]/hook"]
    );
    assert_eq!(
        twilio_url_candidates("https://example.com:8443/hook"),
        ["https://example.com:8443/hook", "https://example.com/hook"]
    );
    assert_eq!(
        twilio_url_candidates("ftp://example.com/hook"),
        ["ftp://example.com/hook"]
    );
    assert_eq!(twilio_url_candidates("not a url"), ["not a url"]);
}

#[test]
fn twilio_reads_the_algorithm_like_twilio_node() {
    assert_eq!(twilio_signature_algorithm(None), "HMAC_SHA1");
    assert_eq!(twilio_signature_algorithm(Some("")), "HMAC_SHA1");
    assert_eq!(twilio_signature_algorithm(Some("key=KS1")), "HMAC_SHA1");
    assert_eq!(
        twilio_signature_algorithm(Some("key=KS1, algorithm = HMAC_SHA256 ")),
        "HMAC_SHA256"
    );
    assert_eq!(
        twilio_signature_algorithm(Some("algorithm=,algorithm=hmac_sha256")),
        "hmac_sha256"
    );
}

#[test]
fn twilio_refuses_an_algorithm_it_does_not_define() {
    let h = headers(&[
        ("x-twilio-signature", "AAAA"),
        (
            "x-twilio-webhooks-signature-settings",
            "key=KS1,algorithm=HMAC_SHA512",
        ),
    ]);
    match verify_twilio(b"token", &h, b"", Some("https://example.com/hook")) {
        VerificationResult::Invalid(err) => {
            assert_eq!(err.code, "unsupported");
            assert!(err.message.unwrap().contains("HMAC_SHA512"));
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn twilio_says_when_the_body_hash_does_not_match() {
    let url = format!(
        "https://example.com/hook?bodySHA256={}",
        hex::encode(sha256(b"{\"a\":1}"))
    );
    let sig = make_hmac_sha1_b64("token", &url);
    let h = headers(&[("x-twilio-signature", &sig)]);
    assert!(matches!(
        verify_twilio(b"token", &h, b"{\"a\":1}", Some(&url)),
        VerificationResult::Valid
    ));
    match verify_twilio(b"token", &h, b"{\"a\":2}", Some(&url)) {
        VerificationResult::Invalid(err) => {
            assert_eq!(err.header.as_deref(), Some("bodySHA256"));
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn docusign_reads_signature_headers_one_to_one_hundred_in_any_case() {
    let secret = b"docusign-hmac-key";
    let body = br#"{"event":"envelope-completed"}"#;
    let good = base64::engine::general_purpose::STANDARD.encode(hmac_sha256(secret, body));
    let only = |name: &str| headers(&[(name, &good), ("x-docusign-signature-1", "c3RhbGU=")]);
    for name in [
        "X-DocuSign-Signature-2",
        "x-docusign-signature-100",
        "X-DOCUSIGN-SIGNATURE-007",
    ] {
        assert!(
            matches!(
                verify_docusign(secret, &only(name), body),
                VerificationResult::Valid
            ),
            "{name}"
        );
    }
    for name in [
        "x-docusign-signature-0",
        "x-docusign-signature-101",
        "x-docusign-signature-1000",
        "x-docusign-signature-x",
    ] {
        assert!(
            matches!(
                verify_docusign(secret, &only(name), body),
                VerificationResult::Invalid(_)
            ),
            "{name}"
        );
    }
    match verify_docusign(secret, &headers(&[("x-docusign-signature-0", &good)]), body) {
        VerificationResult::Skipped(err) => {
            assert_eq!(err.header.as_deref(), Some("x-docusign-signature-1"));
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn detect_docusign_hubspot_v1_and_adyen_header() {
    assert_eq!(
        detect_provider(&headers(&[("x-hubspot-signature", "abc")])),
        Some("hubspot")
    );
    assert_eq!(
        detect_provider(&headers(&[
            ("HmacSignature", "abc"),
            ("Protocol", "HmacSHA256")
        ])),
        Some("adyen")
    );
    assert_eq!(
        detect_provider(&headers(&[("x-docusign-signature-1", "abc")])),
        Some("docusign")
    );
}

#[test]
fn adyen_header_hmac_covers_the_raw_body() {
    let key_hex = "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056";
    let key = hex::decode(key_hex).unwrap();
    // No notificationItems, so not a standard notification: the header path applies.
    let body: &[u8] = br#"{"type":"balancePlatform.accountHolder.created"}"#;
    let sig = base64::engine::general_purpose::STANDARD.encode(hmac_sha256(&key, body));
    let h = headers(&[("hmacsignature", &sig), ("protocol", " hmacsha256 ")]);
    assert!(matches!(
        verify_adyen(key_hex.as_bytes(), &h, body),
        VerificationResult::Valid
    ));
    // A body that is not a JSON object is no header-signed webhook, whatever
    // the header says: not JSON, not strict UTF-8, a BOM, an array, or one
    // item's colon-joined fields, which that item's hmacSignature signs. A
    // signature was sent and does not verify, so it is a mismatch.
    for other in [
        &b"\xffbalance platform\x00"[..],
        &b"{\"live\":\"\xff\"}"[..],
        &b"\xef\xbb\xbf{\"type\":\"balance\"}"[..],
        &b"[]"[..],
        &b"7914073381342284::AcmeECOM:order-1001:2000:EUR:AUTHORISATION:true"[..],
    ] {
        let sig = base64::engine::general_purpose::STANDARD.encode(hmac_sha256(&key, other));
        match verify_adyen(
            key_hex.as_bytes(),
            &headers(&[("hmacsignature", &sig)]),
            other,
        ) {
            VerificationResult::Invalid(err) => {
                assert_eq!(err.code, "mismatch");
                assert_eq!(err.header.as_deref(), Some("hmacsignature"));
            }
            result => panic!("{result:?}"),
        }
    }
    let other_protocol = headers(&[("hmacsignature", &sig), ("protocol", "HmacSHA512")]);
    match verify_adyen(key_hex.as_bytes(), &other_protocol, body) {
        VerificationResult::Invalid(err) => assert_eq!(err.code, "unsupported"),
        other => panic!("{other:?}"),
    }
    // A key of only whitespace decodes to nothing, which must not sign.
    let empty_key_sig = base64::engine::general_purpose::STANDARD.encode(hmac_sha256(b"", body));
    assert!(matches!(
        verify_adyen(b"  ", &headers(&[("hmacsignature", &empty_key_sig)]), body),
        VerificationResult::Invalid(_)
    ));
    match verify_adyen(key_hex.as_bytes(), &headers(&[]), br#"{"type":"balance"}"#) {
        VerificationResult::Skipped(err) => {
            assert_eq!(err.header.as_deref(), Some("hmacsignature"));
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn hubspot_v1_needs_no_url_and_v2_does() {
    let secret = b"hubspot-client-secret";
    let body = br#"[{"subscriptionType":"contact.creation"}]"#;
    let mut v1_source = secret.to_vec();
    v1_source.extend_from_slice(body);
    let v1 = hex::encode(sha256(&v1_source)).to_uppercase();
    let h = headers(&[("x-hubspot-signature", &v1)]);
    assert!(matches!(
        verify_hubspot(secret, &h, body, None, None),
        VerificationResult::Valid
    ));
    let v2 = headers(&[
        ("x-hubspot-signature", &v1),
        ("x-hubspot-signature-version", "V2"),
    ]);
    match verify_hubspot(secret, &v2, body, None, Some("POST")) {
        VerificationResult::Skipped(err) => {
            assert!(err.message.unwrap().contains("request URL"));
        }
        other => panic!("{other:?}"),
    }
    let v9 = headers(&[
        ("x-hubspot-signature", &v1),
        ("x-hubspot-signature-version", "v9"),
    ]);
    match verify_hubspot(secret, &v9, body, None, None) {
        VerificationResult::Invalid(err) => assert_eq!(err.code, "unsupported"),
        other => panic!("{other:?}"),
    }
}

#[test]
fn mailgun_parent_signature_and_form_posts() {
    let secret = "mailgun-signing-key";
    let sign = |ts: &str, token: &str| make_hmac_sha256(secret, &format!("{ts}{token}"));
    // The account's own signature is wrong, the parent's is right: valid.
    let body = serde_json::json!({
        "signature": {"timestamp": "1767225600", "token": "tok", "signature": "00"},
        "parent-signature": {
            "timestamp": "1767225600",
            "token": "tok",
            "signature": sign("1767225600", "tok"),
        },
        "event-data": {"event": "delivered"},
    })
    .to_string();
    assert!(matches!(
        verify_mailgun(secret.as_bytes(), &headers(&[]), body.as_bytes()),
        VerificationResult::Valid
    ));
    // Only a wrong parent-signature: invalid, not skipped.
    let body = serde_json::json!({
        "parent-signature": {"timestamp": "1767225600", "token": "tok", "signature": "00"},
    })
    .to_string();
    assert!(matches!(
        verify_mailgun(secret.as_bytes(), &headers(&[]), body.as_bytes()),
        VerificationResult::Invalid(_)
    ));
    // A Routes form post, fields in any order, the first value of each.
    let form = format!(
        "recipient=a%40example.com&token=tok&timestamp=1767225600&signature={}&token=other",
        sign("1767225600", "tok")
    );
    assert!(matches!(
        verify_mailgun(secret.as_bytes(), &headers(&[]), form.as_bytes()),
        VerificationResult::Valid
    ));
    assert!(matches!(
        verify_mailgun(
            secret.as_bytes(),
            &headers(&[]),
            b"recipient=a%40example.com"
        ),
        VerificationResult::Skipped(_)
    ));
    assert!(matches!(
        verify_mailgun(secret.as_bytes(), &headers(&[]), b"[1,2]"),
        VerificationResult::Skipped(_)
    ));
}

#[test]
fn standard_secrets_decode_as_forgiving_base64() {
    // atob accepts missing padding and drops trailing bits; the SDK uses it.
    assert_eq!(forgiving_base64_decode("YWJj"), Some(b"abc".to_vec()));
    assert_eq!(forgiving_base64_decode("YWI"), Some(b"ab".to_vec()));
    assert_eq!(forgiving_base64_decode("YWI="), Some(b"ab".to_vec()));
    assert_eq!(forgiving_base64_decode("YWJ"), Some(b"ab".to_vec()));
    assert_eq!(forgiving_base64_decode(" YW Jj\n"), Some(b"abc".to_vec()));
    assert_eq!(forgiving_base64_decode(""), Some(Vec::new()));
    assert_eq!(forgiving_base64_decode("Y"), None);
    assert_eq!(forgiving_base64_decode("YW=J"), None);
    assert_eq!(forgiving_base64_decode("YWJj==="), None);
    assert_eq!(forgiving_base64_decode("not_base64"), None);
}
