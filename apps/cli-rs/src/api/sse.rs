//! Server-sent events from the bytes of the request stream.
//!
//! The decoder works on bytes and turns only whole lines into text, so a
//! character the network cut in two arrives whole, and it never looks at a
//! byte twice, so a large event costs no more per byte than a small one.

/// The largest event the decoder keeps. A request event carries the capture
/// as JSON: a body of up to 1 MiB, whose control characters take six bytes
/// each (`\u0001`), its base64 copy when it is not plain text (1.4 MB) and,
/// for an email, up to 512 KiB of headers, which JSON can lengthen the same
/// way. That is under 11 MB; the rest is room for the server to grow.
pub(super) const MAX_EVENT_BYTES: usize = 16 * 1024 * 1024;

/// How much of an event past the limit is kept, to say which one it was: the
/// server writes the id and the time first.
const HEAD_BYTES: usize = 512;

/// A buffer larger than this is given back once it is empty.
const KEEP_CAPACITY: usize = 256 * 1024;

#[derive(Debug, PartialEq)]
pub(super) enum Frame {
    /// An event with data.
    Event { event: String, data: String },
    /// A comment line, which is how the server's keepalives come.
    Comment,
    /// An event larger than the limit, dropped: the start of its data.
    TooLarge { head: String },
}

pub(super) struct Decoder {
    limit: usize,
    buffer: Vec<u8>,
    /// Where the line being read starts in `buffer`.
    start: usize,
    /// Everything before this was searched for a line's end.
    scanned: usize,
    event: String,
    data: Option<Vec<u8>>,
    /// The event being read is past the limit: the start of its data.
    too_large: Option<Vec<u8>>,
    /// The start of the line being read was dropped.
    cut: bool,
}

impl Decoder {
    pub(super) fn new(limit: usize) -> Self {
        Self {
            limit,
            buffer: Vec::new(),
            start: 0,
            scanned: 0,
            event: String::new(),
            data: None,
            too_large: None,
            cut: false,
        }
    }

    /// Adds what the network brought; [`Self::next_frame`] then gives the
    /// frames it completed.
    pub(super) fn push(&mut self, chunk: &[u8]) {
        if self.start == self.buffer.len() {
            self.buffer.clear();
            if self.buffer.capacity() > KEEP_CAPACITY {
                self.buffer = Vec::new();
            }
        } else {
            self.buffer.drain(..self.start);
        }
        self.scanned -= self.start;
        self.start = 0;
        self.buffer.extend_from_slice(chunk);
    }

    /// The next whole frame, or `None` until more bytes come.
    pub(super) fn next_frame(&mut self) -> Option<Frame> {
        loop {
            let Some(at) = self.buffer[self.scanned..].iter().position(|b| *b == b'\n') else {
                self.scanned = self.buffer.len();
                // Past the limit already, even a short piece goes, but for a
                // lone `\r`, which may be the blank line that ends the event.
                let most = if self.too_large.is_some() {
                    1
                } else {
                    self.limit
                };
                if self.scanned - self.start > most {
                    self.drop_partial_line();
                }
                return None;
            };
            let end = self.scanned + at;
            let line = self.start..end;
            self.start = end + 1;
            self.scanned = self.start;
            if std::mem::take(&mut self.cut) {
                continue;
            }
            if let Some(frame) = self.line(line) {
                return Some(frame);
            }
        }
    }

    /// Lets go of a line past the limit before its end has come.
    fn drop_partial_line(&mut self) {
        let line = &self.buffer[self.start..];
        let data = line.strip_prefix(b"data:").unwrap_or(line);
        if self.too_large.is_none() {
            self.too_large = Some(head(self.data.as_deref().unwrap_or(data)));
            self.data = None;
        }
        self.cut = true;
        self.start = self.scanned;
    }

    fn line(&mut self, range: std::ops::Range<usize>) -> Option<Frame> {
        let line = &self.buffer[range];
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.is_empty() {
            let event = std::mem::take(&mut self.event);
            let data = self.data.take();
            if let Some(head) = self.too_large.take() {
                return Some(Frame::TooLarge { head: text(head) });
            }
            return data.map(|data| Frame::Event {
                event,
                data: text(data),
            });
        }
        if line.starts_with(b":") {
            return Some(Frame::Comment);
        }
        if let Some(value) = line.strip_prefix(b"event:") {
            self.event = String::from_utf8_lossy(value).trim().to_string();
        } else if let Some(value) = line.strip_prefix(b"data:") {
            if self.too_large.is_some() {
                return None;
            }
            let value = value.trim_ascii_start();
            let had = self.data.as_ref().map_or(0, |data| data.len() + 1);
            if had + value.len() > self.limit {
                self.too_large = Some(head(self.data.as_deref().unwrap_or(value)));
                self.data = None;
                return None;
            }
            match &mut self.data {
                Some(data) => {
                    data.push(b'\n');
                    data.extend_from_slice(value);
                }
                None => self.data = Some(value.to_vec()),
            }
        }
        None
    }
}

