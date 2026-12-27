//! webhooks-edge: the tunnel service behind `whk share` and
//! `whk tunnel --live`.
//!
//! One plain-HTTP listener (TLS ends at the Caddy in front) serves two
//! kinds of request, told apart by host:
//!
//! - `<name>.sharehooks.cc`: a visitor. The request goes down the tunnel of
//!   the share with that name, as a new yamux stream the CLI pipes to its
//!   local port. The bare domain sends visitors to the docs.
//! - anything else, at [`CONNECT_PATH`]: `whk share` or `whk tunnel --live`
//!   opening a tunnel, after the web app says it may (see `web.rs`).
//!
//! A second listener (relay.rs), on the private network only, takes the
//! receiver's captures for endpoints with a live session and sends them
//! down that session's tunnel.

mod accept;
mod access_log;
mod config;
mod content;
mod control;
mod debugger;
mod decode;
mod door;
mod gate;
mod held;
mod inject;
mod limits;
mod line;
mod meter;
mod notice;
mod observability;
mod pace;
mod pages;
mod posthog;
mod registry;
mod relay;
mod slow;
mod turns;
mod web;
mod words;

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use http::{HeaderMap, HeaderValue, Method, Request, Response, StatusCode, header};
use http_body_util::{BodyExt, Either, Empty, Full, Limited, combinators::BoxBody};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::upgrade::OnUpgrade;
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::net::TcpListener;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::Role;
use tracing_subscriber::EnvFilter;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use whk_tunnel::{
    CONNECT_PATH, EdgeMessage, HEADER_CLIENT, HEADER_ENDPOINT, HEADER_INSTANCE, HEADER_KIND,
    HEADER_NAME, HEADER_NOTHING_LISTENING, HEADER_PASSWORD, HEADER_PORT, mux, splice, ws,
};

use config::Config;
use registry::{Opening, Registry, Session};
use web::{Opened, Web};

/// Any body the edge sends: its own pages, or the laptop's, cut off at
/// [`content::MAX_RESPONSE`] (hence the boxed error).
pub type Body = BoxBody<Bytes, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Clone)]
pub struct State {
    config: Arc<Config>,
    access: access_log::AccessLog,
    web: Web,
    registry: Registry,
    connects: Arc<limits::ConnectLimits>,
    /// What each share sends visitors, and who is past their allowance
    /// (meter.rs).
    meter: Arc<meter::Meter>,
    /// The answers held up for visitors who fell behind (held.rs).
    held: Arc<held::Held>,
    /// Pages being decoded at once (decode.rs).
    decodes: Arc<decode::Decodes>,
    /// Requests waiting for their turn (turns.rs).
    waiting: Arc<limits::Streams>,
    /// Visitors' streams in flight, every account's (limits.rs, EDGE_STREAMS).
    streams: Arc<limits::Streams>,
}

fn main() -> anyhow::Result<()> {
    // Error reporting first, before the runtime starts its threads, so they and the
    // panic hook see the client. Dropping the guard at the end sends what is
    // queued.
    let _posthog = observability::init();
    tracing_subscriber::registry()
        .with(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        // Colours for a terminal, plain text for the journal.
        .with(
            tracing_subscriber::fmt::layer()
                .with_ansi(std::io::IsTerminal::is_terminal(&std::io::stdout())),
        )
        .with(posthog::layer())
        .init();
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(run())
}

async fn run() -> anyhow::Result<()> {
    let open_files = accept::raise_open_files();
    let config = Config::from_env()?;
    let words = words::load(config.words_file.as_deref())?;
    pages::set_app_url(&config.app_url);
    let web = Web::new(&config);
    let held = held::Held::new(config.held_up_max);
    let state = State {
        access: access_log::AccessLog::open(config.access_log_dir.clone()),
        web,
        registry: Registry::new(config.pace, held.clone()),
        held,
        config: Arc::new(config),
        connects: Arc::default(),
        meter: Arc::default(),
        decodes: Arc::default(),
        waiting: Arc::new(limits::Streams::new(turns::WAITING)),
        streams: Arc::new(limits::Streams::new(limits::EDGE_STREAMS)),
    };
    // Before listening: the start closes every share the web app had open,
    // which must not include ones opened here.
    state.web.started().await;
    let control = state.clone();
    tokio::spawn(async move {
        if let Err(e) = control::serve(control).await {
            tracing::error!(error = %e, "control listener failed");
        }
    });
    tokio::spawn(control::sync(state.clone()));
    if let Some(address) = state.config.relay_listen {
        let relaying = state.clone();
        tokio::spawn(async move {
            if let Err(e) = relay::serve(relaying, address).await {
                tracing::error!(error = %e, "relay listener failed");
            }
        });
    }
    let listener = listen(state.config.listen)?;
    tracing::info!(
        listen = %state.config.listen,
        previews = %state.config.preview_domain,
        relay = ?state.config.relay_listen,
        pace = ?state.config.pace,
        held_up_max = state.config.held_up_max,
        words,
        open_files,
        "edge up"
    );

    let stopping = stop_signal();
    tokio::pin!(stopping);
    let mut failures = accept::Failures::new("visitors");
    loop {
        let accepted = tokio::select! {
            accepted = listener.accept() => accepted,
            () = &mut stopping => {
                // What visitors took since the last sync is not lost to a
                // restart or a deploy.
                tracing::info!("stopping: handing over the last counts");
                control::last_sync(&state).await;
                return Ok(());
            }
        };
        let (stream, remote) = match accepted {
            Ok(accepted) => accepted,
            Err(e) => {
                failures.failed(&e).await;
                continue;
            }
        };
        no_delay(&stream);
        tokio::spawn(serve(state.clone(), stream, remote));
    }
}

/// Serves one connection. It is watched once it serves a visitor: counted
/// among the answers held up when it falls behind, closed when it takes
/// nothing.
async fn serve(state: State, stream: tokio::net::TcpStream, remote: SocketAddr) {
    let conn = Arc::new(held::Conn::of(&stream));
    let stream = held::Watched::new(stream, conn.clone(), state.held.clone());
    let service = service_fn(move |req| {
        let state = state.clone();
        let conn = conn.clone();
        async move { Ok::<_, Infallible>(handle(state, req, remote, conn).await) }
    });
    let _ = server()
        .serve_connection(TokioIo::new(stream), service)
        .with_upgrades()
        .await;
}

/// The kernel's send buffer for each connection (it doubles this for its
/// own bookkeeping). Linux grows one up to 4 MiB for a reader that went
/// slow, and the container's memory counts it; next to Caddy on the same
/// host, this much keeps any one connection at full speed.
const SEND_BUFFER: u32 = 64 * 1024;
/// The same for the receive buffer, which holds what is not read yet of a
/// request's body.
const RECV_BUFFER: u32 = 32 * 1024;

/// The visitors' and tunnels' listener; what it accepts inherits its
/// buffers.
fn listen(address: SocketAddr) -> std::io::Result<TcpListener> {
    let socket = if address.is_ipv4() {
        tokio::net::TcpSocket::new_v4()?
    } else {
        tokio::net::TcpSocket::new_v6()?
    };
    socket.set_reuseaddr(true)?;
    socket.set_send_buffer_size(SEND_BUFFER)?;
    socket.set_recv_buffer_size(RECV_BUFFER)?;
    socket.bind(address)?;
    socket.listen(1024)
}

/// What hyper may hold for one visitor's request on each side of the edge
/// (its default is about 400 KiB): what a slow visitor's answer piles up
/// here, besides the tunnel stream's window (mux.rs). Also the most a
/// request's or an answer's head may be, give or take a read: more than
/// the 16 KiB Node's servers take.
const BUFFER: usize = 32 * 1024;

/// How a visitor's or a tunnel's connection is served.
fn server() -> http1::Builder {
    let mut builder = http1::Builder::new();
    builder
        // A visitor gets 20 seconds to send its headers (hyper only keeps
        // that timeout with a timer), on a new connection or an idle one.
        .timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(20))
        .max_buf_size(BUFFER);
    builder
}

/// Small writes go out at once. With Nagle's algorithm a tunnel's yamux
/// frames (a header and its body are two writes) and a visitor's chunks
/// waited for the peer's delayed ACK: some 40 ms a request.
fn no_delay(stream: &tokio::net::TcpStream) {
    if let Err(e) = stream.set_nodelay(true) {
        tracing::debug!(error = %e, "TCP_NODELAY not set");
    }
}

