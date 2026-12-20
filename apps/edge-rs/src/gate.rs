//! Passwords on links (Pro and Business). A share behind one shows visitors
//! a password page (pages.rs) on page loads and refuses its other requests
//! (assets, fetches, WebSockets) until the visitor has the cookie set here.
//! The web app checks what they type (/api/edge/unlock) and keeps only a
//! hash. The cookie is signed with the edge's secret and names the preview
//! and the password's version, so it opens that name while that password
//! holds: a new password, or another account's share under the name later,
//! asks again, while a laptop reconnecting does not. It is kept from the
//! laptop both ways, like the notice's (notice.rs).
//!
//! Unlocking sets two cookies. The pass is `SameSite=Lax`, so another site
//! can neither frame the preview nor fetch from it with the visitor's access.
//! Lax leaves it off a form another site posts, though, and sign-in
//! callbacks arrive exactly that way (OAuth's `form_post`, SAML, 3-D Secure),
//! so a visitor who unlocked would get the password page in their place.
//! The second cookie is `SameSite=None` and counts only for a top-level page
//! load, a GET or POST with `Sec-Fetch-Mode: navigate` and
//! `Sec-Fetch-Dest: document` (`notice::top_level_page_load`): never for a
//! frame, a fetch or a WebSocket, and never without those headers. The cost
//! is that once a visitor has typed the password, another site can send
//! them to the preview with a form as it already could with a link, so the
//! password keeps strangers out but is no defence against cross-site
//! requests; the app's own cookies keep their SameSite rules, and the docs
//! say so. A form posted by a
//! visitor without either cookie is never carried over the password: posted
//! again after it, another site's form would reach the app as one of the
//! preview's own, past the app's SameSite cookies, and the edge would have
//! to keep what the visitor sent.

use hmac::Mac;
use http::HeaderMap;

use crate::notice::{cookie_attributes, cookies, safe_path, signature};

pub const UNLOCK_PATH: &str = "/__whk/unlock";

/// How long a browser that typed the password is let in.
const PASS_SECONDS: u64 = 7 * 24 * 60 * 60;

/// `__Host-`, as the notice's, so no sibling preview can set it.
pub fn cookie_name(secure: bool) -> &'static str {
    if secure {
        "__Host-whk-pass"
    } else {
        "whk-pass"
    }
}

/// The cookie that also opens page loads from another site's links and forms.
pub fn nav_cookie_name(secure: bool) -> &'static str {
    if secure {
        "__Host-whk-pass-nav"
    } else {
        "whk-pass-nav"
    }
}

/// Which of the two cookies a value was made for, so one never passes as
/// the other.
#[derive(Clone, Copy)]
enum Kind {
    Pass,
    Nav,
}

/// What the cookie's signature covers.
fn message(kind: Kind, name: &str, version: &str, until: u64) -> String {
    let kind = match kind {
        Kind::Pass => "pass",
        Kind::Nav => "pass-nav",
    };
    format!("{kind}|{name}|{version}|{until}")
}

/// `until.signature`.
fn value(key: &[u8], kind: Kind, name: &str, version: &str, now_secs: u64) -> String {
    let until = now_secs + PASS_SECONDS;
    let sig = hex::encode(
        signature(key, &message(kind, name, version, until))
            .finalize()
            .into_bytes(),
    );
    format!("{until}.{sig}")
}

fn valid(value: &str, key: &[u8], kind: Kind, name: &str, version: &str, now_secs: u64) -> bool {
    let Some((until, sig)) = value.split_once('.') else {
        return false;
    };
    let (Ok(until_secs), Ok(sig)) = (until.parse::<u64>(), hex::decode(sig)) else {
        return false;
    };
    until_secs > now_secs
        && signature(key, &message(kind, name, version, until_secs))
            .verify_slice(&sig)
            .is_ok()
}

