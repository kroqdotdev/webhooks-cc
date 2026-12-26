//! Room for the answers that are held after their capture is stored: those a
//! mock response's delay holds back, and large ones until they have been
//! written to the sender.
//!
//! Each kind has a room of its own, and an account may take twice what stays
//! free of one: alone two thirds of it, and with others there each still finds
//! some. Past that an answer is never refused, since its capture is stored: a
//! delayed one goes out at once, and a large one without its body.
//!
//! `serve.rs` ends the connection of a sender that does not read its answer,
//! so a place is given back in time.

use std::collections::HashMap;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::body::{Body, HttpBody};
use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::Response;

use crate::metrics;

/// Room for delayed answers.
const DELAYED_BYTES: usize = 64 * 1024 * 1024;
/// Room for large answers that are being written.
const LARGE_BYTES: usize = 32 * 1024 * 1024;
/// What a request or a delayed answer counts for beyond its own bytes: about
/// what its connection takes.
pub(super) const CONNECTION: usize = 24 * 1024;
/// An answer over this needs a place while it is written. The kernel takes a
/// smaller one off our hands at once.
const LARGE: usize = 16 * 1024;
/// A request with more headers than this makes its connection's buffer grow.
const GROWS: usize = 8 * 1024;
/// A connection ends after a request or an answer with more headers than this,
/// since its buffers stay as large as they have grown. Ordinary headers, large
/// tokens and cookies included, stay below it: a new connection for each request
/// is slower.
const LARGE_HEAD: usize = 32 * 1024;
/// What a header of an answer takes in memory beyond its bytes.
pub const HEADER: usize = 256;

/// The bytes of `headers` as they are sent.
pub fn head_bytes(headers: &HeaderMap) -> usize {
    (headers.iter())
        .map(|(name, value)| name.as_str().len() + value.len() + ": \r\n".len())
        .sum()
}

pub struct HeldAnswers {
    delayed: Arc<Room>,
    large: Arc<Room>,
}

pub(super) struct Room {
    size: usize,
    taken: Mutex<Taken>,
}

#[derive(Default)]
pub(super) struct Taken {
    pub(super) total: usize,
    by_account: HashMap<String, usize>,
}

/// Once places of this much together were given back, so is their memory, to
/// the system. glibc keeps that of small buffers otherwise, while large ones,
/// which have memory of their own, fill the rooms again. Only what is given
/// back while a room is this full counts: glibc never keeps more than was
/// taken at once.
const FREED: usize = 64 * 1024 * 1024;
const FULL: usize = 32 * 1024 * 1024;

fn freed(bytes: usize, taken: usize) {
    static SINCE: AtomicUsize = AtomicUsize::new(0);
    static DUE: AtomicBool = AtomicBool::new(false);
    if taken < FULL || SINCE.fetch_add(bytes, Relaxed) + bytes < FREED || DUE.swap(true, Relaxed) {
        return;
    }
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return DUE.store(false, Relaxed);
    };
    runtime.spawn(async {
        // More than once: large buffers fill the rooms within half a second,
        // and connections free theirs after their places.
        for _ in 0..5 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            SINCE.store(0, Relaxed);
            #[cfg(all(target_os = "linux", target_env = "gnu"))]
            // SAFETY: it may be called at any time, from any thread.
            let _ = tokio::task::spawn_blocking(|| unsafe { libc::malloc_trim(0) }).await;
        }
        DUE.store(false, Relaxed);
    });
}

/// A place in a room, given back when it is dropped.
pub struct Place {
    room: Arc<Room>,
    account: String,
    bytes: usize,
}

/// Goes in the extensions of an answer that an endpoint's owner wrote.
#[derive(Clone)]
pub struct Mocked {
    /// Whose rooms it takes a place in.
    pub account: String,
    pub delay: Duration,
}

impl Room {
    pub(super) fn new(size: usize) -> Arc<Self> {
        Arc::new(Self {
            size,
            taken: Mutex::default(),
        })
    }

    pub(super) fn taken(&self) -> MutexGuard<'_, Taken> {
        self.taken.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn is_half_full(&self) -> bool {
        self.taken().total > self.size / 2
    }