/// Ctrl-C, or the SIGTERM Docker sends to stop the container.
async fn stop_signal() {
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .expect("a SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
}

/// Previews on sharehooks.cc stay out of search results: what people share
/// there is theirs, often unfinished, and is not ours to have indexed under
/// our name. A header, since a preview's robots.txt is the shared site's
/// own.
fn keep_out_of_search(headers: &mut http::HeaderMap) {
    headers.insert(
        http::HeaderName::from_static("x-robots-tag"),
        http::HeaderValue::from_static("noindex, nofollow"),
    );
}

async fn handle(
    state: State,
    req: Request<Incoming>,
    remote: SocketAddr,
    conn: Arc<held::Conn>,
) -> Response<Body> {
    let host = host_of(req.headers(), req.uri());
    // A preview's every path is the shared site's, the health one included.
    let name = state.config.name_of(&host);
    if let Some(name) = name.or_else(|| state.registry.name_at(&host)) {
        conn.serves_visitors();
        let address = visitor_address(req.headers(), remote);
        let key = visitor_key(&address);
        let session = state.registry.get(&name);
        let asked = meter::Asked::of(&state.meter, &req, &key);
        let entry = access_log::Entry::of(&req, &host, address);
        let owner = session.map(|s| meter::Owner {
            id: s.id.clone(),
            user_id: s.user_id.clone(),
        });
        let access = state.access.clone();
        let meter = state.meter.clone();
        let mut response = proxy(state, req, name, host, remote, conn).await;
        keep_out_of_search(response.headers_mut());
        // What a case needs is what reached a share: a name nothing is
        // shared under, or a visitor turned away by the limits, is only
        // sampled (access_log.rs).
        let turned_away = response
            .extensions()
            .get::<meter::OwnPage>()
            .is_some_and(|p| p.0 == pages::TOO_MANY);
        let reach = match &owner {
            Some(owner) if !turned_away => access_log::Reach::Share(owner.user_id.clone()),
            _ => access_log::Reach::Elsewhere,
        };
        access.record(
            entry.answered(
                &response,
                owner.as_ref().map(|o| (o.id.as_str(), o.user_id.as_str())),
            ),
            reach,
        );
        return match owner {
            Some(owner) => meter::Metered::wrap(meter, owner, asked, response),
            None => response,
        };
    }
    // Not a visitor's: a connection Caddy reuses is no longer watched as
    // one (held.rs).
    conn.serves_no_visitor();
    // The bare preview domain is no preview: it points at the docs. The tag
    // names sharehooks.cc as where the visit came from, which the redirect
    // alone does not, so scanners checking the domain do not count as direct
    // visits to the docs.
    if state.config.is_bare_domain(&host) {
        return redirect(&format!(
            "{}/docs/share?utm_source=sharehooks.cc",
            state.config.app_url
        ));
    }
    if req.uri().path() == pages::SAMPLE_PATH {
        return pages::notice_sample(&state.config.preview_domain, &state.config.app_url);
    }
    // For the box's own checks only (a container name, an address,
    // localhost), never on a public name such as tunnel.webhooks.cc.
    if req.uri().path() == "/__edge/health" && internal_host(&host) {
        return Response::new(pages::full(format!(
            "ok, {} shares\n",
            state.registry.len()
        )));
    }
    if req.uri().path() == HEALTH_PATH {
        return health(&state);
    }
    if req.uri().path() == CONNECT_PATH {
        return connect(state, req, remote).await;
    }
    // Most likely a customer's own domain with no share open since the edge
    // started (registry.rs).
    let page = format!("{}://{host}/", state.config.public_scheme);
    pages::nothing_shared(&host, &report_url(&state.config.app_url, &page))
}

/// The public health check on the control host (tunnel.webhooks.cc), for
/// the status page. Never under a preview name, where every path is the
/// shared site's.
const HEALTH_PATH: &str = "/v1/health";

/// Healthy while the edge has heard from the web app lately: without it
/// no share or live session opens, however well the edge itself runs.
/// Says nothing about shares, unlike /__edge/health.
fn health(state: &State) -> Response<Body> {
    let fresh = state
        .web
        .since_sync()
        // Five rounds: a web deploy's restart passes without a flap.
        .is_some_and(|ago| ago <= state.config.sync_every * 5);
    let (status, body) = if fresh {
        (StatusCode::OK, r#"{"status":"ok"}"#)
    } else {
        // 503, not 502: Cloudflare passes it through with this body.
        (
            StatusCode::SERVICE_UNAVAILABLE,
            r#"{"status":"unavailable","reason":"The tunnel has not reached webhooks.cc lately."}"#,
        )
    };
    meter::own_page(
        Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CACHE_CONTROL, "no-store")
            .body(pages::full(body))
            .unwrap(),
        meter::INTERNAL,
    )
}

/// Whether a Host names the box from inside: an address, `localhost`, or a
/// bare name with no dot (a container's, `edge:4000`), never a public name.
fn internal_host(host: &str) -> bool {
    let bare = host
        .strip_prefix('[')
        .and_then(|h| h.split_once(']').map(|(ip, _)| ip))
        .unwrap_or_else(|| host.rsplit_once(':').map_or(host, |(h, _)| h));
    bare.parse::<std::net::IpAddr>().is_ok()
        || bare.eq_ignore_ascii_case("localhost")
        || (!bare.is_empty() && !bare.contains('.'))
}

fn host_of(headers: &HeaderMap, uri: &http::Uri) -> String {
    headers
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .map(str::to_string)
        .or_else(|| uri.authority().map(|a| a.to_string()))
        .unwrap_or_default()
        .to_lowercase()
}

pub(crate) fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

// The tunnel --------------------------------------------------------------

async fn connect(state: State, mut req: Request<Incoming>, remote: SocketAddr) -> Response<Body> {
    let headers = req.headers();
    let address = visitor_address(headers, remote);
    let network = visitor_key(&address);
    if !state.connects.allow(&network, Instant::now()) {
        // A server error, so the CLI waits and tries again.
        return pages::refused(503, "Too many tunnel connections from your network.");
    }
    let upgrade_ok =
        header_str(headers, "upgrade").is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
    let Some(key) = header_str(headers, "sec-websocket-key").map(str::to_string) else {
        return pages::refused(400, "This is the webhooks.cc tunnel. Use `whk share`.");
    };
    if !upgrade_ok {
        return pages::refused(400, "This is the webhooks.cc tunnel. Use `whk share`.");
    }
    let Some(api_key) = header_str(headers, "authorization")
        .and_then(|a| a.strip_prefix("Bearer "))
        .map(str::to_string)
    else {
        return pages::refused(401, "Run `whk auth login` first.");
    };
    let Some(port) = header_str(headers, HEADER_PORT).and_then(|p| p.parse::<u16>().ok()) else {
        return pages::refused(400, "Say which local port to share.");
    };
    let live = match header_str(headers, HEADER_KIND) {
        None | Some("share") => false,
        Some("live") => true,
        Some(_) => return pages::refused(400, "Unknown kind of tunnel. Run `whk update`."),
    };
    let endpoint = header_str(headers, HEADER_ENDPOINT).map(str::to_string);
    if live && endpoint.is_none() {
        return pages::refused(400, "Say which endpoint the live tunnel is for.");
    }
    let name = header_str(headers, HEADER_NAME).map(str::to_string);
    // A run id, so a stop the CLI misses sticks across its reconnects.
    let Some(instance) = header_str(headers, HEADER_INSTANCE).map(str::to_string) else {
        return pages::refused(426, "This version of whk is too old. Run `whk update`.");
    };
    // Only a short one that looks like the CLI's: the web app keeps it in
    // the audit trail.
    let user_agent = header_str(headers, "user-agent")
        .filter(|ua| ua.len() <= 64 && ua.starts_with("whk-cli/"))
        .map(str::to_string);
    let client = header_str(headers, HEADER_CLIENT)
        .unwrap_or("an unnamed computer")
        .to_string();
    let password = match header_str(headers, HEADER_PASSWORD) {
        None => None,
        Some(hex_text) => match hex::decode(hex_text)
            .ok()
            .and_then(|b| String::from_utf8(b).ok())
        {
            Some(password) => Some(password),
            None => {
                return pages::refused(400, "The password could not be read. Run `whk update`.");
            }
        },
    };
    if live && password.is_some() {
        return pages::refused(400, "A live tunnel takes no password.");
    }

    let opened = match state
        .web
        .open(&web::OpenRequest {
            api_key: &api_key,
            name: name.as_deref(),
            client: &client,
            instance: Some(&instance),
            address: &address,
            password: password.as_deref(),
            kind: if live { "live" } else { "share" },
            endpoint: endpoint.as_deref(),
            user_agent: user_agent.as_deref(),
        })
        .await
    {
        Ok(opened) => opened,
        Err(refused) => return pages::refused(refused.status, &refused.error),
    };
    if live && opened.endpoint_id.is_none() {
        tracing::error!("the web app opened a live tunnel without its endpoint");
        state
            .web
            .closed(&opened.share_id, "no endpoint for the live tunnel")
            .await;
        return pages::refused(503, "webhooks.cc answered oddly. Try again in a moment.");
    }
    // A share never carries an endpoint, whatever the web app said.
    let opened = if live {
        opened
    } else {
        Opened {
            endpoint_id: None,
            ..opened
        }
    };

    let upgrade = hyper::upgrade::on(&mut req);
    tokio::spawn(run_session(state, upgrade, opened, port, instance));

    Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, "websocket")
        .header(
            header::SEC_WEBSOCKET_ACCEPT,
            derive_accept_key(key.as_bytes()),
        )
        .body(empty())
        .unwrap()
}

async fn run_session(state: State, upgrade: OnUpgrade, opened: Opened, port: u16, run: String) {
    let upgraded = match upgrade.await {
        Ok(upgraded) => upgraded,
        Err(e) => {
            tracing::warn!(error = %e, "tunnel upgrade failed");
            state.web.closed(&opened.share_id, "upgrade failed").await;
            return;
        }
    };
    let socket =
        WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, Some(ws::config()))
            .await;
    let (bytes, mut text) = ws::split(socket);
    text.incoming.close();
    let (opener, inbound, mut mux_task) = mux::spawn(bytes, yamux::Mode::Client);
    // The CLI has nothing to open towards the edge or to say to it: its
    // streams are reset and its text dropped at once, never buffered.
    drop(inbound);

    let ready = EdgeMessage::Ready {
        name: opened.name.clone(),
        url: opened.url.clone(),
        expires_at: opened.expires_at.clone(),
        expires_in: opened.expires_in,
        notice: opened.notice,
        password: opened.gate.is_some(),
    };
    text.send(serde_json::to_string(&ready).unwrap()).await;

    let session = Arc::new(Session::new(
        Opening {
            share_id: opened.share_id.clone(),
            user_id: opened.user_id.clone(),
            name: opened.name.clone(),
            port,
            endpoint_id: opened.endpoint_id.clone(),
            // A live session's traffic never meets the door (relay.rs).
            notice: opened.notice && opened.endpoint_id.is_none(),
            gate: opened.gate.clone().filter(|_| opened.endpoint_id.is_none()),
            run: run.clone(),
        },
        opener,
        text.sender(),
        state.registry.account(&opened.user_id),
    ));
    match state.registry.insert_unless_closed(session.clone()) {
        Ok(Some(old)) => old.close(if session.endpoint_id.is_some() {
            "a newer live tunnel took this endpoint"
        } else {
            "a newer share took this name"
        }),
        Ok(None) => {}
        // Stopped while it was opening: it ends below without serving.
        Err(reason) => session.close(&reason),
    }
    if session.endpoint_id.is_none() {
        state
            .registry
            .set_domain(&session.id, opened.domain.clone());
    }
    tracing::info!(
        name = %session.name,
        user = %session.user_id,
        live = session.endpoint_id.is_some(),
        "share open"
    );

    let mut closing = session.closing();
    let time_limit = async {
        match opened.expires_in {
            Some(seconds) => tokio::time::sleep(Duration::from_secs(seconds)).await,
            None => std::future::pending().await,
        }
    };
    // What ended it, for the record, and what the CLI should hear: nothing
    // when the tunnel itself dropped.
    let (reason, tell) = tokio::select! {
        _ = &mut mux_task => ("closed".to_string(), None),
        _ = time_limit => ("time limit".to_string(), Some("the plan's time limit".to_string())),
        changed = closing.wait_for(Option::is_some) => {
            let why = changed
                .ok()
                .and_then(|r| r.clone())
                .unwrap_or_else(|| "closed".to_string());
            (why.clone(), Some(why))
        }
    };
    // Visitors find nothing at once, while the CLI is still being told, and
    // those whose requests wait for their turn hear so.
    state.registry.remove(&session);
    session.ended.cancel();
    if let Some(why) = tell {
        // Waits for room behind queued traffic rather than dropping it, so
        // the CLI hears why and stops instead of reconnecting.
        let message = serde_json::to_string(&EdgeMessage::Closing { reason: why }).unwrap();
        let _ = tokio::time::timeout(Duration::from_secs(5), text.send(message)).await;
    }
    if !mux_task.is_finished() {
        // Long enough for the Closing message to leave.
        tokio::time::sleep(Duration::from_millis(300)).await;
        mux_task.abort();
    }
    drop(text);
    state.web.closed(&session.id, &reason).await;
    tracing::info!(name = %session.name, reason, "share closed");
}

// Visitors ----------------------------------------------------------------

/// Headers that belong to one hop and are not passed on (RFC 9110 7.6.1).
const HOP_BY_HOP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-connection",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

pub(crate) fn wants_upgrade(headers: &HeaderMap) -> bool {
    headers.contains_key(header::UPGRADE)
        && header_str(headers, "connection").is_some_and(|c| {
            c.split(',')
                .any(|t| t.trim().eq_ignore_ascii_case("upgrade"))
        })
}

/// Headers `Connection` may not take away: what says what a body is. A
/// laptop answering `Connection: content-type` would otherwise have its
/// type checked (content.rs) and then dropped, and the visitor would get an
/// untyped body to sniff or save.
const NEVER_HOP_BY_HOP: &[&str] = &[
    "content-type",
    "content-length",
    "content-encoding",
    "content-disposition",
];

fn strip_hop_by_hop(headers: &mut HeaderMap, keep_upgrade: bool) {
    let listed: Vec<String> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|c| c.split(','))
        .map(|t| t.trim().to_lowercase())
        .filter(|t| !t.is_empty() && !NEVER_HOP_BY_HOP.contains(&t.as_str()))
        .collect();
    for name in HOP_BY_HOP
        .iter()
        .copied()
        .chain(listed.iter().map(String::as_str))
    {
        if keep_upgrade && (name == "connection" || name == "upgrade") {
            continue;
        }
        headers.remove(name);
    }
}

/// Removes every `x-whk-` header from a visitor's request: those are the
/// tunnel's own, and the CLI reads some of them off what comes down a
/// stream (`x-whk-request-id` marks a live relay's capture), so a visitor
/// must never be able to send one.
fn strip_tunnel_headers(headers: &mut HeaderMap) {
    let ours: Vec<http::HeaderName> = headers
        .keys()
        .filter(|name| name.as_str().starts_with("x-whk-"))
        .cloned()
        .collect();
    for name in ours {
        headers.remove(name);
    }
}

