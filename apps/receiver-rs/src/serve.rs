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
//! What such a request may hold is bounded twice. Once it only waits on its
//! sender's behalf ([`for_the_sender`]: a mock delay, a live relay's answer)
//! its connection ends, as it does by default. Until then all of them share
//! [`GONE_BYTES`], so that work whose answer nobody waits for has a fixed share
//! of the server. Past it a connection ends when its sender goes.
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
use std::net::Shutdown;
use std::os::fd::AsRawFd;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::task::{Context, Poll, ready};

use axum::Router;
use axum::serve::Listener;
use hyper::server::conn::http1;
use hyper_util::rt::TokioIo;
use hyper_util::server::graceful::GracefulShutdown;
use hyper_util::service::TowerToHyperService;
use socket2::SockRef;
use tokio::io::{AsyncRead, AsyncWrite, Interest, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;

/// What the requests of senders that have gone may have sent, together, while
/// they are still being handled.
const GONE_BYTES: usize = 16 * 1024 * 1024;
/// What such a request counts for at least.
const GONE_LEAST: usize = 16 * 1024;

tokio::task_local! {
    /// Whether the connection's handler is in [`for_the_sender`]. The handler
    /// runs in its connection's task.
    static FOR_THE_SENDER: Cell<bool>;
}

/// Awaits something only the sender's answer needs: when the sender has gone,
/// the handler is dropped here. Whatever has to happen without a sender comes
/// before this, or runs in a task of its own.
pub async fn for_the_sender<F: Future>(wait: F) -> F::Output {
    let _ = FOR_THE_SENDER.try_with(|waits| waits.set(true));
    let output = wait.await;
    let _ = FOR_THE_SENDER.try_with(|waits| waits.set(false));
    output
}

/// A connection that counts what the request being handled has sent: all it
/// has read since it last wrote. The last read before that counts on, since
/// it may have brought the start of the next request along.
struct Counted {
    stream: Arc<TcpStream>,
    read: Arc<AtomicUsize>,
    last: usize,
}

impl AsyncRead for Counted {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        loop {
            ready!(self.stream.poll_read_ready(cx))?;
            match self.stream.try_read_buf(buf) {
                Ok(bytes) => {
                    self.last = bytes;
                    self.read.fetch_add(bytes, Ordering::Relaxed);
                    return Poll::Ready(Ok(()));
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                Err(e) => return Poll::Ready(Err(e)),
            }
        }
    }
}

impl AsyncWrite for Counted {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.poll_write_vectored(cx, &[io::IoSlice::new(buf)])
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        self.read.store(self.last, Ordering::Relaxed);
        loop {
            ready!(self.stream.poll_write_ready(cx))?;
            match self.stream.try_write_vectored(bufs) {
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                written => return Poll::Ready(written),
            }
        }
    }

    fn is_write_vectored(&self) -> bool {
        true
    }

    fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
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

    /// Bytes that have arrived and were not read yet.
    fn unread(&self) -> usize {
        let mut bytes: libc::c_int = 0;
        // SAFETY: the socket is open for as long as `self`, and FIONREAD
        // writes one int.
        let done = unsafe { libc::ioctl(self.0.as_raw_fd(), libc::FIONREAD, &mut bytes) };
        if done == 0 { bytes.max(0) as usize } else { 0 }
    }
}

