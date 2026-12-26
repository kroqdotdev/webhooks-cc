//! What the edge adds to the HTML pages it passes on: one script tag, for
//! the report button (badge.js), right after `<head>`. The page is streamed
//! through; only its start is held until the tag is placed. A page without
//! a `<head>` in its first [`SEARCH_LIMIT`] bytes (HTML lets a page leave it
//! out) gets the tag before its first element instead, after any doctype
//! and comments, where a browser puts it in the head it makes up: every
//! page gets the button. Except XHTML (`application/xhtml+xml`), which a
//! browser parses as XML: a second root element would break the page, so
//! one without `<head>` goes on untouched.
//!
//! The same pass keeps a copy of the page's start, up to [`SCAN_LIMIT`],
//! and looks for what phishing pages have: a password or card field on a
//! page whose title names a bank or a big brand. A page built in the
//! browser has no such field in what is sent, so badge.js looks again once
//! the page has run and, when it finds such a field, sends the page's title
//! and the fields to [`FLAG_PATH`]; the edge compares the title with the
//! words, which never leave it. Either only flags the share for staff to
//! look at (the ops center's reports); it blocks nothing. The words come
//! from a private file (words.rs).

use std::pin::Pin;
use std::task::{Context, Poll, ready};

use bytes::{Bytes, BytesMut};
use hyper::body::{Body as HttpBody, Frame};
use tokio::sync::oneshot;

pub const BADGE_PATH: &str = "/__whk/badge.js";
pub const FLAG_PATH: &str = "/__whk/flag";
const TAG: &[u8] = b"<script src=\"/__whk/badge.js\" async></script>";
/// The same for XHTML, where an attribute needs a value to be well-formed.
const XHTML_TAG: &[u8] = b"<script src=\"/__whk/badge.js\" async=\"async\"></script>";

const SEARCH_LIMIT: usize = 64 * 1024;
/// Frames looked at for `<head` before giving up: a page whose start comes
/// in tiny pieces gets the tag as a page without `<head>` does
/// ([`fallback_at`]) rather than costing a poll per byte.
const SEARCH_FRAMES: usize = 4096;
const SCAN_LIMIT: usize = 256 * 1024;

pub type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// The badge script, with the address reports go to. It carries none of
/// the words: anyone can read it on any preview.
pub fn badge_script(app_url: &str) -> String {
    include_str!("badge.js").replace("__REPORT_URL__", &format!("{app_url}/report"))
}

/// Where the tag goes: just after the `<head ...>` opening tag.
#[cfg(test)]
fn insert_at(html: &[u8]) -> Option<usize> {
    HeadFinder::default().advance(html)
}

/// Finds the end of the `<head ...>` opening tag in a buffer that only
/// grows, looking at each byte once: [`HeadFinder::advance`] takes the
/// whole buffer every time and goes on where the last call stopped, so a
/// page sent one byte at a time costs no more than one sent at once. A
/// `<head>` inside a comment is passed over: a script there would not run.
#[derive(Default)]
struct HeadFinder {
    /// Where to look for the next `<head`; everything before it is settled.
    from: usize,
    /// Where the comment starts that `from` is in: only its end is looked for.
    comment: Option<usize>,
    /// Where `<head` starts, once the byte after it showed it is the tag
    /// (not `<header>`); then only its closing `>` is looked for.
    head: Option<usize>,
}

