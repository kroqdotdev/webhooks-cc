//! The notice a visitor sees before a share's page (Free, and paid accounts
//! in their first days, as the web app says): what a preview is,
//! and a link to report it. Shown once per browser and name for a week, on
//! page loads only; assets, fetches and WebSockets go straight through.
//!
//! "Continue" posts to [`CONTINUE_PATH`], which only answers a request from
//! the notice page itself (same origin), so a link elsewhere cannot skip
//! it. The cookie it sets is signed with the edge's secret over the
//! account, the name and the CLI's run (`Door::notice_key`): the same
//! across the run's reconnects, while a later run, or a name drawn again
//! for someone else, starts over. Neither the shared site nor another share
//! can forge one. Both are kept from the
//! laptop: stripped from requests, and dropped from responses that try to
//! set them. Responses also may not set cookies for other hosts: until
//! sharehooks.cc is on the Public Suffix List, a `Domain=sharehooks.cc` cookie would
//! reach every other preview.
//!
//! Continuing sets a second cookie beside the Lax one, as unlocking a
//! password does (gate.rs, which explains it): `SameSite=None`, counted only
//! for a top-level page load, so a form another site posts (a sign-in
//! callback) reaches a visitor who has seen the notice instead of showing
//! it again. A link from another site already did: Lax goes with a
//! top-level GET.

use hmac::{Hmac, KeyInit, Mac};
use http::{HeaderMap, HeaderValue, Method, header};
use sha2::Sha256;

use crate::header_str;

pub const CONTINUE_PATH: &str = "/__whk/continue";

/// How long a browser that continued is let through.
const SEEN_SECONDS: u64 = 7 * 24 * 60 * 60;

/// `__Host-` keeps the cookie on this one host: browsers refuse it with a
/// Domain, so a sibling share cannot set it for all of sharehooks.cc. It needs
/// HTTPS, so development uses a plain name.
pub fn cookie_name(secure: bool) -> &'static str {
    if secure {
        "__Host-whk-seen"
    } else {
        "whk-seen"
    }
}

/// The cookie that also counts on page loads from another site's forms.
pub fn nav_cookie_name(secure: bool) -> &'static str {
    if secure {
        "__Host-whk-seen-nav"
    } else {
        "whk-seen-nav"
    }
}

/// Every cookie the edge sets: the notice's, and the password's (gate.rs).
const OUR_COOKIES: [&str; 8] = [
    "__Host-whk-seen",
    "whk-seen",
    "__Host-whk-seen-nav",
    "whk-seen-nav",
    "__Host-whk-pass",
    "whk-pass",
    "__Host-whk-pass-nav",
    "whk-pass-nav",
];

/// Whether a request is a browser loading a page or a frame, the only kind
/// the notice stands in front of. Any method: a form on another site can
/// POST a visitor straight to a page.
pub fn is_page_visit(headers: &HeaderMap, upgrading: bool) -> bool {
    if upgrading {
        return false;
    }
    if header_str(headers, "sec-fetch-mode") == Some("navigate") {
        return true;
    }
    match header_str(headers, "sec-fetch-dest") {
        Some(dest) => matches!(dest, "document" | "iframe" | "frame" | "embed" | "object"),
        None => header_str(headers, "accept").is_some_and(|a| a.contains("text/html")),
    }
}

/// Whether a request is the browser loading a page into its window, the
/// only kind the `SameSite=None` cookies count for (here and in gate.rs):
/// a GET or a POST, not an upgrade, with exactly one `Sec-Fetch-Mode:
/// navigate` and one `Sec-Fetch-Dest: document`, as browsers send them. A
/// request without them, or with more than one of either, gets only what
/// the Lax cookies open.
pub(crate) fn top_level_page_load(headers: &HeaderMap, method: &Method, upgrading: bool) -> bool {
    let only = |name: &str, want: &str| {
        let mut values = headers.get_all(name).iter();
        values
            .next()
            .is_some_and(|v| v.as_bytes() == want.as_bytes())
            && values.next().is_none()
    };
    !upgrading
        && matches!(*method, Method::GET | Method::POST)
        && only("sec-fetch-mode", "navigate")
        && only("sec-fetch-dest", "document")
}