/// Whether this browser has typed the password for this name and version:
/// the pass for anything, the second cookie for a top-level page load
/// (`notice::top_level_page_load`).
pub fn has_pass(
    headers: &HeaderMap,
    top_level: bool,
    key: &[u8],
    name: &str,
    version: &str,
    secure: bool,
    now_secs: u64,
) -> bool {
    let pass = cookie_name(secure);
    let nav = nav_cookie_name(secure);
    cookies(headers).any(|(k, v)| {
        (k == pass && valid(v, key, Kind::Pass, name, version, now_secs))
            || (top_level && k == nav && valid(v, key, Kind::Nav, name, version, now_secs))
    })
}

/// The Set-Cookie headers for a browser that typed the right password: the
/// pass, then the cookie for page loads from another site's forms.
pub fn pass_cookies(
    key: &[u8],
    name: &str,
    version: &str,
    secure: bool,
    now_secs: u64,
) -> [String; 2] {
    [
        format!(
            "{}={}; {}",
            cookie_name(secure),
            value(key, Kind::Pass, name, version, now_secs),
            cookie_attributes(PASS_SECONDS, false, secure),
        ),
        format!(
            "{}={}; {}",
            nav_cookie_name(secure),
            value(key, Kind::Nav, name, version, now_secs),
            cookie_attributes(PASS_SECONDS, true, secure),
        ),
    ]
}

/// What a urlencoded password form sent.
pub struct Form {
    pub password: String,
    /// Where to go after.
    pub to: String,
    /// The page stood in for a form another page sent, so a retry says so
    /// again (pages.rs).
    pub form_sent: bool,
}