impl HeadFinder {
    /// The index just after the tag's `>`, once the buffer holds it.
    fn advance(&mut self, buf: &[u8]) -> Option<usize> {
        if self.head.is_none() {
            loop {
                if let Some(start) = self.comment {
                    let Some(end) = comment_end(buf, start, self.from) else {
                        // Its last three bytes may be the start of the end.
                        self.from = buf.len() - 3;
                        return None;
                    };
                    self.from = end;
                    self.comment = None;
                }
                let Some(rel) = buf
                    .get(self.from..)
                    .and_then(|b| b.iter().position(|&c| c == b'<'))
                else {
                    self.from = buf.len();
                    return None;
                };
                let start = self.from + rel;
                if buf[start..].starts_with(b"<!--") {
                    self.comment = Some(start);
                    self.from = start;
                    continue;
                }
                // `<head` and the byte after it decide; wait for them.
                let Some(next) = buf.get(start + 5) else {
                    let seen = &buf[start + 1..];
                    if b"head"[..seen.len()].eq_ignore_ascii_case(seen) || b"!--".starts_with(seen)
                    {
                        self.from = start;
                        return None;
                    }
                    self.from = start + 1;
                    continue;
                };
                if !buf[start + 1..start + 5].eq_ignore_ascii_case(b"head") {
                    self.from = start + 1;
                    continue;
                }
                // `<header>` is not `<head>`.
                if matches!(next, b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/') {
                    self.head = Some(start);
                    self.from = start + 5;
                    break;
                }
                self.from = start + 5;
            }
        }
        match buf[self.from..].iter().position(|&c| c == b'>') {
            Some(i) => Some(self.from + i + 1),
            None => {
                self.from = buf.len();
                None
            }
        }
    }
}

/// Where the tag goes in a page with no `<head>`: after the doctype, or
/// before the first element when there is none, past leading whitespace,
/// comments and processing instructions. A script before the doctype would
/// put the page in quirks mode; one inside a comment would not run. A
/// start that does not end within `html` (a comment longer than the
/// search) takes the tag at its very beginning.
fn fallback_at(html: &[u8]) -> usize {
    let mut at = 0;
    if html.starts_with(b"\xEF\xBB\xBF") {
        at = 3;
    }
    loop {
        while html.get(at).is_some_and(u8::is_ascii_whitespace) {
            at += 1;
        }
        let rest = &html[at..];
        let end = if rest.starts_with(b"<!--") {
            comment_end(html, at, at)
        } else if rest.starts_with(b"<?") {
            find(rest, b">").map(|end| at + end + 1)
        } else if rest.len() >= 9 && rest[..9].eq_ignore_ascii_case(b"<!doctype") {
            return match find(rest, b">") {
                Some(end) => at + end + 1,
                None => 0,
            };
        } else {
            return at;
        };
        match end {
            Some(end) => at = end,
            None => return 0,
        }
    }
}

/// The index just after the comment that starts at `start`, looking from
/// `from`. HTML ends one at `-->` or `--!>`, and `<!-->` is a whole one.
fn comment_end(html: &[u8], start: usize, from: usize) -> Option<usize> {
    (from.max(start + 2)..html.len()).find_map(|i| {
        let rest = &html[i..];
        if rest.starts_with(b"-->") {
            Some(i + 3)
        } else {
            (i >= start + 4 && rest.starts_with(b"--!>")).then_some(i + 4)
        }
    })
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Brand and lure words a phishing page puts in its title (words.rs).
fn brands() -> &'static [String] {
    crate::words::all()
}

/// Why a page looks like phishing, in words, or nothing.
pub fn phishing_signals(html: &[u8]) -> Vec<String> {
    let lower = String::from_utf8_lossy(html).to_ascii_lowercase();
    let squeezed: String = lower.chars().filter(|c| !c.is_whitespace()).collect();
    let password = ["type=\"password\"", "type='password'", "type=password"]
        .iter()
        .any(|p| squeezed.contains(p));
    let card = squeezed.contains("cc-number") || squeezed.contains("name=\"cardnumber\"");
    if !password && !card {
        return Vec::new();
    }
    let title = lower
        .find("<title")
        .and_then(|i| lower[i..].find('>').map(|j| i + j + 1))
        .and_then(|start| {
            lower[start..]
                .find("</title")
                .map(|end| &lower[start..start + end])
        })
        .unwrap_or("");
    let brands: Vec<&str> = brands()
        .iter()
        .map(String::as_str)
        .filter(|b| title.contains(b))
        .collect();
    describe(password, card, &brands)
}

/// "a password field", "\"paypal\" in the title"; nothing unless a field
/// and a brand are both there.
fn describe(password: bool, card: bool, brands: &[&str]) -> Vec<String> {
    if !(password || card) || brands.is_empty() {
        return Vec::new();
    }
    let mut why = Vec::new();
    if password {
        why.push("a password field".to_string());
    }
    if card {
        why.push("a card number field".to_string());
    }
    why.push(format!("\"{}\" in the title", brands.join("\", \"")));
    why
}