/// The attributes of every cookie the edge sets. `SameSite=None` needs
/// `Secure`, so without HTTPS (development) a None cookie is Lax instead.
pub(crate) fn cookie_attributes(max_age: u64, same_site_none: bool, secure: bool) -> String {
    let same_site = if same_site_none && secure {
        "None"
    } else {
        "Lax"
    };
    format!(
        "Path=/; Max-Age={max_age}; HttpOnly; SameSite={same_site}{}",
        if secure { "; Secure" } else { "" }
    )
}

pub(crate) fn signature(key: &[u8], message: &str) -> Hmac<Sha256> {
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(key).expect("any key length");
    mac.update(message.as_bytes());
    mac
}

/// What a seen cookie's signature covers; `kind` keeps the two cookies'
/// values apart, so one never passes as the other.
fn seen_message(kind: &str, share: &str, until: impl std::fmt::Display) -> String {
    format!("{kind}|{share}|{until}")
}

/// A cookie's value: when it lapses, and a signature over that and the share.
fn kind_value(key: &[u8], kind: &str, share: &str, now_secs: u64) -> String {
    let until = now_secs + SEEN_SECONDS;
    let sig = signature(key, &seen_message(kind, share, until)).finalize();
    format!("{until}.{}", hex::encode(sig.into_bytes()))
}

fn valid_seen(value: &str, key: &[u8], kind: &str, share: &str, now_secs: u64) -> bool {
    let Some((until, sig)) = value.split_once('.') else {
        return false;
    };
    let (Ok(until_secs), Ok(sig)) = (until.parse::<u64>(), hex::decode(sig)) else {
        return false;
    };
    until_secs > now_secs
        && signature(key, &seen_message(kind, share, until))
            .verify_slice(&sig)
            .is_ok()
}

/// The cookie pairs a request carries. A field is split as bytes and each
/// pair read on its own, so an app's cookie that is not ASCII never hides
/// ours beside it.
pub(crate) fn cookies(headers: &HeaderMap) -> impl Iterator<Item = (&str, &str)> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .flat_map(|v| v.as_bytes().split(|b| *b == b';'))
        .filter_map(|pair| {
            let (k, v) = std::str::from_utf8(pair).ok()?.split_once('=')?;
            Some((k.trim(), v.trim()))
        })
}

/// Whether this browser continued past the notice for this share: the Lax
/// cookie for anything, the second for a top-level page load
/// (`top_level_page_load`).
pub fn has_seen(
    headers: &HeaderMap,
    top_level: bool,
    key: &[u8],
    share: &str,
    secure: bool,
    now_secs: u64,
) -> bool {
    let lax = cookie_name(secure);
    let nav = nav_cookie_name(secure);
    cookies(headers).any(|(k, v)| {
        (k == lax && valid_seen(v, key, "seen", share, now_secs))
            || (top_level && k == nav && valid_seen(v, key, "seen-nav", share, now_secs))
    })
}

/// Whether a cookie pair is one of ours, read as bytes: a Cookie field
/// that is not plain ASCII is filtered all the same, never passed on whole.
fn ours(segment: &[u8]) -> bool {
    let name = segment.split(|b| *b == b'=').next().unwrap_or_default();
    OUR_COOKIES
        .iter()
        .any(|c| c.as_bytes() == name.trim_ascii())
}

/// Drops our cookies from a request before it goes to the laptop. Every
/// other cookie stays as it was, values without `=` and odd bytes included.
pub fn strip_request_cookies(headers: &mut HeaderMap) {
    let has_ours = headers
        .get_all(header::COOKIE)
        .iter()
        .any(|v| v.as_bytes().split(|b| *b == b';').any(ours));
    if !has_ours {
        return;
    }
    let values: Vec<HeaderValue> = headers.get_all(header::COOKIE).iter().cloned().collect();
    headers.remove(header::COOKIE);
    for value in values {
        let kept: Vec<&[u8]> = value
            .as_bytes()
            .split(|b| *b == b';')
            .map(<[u8]>::trim_ascii)
            .filter(|s| !s.is_empty() && !ours(s))
            .collect();
        if !kept.is_empty()
            && let Ok(v) = HeaderValue::from_bytes(&kept.join(&b"; "[..]))
        {
            headers.append(header::COOKIE, v);
        }
    }
}

