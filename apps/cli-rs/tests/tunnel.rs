//! `whk tunnel --json`, end to end: the binary reads captures from a local
//! server that plays the request stream and delivers them to a local app.
//!
//! Run with: cargo test --test tunnel

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use futures::StreamExt;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
#[cfg(unix)]
use tokio::io::AsyncReadExt;
use tokio::io::{AsyncBufReadExt, BufReader, Lines};
use tokio::process::{Child, ChildStdout, Command};
use tokio::sync::{oneshot, watch};
use whk_tunnel::{EdgeMessage, mux, ws};

/// Only the interrupt test needs an app that never answers, and it is Unix's.
#[cfg(unix)]
const HANG: Duration = Duration::from_secs(3600);

/// The capture stream of an endpoint with `count` captures, one a millisecond.
#[derive(Default)]
struct Stream {
    count: usize,
    /// The n-th connection breaks after this many bytes.
    cuts: Vec<usize>,
    /// Say the endpoint was deleted once everything was sent.
    ends: bool,
    /// The captures are emails.
    emails: bool,
    /// Run with `--live`, against [`edge`].
    live: bool,
    /// The app answers calls to this path only after [`Tunnel::release`].
    /// (Emails all go to `/`.)
    holds: Option<&'static str>,
    /// From this connection on, the server accepts and never answers.
    silent_from: Option<usize>,
    /// The first connection is answered only once this says so.
    after: Option<oneshot::Receiver<()>>,
    connections: usize,
    /// Dropped once whk is done with the first connection.
    first: Option<oneshot::Sender<()>>,
}

async fn stream(
    State(stream): State<Arc<Mutex<Stream>>>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let (silent, after) = {
        let mut stream = stream.lock().unwrap();
        let silent = stream.silent_from.is_some_and(|n| stream.connections >= n);
        if silent {
            stream.connections += 1;
        }
        (silent, stream.after.take())
    };
    if silent {
        std::future::pending::<()>().await;
    }
    if let Some(after) = after {
        let _ = after.await;
    }
    let mut stream = stream.lock().unwrap();
    let since: usize = query.get("since").map_or(0, |since| {
        since.parse::<usize>().unwrap().saturating_sub(BASE)
    });
    let mut text = "event: connected\ndata: {}\n\n: keepalive\n\n".to_string();
    for i in since..stream.count {
        let mut capture = json!({
            "_id": format!("r{i}"), "endpointId": "ep", "method": "POST", "path": format!("/{i}"),
            "headers": {}, "body": "{}", "queryParams": {}, "ip": "192.0.2.1", "size": 2,
            "receivedAt": BASE + i,
        });
        if stream.emails {
            capture["method"] = "EMAIL".into();
            capture["kind"] = "email".into();
        }
        text.push_str(&format!("event: request\ndata: {capture}\n\n"));
    }
    let cut = stream.cuts.get(stream.connections).copied();
    stream.connections += 1;
    if let Some(cut) = cut {
        text.truncate(cut);
    } else if stream.ends {
        text.push_str("event: endpoint_deleted\ndata: {}\n\n");
    } else if stream.live && stream.connections == 1 {
        // The server's rotation: whk reads this far, then connects again.
        text.push_str("event: timeout\ndata: {}\n\n");
    }
    let first = stream.first.take();
    let sent = futures::stream::iter([Ok::<_, std::io::Error>(Bytes::from(text))]);
    let body = if cut.is_some() {
        let broken = futures::stream::iter([Err(std::io::Error::other("cut"))]);
        Body::from_stream(sent.chain(broken))
    } else {
        // Lives as long as whk keeps the connection.
        let open = futures::stream::once(async move {
            let _first = first;
            std::future::pending().await
        });
        Body::from_stream(sent.chain(open))
    };
    ([("content-type", "text/event-stream")], body).into_response()
}

/// The API renders each email before the tunnel posts it.
async fn render(Path(id): Path<String>) -> Response {
    let headers = json!({ "content-type": "application/json" });
    axum::Json(json!({ "format": "json", "method": "POST", "headers": headers, "body": id }))
        .into_response()
}

/// A capture as the API records it: the relay dealt with `r1` only.
async fn record(Path(id): Path<String>) -> Response {
    let mut record =
        json!({ "id": id, "endpointId": "ep", "method": "POST", "path": "/", "receivedAt": BASE });
    if id == "r1" {
        record["liveResponse"] = json!({
            "status": 200, "headers": {}, "body": "", "bodyTruncated": false,
            "bodyEncoding": "utf8", "ms": 3, "outcome": "answered",
        });
    }
    axum::Json(record).into_response()
}