/// The longest title taken from a browser's report.
const TITLE_MAX: usize = 300;

/// What badge.js saw in a page after it ran: which fields, the page's
/// title, and its address.
#[derive(serde::Deserialize)]
struct Seen {
    #[serde(default)]
    password: bool,
    #[serde(default)]
    card: bool,
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: Option<String>,
}

/// A browser's report, as the same words [`phishing_signals`] uses, and the
/// page it came from, or nothing. Anyone can send one, so the edge does the
/// judging: it compares the title with its own words, and the words in the
/// result are its own, never the sender's.
pub fn browser_signals(body: &[u8]) -> Option<(Vec<String>, Option<String>)> {
    let seen: Seen = serde_json::from_slice(body).ok()?;
    let title: String = seen
        .title
        .chars()
        .take(TITLE_MAX)
        .collect::<String>()
        .to_lowercase();
    let brands: Vec<&str> = brands()
        .iter()
        .map(String::as_str)
        .filter(|b| title.contains(b))
        .collect();
    let why = describe(seen.password, seen.card, &brands);
    (!why.is_empty()).then_some((why, seen.url))
}

/// An HTML body with the tag added, and a copy of its start sent to `scan`
/// when it is complete (or the page ends sooner).
pub struct Inject<B> {
    inner: B,
    /// The inner body has ended: it is not asked again, since some bodies
    /// (a stream) must not be.
    ended: bool,
    searching: bool,
    held: BytesMut,
    finder: HeadFinder,
    frames: usize,
    ready: Option<Bytes>,
    copy: BytesMut,
    scan: Option<oneshot::Sender<Bytes>>,
    tag: Vec<u8>,
    /// Whether a page without `<head>` gets the tag before its first
    /// element (not for XHTML).
    fallback: bool,
}

impl<B> Inject<B> {
    pub fn new(inner: B, scan: oneshot::Sender<Bytes>) -> Self {
        Self {
            inner,
            ended: false,
            searching: true,
            held: BytesMut::new(),
            finder: HeadFinder::default(),
            frames: 0,
            ready: None,
            copy: BytesMut::new(),
            scan: Some(scan),
            tag: TAG.to_vec(),
            fallback: true,
        }
    }

    /// The tag only after a `<head>`, and well-formed: for XHTML, where
    /// anything before the root element, or an attribute with no value,
    /// makes the page unreadable.
    pub fn head_only(mut self) -> Self {
        self.fallback = false;
        self.tag = XHTML_TAG.to_vec();
        self
    }

    /// The look for phishing alone: the body passes as it is, and only its
    /// start is copied.
    pub fn scan_only(inner: B, scan: oneshot::Sender<Bytes>) -> Self {
        let mut body = Self::new(inner, scan);
        body.searching = false;
        body
    }

    fn keep(&mut self, data: &[u8]) {
        if self.scan.is_none() {
            return;
        }
        let room = SCAN_LIMIT - self.copy.len();
        self.copy.extend_from_slice(&data[..data.len().min(room)]);
        if self.copy.len() >= SCAN_LIMIT {
            self.send_scan();
        }
    }

    fn send_scan(&mut self) {
        if let Some(scan) = self.scan.take() {
            let _ = scan.send(std::mem::take(&mut self.copy).freeze());
        }
    }

    /// Takes in a chunk while the tag is not placed yet.
    fn search(&mut self, data: Bytes) {
        self.held.extend_from_slice(&data);
        self.frames += 1;
        if let Some(at) = self.finder.advance(&self.held) {
            self.place(at);
        } else if self.held.len() > SEARCH_LIMIT || self.frames >= SEARCH_FRAMES {
            self.place_without_head();
        }
    }

    /// Lets out what is held with the tag at `at`.
    fn place(&mut self, at: usize) {
        let mut out = BytesMut::with_capacity(self.held.len() + self.tag.len());
        out.extend_from_slice(&self.held[..at]);
        out.extend_from_slice(&self.tag);
        out.extend_from_slice(&self.held[at..]);
        self.held.clear();
        self.ready = Some(out.freeze());
        self.searching = false;
    }

