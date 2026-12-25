//! `whk tunnel --json`, end to end: the binary reads captures from a local
//! server that plays the request stream and delivers them to a local app.
//!
//! Run with: cargo test --test tunnel

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{Query, State};
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use futures::StreamExt;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;
use tokio::io::{AsyncBufReadExt, BufReader, Lines};
use tokio::process::{Child, ChildStdout, Command};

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
    connections: usize,
}

async fn stream(
    State(stream): State<Arc<Mutex<Stream>>>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let mut stream = stream.lock().unwrap();
    let since: usize = query.get("since").map_or(0, |since| {
        since.parse::<usize>().unwrap().saturating_sub(BASE)
    });
    let mut text = "event: connected\ndata: {}\n\n: keepalive\n\n".to_string();
    for i in since..stream.count {
        let capture = json!({
            "_id": format!("r{i}"), "endpointId": "ep", "method": "POST", "path": format!("/{i}"),
            "headers": {}, "body": "{}", "queryParams": {}, "ip": "192.0.2.1", "size": 2,
            "receivedAt": BASE + i,
        });
        text.push_str(&format!("event: request\ndata: {capture}\n\n"));
    }
    let cut = stream.cuts.get(stream.connections).copied();
    stream.connections += 1;
    if let Some(cut) = cut {
        text.truncate(cut);
    } else if stream.ends {
        text.push_str("event: endpoint_deleted\ndata: {}\n\n");
    }
    let sent = futures::stream::iter([Ok::<_, std::io::Error>(Bytes::from(text))]);
    let body = if cut.is_some() {
        let broken = futures::stream::iter([Err(std::io::Error::other("cut"))]);
        Body::from_stream(sent.chain(broken))
    } else {
        Body::from_stream(sent.chain(futures::stream::pending()))
    };
    ([("content-type", "text/event-stream")], body).into_response()
}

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
    home: PathBuf,
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

impl Tunnel {
    /// `takes` is how long the app takes to answer the capture at a path.
    async fn start(source: Stream, args: &[&str], takes: fn(&str) -> Duration) -> Self {
        let app = Arc::new(Mutex::new(App::default()));
        let shared = app.clone();
        let port = serve(Router::new().fallback(move |uri: Uri| {
            let app = shared.clone();
            async move {
                {
                    let mut app = app.lock().unwrap();
                    app.paths.push(uri.path().to_string());
                    app.now += 1;
                    app.most = app.most.max(app.now);
                }
                tokio::time::sleep(takes(uri.path())).await;
                app.lock().unwrap().now -= 1;
                StatusCode::NO_CONTENT
            }
        }))
        .await;
        let api = serve(
            Router::new()
                .route("/api/stream/{slug}", get(stream))
                .with_state(Arc::new(Mutex::new(source))),
        )
        .await;
        let home =
            std::env::temp_dir().join(format!("whk-tunnel-test-{:x}", rand::random::<u64>()));
        std::fs::create_dir_all(&home).unwrap();
        let api = format!("http://127.0.0.1:{api}");
        let mut child = Command::new(env!("CARGO_BIN_EXE_whk"))
            .args(["tunnel", &format!("127.0.0.1:{port}"), "--endpoint", "acme"])
            .args(["--json"])
            .args(args)
            .env("WHK_API_URL", &api)
            .env("WHK_WEBHOOK_URL", &api)
            .env("WHK_AUTH", "key")
            .env("WHK_API_KEY", "whcc_test")
            .env("WHK_AGENT_FILE", home.join("agent.json"))
            .env("HOME", &home)
            .env("XDG_CONFIG_HOME", &home)
            .env("CI", "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        Self {
            child,
            lines,
            app,
            home,
        }
    }

    async fn next(&mut self) -> Option<Value> {
        let line = tokio::time::timeout(Duration::from_secs(20), self.lines.next_line())
            .await
            .expect("whk went quiet")
            .unwrap()?;
        Some(serde_json::from_str(&line).unwrap())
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
    #[cfg(unix)]
    async fn called(&self, count: usize) {
        let until = Instant::now() + Duration::from_secs(20);
        while self.app.lock().unwrap().paths.len() < count {
            assert!(Instant::now() < until, "the app was not called");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
}

fn paths(range: std::ops::Range<usize>) -> Vec<String> {
    range.map(|i| format!("/{i}")).collect()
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
        ..Stream::default()
    };
    let mut tunnel = Tunnel::start(source, &["--concurrency", "4"], |path| {
        Duration::from_millis(if path == "/0" { 1500 } else { 10 })
    })
    .await;
    let mut deliveries = tunnel.deliveries().await;
    assert_eq!(deliveries.pop().unwrap()["path"], "/0");
    let app = tunnel.app.lock().unwrap();
    assert_eq!(app.most, 4);
    let mut got = app.paths.clone();
    got.sort_by_key(|path| path[1..].parse::<usize>().unwrap());
    assert_eq!(got, paths(0..40));
    assert_eq!(deliveries.len(), 39);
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
        let pid = i32::try_from(tunnel.child.id().unwrap()).unwrap();
        let asked = Instant::now();
        // SAFETY: a signal to the child this test started and still holds.
        assert_eq!(unsafe { libc::kill(pid, libc::SIGINT) }, 0);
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