    pub(super) fn place(self: &Arc<Self>, account: &str, bytes: usize) -> Option<Place> {
        let mut place = Place {
            room: self.clone(),
            account: account.to_owned(),
            bytes: 0,
        };
        place.grow(bytes).then_some(place)
    }
}

impl Place {
    /// Takes `more` as well, unless there is no room for it.
    pub(super) fn grow(&mut self, more: usize) -> bool {
        let mut taken = self.room.taken();
        let free = self.room.size - taken.total;
        let own = taken.by_account.get(&self.account).copied().unwrap_or(0);
        if more > free || own + more > 2 * free {
            return false;
        }
        taken.total += more;
        match taken.by_account.get_mut(&self.account) {
            Some(own) => *own += more,
            None => {
                taken.by_account.insert(self.account.clone(), more);
            }
        }
        self.bytes += more;
        true
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut taken = self.room.taken();
        freed(self.bytes, taken.total);
        taken.total -= self.bytes;
        if let Some(own) = taken.by_account.get_mut(&self.account) {
            *own -= self.bytes;
            if *own == 0 {
                taken.by_account.remove(&self.account);
            }
        }
    }
}

impl HeldAnswers {
    pub fn new() -> Self {
        Self {
            delayed: Room::new(DELAYED_BYTES),
            large: Room::new(LARGE_BYTES),
        }
    }

    /// The answer to a request, once its delay is over. `capture` is boxed, so
    /// that nothing of the request is kept meanwhile but the connection's
    /// buffer, as large as the `request_head` has made it.
    pub async fn send(
        &self,
        request_head: usize,
        capture: Pin<Box<impl Future<Output = Response>>>,
    ) -> Response {
        let mut answer = capture.await;
        let head = head_bytes(answer.headers());
        if head.max(request_head) > LARGE_HEAD {
            let close = HeaderValue::from_static("close");
            answer.headers_mut().insert(header::CONNECTION, close);
        }
        let Some(Mocked { account, delay }) = answer.extensions_mut().remove() else {
            return answer;
        };
        let bytes =
            head + HEADER * answer.headers().len() + answer.body().size_hint().lower() as usize;
        let mut waited = None;
        if !delay.is_zero() {
            // A buffer grows by doubling.
            let grown = 2 * request_head.saturating_sub(GROWS);
            waited = (self.delayed).place(&account, bytes + CONNECTION + grown);
            if waited.is_some() {
                crate::serve::for_the_sender(tokio::time::sleep(delay)).await;
            } else {
                metrics::answer("not_delayed");
            }
        }
        if bytes > LARGE {
            match self.large.place(&account, bytes).or(waited) {
                Some(place) => crate::serve::until_written(place),
                None => {
                    metrics::answer("no_body");
                    leave_out_body(&mut answer, head);
                }
            }
        }
        answer
    }
}