fn head(data: &[u8]) -> Vec<u8> {
    let data = data.trim_ascii_start();
    data[..data.len().min(HEAD_BYTES)].to_vec()
}

fn text(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes)
        .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode(stream: &[u8], chunk: usize, limit: usize) -> Vec<Frame> {
        let mut decoder = Decoder::new(limit);
        let mut frames = Vec::new();
        for part in stream.chunks(chunk) {
            decoder.push(part);
            while let Some(frame) = decoder.next_frame() {
                frames.push(frame);
            }
        }
        frames
    }

    fn event(event: &str, data: &str) -> Frame {
        Frame::Event {
            event: event.into(),
            data: data.into(),
        }
    }

    #[test]
    fn frames_are_the_same_however_the_bytes_are_cut() {
        let stream = "event: connected\r\ndata: {}\r\n\r\n: keepalive\n\nevent: request\n\
             data: a\u{e9}\u{20ac}\u{1f600}\u{2028}\ndata:b\n\nid: 7\nevent: empty\n\ndata: last\n\n";
        for chunk in 1..=stream.len() {
            assert_eq!(
                decode(stream.as_bytes(), chunk, 1024),
                [
                    event("connected", "{}"),
                    Frame::Comment,
                    event("request", "a\u{e9}\u{20ac}\u{1f600}\u{2028}\nb"),
                    event("", "last"),
                ],
                "in chunks of {chunk}"
            );
        }
    }

    #[test]
    fn an_unfinished_event_is_not_given() {
        assert_eq!(decode(b"event: request\ndata: {}\n", 4, 1024), []);
    }

    #[test]
    fn an_event_past_the_limit_is_named_and_the_next_ones_kept() {
        let big = format!("{{\"_id\":\"r1\",{}}}", "x".repeat(3000));
        let stream = format!("event: request\ndata: {big}\n\n: keepalive\n\ndata: next\n\n");
        let crlf = stream.replace('\n', "\r\n");
        for (stream, chunk) in [&stream, &crlf]
            .into_iter()
            .flat_map(|s| [1, 2, 7, 1000, s.len()].map(|chunk| (s, chunk)))
        {
            let frames = decode(stream.as_bytes(), chunk, 1000);
            assert_eq!(frames.len(), 3, "in chunks of {chunk}: {frames:?}");
            assert!(
                matches!(&frames[0], Frame::TooLarge { head } if big.starts_with(head.as_str())
                    && head.starts_with(r#"{"_id":"r1","#)),
                "in chunks of {chunk}: {:?}",
                frames[0]
            );
            assert_eq!(frames[1..], [Frame::Comment, event("", "next")]);
        }
    }

    #[test]
    fn many_data_lines_count_together() {
        let stream = format!("{}\ndata: next\n\n", "data: 0123456789\n".repeat(200));
        for chunk in [1, 100, stream.len()] {
            let frames = decode(stream.as_bytes(), chunk, 1000);
            assert!(matches!(&frames[0], Frame::TooLarge { .. }), "{frames:?}");
            assert_eq!(frames[1..], [event("", "next")]);
        }
    }

    #[test]
    fn a_line_that_never_ends_is_not_kept() {
        let mut decoder = Decoder::new(1000);
        for _ in 0..1000 {
            decoder.push(&[b'x'; 500]);
            assert_eq!(decoder.next_frame(), None);
            assert!(decoder.buffer.len() <= 1500);
        }
        decoder.push(b"\n\ndata: next\n\n");
        assert!(matches!(decoder.next_frame(), Some(Frame::TooLarge { .. })));
        assert_eq!(decoder.next_frame(), Some(event("", "next")));
    }

    #[test]
    fn the_memory_of_a_large_event_is_given_back() {
        let mut decoder = Decoder::new(MAX_EVENT_BYTES);
        decoder.push(format!("data: {}\n\n", "x".repeat(4 << 20)).as_bytes());
        assert!(decoder.next_frame().is_some());
        assert_eq!(decoder.next_frame(), None);
        decoder.push(b": keepalive\n\n");
        assert!(decoder.buffer.capacity() <= KEEP_CAPACITY);
    }
}