    /// No `<head>` to put the tag after: it goes before the first element,
    /// or for XHTML nowhere.
    fn place_without_head(&mut self) {
        if !self.fallback {
            self.ready = Some(self.held.split().freeze());
            self.searching = false;
            return;
        }
        let at = fallback_at(&self.held);
        self.place(at);
    }
}

impl<B> HttpBody for Inject<B>
where
    B: HttpBody<Data = Bytes> + Unpin,
    B::Error: Into<BoxError>,
{
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, BoxError>>> {
        loop {
            if let Some(out) = self.ready.take() {
                return Poll::Ready(Some(Ok(Frame::data(out))));
            }
            if self.ended {
                return Poll::Ready(None);
            }
            match ready!(Pin::new(&mut self.inner).poll_frame(cx)) {
                Some(Ok(frame)) => match frame.into_data() {
                    Ok(data) => {
                        self.keep(&data);
                        if self.searching {
                            self.search(data);
                            continue;
                        }
                        return Poll::Ready(Some(Ok(Frame::data(data))));
                    }
                    Err(other) => return Poll::Ready(Some(Ok(other))),
                },
                Some(Err(e)) => return Poll::Ready(Some(Err(e.into()))),
                None => {
                    self.ended = true;
                    self.send_scan();
                    if self.searching {
                        self.searching = false;
                        if !self.held.is_empty() {
                            self.place_without_head();
                            continue;
                        }
                    }
                    return Poll::Ready(None);
                }
            }
        }
    }

    fn is_end_stream(&self) -> bool {
        !self.searching && self.ready.is_none() && (self.ended || self.inner.is_end_stream())
    }
}