/// A stand-in for the edge: opens the live relay, and closes it when `close`
/// says so.
async fn edge(close: oneshot::Receiver<()>) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let socket = tokio_tungstenite::accept_async_with_config(socket, Some(ws::config()))
            .await
            .unwrap();
        let (bytes, mut text) = ws::split(socket);
        let (_opener, _inbound, _task) = mux::spawn(bytes, yamux::Mode::Client);
        let ready = EdgeMessage::Ready {
            name: "acme".into(),
            url: "https://go.example.com/w/acme".into(),
            expires_at: None,
            expires_in: None,
            notice: false,
            password: false,
        };
        text.send(serde_json::to_string(&ready).unwrap()).await;
        close.await.unwrap();
        let reason = CLOSED.to_string();
        text.send(serde_json::to_string(&EdgeMessage::Closing { reason }).unwrap())
            .await;
        while text.incoming.recv().await.is_some() {}
    });
    port
}

/// Why [`edge`] closes the relay.
const CLOSED: &str = "you stopped it on webhooks.cc";

/// The first capture's time: later than any clock's, so a resume from the
/// server's own `Date` never skips one.
const BASE: usize = 4_000_000_000_000;

/// The local app: which captures it got, in order, and how many at once.
#[derive(Default)]
struct App {
    paths: Vec<String>,
    now: usize,
    most: usize,
}

async fn serve(app: Router) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    port
}

/// A running tunnel, in a home of its own so no saved login is read.
struct Tunnel {
    child: Child,
    lines: Lines<BufReader<ChildStdout>>,
    app: Arc<Mutex<App>>,
    /// Only the interrupt tests look at it, and they are Unix's.
    #[cfg_attr(not(unix), allow(dead_code))]
    source: Arc<Mutex<Stream>>,
    gate: watch::Sender<bool>,
    relay: Option<oneshot::Sender<()>>,
    /// Ends once whk is done with the first stream connection.
    first: oneshot::Receiver<()>,
    home: PathBuf,
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

impl Tunnel {
    /// `takes` is how long the app takes to answer the capture at a path.
    async fn start(mut source: Stream, args: &[&str], takes: fn(&str) -> Duration) -> Self {
        let app = Arc::new(Mutex::new(App::default()));
        let shared = app.clone();
        let (gate, open) = watch::channel(false);
        let holds = source.holds;
        let port = serve(Router::new().fallback(move |uri: Uri| {
            let app = shared.clone();
            let mut open = open.clone();
            async move {
                {
                    let mut app = app.lock().unwrap();
                    app.paths.push(uri.path().to_string());
                    app.now += 1;
                    app.most = app.most.max(app.now);
                }
                if holds == Some(uri.path()) {
                    let _ = open.wait_for(|open| *open).await;
                }
                tokio::time::sleep(takes(uri.path())).await;
                app.lock().unwrap().now -= 1;
                StatusCode::NO_CONTENT
            }
        }))
        .await;
        let mut args = args.to_vec();
        let mut relay = None;
        let mut tunnel_url = String::new();
        if source.live {
            args.push("--live");
            let (close, asked) = oneshot::channel();
            tunnel_url = format!("ws://127.0.0.1:{}", edge(asked).await);
            relay = Some(close);
        }
        let (held, first) = oneshot::channel();
        source.first = Some(held);
        let source = Arc::new(Mutex::new(source));
        let api = serve(
            Router::new()
                .route("/api/stream/{slug}", get(stream))
                .route(
                    "/api/endpoints",
                    post(|| async { axum::Json(json!({ "id": "ep", "slug": "acme" })) }),
                )
                // Deleting one never answers.
                .route(
                    "/api/endpoints/{slug}",
                    delete(|| async { std::future::pending::<StatusCode>().await }),
                )
                .route("/api/requests/{id}/render", post(render))
                .route("/api/requests/{id}", get(record))
                .with_state(source.clone()),
        )
        .await;
        // An ephemeral endpoint is made by the tunnel, not named to it.
        let named: &[&str] = match args.contains(&"--ephemeral") {
            true => &[],
            false => &["--endpoint", "acme"],
        };
        let home =
            std::env::temp_dir().join(format!("whk-tunnel-test-{:x}", rand::random::<u64>()));
        std::fs::create_dir_all(&home).unwrap();
        let api = format!("http://127.0.0.1:{api}");
        let mut child = Command::new(env!("CARGO_BIN_EXE_whk"))
            .args(["tunnel", &format!("127.0.0.1:{port}"), "--json"])
            .args(named)
            .args(args)
            .env("WHK_API_URL", &api)
            .env("WHK_WEBHOOK_URL", &api)
            .env("WHK_TUNNEL_URL", &tunnel_url)
            .env("WHK_AUTH", "key")
            .env("WHK_API_KEY", "whcc_test")
            .env("WHK_AGENT_FILE", home.join("agent.json"))
            .env("HOME", &home)
            .env("XDG_CONFIG_HOME", &home)
            .env("CI", "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        Self {
            child,
            lines,
            app,
            source,
            gate,
            relay,
            first,
            home,
        }
    }