/// Dev servers refuse a hot-reload WebSocket from a host they do not know:
/// Next.js (outside `allowedDevOrigins`) and webpack-dev-server check its
/// Origin. A request from the preview's own page is same-origin to the
/// visitor, so it gets the local origin, as Host does. Only for WebSockets
/// and Next's dev endpoints: Server Actions compare Origin with
/// X-Forwarded-Host, which stays public. Any other site keeps its Origin and
/// is still refused.
fn rewrite_origin(
    headers: &mut HeaderMap,
    public_origin: &str,
    local_origin: &str,
    path: &str,
    upgrading: bool,
) {
    // Next's own endpoints, under any basePath; not a page called /_next-steps.
    let dev_endpoint = path.contains("/_next/") || path.contains("/__nextjs");
    if !(upgrading || dev_endpoint) {
        return;
    }
    if header_str(headers, "origin").is_some_and(|o| o.eq_ignore_ascii_case(public_origin))
        && let Ok(v) = HeaderValue::from_str(local_origin)
    {
        headers.insert(header::ORIGIN, v);
    }
}

/// The visitor's address. In production the Caddy in front sets
/// CF-Connecting-IP from Cloudflare's header only when the request came
/// from Cloudflare, and to the real peer otherwise. Without it, the last
/// X-Forwarded-For entry, which the nearest proxy wrote.
fn visitor_address(headers: &HeaderMap, remote: SocketAddr) -> String {
    let ip = |v: &str| v.trim().parse::<std::net::IpAddr>().ok();
    header_str(headers, "cf-connecting-ip")
        .and_then(ip)
        .or_else(|| {
            header_str(headers, "x-forwarded-for")
                .and_then(|f| f.rsplit(',').next())
                .and_then(ip)
        })
        .unwrap_or_else(|| remote.ip())
        .to_string()
}

/// Whom the per-visitor limits count: the address, or for IPv6 its /56.
/// Providers hand a household or a server at least a /64, and often a /56
/// or a /48, so counting per /64 would let one of them be 256 visitors or
/// more.
fn visitor_key(address: &str) -> String {
    match address.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V6(v6)) => match v6.to_ipv4_mapped() {
            Some(v4) => v4.to_string(),
            None => {
                let s = v6.segments();
                format!("{:x}:{:x}:{:x}:{:x}::/56", s[0], s[1], s[2], s[3] & 0xff00)
            }
        },
        _ => address.to_string(),
    }
}

/// How long a visitor's WebSocket may carry nothing either way before the
/// edge ends it. Live reload sends pings well within this.
const SOCKET_IDLE: Duration = Duration::from_secs(10 * 60);

/// Resolves once `activity` has been still for `limit`.
async fn idle_for(activity: &meter::LastMoved, limit: Duration) {
    loop {
        let idle = activity.idle();
        if idle >= limit {
            return;
        }
        tokio::time::sleep((limit - idle).min(Duration::from_secs(30))).await;
    }
}

async fn proxy(
    state: State,
    req: Request<Incoming>,
    name: String,
    host: String,
    remote: SocketAddr,
    conn: Arc<held::Conn>,
) -> Response<Body> {
    let path = req
        .uri()
        .path_and_query()
        .map(|p| p.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    let public_origin = format!("{}://{host}", state.config.public_scheme);
    // Where to report this address: on the notice and the edge's own pages.
    let report = report_url(&state.config.app_url, &format!("{public_origin}{path}"));
    // Our contacts, for whoever checks a preview's host for them.
    if req.uri().path() == SECURITY_TXT_PATH {
        return redirect(&format!("{}{SECURITY_TXT_PATH}", state.config.app_url));
    }
    let visit = Visit {
        host: &host,
        path: &path,
        public_origin: &public_origin,
        report: &report,
        remote,
        conn: &conn,
    };
    let Some(session) = state.registry.get(&name) else {
        return pages::nothing_shared(&host, &report);
    };
    let started = Instant::now();
    let method = req.method().to_string();
    let head = req.method() == Method::HEAD;
    if state.meter.is_over(&session.user_id) && session.limits.should_warn_over(started) {
        session.notify(&EdgeMessage::Notice {
            text: format!(
                "This month's sharing data on your plan is used up, so visitors see a page saying the preview is paused. See {}/account.",
                state.config.app_url
            ),
        });
    }
    let (mut req, entered) = match front_door(&state, &session.door, req, &visit, || {
        warn_limited(&session, started)
    })
    .await
    {
        Admission::Entered(req, entered) => (req, *entered),
        Admission::Answered(answer) => return answer,
    };
    let Entered {
        visitor,
        page_visit,
        upgrading,
        gated,
        turn,
        paces,
    } = entered;

    // Werkzeug's debugger answers these itself, and its console runs code
    // on the laptop: never passed on (debugger.rs).
    if debugger::asks_for_debugger(req.uri().query()) {
        return debugger_refused(&session, method, path, started, &report);
    }

    let Ok(stream) = session.opener.open().await else {
        return pages::laptop_gone(&report);
    };
    let Ok((mut sender, connection)) = hyper::client::conn::http1::Builder::new()
        .max_buf_size(BUFFER)
        .handshake(TokioIo::new(stream))
        .await
    else {
        return pages::laptop_gone(&report);
    };
    let held = turn.clone();
    tokio::spawn(async move {
        let _ = connection.with_upgrades().await;
        drop(held);
    });

    let visitor_upgrade = upgrading.then(|| hyper::upgrade::on(&mut req));
    let (mut parts, body) = req.into_parts();
    parts.uri = path.parse().unwrap_or_else(|_| http::Uri::from_static("/"));
    // Where Werkzeug's console page would be (debugger.rs).
    let console = debugger::may_be_console(parts.uri.path());
    parts.version = http::Version::HTTP_11;
    strip_hop_by_hop(&mut parts.headers, upgrading);
    strip_tunnel_headers(&mut parts.headers);
    notice::strip_request_cookies(&mut parts.headers);
    // The visitor's own cookies or credentials make a response theirs:
    // never cached by Cloudflare then.
    let credentialed = parts.headers.contains_key(header::COOKIE)
        || parts.headers.contains_key(header::AUTHORIZATION);
    // What the browser asks for it as: an image for an <img> (content.rs).
    let dest = header_str(&parts.headers, "sec-fetch-dest").map(str::to_string);
    // A page comes back uncompressed, so the report button can be added;
    // Cloudflare compresses it again on the way to the visitor.
    if page_visit {
        parts.headers.remove(header::ACCEPT_ENCODING);
    }
    // Dev servers such as Vite refuse hosts they do not know: the local
    // server sees itself, and the real address travels as X-Forwarded-Host.
    let local_host = format!("localhost:{}", session.port);
    parts
        .headers
        .insert(header::HOST, HeaderValue::from_str(&local_host).unwrap());
    rewrite_origin(
        &mut parts.headers,
        &public_origin,
        &format!("http://{local_host}"),
        parts.uri.path(),
        upgrading,
    );
    if let Ok(v) = HeaderValue::from_str(&host) {
        parts.headers.insert("x-forwarded-host", v);
    }
    parts.headers.insert(
        "x-forwarded-proto",
        HeaderValue::from_str(&state.config.public_scheme).unwrap(),
    );
    if let Ok(v) = HeaderValue::from_str(&visitor) {
        parts.headers.insert("x-forwarded-for", v);
    }

    // A body that stops coming ends the request (slow.rs). A WebSocket's
    // request has no body; its socket has its own idle timeout. What the
    // visitor sends is data like what they get: counted against the
    // account's month and the visitor's day, and sent at the share's pace
    // (meter.rs, pace.rs).
    let body = meter::CountedBody::wrap(
        slow::Steady::new(body).boxed(),
        state.meter.clone(),
        meter::Owner {
            id: session.id.clone(),
            user_id: session.user_id.clone(),
        },
        &visitor_key(&visitor),
    );
    let body = pace::Paced::wrap(body, paces.for_uploads());
    let response = match sender.send_request(Request::from_parts(parts, body)).await {
        Ok(response) => response,
        // The CLI answers 502 itself when nothing listens on the port, so
        // this is a server that closed the connection without an answer.
        Err(_) => {
            session.log_request(method, path, StatusCode::SERVICE_UNAVAILABLE, started);
            return pages::no_answer(session.port, &report);
        }
    };
    let status = response.status();
    if response.headers().contains_key(HEADER_NOTHING_LISTENING) {
        // The CLI's line shows what the visitor got: the edge's page.
        let page = pages::nothing_running(session.port, &report);
        session.log_request(method, path, page.status(), started);
        return page;
    }
    // Werkzeug's console page, once its answer shows it is (debugger.rs):
    // a page that short is read whole, then passed on if it is the app's.
    let mut response = if console && debugger::could_be_console_page(status, response.headers()) {
        let (parts, body) = response.into_parts();
        let page = match body.collect().await {
            Ok(page) => page.to_bytes(),
            Err(_) => {
                session.log_request(method, path, StatusCode::SERVICE_UNAVAILABLE, started);
                return pages::no_answer(session.port, &report);
            }
        };
        if debugger::is_console_page(&page) {
            return debugger_refused(&session, method, path, started, &report);
        }
        Response::from_parts(parts, Either::Right(Full::new(page)))
    } else {
        response.map(Either::Left)
    };
    // Web pages only: no videos, audio or downloads (content.rs). What
    // belongs to the laptop's hop goes first, so the check sees what the
    // visitor will get.
    let pass = match status {
        StatusCode::SWITCHING_PROTOCOLS => Ok((content::Pass::AsSent, None)),
        _ => {
            strip_hop_by_hop(response.headers_mut(), false);
            content::check(status, response.headers(), dest.as_deref()).and_then(|pass| {
                // A page load compressed in a way the edge cannot read
                // could not get the report button or the phishing look
                // (decode.rs).
                if !page_visit {
                    return Ok((pass, None));
                }
                decode::codec_of(response.headers())
                    .map(|codec| (pass, codec))
                    .map_err(content::Refusal::Encoding)
            })
        }
    };
    let (pass, codec) = match pass {
        Ok(pass) => pass,
        Err(refusal) => {
            let page = pages::not_served(&refusal, &report);
            session.log_request(method, path.clone(), page.status(), started);
            if session.limits.should_warn_blocked(Instant::now()) {
                session.notify(&EdgeMessage::Notice {
                    text: format!(
                        "Not passed to visitors: {} at {}. Previews share web pages, not videos, audio or downloads.",
                        refusal.describe(),
                        path.chars().take(120).collect::<String>()
                    ),
                });
            }
            return page;
        }
    };
    session.log_request(method, path.clone(), status, started);

    if status == StatusCode::SWITCHING_PROTOCOLS {
        if let Some(visitor_upgrade) = visitor_upgrade {
            let local_upgrade = hyper::upgrade::on(&mut response);
            let meter = state.meter.clone();
            let owner = meter::Owner {
                id: session.id.clone(),
                user_id: session.user_id.clone(),
            };
            let who = visitor_key(&visitor);
            tokio::spawn(async move {
                if let (Ok(visitor), Ok(local)) = (visitor_upgrade.await, local_upgrade.await) {
                    // What the laptop sends the visitor counts as it goes,
                    // no faster than the share's pace (pace.rs), and ends
                    // the socket once the data runs out (meter.rs).
                    let visitor = pace::PacedSocket::new(TokioIo::new(visitor), paces);
                    let mut visitor = meter::CountedSocket::new(visitor, meter, owner, &who);
                    let activity = visitor.activity();
                    // Ends soon after either side does, so a server that
                    // keeps a left visitor's socket half-open does not
                    // hold the counts (splice.rs); and after a long while
                    // with nothing either way, so idle sockets cannot hold
                    // the visitor's and the account's streams for good.
                    let mut local = TokioIo::new(local);
                    tokio::select! {
                        _ = splice::splice(&mut visitor, &mut local, splice::LINGER) => {}
                        _ = idle_for(&activity, SOCKET_IDLE) => {}
                    }
                }
                drop(turn);
            });
        }
        let (mut parts, _) = response.into_parts();
        notice::strip_response_cookies(&mut parts.headers, cookie_host(&host));
        return Response::from_parts(parts, empty());
    }

    let (mut parts, body) = response.into_parts();
    // The visitor always gets HTTP/1.1, whatever the local server spoke.
    parts.version = http::Version::HTTP_11;
    // An error sent with no type, as plain text (content.rs).
    if pass == content::Pass::AsText {
        content::as_text(&mut parts.headers);
    }
    notice::strip_response_cookies(&mut parts.headers, cookie_host(&host));
    // To the address the visitor used.
    rewrite_location(&mut parts.headers, session.port, &public_origin);
    // Kept by Cloudflare only briefly, and only plain images anyone may see,
    // so Cloudflare's CSAM Scanning Tool (on for sharehooks.cc) checks them.
    // Everything else never: a cached page would reach visitors without the
    // edge (the notice, a stop), and a dev server's files change anyway.
    // Never behind a password: Cloudflare would hand a cached copy to
    // anyone asking, password or not.
    let cdn = if gated.is_none() && shared_image(status, &parts.headers, credentialed) {
        "public, max-age=60"
    } else {
        "no-store"
    };
    parts.headers.insert(
        "cloudflare-cdn-cache-control",
        HeaderValue::from_static(cdn),
    );

    // Pages get the report button, and a look for phishing (inject.rs),
    // whatever their status: a phishing page served as a 404 is still a
    // page. An SVG opened as a page can hold a form too, so it is looked
    // at, though it gets no button. A compressed one is read back first
    // and goes on uncompressed (decode.rs).
    let kind = header_str(&parts.headers, "content-type")
        .map(content::essence)
        .unwrap_or_default();
    let has_body =
        !(head || status == StatusCode::NO_CONTENT || status == StatusCode::NOT_MODIFIED);
    let html = matches!(kind.as_str(), "text/html" | "application/xhtml+xml");
    // Shown as a page, and able to hold a form, but no place for a script
    // tag: an SVG, or XML (which a browser draws as XHTML when its root
    // says so). Looked at for phishing, with no button.
    let scanned = kind == "image/svg+xml"
        || matches!(kind.as_str(), "text/xml" | "application/xml")
        || kind.ends_with("+xml");
    let looked_at = page_visit && has_body && (html || scanned);
    let body: Body = body.map_err(Into::into).boxed();
    let body: Body = match codec.filter(|_| looked_at) {
        Some(codec) => {
            // A decoder holds its window for as long as the page streams:
            // capped per account and for the edge (decode.rs).
            let Some(slot) = state.decodes.take(&session.user_id) else {
                return pages::too_many(&report);
            };
            let body = if codec == decode::Codec::Brotli {
                match decode::brotli_checked(body).await {
                    Ok(body) => body,
                    Err(why) => {
                        return pages::not_served(&content::Refusal::Encoding(why), &report);
                    }
                }
            } else {
                body
            };
            parts.headers.remove(header::CONTENT_ENCODING);
            parts.headers.remove(header::CONTENT_LENGTH);
            decode::decode(body, codec, slot)
        }
        None => body,
    };
    let page_url = format!("{public_origin}{path}");
    let body = if looked_at && html {
        parts.headers.remove(header::CONTENT_LENGTH);
        let xhtml = kind == "application/xhtml+xml";
        with_badge(&state, &session.door, body, page_url, xhtml)
    } else if looked_at {
        with_scan(&state, &session.door, body, page_url)
    } else {
        body
    };
    // An untyped error ends at its smaller cap, whole (content.rs), and so
    // does a redirect's body: a browser never shows it, and a client that
    // does not follow redirects must not get a file through one.
    let redirect = content::is_redirect(status, &parts.headers);
    if redirect
        && header_str(&parts.headers, "content-length")
            .and_then(|l| l.parse::<usize>().ok())
            .is_none_or(|l| l > content::MAX_REDIRECT_BODY)
    {
        parts.headers.remove(header::CONTENT_LENGTH);
    }
    let body = match pass {
        content::Pass::AsText => content::Capped::new(body, content::MAX_UNTYPED_ERROR).boxed(),
        content::Pass::AsSent if redirect => {
            content::Capped::new(body, content::MAX_REDIRECT_BODY).boxed()
        }
        content::Pass::AsSent => body,
    };
    // Cut off past the cap when the length was not stated up front (the
    // visitor's download fails, and the CLI hears why), and sent no faster
    // than the share's pace (pace.rs).
    let cut = {
        let session = session.clone();
        move || {
            if session.limits.should_warn_blocked(Instant::now()) {
                session.notify(&EdgeMessage::Notice {
                    text: format!(
                        "Cut off at {} MB: {}. Previews pass responses up to that size; one that does not state its length is ended there, and the visitor's download fails.",
                        content::MAX_RESPONSE / (1024 * 1024),
                        path.chars().take(120).collect::<String>()
                    ),
                });
            }
        }
    };
    let body = Limited::new(body, content::MAX_RESPONSE).boxed();
    let body = pace::Paced::wrap(content::OnCut::new(body, cut).boxed(), paces);
    Response::from_parts(parts, body)
}

/// Werkzeug's debugger, kept from a visitor (debugger.rs): our page,
/// the request in the CLI's log, and once a connection, why.
fn debugger_refused(
    session: &Session,
    method: String,
    path: String,
    started: Instant,
    report: &str,
) -> Response<Body> {
    let page = pages::debugger_refused(report);
    session.log_request(method, path, page.status(), started);
    if session.limits.should_warn_debugger() {
        session.notify(&EdgeMessage::Notice {
            text: debugger::NOTICE.into(),
        });
    }
    page
}

/// What a visit is to: the preview's host, the path asked for, and where
/// to report it.
pub(crate) struct Visit<'a> {
    pub host: &'a str,
    pub path: &'a str,
    pub public_origin: &'a str,
    pub report: &'a str,
    pub remote: SocketAddr,
    /// The visitor's connection (held.rs).
    pub conn: &'a Arc<held::Conn>,
}