pub fn form(body: &[u8]) -> Form {
    let mut sent = Form {
        password: String::new(),
        to: String::new(),
        form_sent: false,
    };
    for (k, v) in form_urlencoded::parse(body) {
        match k.as_ref() {
            "password" => sent.password = v.into_owned(),
            "to" => sent.to = v.into_owned(),
            "form" => sent.form_sent = v == "1",
            _ => {}
        }
    }
    sent.to = safe_path(&sent.to);
    sent
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Whether `h` would count as a top-level page load, sent as a POST.
    fn top(h: &HeaderMap) -> bool {
        crate::notice::top_level_page_load(h, &http::Method::POST, false)
    }
    use http::HeaderValue;

    const KEY: &[u8] = b"test secret";
    const NOW: u64 = 1_800_000_000;

    fn with_cookie(cookie: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert("cookie", HeaderValue::from_str(cookie).unwrap());
        h
    }

    #[test]
    fn the_cookie_opens_one_name_and_password() {
        let h = with_cookie(&format!(
            "a=1; whk-pass={}",
            value(KEY, Kind::Pass, "studio", "v1", NOW)
        ));
        assert!(has_pass(&h, top(&h), KEY, "studio", "v1", false, NOW));
        assert!(
            !has_pass(&h, top(&h), KEY, "studio", "v2", false, NOW),
            "a new password asks again"
        );
        assert!(
            !has_pass(&h, top(&h), KEY, "other", "v1", false, NOW),
            "another name"
        );
        assert!(
            !has_pass(&h, top(&h), b"other key", "studio", "v1", false, NOW),
            "forged"
        );
        assert!(
            !has_pass(&h, top(&h), KEY, "studio", "v1", true, NOW),
            "the HTTPS name differs"
        );
        assert!(
            !has_pass(
                &h,
                top(&h),
                KEY,
                "studio",
                "v1",
                false,
                NOW + PASS_SECONDS + 1
            ),
            "lapses"
        );
        for forged in ["", "1", "9999999999.00", "x.y", "1.2.3"] {
            let h = with_cookie(&format!("whk-pass={forged}"));
            assert!(
                !has_pass(&h, top(&h), KEY, "studio", "v1", false, NOW),
                "{forged}"
            );
        }
    }

    fn page_load(cookie: &str, dest: &str) -> HeaderMap {
        let mut h = with_cookie(cookie);
        h.insert("sec-fetch-mode", HeaderValue::from_static("navigate"));
        h.insert("sec-fetch-dest", HeaderValue::from_str(dest).unwrap());
        h
    }

    #[test]
    fn the_second_cookie_opens_only_top_level_page_loads() {
        let nav = format!(
            "__Host-whk-pass-nav={}",
            value(KEY, Kind::Nav, "studio", "v1", NOW)
        );
        let opens = |h: &HeaderMap| has_pass(h, top(h), KEY, "studio", "v1", true, NOW);
        assert!(opens(&page_load(&nav, "document")), "a form from elsewhere");
        assert!(!opens(&page_load(&nav, "iframe")), "framed by another site");
        assert!(!opens(&with_cookie(&nav)), "no fetch metadata");
        let mut fetch = with_cookie(&nav);
        fetch.insert("sec-fetch-mode", HeaderValue::from_static("cors"));
        fetch.insert("sec-fetch-dest", HeaderValue::from_static("empty"));
        assert!(!opens(&fetch), "a fetch");
        let mut only_mode = with_cookie(&nav);
        only_mode.insert("sec-fetch-mode", HeaderValue::from_static("navigate"));
        assert!(!opens(&only_mode), "both headers are needed");
        let load = page_load(&nav, "document");
        assert!(
            !has_pass(&load, true, KEY, "studio", "v2", true, NOW),
            "a new password asks again"
        );
        assert!(
            !has_pass(&load, true, KEY, "other", "v1", true, NOW),
            "another name"
        );
    }

    #[test]
    fn one_cookie_never_passes_as_the_other() {
        let pass_value = value(KEY, Kind::Pass, "studio", "v1", NOW);
        let nav_value = value(KEY, Kind::Nav, "studio", "v1", NOW);
        let swapped = format!("__Host-whk-pass={nav_value}");
        assert!(!has_pass(
            &page_load(&swapped, "document"),
            top(&page_load(&swapped, "document")),
            KEY,
            "studio",
            "v1",
            true,
            NOW
        ));
        let swapped = format!("__Host-whk-pass-nav={pass_value}");
        assert!(!has_pass(
            &page_load(&swapped, "document"),
            top(&page_load(&swapped, "document")),
            KEY,
            "studio",
            "v1",
            true,
            NOW
        ));
    }

    #[test]
    fn unlocking_sets_a_lax_pass_and_a_none_cookie_for_page_loads() {
        let [pass, nav] = pass_cookies(KEY, "studio", "v1", true, NOW);
        assert!(pass.starts_with("__Host-whk-pass="));
        assert!(pass.ends_with("; HttpOnly; SameSite=Lax; Secure"), "{pass}");
        assert!(nav.starts_with("__Host-whk-pass-nav="));
        assert!(nav.ends_with("; HttpOnly; SameSite=None; Secure"), "{nav}");
        let [_, plain] = pass_cookies(KEY, "studio", "v1", false, NOW);
        assert!(plain.starts_with("whk-pass-nav="));
        assert!(plain.ends_with("; HttpOnly; SameSite=Lax"), "{plain}");
        for cookie in [pass, nav] {
            let pair = cookie.split(';').next().unwrap();
            let h = page_load(pair, "document");
            assert!(
                has_pass(&h, top(&h), KEY, "studio", "v1", true, NOW),
                "{pair}"
            );
        }
    }

    #[test]
    fn the_form_keeps_unicode_and_safe_paths() {
        let sent = form(b"password=r%C3%B8dgr%C3%B8d+med&to=%2Fdocs%3Fa%3D1");
        assert_eq!(sent.password, "r\u{f8}dgr\u{f8}d med");
        assert_eq!(sent.to, "/docs?a=1");
        assert!(!sent.form_sent);
        let sent = form(b"password=x&to=https%3A%2F%2Fevil.example&form=1");
        assert_eq!(sent.to, "/");
        assert!(sent.form_sent);
    }
}
