//! The public server: `axum::serve`, except that a request whose sender has
//! hung up is still handled to the end.
//!
//! hyper reads ahead while a handler runs, and by default takes the end of
//! the sender's stream as a reason to drop the handler. A sender that posts a
//! webhook and closes the connection without waiting for the answer lost it
//! that way, usually before the insert. The same happened behind Caddy, which
//! closes its connection to us when its client goes. `half_close` leaves the
//! handler running, on its connection, so the account's capture slot, the
//! timeouts and a graceful shutdown hold for it as for any other request, and
//! a sender that only closed its sending side gets its answer.
//!
//! What waits for senders that have gone shares [`GONE_BYTES`], so that work
//! whose answer nobody waits for has a fixed share of the server. Past it a
//! connection ends when its sender goes, as it does by default.
//!
//! A body cut short is still an error to whoever reads it, so a request that
//! did not arrive in full is never captured.
//!
//! `axum::serve` has no way to set this, hence the loop here.

use std::io;
use std::os::fd::{AsFd, AsRawFd};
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
use tokio::io::{AsyncRead, AsyncWrite, Interest, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;

/// What the requests of senders that have gone may have sent, together, while
/// they are still being handled.
const GONE_BYTES: usize = 16 * 1024 * 1024;
/// What such a request counts for at least.
const GONE_LEAST: usize = 16 * 1024;

/// A connection that counts what it has read since it last wrote, which is
/// what the request being handled has sent.
struct Counted {
    stream: TcpStream,
    read: Arc<AtomicUsize>,
}

impl AsyncRead for Counted {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        ready!(Pin::new(&mut self.stream).poll_read(cx, buf))?;
        self.read
            .fetch_add(buf.filled().len() - before, Ordering::Relaxed);
        Poll::Ready(Ok(()))
    }
}

impl AsyncWrite for Counted {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.read.store(0, Ordering::Relaxed);
        Pin::new(&mut self.stream).poll_write(cx, buf)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        self.read.store(0, Ordering::Relaxed);
        Pin::new(&mut self.stream).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.stream.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

/// Tells when the sender has closed or reset the connection, which hyper does
/// not look at while a handler runs. A second handle on the socket, so that
/// clearing its readiness leaves hyper's alone.
struct Sender(TcpStream);

impl Sender {
    fn of(stream: &TcpStream) -> io::Result<Self> {
        let socket = stream.as_fd().try_clone_to_owned()?;
        TcpStream::from_std(socket.into()).map(Self)
    }

    async fn gone(&self) {
        while let Ok(ready) = self.0.ready(Interest::READABLE).await {
            if ready.is_read_closed() {
                return;
            }
            // Only clears the readiness, to wait for the next change.
            let _ = self.0.try_io(Interest::READABLE, || -> io::Result<()> {
                Err(io::ErrorKind::WouldBlock.into())
            });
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
        let sender = match Sender::of(&stream) {
            Ok(sender) => sender,
            Err(e) => {
                tracing::warn!(error = %e, "could not watch a connection, closing it");
                continue;
            }
        };
        let read = Arc::new(AtomicUsize::new(0));
        let io = TokioIo::new(Counted {
            stream,
            read: read.clone(),
        });
        let connection = http.serve_connection(io, TowerToHyperService::new(app.clone()));
        let connection = connections.watch(connection);
        let room = room.clone();
        tokio::spawn(async move {
            let mut connection = std::pin::pin!(connection);
            let ended = tokio::select! {
                biased;
                ended = &mut connection => ended,
                () = sender.gone() => {
                    let sent = read.load(Ordering::Relaxed) + sender.unread();
                    let Ok(_room) = room.try_acquire_many(sent.max(GONE_LEAST) as u32) else {
                        crate::metrics::capture_failed("sender_gone");
                        return;
                    };
                    connection.await
                }
            };
            // The sender's end of it: a reset, a cut body, bytes that are not HTTP.
            if let Err(e) = ended {
                tracing::debug!(error = %e, "connection ended with an error");
            }
        });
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
            Self::taking(Duration::from_millis(100)).await
        }

        async fn taking(time: Duration) -> Self {
            let handled = Arc::new(AtomicUsize::new(0));
            let count = handled.clone();
            let app = Router::new().route(
                "/",
                post(move |body: Bytes| async move {
                    tokio::time::sleep(time).await;
                    count.fetch_add(body.len(), Ordering::SeqCst);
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
        let server = Server::taking(Duration::from_secs(1)).await;
        let size = 1024 * 1024;
        let request = format!(
            "POST / HTTP/1.1\r\nhost: a\r\ncontent-length: {size}\r\n\r\n{}",
            "x".repeat(size)
        );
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