/// What the front door did with a request: answered it itself, or let it
/// in with what the rest of its way needs.
pub(crate) enum Admission {
    Answered(Response<Body>),
    Entered(Request<Incoming>, Box<Entered>),
}

/// A request let in, with what the rest of its way needs.
pub(crate) struct Entered {
    pub visitor: String,
    pub page_visit: bool,
    pub upgrading: bool,
    /// The password version, when the door has one (the visitor had it).
    pub gated: Option<String>,
    /// Counted against the visitor, the share and the account until the
    /// response or WebSocket ends: the connection task and the upgrade's
    /// copy each hold it.
    pub turn: Arc<turns::Turn>,
    /// How fast the answer may go to the visitor (pace.rs).
    pub paces: pace::Paces,
}

/// The front door of a share: the limits, the edge's own paths (continue,
/// the report button, its flags, a password), a password, and the notice.
/// Answers itself, or lets the request through.
pub(crate) async fn front_door(
    state: &State,
    door: &Arc<door::Door>,
    req: Request<Incoming>,
    visit: &Visit<'_>,
    on_limited: impl Fn(),
) -> Admission {
    // If the visitor falls behind, the answer's place among those held up
    // is the account's (held.rs).
    visit.conn.serves(door.paces.owner());
    let started = Instant::now();
    let visitor = visitor_address(req.headers(), visit.remote);
    let key = visitor_key(&visitor);
    if !door.limits.allow(&key, started) {
        on_limited();
        return Admission::Answered(pages::too_many(visit.report));
    }
    // One visitor took their day's share of it (meter.rs).
    if state.meter.visitor_spent(&door.id, &key) {
        return Admission::Answered(pages::visitor_spent(visit.report));
    }
    let path = req.uri().path();
    if path == inject::BADGE_PATH {
        return Admission::Answered(badge(state));
    }
    // The forms the edge reads itself, counted like any request meanwhile.
    if [notice::CONTINUE_PATH, inject::FLAG_PATH, gate::UNLOCK_PATH].contains(&path) {
        let Some(_turn) = turns::now(&state.streams, door, &key) else {
            on_limited();
            return Admission::Answered(pages::too_many(visit.report));
        };
        return Admission::Answered(match path {
            notice::CONTINUE_PATH => continue_visit(state, door, req, visit.public_origin).await,
            inject::FLAG_PATH => browser_flag(state, door, req, visit.public_origin, &key).await,
            _ => unlock(state, door, req, visit.host, visit.public_origin, &key).await,
        });
    }
    let upgrading = wants_upgrade(req.headers());
    let page_visit = notice::is_page_visit(req.headers(), upgrading);
    let mut gated = match let_in(state, door, &req, visit, page_visit, upgrading) {
        Ok(gated) => gated,
        Err(answer) => return Admission::Answered(answer),
    };
    let left = visit.conn.hung_up();
    let places = turns::places_of(&req);
    let rooms = (&*state.waiting, &*state.streams);
    let turn = match turns::turn(rooms, door, &key, upgrading, places, left).await {
        Ok(turn) => turn,
        Err(turns::NoTurn::TooMany) => {
            on_limited();
            return Admission::Answered(pages::too_many(visit.report));
        }
        Err(turns::NoTurn::Ended) => {
            return Admission::Answered(pages::nothing_shared(visit.host, visit.report));
        }
        // Nobody is there to read it.
        Err(turns::NoTurn::Left) => {
            return Admission::Answered(meter::own_page(Response::new(empty()), meter::INTERNAL));
        }
    };
    if turn.waited {
        // Meanwhile the share may have ended, got a password, or used up its
        // data, or the visitor their day's.
        if door.ended.is_cancelled() {
            return Admission::Answered(pages::nothing_shared(visit.host, visit.report));
        }
        if state.meter.visitor_spent(&door.id, &key) {
            return Admission::Answered(pages::visitor_spent(visit.report));
        }
        gated = match let_in(state, door, &req, visit, page_visit, upgrading) {
            Ok(gated) => gated,
            Err(answer) => return Admission::Answered(answer),
        };
    }
    Admission::Entered(
        req,
        Box::new(Entered {
            visitor,
            page_visit,
            upgrading,
            gated,
            turn: Arc::new(turn),
            paces: door.paces.clone().on(visit.conn.clone()),
        }),
    )
}

/// The password, the month's data and the notice: the password version, if
/// the share has one and the visitor had it, or the page to answer with.
fn let_in(
    state: &State,
    door: &door::Door,
    req: &Request<Incoming>,
    visit: &Visit<'_>,
    page_visit: bool,
    upgrading: bool,
) -> Result<Option<String>, Response<Body>> {
    // What the SameSite=None cookies count for (gate.rs).
    let top_level = notice::top_level_page_load(req.headers(), req.method(), upgrading);
    let secret = state.config.edge_secret.as_bytes();
    // A password (gate.rs): nothing behind the door without the cookie.
    let gated = door.gate();
    if let Some(version) = &gated
        && !gate::has_pass(
            req.headers(),
            top_level,
            secret,
            &door.name,
            version,
            state.config.secure(),
            unix_now(),
        )
    {
        // A form sent here (a POST, say) is never carried over the
        // password (gate.rs): the page asks for it again instead.
        return Err(if !page_visit {
            pages::locked()
        } else if matches!(*req.method(), Method::GET | Method::HEAD) {
            pages::password_page(
                StatusCode::OK,
                visit.host,
                visit.path,
                visit.report,
                None,
                false,
            )
        } else {
            pages::password_page_for_form(visit.host, visit.report)
        });
    }
    // The account used its plan's data for the month (meter.rs). After the
    // password: a locked preview says no more than before to a stranger.
    if state.meter.is_over(&door.user_id) {
        return Err(pages::over_allowance(visit.report));
    }
    if door.notice
        && page_visit
        && !notice::has_seen(
            req.headers(),
            top_level,
            secret,
            &door.notice_key(),
            state.config.secure(),
            unix_now(),
        )
    {
        // As with the password: a form sent here is not carried over.
        return Err(if matches!(*req.method(), Method::GET | Method::HEAD) {
            pages::visitor_notice(visit.host, visit.path, visit.report)
        } else {
            pages::visitor_notice_for_form(visit.host, visit.report)
        });
    }
    Ok(gated)
}

/// A page with the report button added, and a look at its start for
/// phishing once that has passed (inject.rs).
pub(crate) fn with_badge<B>(
    state: &State,
    door: &Arc<door::Door>,
    body: B,
    page: String,
    xhtml: bool,
) -> Body
where
    B: hyper::body::Body<Data = Bytes> + Send + Sync + Unpin + 'static,
    B::Error: Into<inject::BoxError>,
{
    let body = inject::Inject::new(body, scan(state, door, page));
    if xhtml {
        body.head_only().boxed()
    } else {
        body.boxed()
    }
}