// hyper stops reading once a body says it has ended, without asking for
// the end itself, so the copy goes out when the body is let go.
impl<B> Drop for Inject<B> {
    fn drop(&mut self) {
        self.send_scan();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::{BodyExt, Full, StreamBody};

    #[test]
    fn the_tag_goes_after_head() {
        assert_eq!(insert_at(b"<!doctype html><html><head><title>x"), Some(27));
        assert_eq!(insert_at(b"<html><HEAD lang=en><meta>"), Some(20));
        assert_eq!(insert_at(b"<html><header>nav</header><head>"), Some(32));
        assert_eq!(insert_at(b"<p>no head at all</p>"), None);
        assert_eq!(insert_at(b"<!-- <head> --><html><head>"), Some(27));
        assert_eq!(insert_at(b"<!--><head><!-- -->"), Some(11));
        assert_eq!(insert_at(b"<!--!><head>--><head>"), Some(21));
        assert_eq!(
            insert_at(b"<!--a--!><html><head></head><body><!--b--><textarea><head></textarea>"),
            Some(21)
        );
    }

    async fn run(chunks: Vec<&'static str>) -> (String, Bytes) {
        let stream = futures::stream::iter(
            chunks
                .into_iter()
                .map(|c| Ok::<_, std::convert::Infallible>(Frame::data(Bytes::from(c)))),
        );
        let (tx, rx) = oneshot::channel();
        let body = Inject::new(StreamBody::new(stream), tx);
        let out = body.collect().await.unwrap().to_bytes();
        (String::from_utf8(out.to_vec()).unwrap(), rx.await.unwrap())
    }

    #[tokio::test]
    async fn pages_get_the_tag_once_even_when_head_is_split() {
        let (out, copy) = run(vec![
            "<!doctype html><html><he",
            "ad><title>Hi</title></head>",
            "<body>x</body>",
        ])
        .await;
        assert_eq!(
            out,
            "<!doctype html><html><head><script src=\"/__whk/badge.js\" async></script><title>Hi</title></head><body>x</body>"
        );
        assert!(copy.starts_with(b"<!doctype html>"));
    }

    #[tokio::test]
    async fn a_body_that_ended_is_not_asked_again() {
        // A stream panics when polled after its end; a page without <head>
        // is held to its end and then let out, with the tag.
        let stream = futures::stream::unfold(Some("<p>plain</p>"), |left| async move {
            left.map(|text| {
                (
                    Ok::<_, std::convert::Infallible>(Frame::data(Bytes::from(text))),
                    None,
                )
            })
        });
        let (tx, _rx) = oneshot::channel();
        let out = Inject::new(StreamBody::new(Box::pin(stream)), tx)
            .collect()
            .await
            .unwrap()
            .to_bytes();
        assert_eq!(
            &out[..],
            b"<script src=\"/__whk/badge.js\" async></script><p>plain</p>"
        );
    }

    #[test]
    fn the_finder_takes_a_page_in_any_pieces() {
        let page =
            b"<!doctype html><!-- <head> - --><!-- <head> --!><HeAder>x</header><head lang=en><title>t</title>";
        let whole = insert_at(page).unwrap();
        for step in 1..8 {
            let mut finder = HeadFinder::default();
            let mut found = None;
            let mut end = 0;
            while found.is_none() && end < page.len() {
                end = (end + step).min(page.len());
                found = finder.advance(&page[..end]);
            }
            assert_eq!(found, Some(whole), "step {step}");
        }
        // A `<hea` at the very end waits; `<heap` does not match.
        let mut finder = HeadFinder::default();
        assert_eq!(finder.advance(b"<p><hea"), None);
        assert_eq!(finder.advance(b"<p><head>"), Some(9));
        assert_eq!(insert_at(b"<heap><head>"), Some(12));
    }

    #[tokio::test]
    async fn a_page_sent_a_byte_at_a_time_is_cheap() {
        // 64 KiB with no <head>, one byte per frame: the search gives up
        // after SEARCH_FRAMES frames and lets the page through with the tag
        // at its start, looking at each byte once on the way.
        let page = vec![b'a'; SEARCH_LIMIT];
        let stream = futures::stream::iter(
            page.clone()
                .into_iter()
                .map(|c| Ok::<_, std::convert::Infallible>(Frame::data(Bytes::from(vec![c])))),
        );
        let (tx, _rx) = oneshot::channel();
        let started = std::time::Instant::now();
        let out = Inject::new(StreamBody::new(stream), tx)
            .collect()
            .await
            .unwrap()
            .to_bytes();
        assert_eq!(&out[..TAG.len()], TAG);
        assert_eq!(&out[TAG.len()..], &page[..]);
        // Far above what it takes, so a busy machine does not fail this.
        assert!(started.elapsed() < std::time::Duration::from_secs(20));
    }

    #[tokio::test]
    async fn pages_without_head_get_the_tag_before_their_first_element() {
        let (out, _) = run(vec!["<p>plain</p>"]).await;
        assert_eq!(
            out,
            "<script src=\"/__whk/badge.js\" async></script><p>plain</p>"
        );
        let (out, _) = run(vec!["<!DOCTYPE html>\n<title>t</title><p>x"]).await;
        assert_eq!(
            out,
            "<!DOCTYPE html><script src=\"/__whk/badge.js\" async></script>\n<title>t</title><p>x"
        );
        // A page past the search with no <head> gets it too.
        let long: &'static str = Box::leak(format!("<body>{}", "a".repeat(SEARCH_LIMIT)).into());
        let (out, _) = run(vec![long]).await;
        assert!(out.starts_with("<script src=\"/__whk/badge.js\" async></script><body>"));
    }

    #[tokio::test]
    async fn xhtml_without_head_is_left_alone_and_with_one_gets_the_tag() {
        let xhtml = |page: &'static str| async move {
            let (tx, _rx) = oneshot::channel();
            Inject::new(Full::new(Bytes::from(page)), tx)
                .head_only()
                .collect()
                .await
                .unwrap()
                .to_bytes()
        };
        let bare =
            "<?xml version=\"1.0\"?><html xmlns=\"http://www.w3.org/1999/xhtml\"><body/></html>";
        assert_eq!(&xhtml(bare).await[..], bare.as_bytes());
        let headed = "<html xmlns=\"http://www.w3.org/1999/xhtml\"><head></head></html>";
        assert!(
            String::from_utf8(xhtml(headed).await.to_vec())
                .unwrap()
                .contains("<head><script src=\"/__whk/badge.js\" async=\"async\"></script>")
        );
    }

