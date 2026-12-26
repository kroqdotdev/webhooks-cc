//! Percent-encoding for path segments and query values.

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, PercentEncode, utf8_percent_encode};

/// RFC 3986's unreserved characters stay as they are; everything else,
/// non-ASCII included, becomes `%XX` in uppercase hex. A space is `%20`,
/// never `+`.
const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// What the segments of a URL's path hold as they are (RFC 3986's pchar),
/// the set forwarding keeps too (`encodePath` in the web app's relay.ts).
const PATH: &AsciiSet = &COMPONENT
    .remove(b'!')
    .remove(b'$')
    .remove(b'&')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')')
    .remove(b'*')
    .remove(b'+')
    .remove(b',')
    .remove(b';')
    .remove(b'=')
    .remove(b':')
    .remove(b'@');

/// A captured path, which is stored decoded, encoded for a URL. "." and ".."
/// segments are dropped: the sender chose the path, and they would lead out
/// of the address it is added to.
pub fn encode_path(path: &str) -> String {
    path.split('/')
        .filter(|segment| !matches!(*segment, "." | ".."))
        .map(|segment| utf8_percent_encode(segment, PATH).to_string())
        .collect::<Vec<_>>()
        .join("/")
}

/// One path segment or query value, encoded for a URL.
pub fn encode(input: &str) -> PercentEncode<'_> {
    utf8_percent_encode(input, COMPONENT)
}

/// `?a=b&c=d`, or nothing without parameters. The values are encoded already.
pub fn query_suffix(params: &[String]) -> String {
    if params.is_empty() {
        String::new()
    } else {
        format!("?{}", params.join("&"))
    }
}

#[cfg(test)]
mod tests {
    use super::encode;

    #[test]
    fn keeps_unreserved_and_escapes_the_rest() {
        assert_eq!(encode("\u{e6}\u{20ac}").to_string(), "%C3%A6%E2%82%AC");
        assert_eq!(encode("").to_string(), "");
    }

    #[test]
    fn escapes_every_other_ascii_byte() {
        for byte in 0u8..128 {
            let ch = byte as char;
            let kept = ch.is_ascii_alphanumeric() || "-._~".contains(ch);
            let encoded = encode(&ch.to_string()).to_string();
            if kept {
                assert_eq!(encoded, ch.to_string());
            } else {
                assert_eq!(encoded, format!("%{byte:02X}"));
            }
        }
    }
}