/// The look for phishing alone, with nothing added: an SVG opened as a
/// page.
pub(crate) fn with_scan<B>(state: &State, door: &Arc<door::Door>, body: B, page: String) -> Body
where
    B: hyper::body::Body<Data = Bytes> + Send + Sync + Unpin + 'static,
    B::Error: Into<inject::BoxError>,
{
    inject::Inject::scan_only(body, scan(state, door, page)).boxed()
}

/// Where a page's start goes to be looked at, and the look itself.
fn scan(
    state: &State,
    door: &Arc<door::Door>,
    page: String,
) -> tokio::sync::oneshot::Sender<Bytes> {
    let (scan_tx, scan_rx) = tokio::sync::oneshot::channel::<Bytes>();
    if !door.was_flagged() {
        let web = state.web.clone();
        let door = door.clone();
        tokio::spawn(async move {
            let Ok(copy) = scan_rx.await else { return };
            let why = inject::phishing_signals(&copy);
            if !why.is_empty() && door.flag_once() {
                web.flag(&door, &page, &why, false).await;
            }
        });
    }
    scan_tx
}

/// A plain image that one visitor may see as well as another: an answer to
/// a request without the visitor's own cookies, not marked private, setting
/// no cookie. SVG is left out, since it can carry a script.
pub(crate) fn shared_image(status: StatusCode, headers: &HeaderMap, credentialed: bool) -> bool {
    let kind = header_str(headers, "content-type")
        .map(content::essence)
        .unwrap_or_default();
    status == StatusCode::OK
        && !credentialed
        && kind.starts_with("image/")
        && kind != "image/svg+xml"
        && !headers.contains_key(header::SET_COOKIE)
        && !header_str(headers, "cache-control")
            .is_some_and(|c| c.to_ascii_lowercase().contains("private"))
}

const SECURITY_TXT_PATH: &str = "/.well-known/security.txt";

/// The report form, with the address to report filled in.
fn report_url(app_url: &str, address: &str) -> String {
    let address: String = address.chars().take(1500).collect();
    format!(
        "{app_url}/report?url={}",
        form_urlencoded::byte_serialize(address.as_bytes()).collect::<String>()
    )
}

fn redirect(to: &str) -> Response<Body> {
    meter::own_page(
        Response::builder()
            .status(StatusCode::FOUND)
            .header(header::LOCATION, to)
            .header(header::CACHE_CONTROL, "no-store")
            .body(empty())
            .unwrap(),
        meter::INTERNAL,
    )
}

/// How long a form the edge reads itself may take to arrive: a few hundred
/// bytes, that a browser sends at once.
const FORM_TIME: Duration = if cfg!(test) {
    Duration::from_millis(500)
} else {
    Duration::from_secs(10)
};

/// The body of such a form, unless it is too large or too slow.
async fn form_body(req: Request<Incoming>) -> Option<Bytes> {
    let body = Limited::new(req.into_body(), 4096).collect();
    let body = tokio::time::timeout(FORM_TIME, body).await.ok()?.ok()?;
    Some(body.to_bytes())
}

/// A visitor typed a password on the password page (gate.rs). Only the
/// page's own form counts, tries are limited, and the web app says whether
/// it is right. The version it answers with is the one in force, so a
/// change the edge missed takes hold here too.
async fn unlock(
    state: &State,
    door: &door::Door,
    req: Request<Incoming>,
    host: &str,
    public_origin: &str,
    visitor: &str,
) -> Response<Body> {
    if door.gate().is_none() {
        return redirect("/");
    }
    // The report link names the page being opened, not this form's address.
    let again = |status, to: &str, error, form_sent| {
        let report = report_url(&state.config.app_url, &format!("{public_origin}{to}"));
        pages::password_page(status, host, to, &report, error, form_sent)
    };
    if req.method() != Method::POST || !notice::from_notice_page(req.headers(), public_origin) {
        return again(StatusCode::OK, "/", None, false);
    }
    if !door.limits.try_password(visitor, Instant::now()) {
        return again(
            StatusCode::TOO_MANY_REQUESTS,
            "/",
            Some("Too many tries. Wait a few minutes, then try again."),
            false,
        );
    }
    let Some(body) = form_body(req).await else {
        return again(StatusCode::OK, "/", None, false);
    };
    let gate::Form {
        password,
        to,
        form_sent,
    } = gate::form(&body);
    match state.web.unlock(door, &password).await {
        Some(Some(version)) => {
            door.set_gate(Some(version.clone()));
            let cookies = gate::pass_cookies(
                state.config.edge_secret.as_bytes(),
                &door.name,
                &version,
                state.config.secure(),
                unix_now(),
            );
            pages::continue_to(&to, &cookies)
        }
        Some(None) => again(
            StatusCode::FORBIDDEN,
            &to,
            Some("That password isn't right."),
            form_sent,
        ),
        None => again(
            StatusCode::SERVICE_UNAVAILABLE,
            &to,
            Some("The password couldn't be checked just now. Try again in a moment."),
            form_sent,
        ),
    }
}

/// What badge.js saw once a page had run (inject.rs): a flag for staff,
/// once per share, like the edge's own look at the page as sent.
/// The answer is the same whatever was sent, so it tells a sender nothing.
async fn browser_flag(
    state: &State,
    door: &Arc<door::Door>,
    req: Request<Incoming>,
    public_origin: &str,
    visitor: &str,
) -> Response<Body> {
    let answer = || {
        meter::own_page(
            Response::builder()
                .status(StatusCode::NO_CONTENT)
                .header(header::CACHE_CONTROL, "no-store")
                .body(empty())
                .unwrap(),
            meter::INTERNAL,
        )
    };
    // From the page itself only: another site cannot post here for it.
    let same_origin = req.method() == Method::POST
        && header_str(req.headers(), "sec-fetch-site").is_none_or(|s| s == "same-origin");
    if !same_origin || !door.limits.try_flag(visitor, Instant::now()) {
        return answer();
    }
    let Some(body) = form_body(req).await else {
        return answer();
    };
    let Some((why, url)) = inject::browser_signals(&body) else {
        return answer();
    };
    if door.flag_once() {
        let page = url
            .filter(|u| u.starts_with(&format!("{public_origin}/")))
            .map(|u| u.chars().take(2000).collect())
            .unwrap_or_else(|| format!("{public_origin}/"));
        let web = state.web.clone();
        let door = door.clone();
        tokio::spawn(async move { web.flag(&door, &page, &why, true).await });
    }
    answer()
}

/// The report button's script (inject.rs, badge.js).
fn badge(state: &State) -> Response<Body> {
    let script = Response::builder()
        .header(
            header::CONTENT_TYPE,
            "application/javascript; charset=utf-8",
        )
        .header(header::CACHE_CONTROL, "public, max-age=3600")
        .header("cloudflare-cdn-cache-control", "no-store")
        .body(pages::full(inject::badge_script(&state.config.app_url)))
        .unwrap();
    meter::own_page(script, meter::INTERNAL)
}

/// Tells the CLI, now and then, that visitors are being turned away.
fn warn_limited(session: &Session, now: Instant) {
    if session.limits.should_warn(now) {
        session.notify(&EdgeMessage::Notice {
            text: "Visitors are sending more requests than a share takes, so some get \"Too many requests\".".into(),
        });
    }
}

/// Continue on the visitor notice: back to the page, with the cookie that
/// lets this browser through. Anything not posted from the notice page
/// itself goes back to the notice.
async fn continue_visit(
    state: &State,
    door: &door::Door,
    req: Request<Incoming>,
    public_origin: &str,
) -> Response<Body> {
    if req.method() != Method::POST || !notice::from_notice_page(req.headers(), public_origin) {
        return meter::own_page(
            Response::builder()
                .status(StatusCode::SEE_OTHER)
                .header(header::LOCATION, "/")
                .body(empty())
                .unwrap(),
            meter::INTERNAL,
        );
    }
    let body = form_body(req).await.unwrap_or_default();
    let to = notice::form_target(&body);
    let cookies = notice::seen_cookies(
        state.config.edge_secret.as_bytes(),
        &door.notice_key(),
        state.config.secure(),
        unix_now(),
    );
    pages::continue_to(&to, &cookies)
}

/// The host a cookie's Domain is compared with: the preview's, no port.
fn cookie_host(host: &str) -> &str {
    host.rsplit_once(':')
        .filter(|(_, port)| port.bytes().all(|b| b.is_ascii_digit()))
        .map_or(host, |(name, _)| name)
}

fn unix_now() -> u64 {
    meter::unix_ms() / 1000
}

/// A redirect to the local server's own address goes to the public one.
fn rewrite_location(headers: &mut HeaderMap, port: u16, public: &str) {
    let Some(location) = header_str(headers, "location").map(str::to_string) else {
        return;
    };
    for local in [
        format!("http://localhost:{port}"),
        format!("http://127.0.0.1:{port}"),
    ] {
        if let Some(rest) = location.strip_prefix(&local)
            && (rest.is_empty() || rest.starts_with('/') || rest.starts_with('?'))
        {
            if let Ok(v) = HeaderValue::from_str(&format!("{public}{rest}")) {
                headers.insert(header::LOCATION, v);
            }
            return;
        }
    }
}