    #[test]
    fn without_head_the_tag_goes_after_the_doctype_and_comments() {
        assert_eq!(fallback_at(b"<p>x"), 0);
        assert_eq!(fallback_at(b"  \n<body>"), 3);
        assert_eq!(fallback_at(b"<!doctype html><body>"), 15);
        assert_eq!(fallback_at(b"\xEF\xBB\xBF<!DOCTYPE html>x"), 18);
        assert_eq!(fallback_at(b"<!-- a > b --><!doctype html><p>"), 29);
        assert_eq!(fallback_at(b"<!--a--!><!doctype html><p>"), 24);
        assert_eq!(fallback_at(b"<?xml version=\"1.0\"?>\n<!DOCTYPE html>"), 37);
        assert_eq!(fallback_at(b"<!-- a comment <!doctype html> --><p>"), 34);
        // A start that does not end in what was held: the very beginning.
        assert_eq!(fallback_at(b"<!-- never closed"), 0);
        assert_eq!(fallback_at(b"<!doctype html"), 0);
    }

    #[tokio::test]
    async fn the_copy_arrives_when_reading_stops_at_the_stated_end() {
        // As hyper does: read until the body says it is done, then drop it.
        let (tx, rx) = oneshot::channel();
        let mut body = Inject::new(Full::new(Bytes::from("<html><head></head></html>")), tx);
        while !body.is_end_stream() {
            body.frame().await.unwrap().unwrap();
        }
        drop(body);
        assert_eq!(&rx.await.unwrap()[..], b"<html><head></head></html>");
    }

    #[test]
    fn browser_reports_are_judged_on_the_edge() {
        let (why, url) = browser_signals(
            br#"{"password":true,"title":"PayPal - Log in","url":"https://a.sharehooks.cc/x"}"#,
        )
        .unwrap();
        assert_eq!(why, vec!["a password field", "\"paypal\" in the title"]);
        assert_eq!(url.as_deref(), Some("https://a.sharehooks.cc/x"));
        // A field but no known word, a word but no field, and junk.
        assert!(browser_signals(br#"{"password":true,"title":"Acme dashboard"}"#).is_none());
        assert!(browser_signals(br#"{"title":"PayPal"}"#).is_none());
        assert!(browser_signals(b"not json").is_none());
        // Words the sender names are not taken: only the title counts.
        assert!(browser_signals(br#"{"password":true,"brands":["paypal"],"title":"x"}"#).is_none());
        // A word past the title's cap is not looked at.
        let long = format!(
            r#"{{"password":true,"title":"{}paypal"}}"#,
            "a".repeat(TITLE_MAX)
        );
        assert!(browser_signals(long.as_bytes()).is_none());
    }

    #[test]
    fn the_script_carries_none_of_the_words() {
        let script = badge_script("https://webhooks.cc");
        assert!(script.contains("\"https://webhooks.cc/report\""));
        // Only the report address is filled in: nothing from the list.
        assert_eq!(
            script,
            include_str!("badge.js").replace("__REPORT_URL__", "https://webhooks.cc/report")
        );
        for word in ["paypal", "seed phrase", "metamask", "recovery phrase"] {
            assert!(!script.to_lowercase().contains(word), "{word}");
        }
    }

    #[test]
    fn phishing_pages_are_spotted_and_ordinary_logins_are_not() {
        let phish = b"<html><head><title>PayPal - Log in</title></head><body><form><input type=\"password\"></form>";
        assert_eq!(
            phishing_signals(phish),
            vec!["a password field", "\"paypal\" in the title"]
        );
        let login = b"<title>Acme dashboard</title><input type=\"password\">";
        assert!(phishing_signals(login).is_empty());
        let shop = b"<title>Mastercard offers</title><p>no fields</p>";
        assert!(phishing_signals(shop).is_empty());
        let card = b"<title>Bank verification</title><input autocomplete=\"cc-number\">";
        assert_eq!(
            phishing_signals(card),
            vec!["a card number field", "\"bank\" in the title"]
        );
        let lure = b"<title>Restore wallet: enter your seed phrase</title><input type=password>";
        assert_eq!(
            phishing_signals(lure),
            vec![
                "a password field",
                "\"wallet\", \"seed phrase\" in the title"
            ]
        );
    }
}