/// Drops any attempt by the laptop to set our cookies, or a cookie for a
/// host other than this preview's own (`host`, without a port). A value
/// that is not plain ASCII cannot be read for its domain, so it is dropped
/// too rather than passed on unread.
pub fn strip_response_cookies(headers: &mut HeaderMap, host: &str) {
    let refused = |v: &HeaderValue| {
        let Ok(s) = v.to_str() else { return true };
        let name = s.split(['=', ';']).next().unwrap_or("").trim();
        let elsewhere = s.split(';').skip(1).any(|attr| {
            let (k, v) = attr.split_once('=').unwrap_or((attr, ""));
            k.trim().eq_ignore_ascii_case("domain")
                && !v.trim().trim_start_matches('.').eq_ignore_ascii_case(host)
        });
        OUR_COOKIES.contains(&name) || elsewhere
    };
    if !headers.get_all(header::SET_COOKIE).iter().any(refused) {
        return;
    }
    let kept: Vec<HeaderValue> = headers
        .get_all(header::SET_COOKIE)
        .iter()
        .filter(|v| !refused(v))
        .cloned()
        .collect();
    headers.remove(header::SET_COOKIE);
    for v in kept {
        headers.append(header::SET_COOKIE, v);
    }
}

/// Whether a Continue post came from the notice page on this same host, as
/// the form's own navigation: a script's fetch is not a click on the button.
pub fn from_notice_page(headers: &HeaderMap, public_origin: &str) -> bool {
    header_str(headers, "origin").is_some_and(|o| o.eq_ignore_ascii_case(public_origin))
        && header_str(headers, "sec-fetch-site").is_none_or(|s| s == "same-origin")
        && header_str(headers, "sec-fetch-mode").is_none_or(|m| m == "navigate")
}

/// Where Continue goes: a path on this host, never another site.
pub fn safe_path(to: &str) -> String {
    let ok = to.starts_with('/')
        && !to.starts_with("//")
        && to.len() <= 2048
        && !to.chars().any(|c| c == '\\' || c.is_control());
    if ok { to.to_string() } else { "/".to_string() }
}

/// The `to` field of a urlencoded Continue form.
pub fn form_target(body: &[u8]) -> String {
    let to = form_urlencoded::parse(body)
        .find(|(k, _)| k == "to")
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default();
    safe_path(&to)
}