    /// Lets the app answer.
    fn release(&self) {
        self.gate.send(true).unwrap();
    }

    /// The edge closes the live relay once whk has read all the stream had,
    /// and whk has the time to hear of it.
    async fn close_relay(&mut self) {
        tokio::time::timeout(Duration::from_secs(20), &mut self.first)
            .await
            .expect("whk did not read the stream to its end")
            .unwrap_err();
        self.relay.take().unwrap().send(()).unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
    }

    async fn next(&mut self) -> Option<Value> {
        let line = tokio::time::timeout(Duration::from_secs(20), self.lines.next_line())
            .await
            .expect("whk went quiet")
            .unwrap()?;
        Some(serde_json::from_str(&line).unwrap())
    }

    /// `--live` with webhooks the relay does not carry: `source`'s stream
    /// starts once the relay is up, and the relay closes once it was read.
    async fn start_uncarried(mut source: Stream, takes: fn(&str) -> Duration) -> Self {
        let (up, after) = oneshot::channel();
        source.live = true;
        source.after = Some(after);
        let mut tunnel = Self::start(source, &[], takes).await;
        assert_eq!(tunnel.next().await.unwrap()["event"], "started");
        assert_eq!(tunnel.next().await.unwrap()["event"], "live_connected");
        up.send(()).unwrap();
        tunnel.close_relay().await;
        tunnel
    }

    /// Everything it prints until it ends, which it does with status 0.
    async fn rest(&mut self) -> Vec<Value> {
        let mut events = Vec::new();
        while let Some(event) = self.next().await {
            events.push(event);
        }
        assert!(self.child.wait().await.unwrap().success());
        events
    }

    /// The deliveries it prints until it ends, which it does with status 0.
    async fn deliveries(&mut self) -> Vec<Value> {
        let mut deliveries = Vec::new();
        while let Some(event) = self.next().await {
            if event["event"] == "forwarded" {
                deliveries.push(event);
            }
        }
        assert!(self.child.wait().await.unwrap().success());
        deliveries
    }