pub(crate) fn empty() -> Body {
    Empty::<Bytes>::new()
        .map_err(|never| match never {})
        .boxed()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::Semaphore;

    const PUBLIC: &str = "https://calm-otter.sharehooks.cc";
    const LOCAL: &str = "http://localhost:3000";

    fn origin_after(origin: &str, path: &str, upgrading: bool) -> String {
        let mut headers = HeaderMap::new();
        headers.insert(header::ORIGIN, HeaderValue::from_str(origin).unwrap());
        rewrite_origin(&mut headers, PUBLIC, LOCAL, path, upgrading);
        header_str(&headers, "origin").unwrap().to_string()
    }

    #[test]
    fn hot_reload_from_the_preview_gets_the_local_origin() {
        assert_eq!(origin_after(PUBLIC, "/_next/hmr", true), LOCAL);
        assert_eq!(origin_after(PUBLIC, "/", true), LOCAL);
        assert_eq!(
            origin_after("HTTPS://Calm-Otter.sharehooks.cc", "/ws", true),
            LOCAL
        );
    }

    #[test]
    fn next_dev_endpoints_from_the_preview_get_the_local_origin() {
        assert_eq!(
            origin_after(PUBLIC, "/__nextjs_original-stack-frames", false),
            LOCAL
        );
        assert_eq!(
            origin_after(PUBLIC, "/_next/static/chunks/a.js", false),
            LOCAL
        );
    }

    #[test]
    fn the_health_check_answers_only_from_inside() {
        for host in [
            "127.0.0.1:4000",
            "edge:4000",
            "health",
            "localhost",
            "[::1]:4000",
            "10.20.0.4",
        ] {
            assert!(internal_host(host), "{host}");
        }
        for host in [
            "tunnel.webhooks.cc",
            "sharehooks.cc",
            "acme.sharehooks.cc:443",
            "",
        ] {
            assert!(!internal_host(host), "{host}");
        }
    }

    #[test]
    fn previews_stay_out_of_search() {
        let mut headers = http::HeaderMap::new();
        headers.insert("x-robots-tag", http::HeaderValue::from_static("all"));
        keep_out_of_search(&mut headers);
        assert_eq!(headers["x-robots-tag"], "noindex, nofollow");
    }

    #[test]
    fn server_actions_keep_the_public_origin() {
        assert_eq!(origin_after(PUBLIC, "/checkout", false), PUBLIC);
        assert_eq!(origin_after(PUBLIC, "/blog/_next-steps", false), PUBLIC);
    }

    #[test]
    fn visitors_are_counted_by_address_or_ipv6_56() {
        assert_eq!(visitor_key("203.0.113.7"), "203.0.113.7");
        assert_eq!(visitor_key("2001:db8:1:2:aaaa::1"), "2001:db8:1:0::/56");
        // One /64 is one visitor, and so are the /64s of one /56.
        assert_eq!(
            visitor_key("2001:db8:1:2:bbbb:cccc:dddd:eeee"),
            visitor_key("2001:db8:1:2::9")
        );
        assert_eq!(
            visitor_key("2001:db8:1:2::1"),
            visitor_key("2001:db8:1:ff::1")
        );
        assert_ne!(
            visitor_key("2001:db8:1:2::1"),
            visitor_key("2001:db8:1:100::1")
        );
        assert_eq!(visitor_key("unknown"), "unknown");
        assert_eq!(visitor_key("::ffff:203.0.113.7"), "203.0.113.7");
    }

    #[tokio::test]
    async fn connections_send_small_writes_at_once() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let _client = tokio::net::TcpStream::connect(address).await.unwrap();
        let (accepted, _) = listener.accept().await.unwrap();
        assert!(!accepted.nodelay().unwrap(), "Nagle is on by default");
        no_delay(&accepted);
        assert!(accepted.nodelay().unwrap());
    }

    #[tokio::test]
    async fn accepted_connections_keep_small_buffers() {
        let listener = listen("127.0.0.1:0".parse().unwrap()).unwrap();
        let address = listener.local_addr().unwrap();
        let _client = tokio::net::TcpStream::connect(address).await.unwrap();
        let (accepted, _) = listener.accept().await.unwrap();
        let socket = tokio::net::TcpSocket::from_std_stream(accepted.into_std().unwrap());
        // Linux reports twice what was asked, for its bookkeeping.
        let size = socket.send_buffer_size().unwrap();
        assert!((SEND_BUFFER..=2 * SEND_BUFFER).contains(&size), "{size}");
        let size = socket.recv_buffer_size().unwrap();
        assert!((RECV_BUFFER..=2 * RECV_BUFFER).contains(&size), "{size}");
    }

    /// The status a visitor gets for a request whose Cookie header is this long.
    async fn status_for_cookie(bytes: usize) -> u16 {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut visitor, edge) = tokio::io::duplex(1 << 20);
        tokio::spawn(async move {
            let service = service_fn(|_req| async { Ok::<_, Infallible>(Response::new(empty())) });
            let _ = server().serve_connection(TokioIo::new(edge), service).await;
        });
        let request = format!(
            "GET / HTTP/1.1\r\nhost: a.localhost\r\ncookie: {}\r\n\r\n",
            "a".repeat(bytes)
        );
        let _ = visitor.write_all(request.as_bytes()).await;
        let mut answer = vec![0u8; 64];
        let n = visitor.read(&mut answer).await.unwrap();
        String::from_utf8_lossy(&answer[..n])[9..12]
            .parse()
            .unwrap()
    }

    #[tokio::test]
    async fn request_heads_are_read_up_to_the_buffer() {
        // Node's servers take 16 KiB of head; the edge takes about BUFFER.
        assert_eq!(status_for_cookie(16 * 1024).await, 200);
        assert_eq!(status_for_cookie(28 * 1024).await, 200);
        assert_eq!(status_for_cookie(100 * 1024).await, 431);
    }

    /// An edge on a free port, as `run` serves it, with no web app behind it.
    async fn edge() -> (String, State) {
        edge_asking("http://127.0.0.1:9").await
    }

    /// An edge asking the web app at `web_url`.
    async fn edge_asking(web_url: &str) -> (String, State) {
        let config = Config::testing(web_url);
        let held = held::Held::new(config.held_up_max);
        let state = State {
            access: access_log::AccessLog::default(),
            web: Web::new(&config),
            registry: Registry::new(config.pace, held.clone()),
            held,
            config: Arc::new(config),
            connects: Arc::default(),
            meter: Arc::default(),
            decodes: Arc::default(),
            waiting: Arc::new(limits::Streams::new(turns::WAITING)),
            streams: Arc::new(limits::Streams::new(limits::EDGE_STREAMS)),
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let serving = state.clone();
        tokio::spawn(async move {
            loop {
                let Ok((stream, remote)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(serve(serving.clone(), stream, remote));
            }
        });
        (format!("http://{address}"), state)
    }

    fn no_redirects() -> reqwest::Client {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap()
    }

    async fn gzip(text: &str) -> Vec<u8> {
        use tokio::io::AsyncWriteExt;
        let mut encoder = async_compression::tokio::write::GzipEncoder::new(Vec::new());
        encoder.write_all(text.as_bytes()).await.unwrap();
        encoder.shutdown().await.unwrap();
        encoder.into_inner()
    }

    /// Reads one request: the head, then as much body as it says it has. What
    /// came, when the stream ends sooner.
    async fn read_request(stream: &mut (impl tokio::io::AsyncRead + Unpin)) -> Vec<u8> {
        use tokio::io::AsyncReadExt;
        let mut buf = vec![0u8; 8192];
        let mut got = Vec::new();
        let mut wanted = usize::MAX;
        while got.len() < wanted {
            let n = stream.read(&mut buf).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            got.extend_from_slice(&buf[..n]);
            if wanted == usize::MAX
                && let Some(at) = got.windows(4).position(|w| w == b"\r\n\r\n")
            {
                let head = String::from_utf8_lossy(&got[..at]).to_ascii_lowercase();
                let length = head
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length:"))
                    .and_then(|v| v.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                wanted = at + 4 + length;
            }
        }
        got
    }

    async fn get(base: &str, host: &str, path: &str) -> reqwest::Response {
        no_redirects()
            .get(format!("{base}{path}"))
            .header("host", host)
            .send()
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn the_bare_domain_points_at_the_docs_and_an_idle_name_says_so() {
        let (base, _state) = edge().await;
        let bare = get(&base, "sharehooks.localhost:4000", "/").await;
        assert_eq!(bare.status(), 302);
        assert_eq!(
            bare.headers()["location"],
            "http://localhost:3000/docs/share?utm_source=sharehooks.cc"
        );
        let idle = get(&base, "calm-otter.sharehooks.localhost:4000", "/").await;
        assert_eq!(idle.status(), 404);
        assert_eq!(idle.headers()["x-robots-tag"], "noindex, nofollow");
        let html = idle.text().await.unwrap();
        assert!(html.contains("Nothing is shared here"));
        assert!(html.contains("http://localhost:3000/report?url="));
        assert!(html.contains("by webhooks.cc"));
        let contacts = get(
            &base,
            "calm-otter.sharehooks.localhost:4000",
            "/.well-known/security.txt",
        )
        .await;
        assert_eq!(contacts.status(), 302);
        assert_eq!(
            contacts.headers()["location"],
            "http://localhost:3000/.well-known/security.txt"
        );
        let other = get(&base, "example.com", "/").await;
        assert_eq!(other.status(), 404);
        assert!(
            other
                .text()
                .await
                .unwrap()
                .contains("Nothing is shared here")
        );
    }

    #[tokio::test]
    async fn the_public_health_check_follows_the_web_app() {
        let (base, state) = edge().await;
        let before = get(&base, "tunnel.webhooks.cc", HEALTH_PATH).await;
        assert_eq!(before.status(), 503);
        assert_eq!(before.headers()["cache-control"], "no-store");
        assert!(before.text().await.unwrap().contains("unavailable"));
        state.web.mark_synced_for_test();
        let after = get(&base, "tunnel.webhooks.cc", HEALTH_PATH).await;
        assert_eq!(after.status(), 200);
        assert_eq!(after.text().await.unwrap(), r#"{"status":"ok"}"#);
        // Under a preview name the path is the shared site's.
        let preview = get(&base, "calm-otter.sharehooks.localhost:4000", HEALTH_PATH).await;
        assert_eq!(preview.status(), 404);
    }

    #[tokio::test]
    async fn the_tunnel_asks_for_a_login_and_a_known_kind() {
        let (base, _state) = edge().await;
        let client = reqwest::Client::new();
        let upgrade = |kind: Option<&str>, auth: bool| {
            let mut r = client
                .get(format!("{base}{CONNECT_PATH}"))
                .header("host", "tunnel.webhooks.cc")
                .header("connection", "Upgrade")
                .header("upgrade", "websocket")
                .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
                .header("sec-websocket-version", "13")
                .header(HEADER_PORT, "3000")
                .header(HEADER_INSTANCE, "run-1");
            if let Some(kind) = kind {
                r = r.header(HEADER_KIND, kind);
            }
            if auth {
                r = r.bearer_auth("whcc_test");
            }
            r
        };
        let no_login = upgrade(None, false).send().await.unwrap();
        assert_eq!(no_login.status(), 401);
        let odd_kind = upgrade(Some("other"), true).send().await.unwrap();
        assert_eq!(odd_kind.status(), 400);
        let live_without_endpoint = upgrade(Some("live"), true).send().await.unwrap();
        assert_eq!(live_without_endpoint.status(), 400);
        let body: serde_json::Value = live_without_endpoint.json().await.unwrap();
        assert!(body["error"].as_str().unwrap().contains("endpoint"));
    }

    #[test]
    fn a_visitor_cannot_send_the_tunnels_own_headers() {
        let mut headers = HeaderMap::new();
        headers.insert(
            whk_tunnel::HEADER_REQUEST_ID,
            HeaderValue::from_static("3f2a8c1e-0000-4000-8000-000000000001"),
        );
        headers.insert("x-whk-nothing-listening", HeaderValue::from_static("1"));
        headers.insert("X-Whk-Anything", HeaderValue::from_static("1"));
        headers.insert("x-whkx", HeaderValue::from_static("kept"));
        headers.insert("accept", HeaderValue::from_static("text/html"));
        strip_tunnel_headers(&mut headers);
        assert_eq!(headers.len(), 2, "{headers:?}");
        assert!(headers.contains_key("x-whkx") && headers.contains_key("accept"));
    }

    #[test]
    fn other_sites_keep_their_origin() {
        assert_eq!(
            origin_after("https://evil.example", "/_next/hmr", true),
            "https://evil.example"
        );
        assert_eq!(
            origin_after("https://other.sharehooks.cc", "/_next/hmr", true),
            "https://other.sharehooks.cc"
        );
        assert_eq!(origin_after("null", "/_next/hmr", true), "null");
    }

    /// A share named `acme` whose laptop answers every request with `raw`
    /// (a whole HTTP/1.1 response), then closes.
    async fn share_answering(state: &State, raw: Vec<u8>) {
        share_answering_behind(state, raw, None, false).await;
    }

    /// The same, behind a password version `gate` and the visitor notice.
    /// What the laptop was sent, head and body, lands in the list returned.
    async fn share_answering_behind(
        state: &State,
        raw: Vec<u8>,
        gate: Option<String>,
        notice: bool,
    ) -> Arc<std::sync::Mutex<Vec<String>>> {
        let answers = Arc::new(Semaphore::new(Semaphore::MAX_PERMITS));
        share_holding(state, raw, gate, notice, answers).await
    }

    /// The same, one answer for each permit in `answers`.
    async fn share_holding(
        state: &State,
        raw: Vec<u8>,
        gate: Option<String>,
        notice: bool,
        answers: Arc<Semaphore>,
    ) -> Arc<std::sync::Mutex<Vec<String>>> {
        let (edge_io, cli_io) = tokio::io::duplex(1 << 20);
        let (opener, inbound, task) = mux::spawn(edge_io, yamux::Mode::Client);
        drop(inbound);
        std::mem::forget(task);
        let seen = laptop(cli_io, raw, answers);
        let (text_io, other) = tokio::io::duplex(1 << 16);
        std::mem::forget(other);
        let socket = WebSocketStream::from_raw_socket(text_io, Role::Server, None).await;
        let (bytes, text) = ws::split(socket);
        std::mem::forget(bytes);
        let session = Arc::new(Session::new(
            Opening {
                share_id: "s1".into(),
                user_id: "u1".into(),
                name: "acme".into(),
                port: 3000,
                endpoint_id: None,
                notice,
                gate,
                run: "run-1".into(),
            },
            opener,
            text.sender(),
            state.registry.account("u1"),
        ));
        std::mem::forget(text);
        state.registry.insert(session);
        seen
    }

    /// The laptop's end of a tunnel: answers each request with `raw`, one
    /// for each permit in `answers`.
    fn laptop(
        cli_io: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
        raw: Vec<u8>,
        answers: Arc<Semaphore>,
    ) -> Arc<std::sync::Mutex<Vec<String>>> {
        use tokio::io::AsyncWriteExt;
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let record = seen.clone();
        let (cli_opener, mut streams, cli_task) = mux::spawn(cli_io, yamux::Mode::Server);
        std::mem::forget(cli_opener);
        std::mem::forget(cli_task);
        let raw = Arc::new(raw);
        tokio::spawn(async move {
            while let Some(mut stream) = streams.recv().await {
                let raw = raw.clone();
                let record = record.clone();
                let answers = answers.clone();
                tokio::spawn(async move {
                    let got = read_request(&mut stream).await;
                    record
                        .lock()
                        .unwrap()
                        .push(String::from_utf8_lossy(&got).into_owned());
                    answers.acquire().await.unwrap().forget();
                    let _ = stream.write_all(&raw).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        seen
    }

    /// `acme` opened the way the CLI does, over the edge's own listener.
    async fn share_opened(
        base: &str,
        state: &State,
        raw: Vec<u8>,
        answers: Arc<Semaphore>,
    ) -> Arc<std::sync::Mutex<Vec<String>>> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let url = format!("{}{CONNECT_PATH}", base.replace("http://", "ws://"));
        let mut request = url.into_client_request().unwrap();
        for (name, value) in [
            ("authorization", "Bearer whcc_test"),
            (HEADER_PORT, "3000"),
            (HEADER_INSTANCE, "run-1"),
        ] {
            let value = HeaderValue::from_static(value);
            request.headers_mut().insert(name, value);
        }
        request
            .headers_mut()
            .insert(header::HOST, HeaderValue::from_static("tunnel.webhooks.cc"));
        let address = base.strip_prefix("http://").unwrap();
        let stream = tokio::net::TcpStream::connect(address).await.unwrap();
        let (socket, _) =
            tokio_tungstenite::client_async_with_config(request, stream, Some(ws::config()))
                .await
                .unwrap();
        let (bytes, mut text) = ws::split(socket);
        // Nobody reads what the edge tells the CLI.
        text.incoming.close();
        std::mem::forget(text);
        let seen = laptop(bytes, raw, answers);
        until("it is open", || state.registry.get("acme").is_some()).await;
        seen
    }

    /// A page load of `acme` against a laptop answering `head` and `body`.
    async fn visit(head: &str, body: &[u8]) -> (u16, HeaderMap, Vec<u8>) {
        let (base, state) = edge().await;
        let mut raw = format!("{head}\r\nconnection: close\r\n\r\n").into_bytes();
        raw.extend_from_slice(body);
        share_answering(&state, raw).await;
        let r = no_redirects()
            .get(format!("{base}/x"))
            .header("host", "acme.sharehooks.localhost:4000")
            .header("sec-fetch-mode", "navigate")
            .header("sec-fetch-dest", "document")
            .send()
            .await
            .unwrap();
        let status = r.status().as_u16();
        let headers = r.headers().clone();
        let body = r.bytes().await.unwrap_or_default().to_vec();
        (status, headers, body)
    }

    const PAGE: &str = "<html><head><title>Acme</title></head><body>hi</body></html>";

    #[tokio::test]
    async fn a_share_shows_at_its_own_domain_too() {
        let (base, state) = edge().await;
        let raw = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\nconnection: close\r\n\r\n{PAGE}"
        );
        share_answering(&state, raw.into_bytes()).await;
        let id = state.registry.get("acme").unwrap().id.clone();
        let page = || async {
            get(&base, "preview.example.com", "/")
                .await
                .text()
                .await
                .unwrap()
        };
        assert!(!page().await.contains("<title>Acme"));
        state
            .registry
            .set_domain(&id, Some("preview.example.com".into()));
        assert!(page().await.contains("<title>Acme"));
        state.registry.set_domain(&id, None);
        assert!(!page().await.contains("<title>Acme"));
    }

    /// A request to `acme`'s `/cb` with fetch metadata `mode` and `dest`.
    async fn send(
        base: &str,
        method: reqwest::Method,
        mode: &str,
        dest: &str,
        cookie: Option<&str>,
    ) -> (u16, String) {
        let mut req = no_redirects()
            .request(method, format!("{base}/cb"))
            .header("host", "acme.sharehooks.localhost:4000")
            .header("sec-fetch-mode", mode)
            .header("sec-fetch-dest", dest)
            .header("sec-fetch-site", "cross-site")
            .header("origin", "https://idp.example")
            .header("content-type", "application/x-www-form-urlencoded")
            .body("code=1");
        if let Some(cookie) = cookie {
            req = req.header("cookie", format!("app=1; {cookie}"));
        }
        let r = req.send().await.unwrap();
        let status = r.status().as_u16();
        (status, r.text().await.unwrap_or_default())
    }

    fn pair(set_cookie: &str) -> &str {
        set_cookie.split(';').next().unwrap()
    }

    #[tokio::test]
    async fn a_form_from_another_site_reaches_a_visitor_who_typed_the_password() {
        let (base, state) = edge().await;
        let raw = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\nconnection: close\r\n\r\n{PAGE}"
        );
        let seen = share_answering_behind(&state, raw.into_bytes(), Some("v1".into()), false).await;
        let key = state.config.edge_secret.as_bytes();
        let [pass, nav] = gate::pass_cookies(key, "acme", "v1", false, unix_now());
        let (pass, nav) = (pair(&pass), pair(&nav));
        let post = reqwest::Method::POST;

        // Without either cookie: the password page, saying the form was not
        // passed on, and going to the start after the password.
        let (status, page) = send(&base, post.clone(), "navigate", "document", None).await;
        assert_eq!(status, 200);
        assert!(page.contains("You got here by sending a form"), "{page}");
        assert!(page.contains(r#"name="to" value="/""#), "{page}");
        // A page load asks for the password and comes back to its address.
        let (_, page) = send(&base, reqwest::Method::GET, "navigate", "document", None).await;
        assert!(!page.contains("You got here by sending a form"));
        assert!(page.contains(r#"name="to" value="/cb""#), "{page}");

        // The second cookie opens a top-level page load from another site,
        // which reaches the laptop as it was sent, less our cookies.
        assert!(seen.lock().unwrap().is_empty(), "nothing got through yet");
        let (status, page) = send(&base, post.clone(), "navigate", "document", Some(nav)).await;
        assert_eq!(status, 200);
        assert!(page.contains("<title>Acme</title>"), "{page}");
        let sent = seen.lock().unwrap().pop().unwrap();
        assert!(sent.starts_with("POST /cb HTTP/1.1\r\n"), "{sent}");
        assert!(sent.ends_with("\r\n\r\ncode=1"), "{sent}");
        let sent = sent.to_ascii_lowercase();
        assert!(
            sent.contains("\r\norigin: https://idp.example\r\n"),
            "{sent}"
        );
        assert!(sent.contains("\r\ncookie: app=1\r\n"), "{sent}");
        assert!(!sent.contains("whk-pass"), "{sent}");
        // Not a WebSocket, nor another method.
        for method in [reqwest::Method::PUT, reqwest::Method::DELETE] {
            let (status, page) = send(&base, method, "navigate", "document", Some(nav)).await;
            assert!(
                page.contains("This preview needs a password"),
                "{status} {page}"
            );
        }
        // Not a frame, a fetch, or a browser without fetch metadata.
        let (_, page) = send(&base, post.clone(), "navigate", "iframe", Some(nav)).await;
        assert!(page.contains("This preview needs a password"), "{page}");
        let (status, _) = send(&base, post.clone(), "cors", "empty", Some(nav)).await;
        assert_eq!(status, 401);
        // A browser without fetch metadata gets only what the pass opens:
        // the password page, as for any form it sends.
        let r = reqwest::Client::new()
            .post(format!("{base}/cb"))
            .header("host", "acme.sharehooks.localhost:4000")
            .header("accept", "text/html")
            .header("cookie", nav)
            .body("code=1")
            .send()
            .await
            .unwrap();
        let page = r.text().await.unwrap();
        assert!(page.contains("You got here by sending a form"), "{page}");
        // The pass still opens everything.
        let (status, page) = send(&base, post, "cors", "empty", Some(pass)).await;
        assert_eq!(status, 200);
        assert!(page.contains("<title>Acme</title>"), "{page}");
    }

    #[tokio::test]
    async fn a_form_from_another_site_reaches_a_visitor_who_saw_the_notice() {
        let (base, state) = edge().await;
        let raw = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\nconnection: close\r\n\r\n{PAGE}"
        );
        share_answering_behind(&state, raw.into_bytes(), None, true).await;
        let key = state.config.edge_secret.as_bytes();
        let [_, nav] = notice::seen_cookies(key, "u1|acme|run-1", false, unix_now());
        let post = reqwest::Method::POST;

        let (status, page) = send(&base, post.clone(), "navigate", "document", None).await;
        assert_eq!(status, 200);
        assert!(page.contains("You got here by sending a form"), "{page}");
        assert!(page.contains(r#"name="to" value="/""#), "{page}");

        let (_, page) = send(
            &base,
            post.clone(),
            "navigate",
            "document",
            Some(pair(&nav)),
        )
        .await;
        assert!(page.contains("<title>Acme</title>"), "{page}");
        let (_, page) = send(&base, post, "navigate", "iframe", Some(pair(&nav))).await;
        assert!(page.contains("about to open a preview"), "{page}");

        // Continue sets both cookies, the second SameSite=None only over
        // HTTPS: in development both are Lax.
        let r = no_redirects()
            .post(format!("{base}{}", notice::CONTINUE_PATH))
            .header("host", "acme.sharehooks.localhost:4000")
            .header("origin", "http://acme.sharehooks.localhost:4000")
            .header("sec-fetch-site", "same-origin")
            .header("sec-fetch-mode", "navigate")
            .header("content-type", "application/x-www-form-urlencoded")
            .body("to=%2Fcb")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 303);
        assert_eq!(r.headers()["location"], "/cb");
        let set: Vec<&str> = r
            .headers()
            .get_all("set-cookie")
            .iter()
            .map(|v| v.to_str().unwrap())
            .collect();
        assert_eq!(set.len(), 2, "{set:?}");
        assert!(set[0].starts_with("whk-seen=") && set[0].ends_with("SameSite=Lax"));
        assert!(set[1].starts_with("whk-seen-nav=") && set[1].ends_with("SameSite=Lax"));
    }

    /// A web app answering every request with `json`, as `/api/edge/unlock`
    /// does for a wrong password.
    async fn web_answering(json: &'static str) -> String {
        use tokio::io::AsyncWriteExt;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                tokio::spawn(async move {
                    read_request(&mut stream).await;
                    let answer = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{json}",
                        json.len()
                    );
                    let _ = stream.write_all(answer.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        format!("http://{address}")
    }

    #[tokio::test]
    async fn a_wrong_password_still_says_the_form_was_not_passed_on() {
        let web = web_answering(r#"{"ok":false}"#).await;
        let (base, state) = edge_asking(&web).await;
        share_answering_behind(&state, Vec::new(), Some("v1".into()), false).await;
        let (_, page) = send(&base, reqwest::Method::POST, "navigate", "document", None).await;
        assert!(page.contains(r#"name="form" value="1""#), "{page}");
        let r = reqwest::Client::new()
            .post(format!("{base}{}", gate::UNLOCK_PATH))
            .header("host", "acme.sharehooks.localhost:4000")
            .header("origin", "http://acme.sharehooks.localhost:4000")
            .header("sec-fetch-site", "same-origin")
            .header("sec-fetch-mode", "navigate")
            .header("content-type", "application/x-www-form-urlencoded")
            .body("password=x&to=%2F&form=1")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403);
        let page = r.text().await.unwrap();
        assert!(page.contains("That password isn't right."), "{page}");
        assert!(page.contains("You got here by sending a form"), "{page}");
        assert!(page.contains(r#"name="form" value="1""#), "{page}");
    }

    #[tokio::test]
    async fn a_form_from_another_site_needs_both_cookies_where_both_apply() {
        let (base, state) = edge().await;
        let raw = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\nconnection: close\r\n\r\n{PAGE}"
        );
        share_answering_behind(&state, raw.into_bytes(), Some("v1".into()), true).await;
        let key = state.config.edge_secret.as_bytes();
        let [_, pass_nav] = gate::pass_cookies(key, "acme", "v1", false, unix_now());
        let [_, seen_nav] = notice::seen_cookies(key, "u1|acme|run-1", false, unix_now());
        let post = reqwest::Method::POST;

        let only_pass = pair(&pass_nav).to_string();
        let (_, page) = send(
            &base,
            post.clone(),
            "navigate",
            "document",
            Some(&only_pass),
        )
        .await;
        assert!(page.contains("about to open a preview"), "{page}");
        assert!(page.contains("You got here by sending a form"), "{page}");
        let both = format!("{}; {}", pair(&pass_nav), pair(&seen_nav));
        let (_, page) = send(&base, post, "navigate", "document", Some(&both)).await;
        assert!(page.contains("<title>Acme</title>"), "{page}");
    }

    fn badged(body: &[u8]) -> bool {
        String::from_utf8_lossy(body).contains("/__whk/badge.js")
    }

    #[tokio::test]
    async fn every_page_gets_the_button_whatever_its_status_or_type() {
        for head in [
            "HTTP/1.1 200 OK\r\ncontent-type: text/html",
            "HTTP/1.1 404 Not Found\r\ncontent-type: text/html; charset=utf-8",
            "HTTP/1.1 500 Internal Server Error\r\ncontent-type: text/html",
            "HTTP/1.1 200 OK\r\ncontent-type: application/xhtml+xml",
        ] {
            let (status, _, body) = visit(head, PAGE.as_bytes()).await;
            assert!(badged(&body), "{head}: {status}");
        }
    }

    #[tokio::test]
    async fn a_compressed_page_is_read_back_and_gets_the_button() {
        let gzipped = gzip(PAGE).await;
        let (status, headers, body) = visit(
            "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-encoding: gzip",
            &gzipped,
        )
        .await;
        assert_eq!(status, 200);
        assert!(headers.get("content-encoding").is_none());
        assert!(badged(&body));
        assert!(String::from_utf8_lossy(&body).contains("<title>Acme</title>"));
        // An encoding the edge cannot read is refused on a page load.
        let (status, _, body) = visit(
            "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-encoding: zstd",
            b"\x28\xb5\x2f\xfd",
        )
        .await;
        assert_eq!(status, 403);
        assert!(!badged(&body));
    }

    #[tokio::test]
    async fn type_tricks_do_not_get_past_the_check() {
        // A list of types, two headers, Connection naming the type, and a
        // redirect without a place to go.
        for head in [
            "HTTP/1.1 200 OK\r\ncontent-type: text/html, video/mp4",
            "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-type: application/octet-stream",
            "HTTP/1.1 302 Found\r\nlocation: \r\ncontent-type: application/octet-stream",
        ] {
            let (status, _, _) = visit(head, b"MZ\x90\x00").await;
            assert_eq!(status, 403, "{head}");
        }
        let (status, headers, _) = visit(
            "HTTP/1.1 200 OK\r\nconnection: content-type\r\ncontent-type: text/plain",
            b"text",
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(headers["content-type"], "text/plain");
    }

    #[tokio::test]
    async fn an_empty_encoding_before_gzip_is_refused_not_passed_compressed() {
        let gzipped = gzip(PAGE).await;
        let (status, _, body) = visit(
            "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-encoding: \r\ncontent-encoding: gzip",
            &gzipped,
        )
        .await;
        assert_eq!(status, 403);
        assert!(!badged(&body));
    }

    #[tokio::test]
    async fn a_16_mib_brotli_window_is_refused_on_a_page_load() {
        // WBITS 24 in the stream's first byte, then anything: the edge
        // refuses before a decoder reserves the window.
        let (status, _, _) = visit(
            "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-encoding: br",
            &[0x0f, 0x00, 0x00, 0x00],
        )
        .await;
        assert_eq!(status, 403);
    }

    #[tokio::test]
    async fn xml_shown_as_a_page_is_looked_at_but_not_changed() {
        let xml = "<?xml version=\"1.0\"?><html xmlns=\"http://www.w3.org/1999/xhtml\"><head><title>Acme</title></head></html>";
        for kind in ["text/xml", "application/xml", "application/rss+xml"] {
            let (status, _, body) = visit(
                &format!("HTTP/1.1 200 OK\r\ncontent-type: {kind}"),
                xml.as_bytes(),
            )
            .await;
            assert_eq!(status, 200, "{kind}");
            assert_eq!(String::from_utf8_lossy(&body), xml, "{kind}");
        }
        // Compressed XML on a page load is read back like a page.
        let gzipped = gzip(xml).await;
        let (status, headers, body) = visit(
            "HTTP/1.1 200 OK\r\ncontent-type: application/xml\r\ncontent-encoding: gzip",
            &gzipped,
        )
        .await;
        assert_eq!(status, 200);
        assert!(headers.get("content-encoding").is_none());
        assert_eq!(String::from_utf8_lossy(&body), xml);
    }

    #[tokio::test]
    async fn a_redirects_body_is_cut_to_a_few_kilobytes() {
        let zip = vec![b'P'; 200 * 1024];
        for head in [
            "HTTP/1.1 302 Found\r\nlocation: /\r\ncontent-type: application/zip".to_string(),
            format!(
                "HTTP/1.1 302 Found\r\nlocation: /\r\ncontent-type: application/zip\r\ncontent-length: {}",
                zip.len()
            ),
        ] {
            let (status, headers, body) = visit(&head, &zip).await;
            assert_eq!(status, 302);
            assert!(body.len() <= content::MAX_REDIRECT_BODY, "{}", body.len());
            assert!(headers.get("content-length").is_none_or(|l| {
                l.to_str().unwrap().parse::<usize>().unwrap() <= content::MAX_REDIRECT_BODY
            }));
        }
    }

    const HOST: &str = "acme.sharehooks.localhost:4000";
    const OK: &[u8] = b"HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 2\r\n\r\nok";

    /// Until `now` says so, or the test fails.
    async fn until(what: &str, now: impl Fn() -> bool) {
        for _ in 0..500 {
            if now() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("not so: {what}");
    }

    /// `acme` with an app answering once for each permit, and one visitor's
    /// 100 requests to it: 64 at the app, 36 waiting.
    async fn page_waiting() -> (
        String,
        State,
        Arc<Semaphore>,
        Arc<std::sync::Mutex<Vec<String>>>,
        tokio::task::JoinSet<u16>,
    ) {
        let web = web_answering(
            r#"{"shareId":"s1","userId":"u1","name":"acme","url":"http://acme.sharehooks.localhost:4000"}"#,
        )
        .await;
        let (base, state) = edge_asking(&web).await;
        let answers = Arc::new(Semaphore::new(0));
        let seen = share_opened(&base, &state, OK.to_vec(), answers.clone()).await;
        let mut page = tokio::task::JoinSet::new();
        for i in 0..100 {
            let base = base.clone();
            page.spawn(async move {
                let path = format!("/m{i}.js");
                get(&base, HOST, &path).await.status().as_u16()
            });
        }
        until("36 wait", || state.waiting.count() == 36).await;
        until("64 at the app", || seen.lock().unwrap().len() == 64).await;
        (base, state, answers, seen, page)
    }

    #[tokio::test]
    async fn what_passes_the_streams_waits_and_reaches_the_app_once() {
        let (_base, state, answers, seen, page) = page_waiting().await;
        answers.add_permits(100);
        assert!(page.join_all().await.iter().all(|status| *status == 200));
        let paths: std::collections::HashSet<String> = seen
            .lock()
            .unwrap()
            .iter()
            .map(|r| r.split(' ').nth(1).unwrap().to_string())
            .collect();
        assert_eq!(paths.len(), 100);
        assert_eq!(seen.lock().unwrap().len(), 100, "none sent twice");
        assert_eq!(state.waiting.count(), 0);
    }

    #[tokio::test]
    async fn a_visitor_who_hangs_up_leaves_the_line_at_once() {
        use tokio::io::AsyncWriteExt;
        let (base, state, answers, seen, page) = page_waiting().await;
        let address = base.strip_prefix("http://").unwrap();
        for (body, places) in [
            // hyper takes this in with the head, and sees the end itself.
            (0, 1),
            // Of this it takes the start, and the rest waits in the kernel.
            (60_000, 3),
        ] {
            let mut visitor = tokio::net::TcpStream::connect(address).await.unwrap();
            let mut request =
                format!("POST /gone HTTP/1.1\r\nhost: {HOST}\r\ncontent-length: {body}\r\n\r\n")
                    .into_bytes();
            request.resize(request.len() + body, b'a');
            visitor.write_all(&request).await.unwrap();
            until("it waits", || state.waiting.count() == 36 + places).await;
            tokio::time::sleep(Duration::from_millis(50)).await;
            assert_eq!(state.waiting.count(), 36 + places, "a body is no hang-up");
            drop(visitor);
            until("it left", || state.waiting.count() == 36).await;
        }
        answers.add_permits(100);
        assert_eq!(page.join_all().await.len(), 100);
        assert!(!seen.lock().unwrap().iter().any(|r| r.contains("/gone")));
    }

    #[tokio::test]
    async fn a_share_that_ends_sends_those_waiting_away() {
        let (_base, state, _answers, seen, page) = page_waiting().await;
        assert!(state.registry.close_share("s1", "stopped"));
        let statuses = page.join_all().await;
        assert_eq!(statuses.iter().filter(|s| **s == 404).count(), 36);
        assert_eq!(state.waiting.count(), 0);
        assert_eq!(seen.lock().unwrap().len(), 64);
    }

    #[tokio::test]
    async fn a_password_set_meanwhile_stops_those_waiting() {
        let (_base, state, answers, seen, page) = page_waiting().await;
        state.registry.set_gate("s1", Some("v1".into()));
        answers.add_permits(100);
        let statuses = page.join_all().await;
        assert_eq!(statuses.iter().filter(|s| **s == 401).count(), 36);
        assert_eq!(seen.lock().unwrap().len(), 64);
    }

    #[tokio::test]
    async fn a_form_for_the_edge_holds_a_stream_and_not_for_long() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        for path in [notice::CONTINUE_PATH, inject::FLAG_PATH, gate::UNLOCK_PATH] {
            let (base, state) = edge().await;
            share_answering_behind(&state, Vec::new(), Some("v1".into()), true).await;
            let session = state.registry.get("acme").unwrap();
            let visitor = session.limits.visitor("127.0.0.1");
            let counts =
                || [&visitor.requests, &session.share_streams, &session.streams].map(|s| s.count());
            let half_a_form = async || {
                let address = base.strip_prefix("http://").unwrap();
                let mut sent = tokio::net::TcpStream::connect(address).await.unwrap();
                let form = format!(
                    "POST {path} HTTP/1.1\r\nhost: {HOST}\r\norigin: http://{HOST}\r\ncontent-length: 100\r\n\r\nto=%2F"
                );
                sent.write_all(form.as_bytes()).await.unwrap();
                sent
            };
            let answer = async |mut sent: tokio::net::TcpStream| {
                let mut answer = String::new();
                let end = sent.read_to_string(&mut answer);
                let ended = tokio::time::timeout(Duration::from_secs(5), end).await;
                assert!(ended.is_ok(), "{path}: the connection ends");
                answer[9..12].to_string()
            };

            let sent = half_a_form().await;
            until("it is counted", || counts() == [1, 1, 1]).await;
            assert_ne!(answer(sent).await, "429", "{path}");
            assert_eq!(counts(), [0, 0, 0], "{path}");

            // None is read while the visitor, the share or the account has
            // no stream left.
            for full in [&visitor.requests, &session.share_streams, &session.streams] {
                let _held: Vec<_> = std::iter::from_fn(|| full.enter()).collect();
                assert_eq!(answer(half_a_form().await).await, "429", "{path}");
            }
        }
    }
}