/// Serves `app` until `shutdown` resolves, then stops accepting and waits for
/// the requests that are still being handled.
pub async fn serve(mut listener: TcpListener, app: Router, shutdown: impl Future<Output = ()>) {
    let mut http = http1::Builder::new();
    http.half_close(true);
    let connections = GracefulShutdown::new();
    let room = Arc::new(Semaphore::new(GONE_BYTES));
    let mut shutdown = std::pin::pin!(shutdown);
    loop {
        let (stream, _) = tokio::select! {
            // Waits out a failed accept (too many open files) by itself.
            accepted = Listener::accept(&mut listener) => accepted,
            () = &mut shutdown => break,
        };
        let stream = Arc::new(stream);
        let sender = Sender(stream.clone());
        let read = Arc::new(AtomicUsize::new(0));
        let io = TokioIo::new(Counted {
            stream,
            read: read.clone(),
            last: 0,
        });
        let connection = http.serve_connection(io, TowerToHyperService::new(app.clone()));
        let connection = connections.watch(connection);
        let room = room.clone();
        tokio::spawn(FOR_THE_SENDER.scope(Cell::new(false), async move {
            let mut connection = std::pin::pin!(connection);
            let ended = tokio::select! {
                biased;
                ended = &mut connection => ended,
                () = sender.gone() => {
                    let sent = read.load(Ordering::Relaxed) + sender.unread();
                    let Ok(_room) = room.try_acquire_many(sent.max(GONE_LEAST) as u32) else {
                        return;
                    };
                    poll_fn(|cx| match connection.as_mut().poll(cx) {
                        Poll::Pending if FOR_THE_SENDER.with(Cell::get) => Poll::Ready(Ok(())),
                        polled => polled,
                    })
                    .await
                }
            };
            // The sender's end of it: a reset, a cut body, bytes that are not HTTP.
            if let Err(e) = ended {
                tracing::debug!(error = %e, "connection ended with an error");
            }
        }));
    }
    drop(listener);
    connections.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;
    use axum::routing::post;
    use std::time::Duration;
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
    async fn what_waits_for_senders_that_have_gone_is_bounded() {
        let server = Server::taking(Duration::from_secs(1), Duration::ZERO).await;
        let size = 1024 * 1024;
        let request = request_of(size);
        // More than there is room for, held by a handler that takes longer
        // than they do to arrive.
        let senders: Vec<_> = (0..3 * GONE_BYTES / size)
            .map(|_| server.send(&request))
            .collect();
        drop(futures_util::future::join_all(senders).await);
        tokio::time::sleep(Duration::from_millis(500)).await;
        // Each counts for a little more than its body.
        assert_eq!(server.stop().await / size, GONE_BYTES / size - 1);
    }

    #[tokio::test]
    async fn an_answer_nobody_waits_for_holds_no_room_and_no_shutdown() {
        let server = Server::taking(Duration::from_millis(100), Duration::from_secs(60)).await;
        let size = 1024 * 1024;
        let request = request_of(size);
        // The room is only for as long as it takes to handle them.
        for _ in 0..3 {
            let senders: Vec<_> = (0..GONE_BYTES / size - 1)
                .map(|_| server.send(&request))
                .collect();
            drop(futures_util::future::join_all(senders).await);
            tokio::time::sleep(Duration::from_millis(600)).await;
        }
        // One leaves during its delay, and one while the server stops.
        let during = server.send(WHOLE).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        drop(during);
        drop(server.send(WHOLE).await);
        tokio::time::sleep(ARRIVES).await;
        assert_eq!(
            server.stop().await,
            3 * (GONE_BYTES / size - 1) * size + 2 * 5
        );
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
    async fn pair() -> (TcpStream, Counted, Sender) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let near = TcpStream::connect(listener.local_addr().unwrap());
        let (near, far) = tokio::join!(near, listener.accept());
        let stream = Arc::new(far.unwrap().0);
        let counted = Counted {
            stream: stream.clone(),
            read: Arc::default(),
            last: 0,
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
                assert_eq!(sender.unread(), 6);
                let mut rest = Vec::new();
                far.read_to_end(&mut rest).await.unwrap();
                assert_eq!(rest, b"unread");
            }
        }
    }

    #[tokio::test]
    async fn what_was_read_along_with_the_last_request_counts() {
        let (mut near, mut far, _sender) = pair().await;
        let read = far.read.clone();
        let mut buffer = [0u8; 1000];
        near.write_all(&[0; 1000]).await.unwrap();
        far.read_exact(&mut buffer).await.unwrap();
        near.write_all(&[0; 300]).await.unwrap();
        far.read_exact(&mut buffer[..300]).await.unwrap();
        assert_eq!(read.load(Ordering::Relaxed), 1300);
        // The answer: the next request can be in the last read only.
        far.write_all(b"ok").await.unwrap();
        far.write_all(b"ok").await.unwrap();
        assert_eq!(read.load(Ordering::Relaxed), 300);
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