    /// Resolves once the app has `count` calls.
    async fn called(&self, count: usize) {
        let until = Instant::now() + Duration::from_secs(20);
        while self.app.lock().unwrap().paths.len() < count {
            assert!(Instant::now() < until, "the app was not called");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
}

#[cfg(unix)]
impl Tunnel {
    fn interrupt(&self) {
        let pid = i32::try_from(self.child.id().unwrap()).unwrap();
        // SAFETY: a signal to the child this test started and still holds.
        assert_eq!(unsafe { libc::kill(pid, libc::SIGINT) }, 0);
    }
}

fn paths(range: std::ops::Range<usize>) -> Vec<String> {
    range.map(|i| format!("/{i}")).collect()
}

fn names(events: &[Value]) -> Vec<&str> {
    events
        .iter()
        .map(|event| event["event"].as_str().unwrap())
        .collect()
}

fn printed(deliveries: &[Value]) -> Vec<String> {
    deliveries
        .iter()
        .map(|event| event["path"].as_str().unwrap().to_string())
        .collect()
}

/// The default: the next capture goes out once the app answered the one
/// before, and the lines come in the same order.
#[tokio::test]
async fn captures_are_delivered_one_at_a_time_in_order() {
    let source = Stream {
        count: 30,
        ends: true,
        ..Stream::default()
    };
    // The earlier ones are the slower ones, so any overtaking would show.
    let mut tunnel = Tunnel::start(source, &[], |path| {
        let i: u64 = path[1..].parse().unwrap();
        Duration::from_millis(30u64.saturating_sub(i))
    })
    .await;
    let deliveries = tunnel.deliveries().await;
    let app = tunnel.app.lock().unwrap();
    assert_eq!(app.paths, paths(0..30));
    assert_eq!(app.most, 1);
    assert_eq!(printed(&deliveries), paths(0..30));
}

/// One slow answer holds up nothing else, no more than N go out at once,
/// and what is on its way is finished before the tunnel ends.
#[tokio::test]
async fn concurrency_delivers_up_to_n_at_once() {
    let source = Stream {
        count: 40,
        ends: true,
        holds: Some("/0"),
        ..Stream::default()
    };
    let mut tunnel = Tunnel::start(source, &["--concurrency", "4"], |_| {
        Duration::from_millis(10)
    })
    .await;
    // The first gets its answer only once every other one has its line.
    let mut deliveries = Vec::new();
    while deliveries.len() < 39 {
        let event = tunnel.next().await.unwrap();
        if event["event"] == "forwarded" {
            deliveries.push(event);
        }
    }
    assert!(!printed(&deliveries).contains(&"/0".to_string()));
    tunnel.release();
    assert_eq!(printed(&tunnel.deliveries().await), ["/0"]);
    let app = tunnel.app.lock().unwrap();
    assert_eq!(app.most, 4);
    let mut got = app.paths.clone();
    got.sort_by_key(|path| path[1..].parse::<usize>().unwrap());
    assert_eq!(got, paths(0..40));
}

/// The stream breaks twice, inside an event: the captures it had not sent
/// come again, and none goes to the app twice.
#[tokio::test]
async fn a_dropped_stream_loses_and_repeats_nothing() {
    for args in [&[][..], &["--concurrency", "8"]] {
        let source = Stream {
            count: 60,
            cuts: vec![4_000, 5_000],
            ends: true,
            ..Stream::default()
        };
        let mut tunnel = Tunnel::start(source, args, |_| Duration::from_millis(5)).await;
        let mut lines = printed(&tunnel.deliveries().await);
        let mut got = tunnel.app.lock().unwrap().paths.clone();
        if !args.is_empty() {
            for list in [&mut lines, &mut got] {
                list.sort_by_key(|path| path[1..].parse::<usize>().unwrap());
            }
        }
        assert_eq!(got, paths(0..60), "{args:?}");
        assert_eq!(lines, paths(0..60), "{args:?}");
    }
}

/// Ctrl+C ends the tunnel while the app hangs, and says which deliveries it
/// cut short.
#[cfg(unix)]
#[tokio::test]
async fn an_interrupt_does_not_wait_for_the_app() {
    for (args, running) in [(&[][..], 1), (&["--concurrency", "3"], 3)] {
        let source = Stream {
            count: 10,
            ..Stream::default()
        };
        let mut tunnel = Tunnel::start(source, args, |_| HANG).await;
        tunnel.called(running).await;
        let asked = Instant::now();
        tunnel.interrupt();
        let deliveries = tunnel.deliveries().await;
        assert!(asked.elapsed() < Duration::from_secs(5), "{args:?}");
        assert_eq!(deliveries.len(), running);
        for event in &deliveries {
            assert_eq!(event["success"], false);
            assert_eq!(event["error"], "tunnel stopped before the app answered");
        }
        assert_eq!(tunnel.app.lock().unwrap().paths.len(), running);
    }
}

/// `--live`: the relay closes while the app works on an email. The email
/// behind it still goes out, word that the endpoint was deleted is passed
/// on, and why the relay stopped is the last line.
#[tokio::test]
async fn a_closing_relay_leaves_nothing_behind() {
    for (args, ends) in [
        (&[][..], false),
        // The deletion waits behind the emails, unread.
        (&[], true),
        // Both emails are on their way, and the deletion was read already.
        (&["--concurrency", "3"], true),
    ] {
        let source = Stream {
            count: 2,
            ends,
            emails: true,
            live: true,
            holds: Some("/"),
            ..Stream::default()
        };
        let mut tunnel = Tunnel::start(source, args, |_| Duration::ZERO).await;
        tunnel.called(if args.is_empty() { 1 } else { 2 }).await;
        tunnel.close_relay().await;
        tunnel.release();
        let events = tunnel.rest().await;
        let names = names(&events);
        let mut expected = vec![
            "started",
            "live_connected",
            "notice",
            "forwarded",
            "forwarded",
        ];
        if ends {
            expected.push("endpoint_deleted");
        }
        expected.push("live_stopped");
        assert_eq!(names, expected, "{args:?}");
        let notice = events[2]["text"].as_str().unwrap();
        assert!(notice.contains("Ctrl+C"), "{notice}");
        assert_eq!(events.last().unwrap()["reason"], CLOSED);
        assert!(events[3..5].iter().all(|event| event["success"] == true));
        assert_eq!(tunnel.app.lock().unwrap().paths.len(), 2);
    }
}

/// `--live`: webhooks the relay had not carried when it closed go to the app
/// from the stream, except one the API says it dealt with.
#[tokio::test]
async fn a_closing_relay_hands_over_what_it_did_not_carry() {
    let source = Stream {
        count: 3,
        ..Stream::default()
    };
    let mut tunnel = Tunnel::start_uncarried(source, |_| Duration::ZERO).await;
    let events = tunnel.rest().await;
    let expected = ["notice", "forwarded", "forwarded", "live_stopped"];
    assert_eq!(names(&events), expected);
    assert_eq!(printed(&events[1..3]), ["/0", "/2"]);
    assert_eq!(tunnel.app.lock().unwrap().paths, ["/0", "/2"]);
}

/// `--live`: Ctrl+C after the relay closed names the webhooks it left, not
/// only the one the app is working on.
#[cfg(unix)]
#[tokio::test]
async fn an_interrupt_names_what_a_closed_relay_left() {
    let source = Stream {
        count: 3,
        ..Stream::default()
    };
    let mut tunnel = Tunnel::start_uncarried(source, |_| HANG).await;
    tunnel.called(1).await;
    tunnel.interrupt();
    let deliveries = tunnel.deliveries().await;
    assert_eq!(printed(&deliveries), ["/0", "/2"]);
    assert!(deliveries.iter().all(|event| event["success"] == false));
    let error = &deliveries[1]["error"];
    assert_eq!(error, "tunnel stopped before this was sent to the app");
}

/// `--live`: Ctrl+C after the relay closed also names what the stream had
/// brought and nothing had read yet.
#[cfg(unix)]
#[tokio::test]
async fn an_interrupt_names_what_was_not_read_yet() {
    let source = Stream {
        count: 5,
        emails: true,
        live: true,
        holds: Some("/"),
        ..Stream::default()
    };
    let mut tunnel = Tunnel::start(source, &[], |_| Duration::ZERO).await;
    tunnel.called(1).await;
    tunnel.close_relay().await;
    tunnel.interrupt();
    let deliveries = tunnel.deliveries().await;
    assert_eq!(printed(&deliveries), paths(0..5));
    assert!(deliveries.iter().all(|event| event["success"] == false));
}

/// Ctrl+C works after the relay closed while the stream is connecting again
/// to a server that does not answer. With nothing left, no notice says so.
#[cfg(unix)]
#[tokio::test]
async fn an_interrupt_does_not_wait_for_a_reconnect() {
    let source = Stream {
        live: true,
        cuts: vec![30],
        silent_from: Some(1),
        ..Stream::default()
    };
    let mut tunnel = Tunnel::start(source, &[], |_| Duration::ZERO).await;
    let until = Instant::now() + Duration::from_secs(20);
    while tunnel.source.lock().unwrap().connections < 2 {
        assert!(Instant::now() < until, "whk did not connect again");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    tunnel.relay.take().unwrap().send(()).unwrap();
    loop {
        let event = tunnel.next().await.unwrap();
        assert_ne!(event["event"], "notice");
        if event["event"] == "live_stopped" {
            break;
        }
    }
    let asked = Instant::now();
    tunnel.interrupt();
    assert!(tunnel.rest().await.is_empty());
    assert!(asked.elapsed() < Duration::from_secs(5));
}

/// Ctrl+C with `--ephemeral` waits a few seconds for the endpoint's delete,
/// not for as long as a request may take, and names what it left.
#[cfg(unix)]
#[tokio::test]
async fn an_interrupt_does_not_wait_long_for_the_delete() {
    let source = Stream::default();
    let mut tunnel = Tunnel::start(source, &["--ephemeral"], |_| Duration::ZERO).await;
    assert_eq!(tunnel.next().await.unwrap()["event"], "started");
    // Past the start, so that the signal is not the default one.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let asked = Instant::now();
    tunnel.interrupt();
    let mut said = String::new();
    let mut stderr = tunnel.child.stderr.take().unwrap();
    stderr.read_to_string(&mut said).await.unwrap();
    assert!(asked.elapsed() < Duration::from_secs(20));
    assert!(tunnel.child.wait().await.unwrap().success());
    assert!(said.contains("Could not delete endpoint acme"), "{said}");
    assert!(said.contains("whk delete acme --yes"), "{said}");
}

#[test]
fn concurrency_takes_1_to_100() {
    for value in ["0", "101", "many"] {
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_whk"))
            .args(["tunnel", "3000", "--concurrency", value])
            .env("CI", "1")
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{value}");
    }
}