/// Leaves the answer its status and, unless they are what is large, the headers
/// that do not describe the body.
fn leave_out_body(answer: &mut Response, head: usize) {
    *answer.body_mut() = Body::empty();
    let headers = answer.headers_mut();
    if head > LARGE {
        headers.clear();
        headers.insert(header::CONNECTION, HeaderValue::from_static("close"));
    }
    for name in [
        header::CONTENT_LENGTH,
        header::CONTENT_TYPE,
        header::CONTENT_ENCODING,
        header::CONTENT_LANGUAGE,
        header::CONTENT_RANGE,
        header::CONTENT_DISPOSITION,
        header::TRANSFER_ENCODING,
        header::ETAG,
    ] {
        headers.remove(name);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::routing::get;
    use std::net::SocketAddr;
    use std::time::Instant;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpSocket, TcpStream};

    const MIB: usize = 1024 * 1024;
    const GET: &[u8] = b"GET / HTTP/1.1\r\nhost: a\r\n\r\n";
    /// Long enough for a request that has been sent to reach its handler.
    const ARRIVES: Duration = Duration::from_millis(50);

    /// A server that answers everything with a redirect of `size` bytes, for
    /// the account "user:a", and what each request holds until it is captured.
    struct Server {
        held: Arc<HeldAnswers>,
        request: Arc<()>,
        addr: SocketAddr,
    }

    impl Server {
        async fn start(size: usize, delay: Duration, request_head: usize) -> Self {
            let (held, request) = (Arc::new(HeldAnswers::new()), Arc::new(()));
            let (rooms, kept) = (held.clone(), request.clone());
            let handler = move || async move {
                let mut capture = Box::pin(async move {
                    tokio::task::yield_now().await;
                    let account = "user:a".to_owned();
                    axum::http::Response::builder()
                        .status(302)
                        .header(header::LOCATION, "/next")
                        .header(header::CONTENT_TYPE, "text/plain")
                        .extension(Mocked { account, delay })
                        .body(Body::from(vec![b'a'; size]))
                        .unwrap()
                });
                let capture = std::future::poll_fn(move |cx| {
                    let _kept = &kept;
                    capture.as_mut().poll(cx)
                });
                rooms.send(request_head, Box::pin(capture)).await
            };
            let app = Router::new().route("/", get(handler));
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            tokio::spawn(crate::serve::serve(listener, app, std::future::pending()));
            Self {
                held,
                request,
                addr,
            }
        }

        /// A request from a sender whose kernel takes little by itself.
        async fn ask(&self) -> TcpStream {
            let socket = TcpSocket::new_v4().unwrap();
            socket.set_recv_buffer_size(16 * 1024).unwrap();
            let mut sender = socket.connect(self.addr).await.unwrap();
            sender.write_all(GET).await.unwrap();
            sender
        }

        /// What is taken of the rooms for delayed and for large answers.
        fn taken(&self) -> (usize, usize) {
            let HeldAnswers { delayed, large } = &*self.held;
            (delayed.taken().total, large.taken().total)
        }

        /// Waits until what is [`taken`](Self::taken) is as it should be.
        async fn until(&self, fits: impl Fn((usize, usize)) -> bool) {
            for _ in 0..500 {
                if fits(self.taken()) {
                    return;
                }
                tokio::time::sleep(ARRIVES / 5).await;
            }
            panic!("{:?} is taken", self.taken());
        }

        async fn until_empty(&self) {
            self.until(|taken| taken == (0, 0)).await;
        }
    }

    /// Reads an answer and returns its head, in lower case, and its body's size.
    async fn read(sender: &mut TcpStream) -> (String, usize) {
        let mut answer = Vec::new();
        let mut head = None;
        loop {
            if head.is_none()
                && let Some(end) = answer.windows(4).position(|bytes| bytes == b"\r\n\r\n")
            {
                let text = String::from_utf8_lossy(&answer[..end]).to_lowercase();
                let length = text.split("content-length: ").nth(1).unwrap();
                let length = length.lines().next().unwrap().parse::<usize>().unwrap();
                head = Some((text, end + 4, length));
            }
            if let Some((text, start, length)) = &head
                && answer.len() >= start + length
            {
                return (text.clone(), *length);
            }
            let read = tokio::time::timeout(ARRIVES * 20, sender.read_buf(&mut answer));
            assert!(read.await.expect("no answer").unwrap() > 0, "cut short");
        }
    }

    #[tokio::test]
    async fn a_delayed_answer_waits_and_nothing_of_its_request_does() {
        let delay = 10 * ARRIVES;
        let server = Server::start(5, delay, GROWS + 1_000).await;
        let start = Instant::now();
        let mut sender = server.ask().await;
        let headers = "location: /next\r\ncontent-type: text/plain\r\n".len() + 2 * HEADER;
        let bytes = headers + 5 + CONNECTION + 2_000;
        server.until(|taken| taken == (bytes, 0)).await;
        // The route keeps one, for the next request.
        assert_eq!(Arc::strong_count(&server.request), 2);
        let (head, size) = read(&mut sender).await;
        assert!(start.elapsed() >= delay);
        assert_eq!((head.contains("location: /next"), size), (true, 5));
        // It stays connected.
        server.until_empty().await;
    }

    #[tokio::test]
    async fn a_delay_ends_with_its_sender() {
        let server = Server::start(5, 1000 * ARRIVES, 0).await;
        let sender = server.ask().await;
        server.until(|(delayed, _)| delayed > 0).await;
        drop(sender);
        server.until_empty().await;
    }

    #[tokio::test]
    async fn a_large_answer_keeps_its_place_until_it_is_written() {
        for delay in [Duration::ZERO, ARRIVES] {
            let server = Server::start(MIB, delay, 0).await;
            let mut sender = server.ask().await;
            // Its place among the delayed ones is free by then.
            server
                .until(|(delayed, large)| delayed == 0 && large > MIB)
                .await;
            assert_eq!(read(&mut sender).await.1, MIB);
            server.until_empty().await;
        }
        assert_eq!(metrics::counted_here(), "");
    }

    #[tokio::test]
    async fn without_room_an_answer_goes_at_once_and_a_large_one_without_its_body() {
        let server = Server::start(MIB, 1000 * ARRIVES, 0).await;
        let _delayed = server.held.delayed.place("user:b", DELAYED_BYTES);
        let (head, size) = read(&mut server.ask().await).await;
        assert_eq!((head.contains("content-type"), size), (true, MIB));
        server.held.large.taken().total = LARGE_BYTES;
        let (head, size) = read(&mut server.ask().await).await;
        assert!(head.starts_with("http/1.1 302") && head.contains("location: /next"));
        assert_eq!((head.contains("content-type"), size), (false, 0));
        let counted = "answer.no_body=1 answer.not_delayed=2";
        assert_eq!(metrics::counted_here(), counted);
    }

    #[tokio::test]
    async fn a_large_answer_that_waited_keeps_that_place_when_there_is_no_other() {
        let server = Server::start(MIB, ARRIVES, 0).await;
        server.held.large.taken().total = LARGE_BYTES;
        let mut sender = server.ask().await;
        tokio::time::sleep(4 * ARRIVES).await;
        server.until(|(delayed, _)| delayed > MIB).await;
        assert_eq!(read(&mut sender).await.1, MIB);
        server.until(|(delayed, _)| delayed == 0).await;
        assert_eq!(metrics::counted_here(), "");
    }

    #[tokio::test]
    async fn a_large_head_ends_its_connection() {
        const LARGER: usize = LARGE_HEAD + 1;
        let held = HeldAnswers::new();
        for (of_request, of_answer, ends) in [
            (LARGE_HEAD, LARGE_HEAD, false),
            (LARGER, 0, true),
            (0, LARGER, true),
        ] {
            let mut answer = Response::new(Body::empty());
            let value = "a".repeat(of_answer.saturating_sub("a: \r\n".len()));
            (answer.headers_mut()).insert("a", HeaderValue::try_from(value).unwrap());
            let answer = held.send(of_request, Box::pin(async { answer })).await;
            assert_eq!(answer.headers().contains_key(header::CONNECTION), ends);
        }
    }

    #[test]
    fn a_large_head_goes_with_its_body() {
        let long = HeaderValue::from_str(&"h".repeat(LARGE)).unwrap();
        let mut answer = Response::new(Body::from("a"));
        answer.headers_mut().insert(header::LOCATION, long);
        let head = head_bytes(answer.headers());
        leave_out_body(&mut answer, head);
        assert_eq!(answer.headers().len(), 1);
        assert_eq!(answer.headers()[header::CONNECTION], "close");
    }

    #[test]
    fn an_account_leaves_room_for_others() {
        let room = Room::new(64 * MIB);
        let of = |account: &str| -> Vec<Place> {
            std::iter::from_fn(|| room.place(account, MIB)).collect()
        };
        let mut first = of("user:a");
        assert_eq!(first.len(), 43);
        assert_eq!(of("user:b").len(), 14);
        first.pop();
        assert!(room.place("user:a", MIB).is_some());
        drop(first);
        assert_eq!(room.taken().total, 0);
        assert!(room.taken().by_account.is_empty());
    }

    #[test]
    fn many_accounts_together_stay_within_the_room() {
        let room = Room::new(11);
        let places: Vec<_> = (0..20)
            .map(|account| room.place(&account.to_string(), 3))
            .collect();
        assert_eq!(places.iter().flatten().count(), 3);
        assert_eq!(room.taken().total, 9);
    }
}
