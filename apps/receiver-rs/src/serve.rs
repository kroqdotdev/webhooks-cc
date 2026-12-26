//! The public server: `axum::serve`, except that a request whose sender has
//! hung up is still handled until its capture is stored.
//!
//! hyper reads ahead while a handler runs, and by default takes the end of
//! the sender's stream as a reason to drop the handler. A sender that posts a
//! webhook and closes the connection without waiting for the answer lost it
//! that way when the insert had not been sent yet. The same happened behind
//! Caddy, which closes its connection to us when its client goes.
//! `half_close` leaves the handler running, on its connection, so the
//! account's capture slot, the timeouts and a graceful shutdown hold for it
//! as for any other request.
//!
//! Until then such a request holds what any other does, and is bounded with
//! them (`handlers/bodies.rs`). Once it only waits on its sender's behalf
//! ([`for_the_sender`]: a mock delay, a live relay's answer) its connection
//! ends, as it does by default.
//!
//! A sender that only closed its sending side looks the same as one that has
//! gone. It gets its answer unless there is such a wait before it; by default
//! it never gets one.
//!
//! A body cut short is still an error to whoever reads it, so a request that
//! did not arrive in full is never captured.
//!
//! `axum::serve` has no way to set this, hence the loop here.

use std::cell::Cell;
use std::future::poll_fn;
use std::io;
use std::net::{Shutdown, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll, ready};
use std::time::Duration;

use axum::Router;
use axum::serve::Listener;
use bytes::BufMut;
use hyper::server::conn::http1;
use hyper_util::rt::TokioIo;
use hyper_util::server::graceful::GracefulShutdown;
use hyper_util::service::TowerToHyperService;
use socket2::SockRef;
use tokio::io::{AsyncRead, AsyncWrite, Interest, ReadBuf};
use tokio::net::{TcpListener, TcpSocket, TcpStream};
use tokio::time::{Instant, Sleep, sleep};

/// The most that is read from a connection at once. hyper keeps a buffer per
/// connection, which it doubles, up to 400 KB, when a read has filled 8 KB, 16
/// KB and so on. One byte less keeps it at 16 KB, also while an answer waits.
const READ_AT_ONCE: usize = 16 * 1024 - 1;

/// What the kernel takes of an answer before its sender does (it doubles this).
/// By default that grows to megabytes, which count as our memory. The proxy is
/// on the same host, so a small one does not slow an answer down.
const SEND_BUFFER: usize = 16 * 1024;
/// The same for bytes that we have not read yet, set on the listener because a
/// connection takes it from there. The kernel may take twice this.
const RECEIVE_BUFFER: u32 = 32 * 1024;

/// How many new connections may wait to be accepted. tokio asks for 128, which a
/// burst fills while the receiver is busy for a moment: the proxy then cannot
/// connect, and has already used up the body it would have to send again. All
/// that wait are let in at once, with what they send, so not many more either.
const BACKLOG: u32 = 1024;

/// At the end, connections are accepted until none has come for [`QUIET`], or
/// for [`LAST_CALL`] at most: closing the listener resets those that wait. Then
/// they have [`ARRIVAL`] to begin a request.
const QUIET: Duration = Duration::from_millis(100);
const LAST_CALL: Duration = Duration::from_secs(1);
const ARRIVAL: Duration = Duration::from_millis(200);

/// A sender that does not take [`PACE_BYTES`] more of its answer within this
/// time loses the connection, so that what the answer holds comes back. That is
/// 2 KB a second.
const PACE_TIME: Duration = Duration::from_millis(if cfg!(test) { 1_000 } else { 30_000 });
const PACE_BYTES: usize = 64 * 1024;
/// The time is counted in this many parts, one after the other, so that senders
/// do not lose it while the receiver itself stands still.
const PACE_PARTS: u32 = 10;