/// The Set-Cookie headers for a browser that continued: the Lax cookie,
/// then the one for page loads from another site's forms.
pub fn seen_cookies(key: &[u8], share: &str, secure: bool, now_secs: u64) -> [String; 2] {
    [
        format!(
            "{}={}; {}",
            cookie_name(secure),
            kind_value(key, "seen", share, now_secs),
            cookie_attributes(SEEN_SECONDS, false, secure),
        ),
        format!(
            "{}={}; {}",
            nav_cookie_name(secure),
            kind_value(key, "seen-nav", share, now_secs),
            cookie_attributes(SEEN_SECONDS, true, secure),
        ),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Whether `h` would count as a top-level page load, sent as a POST.
    fn top(h: &HeaderMap) -> bool {
        crate::notice::top_level_page_load(h, &http::Method::POST, false)
    }

    const KEY: &[u8] = b"test secret";
    const NOW: u64 = 1_800_000_000;

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.append(*k, HeaderValue::from_str(v).unwrap());
        }
        h
    }

    #[test]
    fn only_page_loads_get_the_notice() {
        let page = headers(&[("sec-fetch-dest", "document"), ("accept", "text/html")]);
        assert!(is_page_visit(&page, false));
        let frame = headers(&[("sec-fetch-dest", "iframe")]);
        assert!(is_page_visit(&frame, false));
        let script = headers(&[("sec-fetch-dest", "script"), ("accept", "*/*")]);
        assert!(!is_page_visit(&script, false));
        let fetch = headers(&[("sec-fetch-mode", "cors"), ("sec-fetch-dest", "empty")]);
        assert!(!is_page_visit(&fetch, false));
        let curl = headers(&[("accept", "*/*")]);
        assert!(!is_page_visit(&curl, false));
        let old_browser = headers(&[("accept", "text/html,application/xhtml+xml")]);
        assert!(is_page_visit(&old_browser, false));
        assert!(!is_page_visit(&page, true));
    }

    #[test]
    fn a_form_posted_from_another_site_gets_the_notice() {
        let posted = headers(&[
            ("sec-fetch-mode", "navigate"),
            ("sec-fetch-dest", "document"),
            ("sec-fetch-site", "cross-site"),
        ]);
        assert!(is_page_visit(&posted, false));
    }

    #[test]
    fn a_signed_cookie_lets_the_same_share_through() {
        let cookie = format!(
            "a=1; whk-seen={}; b=2",
            kind_value(KEY, "seen", "calm-otter", NOW)
        );
        let h = headers(&[("cookie", &cookie)]);
        assert!(has_seen(&h, top(&h), KEY, "calm-otter", false, NOW));
        assert!(
            !has_seen(&h, top(&h), KEY, "other-name", false, NOW),
            "bound to the share"
        );
        assert!(!has_seen(
            &h,
            top(&h),
            b"another key",
            "calm-otter",
            false,
            NOW
        ));
        assert!(
            !has_seen(&h, top(&h), KEY, "calm-otter", true, NOW),
            "the HTTPS name differs"
        );
        assert!(
            !has_seen(
                &h,
                top(&h),
                KEY,
                "calm-otter",
                false,
                NOW + SEEN_SECONDS + 1
            ),
            "lapses"
        );
    }

    #[test]
    fn the_second_cookie_counts_only_for_top_level_page_loads() {
        let [lax, nav] = seen_cookies(KEY, "calm-otter", true, NOW);
        assert!(lax.ends_with("; HttpOnly; SameSite=Lax; Secure"), "{lax}");
        assert!(nav.starts_with("__Host-whk-seen-nav="));
        assert!(nav.ends_with("; HttpOnly; SameSite=None; Secure"), "{nav}");
        let nav = nav.split(';').next().unwrap().to_string();
        let load = |dest: &'static str| {
            headers(&[
                ("cookie", &nav),
                ("sec-fetch-mode", "navigate"),
                ("sec-fetch-dest", dest),
            ])
        };
        let (document, iframe) = (load("document"), load("iframe"));
        assert!(has_seen(
            &document,
            top(&document),
            KEY,
            "calm-otter",
            true,
            NOW
        ));
        assert!(!has_seen(
            &iframe,
            top(&iframe),
            KEY,
            "calm-otter",
            true,
            NOW
        ));
        assert!(!has_seen(
            &headers(&[("cookie", &nav)]),
            top(&headers(&[("cookie", &nav)])),
            KEY,
            "calm-otter",
            true,
            NOW
        ));
        let swapped = nav.replace("__Host-whk-seen-nav=", "__Host-whk-seen=");
        let swapped = headers(&[
            ("cookie", &swapped),
            ("sec-fetch-mode", "navigate"),
            ("sec-fetch-dest", "document"),
        ]);
        assert!(
            !has_seen(&swapped, top(&swapped), KEY, "calm-otter", true, NOW),
            "kept apart"
        );
        let [_, plain] = seen_cookies(KEY, "calm-otter", false, NOW);
        assert!(plain.ends_with("; HttpOnly; SameSite=Lax"), "{plain}");
    }

    #[test]
    fn a_forged_cookie_does_not() {
        for forged in ["1", "9999999999.00", "9999999999.zz", "", "."] {
            let h = headers(&[("cookie", &format!("whk-seen={forged}"))]);
            assert!(
                !has_seen(&h, top(&h), KEY, "calm-otter", false, NOW),
                "{forged}"
            );
        }
    }

    #[test]
    fn our_cookies_never_reach_the_laptop() {
        let mut h = headers(&[
            ("cookie", "a=1; __Host-whk-seen=x; b=2"),
            ("cookie", "whk-seen=y"),
        ]);
        strip_request_cookies(&mut h);
        assert_eq!(h.get_all(header::COOKIE).iter().count(), 1);
        assert_eq!(h.get(header::COOKIE).unwrap(), "a=1; b=2");

        let mut only = headers(&[("cookie", "whk-seen=y")]);
        strip_request_cookies(&mut only);
        assert!(only.get(header::COOKIE).is_none());

        let mut untouched = headers(&[("cookie", "a=1;b=2")]);
        strip_request_cookies(&mut untouched);
        assert_eq!(untouched.get(header::COOKIE).unwrap(), "a=1;b=2");

        let mut bare = headers(&[("cookie", "flag; whk-seen=y; a=1")]);
        strip_request_cookies(&mut bare);
        assert_eq!(
            bare.get(header::COOKIE).unwrap(),
            "flag; a=1",
            "keeps a value without ="
        );
    }

    #[test]
    fn the_laptop_cannot_set_our_cookies() {
        let mut h = headers(&[
            ("set-cookie", "session=abc; Path=/"),
            ("set-cookie", "__Host-whk-seen=forged; Path=/; Secure"),
            ("set-cookie", "whk-seen=forged"),
        ]);
        strip_response_cookies(&mut h, "calm-otter.sharehooks.cc");
        let left: Vec<_> = h.get_all(header::SET_COOKIE).iter().collect();
        assert_eq!(left, vec!["session=abc; Path=/"]);
    }

    #[test]
    fn a_preview_cannot_set_cookies_for_other_previews() {
        let mut h = headers(&[
            ("set-cookie", "a=1; Domain=sharehooks.cc; Path=/"),
            ("set-cookie", "b=2; Path=/; domain=.SHAREHOOKS.CC"),
            ("set-cookie", "c=3; Domain=calm-otter.sharehooks.cc"),
            (
                "set-cookie",
                "d=4; Domain=.calm-otter.sharehooks.cc; Secure",
            ),
            ("set-cookie", "e=5; Path=/"),
        ]);
        strip_response_cookies(&mut h, "calm-otter.sharehooks.cc");
        let left: Vec<_> = h.get_all(header::SET_COOKIE).iter().collect();
        assert_eq!(
            left,
            vec![
                "c=3; Domain=calm-otter.sharehooks.cc",
                "d=4; Domain=.calm-otter.sharehooks.cc; Secure",
                "e=5; Path=/"
            ]
        );
    }

    #[test]
    fn continue_only_from_the_notice_page() {
        let origin = "https://calm-otter.sharehooks.cc";
        assert!(from_notice_page(
            &headers(&[("origin", origin), ("sec-fetch-site", "same-origin")]),
            origin
        ));
        assert!(from_notice_page(&headers(&[("origin", origin)]), origin));
        assert!(!from_notice_page(
            &headers(&[("origin", "https://evil.example")]),
            origin
        ));
        assert!(!from_notice_page(
            &headers(&[("origin", "https://other.sharehooks.cc")]),
            origin
        ));
        assert!(!from_notice_page(
            &headers(&[("origin", origin), ("sec-fetch-site", "cross-site")]),
            origin
        ));
        assert!(!from_notice_page(&headers(&[]), origin));
        assert!(
            !from_notice_page(
                &headers(&[("origin", origin), ("sec-fetch-mode", "cors")]),
                origin
            ),
            "a script's fetch is not the button"
        );
        assert!(from_notice_page(
            &headers(&[("origin", origin), ("sec-fetch-mode", "navigate")]),
            origin
        ));
    }

    #[test]
    fn continue_stays_on_this_host() {
        assert_eq!(safe_path("/pricing?plan=pro"), "/pricing?plan=pro");
        for bad in [
            "https://evil.example",
            "//evil.example",
            "/\\evil.example",
            "",
            "x",
        ] {
            assert_eq!(safe_path(bad), "/", "{bad}");
        }
        assert_eq!(form_target(b"to=%2Fdocs%3Fa%3D1"), "/docs?a=1");
        assert_eq!(form_target(b"to=https%3A%2F%2Fevil.example"), "/");
        assert_eq!(form_target(b""), "/");
    }

    #[test]
    fn the_password_cookie_is_kept_from_the_laptop_too() {
        let mut h = headers(&[(
            "cookie",
            "a=1; __Host-whk-pass=x; whk-pass=y; __Host-whk-pass-nav=z; whk-pass-nav=w",
        )]);
        strip_request_cookies(&mut h);
        assert_eq!(h.get(header::COOKIE).unwrap(), "a=1");
        let mut set = headers(&[
            ("set-cookie", "__Host-whk-pass=forged; Path=/; Secure"),
            ("set-cookie", "__Host-whk-pass-nav=forged; Path=/; Secure"),
            ("set-cookie", "app=1"),
        ]);
        strip_response_cookies(&mut set, "a.sharehooks.cc");
        assert_eq!(set.get_all(header::SET_COOKIE).iter().count(), 1);
    }

    #[test]
    fn our_cookies_go_even_from_a_field_that_is_not_ascii() {
        for name in OUR_COOKIES {
            let mut h = HeaderMap::new();
            h.append(
                header::COOKIE,
                HeaderValue::from_bytes(format!("a=\u{e9}; {name}=x; b=2").as_bytes()).unwrap(),
            );
            strip_request_cookies(&mut h);
            assert_eq!(
                h.get(header::COOKIE).unwrap().as_bytes(),
                "a=\u{e9}; b=2".as_bytes(),
                "{name}"
            );
            let mut set = HeaderMap::new();
            set.append(
                header::SET_COOKIE,
                HeaderValue::from_str(&format!("{name}=forged; Path=/")).unwrap(),
            );
            strip_response_cookies(&mut set, "a.sharehooks.cc");
            assert!(set.get(header::SET_COOKIE).is_none(), "{name}");
        }
    }

    #[test]
    fn our_cookie_counts_beside_one_that_is_not_ascii() {
        let [lax, _] = seen_cookies(KEY, "calm-otter", false, NOW);
        let pair = lax.split(';').next().unwrap();
        let mut h = HeaderMap::new();
        h.append(
            header::COOKIE,
            HeaderValue::from_bytes(format!("a=\u{e9}; {pair}").as_bytes()).unwrap(),
        );
        assert!(has_seen(&h, false, KEY, "calm-otter", false, NOW));
    }

    #[test]
    fn a_page_load_is_one_get_or_post_with_one_of_each_header() {
        let load = |extra: &[(&'static str, &'static str)]| {
            let mut h = HeaderMap::new();
            h.append("sec-fetch-mode", HeaderValue::from_static("navigate"));
            h.append("sec-fetch-dest", HeaderValue::from_static("document"));
            for (k, v) in extra {
                h.append(*k, HeaderValue::from_static(v));
            }
            h
        };
        assert!(top_level_page_load(&load(&[]), &Method::GET, false));
        assert!(top_level_page_load(&load(&[]), &Method::POST, false));
        for method in [Method::HEAD, Method::OPTIONS, Method::DELETE, Method::PUT] {
            assert!(!top_level_page_load(&load(&[]), &method, false), "{method}");
        }
        assert!(
            !top_level_page_load(&load(&[]), &Method::GET, true),
            "an upgrade"
        );
        assert!(!top_level_page_load(
            &load(&[("sec-fetch-dest", "iframe")]),
            &Method::POST,
            false
        ));
        assert!(!top_level_page_load(
            &load(&[("sec-fetch-mode", "navigate")]),
            &Method::POST,
            false
        ));
        let mut odd = HeaderMap::new();
        odd.append("sec-fetch-mode", HeaderValue::from_static("Navigate"));
        odd.append("sec-fetch-dest", HeaderValue::from_static("document"));
        assert!(
            !top_level_page_load(&odd, &Method::POST, false),
            "as browsers send it"
        );
    }

    #[test]
    fn a_cookie_that_cannot_be_read_is_dropped() {
        let mut headers = HeaderMap::new();
        headers.append(
            header::SET_COOKIE,
            HeaderValue::from_bytes(b"a=\xff; Domain=sharehooks.cc").unwrap(),
        );
        headers.append(header::SET_COOKIE, HeaderValue::from_static("b=1; Path=/"));
        strip_response_cookies(&mut headers, "calm-otter.sharehooks.cc");
        let left: Vec<_> = headers.get_all(header::SET_COOKIE).iter().collect();
        assert_eq!(left, [HeaderValue::from_static("b=1; Path=/")]);
    }
}