/// What a connection's handler has said about the request it is handling. The
/// handler runs in its connection's task.
#[derive(Default)]
struct Handling {
    /// It is in [`for_the_sender`].
    waits: Cell<bool>,
    /// What to drop once its answer has been written.
    writes: Cell<Option<Box<dyn Send>>>,
}

tokio::task_local! {
    static HANDLING: Handling;
}

/// Awaits something only the sender's answer needs: when the sender has gone,
/// the handler is dropped here. Whatever has to happen without a sender comes
/// before this, or runs in a task of its own.
pub async fn for_the_sender<F: Future>(wait: F) -> F::Output {
    let _ = HANDLING.try_with(|handling| handling.waits.set(true));
    let output = wait.await;
    let _ = HANDLING.try_with(|handling| handling.waits.set(false));
    output
}

/// Keeps `held` until the answer has been written to the sender, or the
/// connection ends. The handler answers right after this, without awaiting.
pub fn until_written(held: impl Send + 'static) {
    let _ = HANDLING.try_with(|handling| handling.writes.set(Some(Box::new(held))));
}

/// A connection that reads a little at once and does not wait for ever for a
/// sender to take its answer.
struct Paced {
    stream: Arc<TcpStream>,
    /// While the sender is slow to take its answer: the part of its time that is
    /// running, how many are over, and what it has taken since the first began.
    slow: Option<(Pin<Box<Sleep>>, u32, usize)>,
}

impl AsyncRead for Paced {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        loop {
            ready!(self.stream.poll_read_ready(cx))?;
            match self.stream.try_read_buf(&mut buf.limit(READ_AT_ONCE)) {
                Ok(_) => return Poll::Ready(Ok(())),
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                Err(e) => return Poll::Ready(Err(e)),
            }
        }
    }
}

impl AsyncWrite for Paced {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.poll_write_vectored(cx, &[io::IoSlice::new(buf)])
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        loop {
            let Poll::Ready(writable) = self.stream.poll_write_ready(cx) else {
                let part = PACE_TIME / PACE_PARTS;
                let start = || (Box::pin(sleep(part)), 0, 0);
                let (time, over, _) = self.slow.get_or_insert_with(start);
                ready!(time.as_mut().poll(cx));
                *over += 1;
                if *over == PACE_PARTS {
                    return Poll::Ready(Err(io::ErrorKind::TimedOut.into()));
                }
                time.as_mut().reset(Instant::now() + part);
                continue;
            };
            writable?;
            match self.stream.try_write_vectored(bufs) {
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                written => {
                    if let (Ok(bytes), Some((_, _, taken))) = (&written, &mut self.slow) {
                        *taken += bytes;
                        if *taken >= PACE_BYTES {
                            self.slow = None;
                        }
                    }
                    return Poll::Ready(written);
                }
            }
        }
    }

    fn is_write_vectored(&self) -> bool {
        true
    }

    fn poll_flush(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        // hyper comes here only when it has nothing left to write.
        self.slow = None;
        let _ = HANDLING.try_with(|handling| handling.writes.take());
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        // As TcpStream does: a peer that has reset the connection is not an error.
        Poll::Ready(
            match SockRef::from(&*self.stream).shutdown(Shutdown::Write) {
                Err(e) if e.kind() == io::ErrorKind::NotConnected => Ok(()),
                done => done,
            },
        )
    }
}

/// Tells when the sender has closed or reset the connection, which hyper does
/// not look at while a handler runs.
struct Sender(Arc<TcpStream>);

impl Sender {
    async fn gone(&self) {
        // A wait for priority data also ends when the sender's side closes,
        // and unlike one for ordinary data it does not end at every byte, nor
        // take the wake-ups hyper waits for on the same socket. tokio does not
        // ask the kernel for priority data here, so nothing else ends it.
        while let Ok(ready) = self.0.ready(Interest::PRIORITY).await {
            if ready.is_read_closed() {
                return;
            }
            tokio::task::yield_now().await;
        }
    }
}

/// As `TcpListener::bind`, with a queue of [`BACKLOG`] connections.
pub fn listen(addr: SocketAddr) -> io::Result<TcpListener> {
    let socket = TcpSocket::new_v4()?;
    socket.set_reuseaddr(true)?;
    socket.set_recv_buffer_size(RECEIVE_BUFFER)?;
    socket.bind(addr)?;
    socket.listen(BACKLOG)
}

/// A connection that waits, asked of the kernel: after a pause tokio may know
/// that a time is over before it knows of a connection.
fn accept_now(listener: &TcpListener) -> Option<TcpStream> {
    let (stream, _) = SockRef::from(listener).accept().ok()?;
    stream.set_nonblocking(true).ok()?;
    TcpStream::from_std(stream.into()).ok()
}

/// Serves `app` until `shutdown` resolves, then takes in the connections that
/// wait and finishes the requests that are still being handled.
pub async fn serve(mut listener: TcpListener, app: Router, shutdown: impl Future<Output = ()>) {
    let mut http = http1::Builder::new();
    http.half_close(true);
    let connections = GracefulShutdown::new();
    let mut shutdown = std::pin::pin!(shutdown);
    let mut end: Option<Instant> = None;
    while end.is_none_or(|end| Instant::now() < end) {
        let stream = tokio::select! {
            // Waits out a failed accept (too many open files) by itself.
            (stream, _) = Listener::accept(&mut listener) => stream,
            () = &mut shutdown, if end.is_none() => {
                end = Some(Instant::now() + LAST_CALL);
                continue;
            }
            () = sleep(QUIET), if end.is_some() => match accept_now(&listener) {
                Some(stream) => stream,
                None => break,
            },
        };
        // Without it the kernel's own size stands.
        let _ = SockRef::from(&stream).set_send_buffer_size(SEND_BUFFER);
        let stream = Arc::new(stream);
        let sender = Sender(stream.clone());
        let io = TokioIo::new(Paced { stream, slow: None });
        let connection = http.serve_connection(io, TowerToHyperService::new(app.clone()));
        let connection = connections.watch(connection);
        tokio::spawn(HANDLING.scope(Handling::default(), async move {
            let mut connection = std::pin::pin!(connection);
            let mut gone = std::pin::pin!(sender.gone());
            let mut has_gone = false;
            let ended = poll_fn(|cx| {
                if let Poll::Ready(ended) = connection.as_mut().poll(cx) {
                    return Poll::Ready(ended);
                }
                has_gone = has_gone || gone.as_mut().poll(cx).is_ready();
                if has_gone && HANDLING.with(|handling| handling.waits.get()) {
                    return Poll::Ready(Ok(()));
                }
                Poll::Pending
            })
            .await;
            // The sender's end of it: a reset, a cut body, bytes that are not HTTP.
            if let Err(e) = ended {
                tracing::debug!(error = %e, "connection ended with an error");
            }
        }));
    }
    drop(listener);
    sleep(ARRIVAL).await;
    connections.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;
    use axum::routing::post;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::sync::oneshot;
    use tokio::task::JoinHandle;

    /// A server whose handler takes a while, the bytes it has handled, and the
    /// way to stop it.
    struct Server {
        addr: std::net::SocketAddr,
        handled: Arc<AtomicUsize>,
        stop: oneshot::Sender<()>,
        done: JoinHandle<()>,
    }

    impl Server {
        async fn start() -> Self {
            Self::taking(Duration::from_millis(100), Duration::ZERO).await
        }

        /// Handles a request in `time`, then answers it after `delay`.
        async fn taking(time: Duration, delay: Duration) -> Self {
            let handled = Arc::new(AtomicUsize::new(0));
            let count = handled.clone();
            let app = Router::new().route(
                "/",
                post(move |body: Bytes| async move {
                    tokio::time::sleep(time).await;
                    count.fetch_add(body.len(), Ordering::SeqCst);
                    if !delay.is_zero() {
                        for_the_sender(tokio::time::sleep(delay)).await;
                    }
                    "kept"
                }),
            );
            Self::of(app, handled).await
        }

        async fn of(app: Router, handled: Arc<AtomicUsize>) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let (stop, stopped) = oneshot::channel::<()>();
            let done = tokio::spawn(serve(listener, app, async move {
                let _ = stopped.await;
            }));
            Self {
                addr,
                handled,
                stop,
                done,
            }
        }

        async fn send(&self, request: &str) -> TcpStream {
            let mut stream = TcpStream::connect(self.addr).await.unwrap();
            stream.write_all(request.as_bytes()).await.unwrap();
            stream
        }

        /// Stops the server and returns the bytes handled by the time it had
        /// waited for its connections.
        async fn stop(self) -> usize {
            let _ = self.stop.send(());
            tokio::time::timeout(Duration::from_secs(5), self.done)
                .await
                .expect("the server did not stop")
                .unwrap();
            self.handled.load(Ordering::SeqCst)
        }
    }

    const MIB: usize = 1024 * 1024;

    const WHOLE: &str = "POST / HTTP/1.1\r\nhost: a\r\ncontent-length: 5\r\n\r\nhello";
    const CHUNKED: &str =
        "POST / HTTP/1.1\r\nhost: a\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n";

    fn request_of(size: usize) -> String {
        format!(
            "POST / HTTP/1.1\r\nhost: a\r\ncontent-length: {size}\r\n\r\n{}",
            "x".repeat(size)
        )
    }

    /// Long enough for a request that has been sent to reach its handler.
    const ARRIVES: Duration = Duration::from_millis(30);

    #[tokio::test]
    async fn what_an_answer_holds_is_kept_until_it_is_written() {
        let held = Arc::new(());
        let holds = held.clone();
        let app = Router::new().route(
            "/",
            post(move || async move {
                until_written(holds.clone());
                "a".repeat(MIB)
            }),
        );
        let server = Server::of(app, Arc::default()).await;
        // One that does not read keeps it, for as long as it stays: the kernel
        // does not take the rest of it.
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.set_recv_buffer_size(16 * 1024).unwrap();
        let mut deaf = socket.connect(server.addr).await.unwrap();
        deaf.write_all(WHOLE.as_bytes()).await.unwrap();
        let mut first = [0; 1024];
        deaf.read_exact(&mut first).await.unwrap();
        tokio::time::sleep(ARRIVES).await;
        let kept = Arc::strong_count(&held);
        drop(deaf);
        tokio::time::sleep(ARRIVES).await;
        assert_eq!(Arc::strong_count(&held), kept - 1);
        // One that reads all of it does not, though it stays connected.
        let mut reader = server.send(WHOLE).await;
        let mut read = 0;
        while read < MIB {
            read += reader.read(&mut first).await.unwrap();
        }
        tokio::time::sleep(ARRIVES).await;
        assert_eq!(Arc::strong_count(&held), kept - 1);
    }

    #[tokio::test]
    async fn a_sender_that_does_not_read_its_answer_loses_the_connection() {
        const SIZE: usize = 32 * MIB;
        let held = Arc::new(());
        let holds = held.clone();
        let app = Router::new().route(
            "/",
            post(move || async move {
                until_written(holds.clone());
                "a".repeat(SIZE)
            }),
        );
        let server = Server::of(app, Arc::default()).await;
        let connect = async || {
            let socket = tokio::net::TcpSocket::new_v4().unwrap();
            socket.set_recv_buffer_size(16 * 1024).unwrap();
            let mut sender = socket.connect(server.addr).await.unwrap();
            sender.write_all(WHOLE.as_bytes()).await.unwrap();
            sender
        };
        let none = Arc::strong_count(&held);
        let (_deaf, drip, slow) = (connect().await, connect().await, connect().await);
        while Arc::strong_count(&held) < none + 3 {
            tokio::time::sleep(ARRIVES).await;
        }
        // One takes 40 KB in the time, one all it is given: that one stays.
        let reads = async |mut sender: TcpStream, bytes: usize| {
            let mut some = vec![0; bytes];
            loop {
                tokio::time::sleep(PACE_TIME / 40).await;
                if !matches!(sender.read(&mut some).await, Ok(1..)) {
                    return;
                }
            }
        };
        tokio::select! {
            () = reads(slow, 128 * 1024) => panic!("a sender that reads was cut off"),
            _ = tokio::time::timeout(3 * PACE_TIME, reads(drip, 1024)) => {}
        }
        assert_eq!(Arc::strong_count(&held), none + 1);
    }

    #[tokio::test]
    async fn many_connections_can_wait_to_be_accepted() {
        let listener = listen("127.0.0.1:0".parse().unwrap()).unwrap();
        let addr = listener.local_addr().unwrap();
        let mut waiting = Vec::new();
        for _ in 0..500 {
            let connect = tokio::time::timeout(ARRIVES * 20, TcpStream::connect(addr));
            waiting.push(connect.await.expect("the queue is full").unwrap());
        }
    }

    const LAST: &str =
        "POST / HTTP/1.1\r\nhost: a\r\nconnection: close\r\ncontent-length: 5\r\n\r\nhello";

    #[tokio::test]
    async fn connections_that_wait_at_the_end_are_still_served() {
        use std::io::{Read, Write};
        // Which comes first, the time or a connection, is up to chance.
        for _ in 0..8 {
            let listener = listen("127.0.0.1:0".parse().unwrap()).unwrap();
            let addr = listener.local_addr().unwrap();
            let app = Router::new().route("/", post(|_: Bytes| async { "kept" }));
            let mut served = std::pin::pin!(serve(listener, app, async {}));
            // It has been told to stop, and stands still while these arrive.
            let begun = poll_fn(|cx| Poll::Ready(served.as_mut().poll(cx)));
            assert!(begun.await.is_pending());
            let mut waiting = Vec::new();
            for _ in 0..40 {
                let mut stream = std::net::TcpStream::connect(addr).unwrap();
                stream.write_all(LAST.as_bytes()).unwrap();
                waiting.push(stream);
            }
            std::thread::sleep(QUIET);
            served.await;
            for mut stream in waiting {
                let mut answer = String::new();
                stream.read_to_string(&mut answer).unwrap();
                assert!(answer.starts_with("HTTP/1.1 200"));
            }
        }
    }

    // In the tests with a time of their own, it moves only when all else waits.
    #[tokio::test(start_paused = true)]
    async fn the_last_connections_have_a_moment_to_send_their_request() {
        let server = Server::start().await;
        let mut late = TcpStream::connect(server.addr).await.unwrap();
        let stopped = tokio::spawn(server.stop());
        sleep(QUIET + ARRIVAL / 2).await;
        late.write_all(WHOLE.as_bytes()).await.unwrap();
        assert_eq!(stopped.await.unwrap(), 5);
    }

    #[tokio::test(start_paused = true)]
    async fn new_connections_do_not_keep_the_server_from_stopping() {
        let server = Server::taking(Duration::ZERO, Duration::ZERO).await;
        let addr = server.addr;
        let steady = tokio::spawn(async move {
            while let Ok(mut stream) = TcpStream::connect(addr).await {
                let _ = stream.write_all(LAST.as_bytes()).await;
                let _ = stream.read_to_end(&mut Vec::new()).await;
                sleep(QUIET / 10).await;
            }
        });
        let start = Instant::now();
        server.stop().await;
        assert!(start.elapsed() >= LAST_CALL, "{:?}", start.elapsed());
        assert!(start.elapsed() < 2 * LAST_CALL, "{:?}", start.elapsed());
        steady.await.unwrap();
    }

    /// Writes to a sender that does not read, for a moment, and is not cut off.
    async fn fill(far: &mut Paced) {
        let bytes = vec![0; 32 * MIB];
        let write = tokio::time::timeout(ARRIVES, far.write_all(&bytes)).await;
        assert!(write.is_err(), "{write:?}");
    }

    #[tokio::test]
    async fn a_new_answer_has_all_its_time() {
        let (_near, mut far, _sender) = pair().await;
        fill(&mut far).await;
        assert!(far.slow.is_some());
        far.flush().await.unwrap();
        assert!(far.slow.is_none());
    }

    #[tokio::test]
    async fn time_in_which_the_receiver_stands_still_does_not_count() {
        let (_near, mut far, _sender) = pair().await;
        fill(&mut far).await;
        std::thread::sleep(PACE_TIME);
        fill(&mut far).await;
    }

    #[tokio::test]
    async fn an_answer_is_written_whole_before_its_connection_ends() {
        let app = Router::new().route(
            "/",
            post(|_: Bytes| async { ([("connection", "close")], "a".repeat(MIB)) }),
        );
        let server = Server::of(app, Arc::default()).await;
        let mut slow = server.send(WHOLE).await;
        tokio::time::sleep(ARRIVES).await;
        let mut answer = Vec::new();
        slow.read_to_end(&mut answer).await.unwrap();
        assert!(answer.len() > MIB, "{}", answer.len());
    }

    #[tokio::test]
    async fn only_so_much_is_read_at_once() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut sender = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let mut counted = Paced {
            stream: Arc::new(listener.accept().await.unwrap().0),
            slow: None,
        };
        sender.write_all(&[b'x'; 2 * READ_AT_ONCE]).await.unwrap();
        tokio::time::sleep(ARRIVES).await;
        let mut buf = vec![0; 3 * READ_AT_ONCE];
        assert_eq!(counted.read(&mut buf).await.unwrap(), READ_AT_ONCE);
        assert_eq!(counted.read(&mut buf).await.unwrap(), READ_AT_ONCE);
    }

    #[tokio::test]
    async fn a_request_is_handled_when_its_sender_hangs_up_after_the_body() {
        let server = Server::start().await;
        for request in [WHOLE, CHUNKED] {
            // At once, and while the handler runs.
            drop(server.send(request).await);
            let stream = server.send(request).await;
            tokio::time::sleep(ARRIVES).await;
            drop(stream);
            // A reset instead of a close.
            let stream = server.send(request).await;
            tokio::time::sleep(ARRIVES).await;
            stream.set_zero_linger().unwrap();
            drop(stream);
        }
        // The shutdown waits for the ones still in their handler.
        assert_eq!(server.stop().await, 6 * 5);
    }

    #[tokio::test]
    async fn an_answer_nobody_waits_for_holds_no_shutdown() {
        let server = Server::taking(Duration::from_millis(100), Duration::from_secs(60)).await;
        // Each only for as long as it takes to handle it.
        const FIT: usize = 7;
        let request = request_of(MIB);
        for round in 1..=3 {
            let senders: Vec<_> = (0..FIT).map(|_| server.send(&request)).collect();
            drop(futures_util::future::join_all(senders).await);
            // A busy machine takes a while to read them all.
            let handled = async {
                while server.handled.load(Ordering::SeqCst) < round * FIT * MIB {
                    tokio::time::sleep(ARRIVES).await;
                }
            };
            let _ = tokio::time::timeout(Duration::from_secs(20), handled).await;
            tokio::time::sleep(ARRIVES).await;
        }
        // One leaves during its delay, and one while the server stops.
        let during = server.send(WHOLE).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        drop(during);
        drop(server.send(WHOLE).await);
        tokio::time::sleep(ARRIVES).await;
        assert_eq!(server.stop().await, 3 * FIT * MIB + 2 * 5);
    }

    #[tokio::test]
    async fn a_sender_that_stays_gets_its_answer_after_the_delay() {
        let delay = Duration::from_millis(300);
        let server = Server::taking(Duration::ZERO, delay).await;
        let mut stream = server.send(WHOLE).await;
        let sent = std::time::Instant::now();
        let mut answer = [0u8; 12];
        stream.read_exact(&mut answer).await.unwrap();
        assert_eq!(&answer, b"HTTP/1.1 200");
        assert!(sent.elapsed() >= delay - ARRIVES);
        // Gone only once it was answered: the connection still takes the next.
        stream.write_all(WHOLE.as_bytes()).await.unwrap();
        drop(stream);
        tokio::time::sleep(ARRIVES).await;
        assert_eq!(server.stop().await, 2 * 5);
    }

    /// The two ends of a connection, one of them as hyper gets it.
    async fn pair() -> (TcpStream, Paced, Sender) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let near = TcpStream::connect(listener.local_addr().unwrap());
        let (near, far) = tokio::join!(near, listener.accept());
        let stream = Arc::new(far.unwrap().0);
        let counted = Paced {
            stream: stream.clone(),
            slow: None,
        };
        (near.unwrap(), counted, Sender(stream))
    }

    #[tokio::test]
    async fn a_sender_is_gone_when_it_closes_and_not_before() {
        for reset in [false, true] {
            let (mut near, mut far, sender) = pair().await;
            let mut polls = 0;
            let mut gone = std::pin::pin!(sender.gone());
            let mut watched = std::pin::pin!(poll_fn(|cx| {
                polls += 1;
                gone.as_mut().poll(cx)
            }));
            // Data in both directions, read and unread, wakes nobody.
            let mut bytes = [0u8; 5];
            tokio::select! {
                biased;
                () = &mut watched => panic!("not gone yet"),
                () = async {
                    for _ in 0..20 {
                        near.write_all(b"hello").await.unwrap();
                        far.read_exact(&mut bytes).await.unwrap();
                        far.write_all(b"hello").await.unwrap();
                        near.read_exact(&mut bytes).await.unwrap();
                        near.write_all(b"more").await.unwrap();
                        tokio::time::sleep(Duration::from_millis(2)).await;
                        far.read_exact(&mut bytes[..4]).await.unwrap();
                    }
                    near.write_all(b"unread").await.unwrap();
                } => {}
            }
            if reset {
                near.set_zero_linger().unwrap();
            }
            drop(near);
            tokio::time::timeout(Duration::from_secs(1), &mut watched)
                .await
                .expect("nobody noticed");
            // Once per wake-up of this task at most, and never in a loop.
            assert!(polls < 200, "{polls}");
            // What arrived before the close can still be read.
            if !reset {
                let mut rest = Vec::new();
                far.read_to_end(&mut rest).await.unwrap();
                assert_eq!(rest, b"unread");
            }
        }
    }

    #[tokio::test]
    async fn a_sender_that_only_closes_its_sending_side_gets_the_answer() {
        let server = Server::start().await;
        let mut stream = server.send(WHOLE).await;
        stream.shutdown().await.unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).await.unwrap();
        assert!(answer.starts_with("HTTP/1.1 200 OK"), "{answer}");
        assert!(answer.ends_with("kept"), "{answer}");
        assert_eq!(server.stop().await, 5);
    }

    #[tokio::test]
    async fn a_body_cut_short_is_never_handled() {
        let server = Server::start().await;
        for request in [WHOLE, CHUNKED] {
            for cut in 1..request.len() {
                drop(server.send(&request[..cut]).await);
            }
            let stream = server.send(&request[..request.len() - 1]).await;
            tokio::time::sleep(ARRIVES).await;
            stream.set_zero_linger().unwrap();
            drop(stream);
        }
        tokio::time::sleep(ARRIVES).await;
        assert_eq!(server.stop().await, 0);
    }

    #[tokio::test]
    async fn an_idle_connection_does_not_hold_up_a_shutdown() {
        let server = Server::start().await;
        let mut stream = server.send(WHOLE).await;
        let mut answer = [0u8; 12];
        stream.read_exact(&mut answer).await.unwrap();
        assert_eq!(&answer, b"HTTP/1.1 200");
        // Kept alive and open while the server stops.
        assert_eq!(server.stop().await, 5);
        drop(stream);
    }
}
