//! webhooks-mx: the receive-only SMTP host for email capture.
//!
//! Accepts mail for `{slug}[+tag]@mailhooks.cc`, asks the receiver whether
//! each recipient can take it, and hands accepted messages to the receiver's
//! private mail API over the private network. It never sends mail and never
//! stores messages itself.

mod auth_check;
mod config;
mod egress;
mod expiring;
mod ingest;
mod limits;
mod observability;
mod posthog;
mod reply;
mod retry_store;
mod sender_setup;
mod session;
mod spam_check;
mod tls;

use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Semaphore, watch};

use auth_check::{AuthChecker, AuthOutcome, AuthRequest, LateReverseDns, ReverseDns};
use config::Config;
use expiring::Expiring;
use ingest::{Delivery, Ingest};
use limits::{Client, ClientKey, Limiter, Lookup, SlotGuard, is_trusted_name};
use reply::{CheckStatus, DeliverOutcome, Reply};
use retry_store::RetryStore;
use session::{Backend, Peer, Session, Shared};
use spam_check::{SpamChecker, SpamRequest};
use tls::TlsProvider;

/// How long running sessions get to finish after SIGTERM.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(30);
/// Refused connections are logged at most this often per client.
const REFUSAL_LOG_EVERY: Duration = Duration::from_secs(60);
/// How long a reverse-DNS answer is reused for later connections.
const REVERSE_DNS_CACHE_FOR: Duration = Duration::from_secs(600);
/// How long a lookup that did not finish is remembered: long enough that a
/// sender behind a slow reverse zone does not wait the full lookup budget
/// (and take a lookup slot) on every connection, short enough that the next
/// minute asks again.
const REVERSE_DNS_TEMPERROR_FOR: Duration = Duration::from_secs(60);
/// Most entries kept in each of the per-client caches.
const CACHE_CAP: usize = 50_000;

struct LiveBackend {
    ingest: Ingest,
    auth: AuthChecker,
    spam: Option<SpamChecker>,
}

impl Backend for LiveBackend {
    async fn check_recipient(&self, address: &str) -> CheckStatus {
        self.ingest.check(address).await
    }

    async fn deliver(&self, delivery: Delivery) -> DeliverOutcome {
        self.ingest.deliver(delivery).await
    }

    async fn authenticate(&self, request: AuthRequest) -> AuthOutcome {
        self.auth.check(request).await
    }

    async fn score(&self, request: SpamRequest) -> Option<serde_json::Value> {
        match &self.spam {
            Some(checker) => Some(checker.check(request).await),
            None => None,
        }
    }
}

/// Everything the accept loops share.
struct Server {
    shared: Shared<LiveBackend>,
    auth: AuthChecker,
    trusted_rdns: Vec<String>,
    sessions: Arc<Semaphore>,
    refusals: Mutex<Expiring<ClientKey, Instant>>,
    /// Recent reverse-DNS answers: a sending server usually opens several
    /// connections in a row.
    reverse_dns: Mutex<Expiring<IpAddr, (ReverseDns, Instant)>>,
    /// When the host-wide reverse lookup cap was last logged.
    lookup_cap_logged: Mutex<Option<Instant>>,
}

fn main() {
    // Error reporting first, before the runtime starts its threads, so they and the
    // panic hook see the clients. Dropping the guards at the end sends what is
    // queued.
    let _statoss = observability::init();
    let _posthog = observability::init_posthog();
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to start the Tokio runtime")
        .block_on(run(_statoss.is_enabled(), _posthog.is_enabled()));
}

async fn run(statoss: bool, posthog: bool) {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;

    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "webhooks_mx=info".into()),
        )
        .with(tracing_subscriber::fmt::layer().with_target(false))
        .with(statoss.then(observability::layer))
        .with(posthog::layer())
        .init();
    if statoss || posthog {
        observability::spawn_held_back_reporter();
    }

    let config = Config::from_env();
    tracing::info!(?config, "starting");

    // Without a certificate, plaintext delivery still works for most senders;
    // refusing all mail over a certificate problem would be worse. A missing
    // or broken certificate is retried, so a renewal fixes it without a
    // restart.
    let tls = match (&config.tls_cert, &config.tls_key) {
        (Some(cert), Some(key)) => Some(Arc::new(TlsProvider::new(cert.clone(), key.clone()))),
        _ => {
            tracing::warn!("no TLS certificate configured; STARTTLS is off");
            None
        }
    };

    let now = chrono::Utc::now().timestamp() as u64;
    let retry_store =
        match RetryStore::open(config.state_dir.join("retry-hashes"), retry_store::TTL, now) {
            Ok(store) => {
                tracing::info!(entries = store.len(), "retry store loaded");
                store
            }
            Err(e) => {
                tracing::error!(error = %e, "could not open the retry store; keeping it in memory");
                RetryStore::in_memory(retry_store::TTL)
            }
        };

    // One authentication check per buffered message; a check whose message
    // already got its reply keeps its slot until it has really stopped.
    let auth = AuthChecker::new(
        &config.hostname,
        config.timeouts.auth_checks,
        config.data_slots,
        &config.dns_servers,
    );
    let server = Arc::new(Server {
        shared: Shared {
            backend: LiveBackend {
                ingest: Ingest::new(
                    &config.ingest_url,
                    &config.shared_secret,
                    config.timeouts.check_call,
                    config.timeouts.deliver_call,
                ),
                auth: auth.clone(),
                // One rspamd check per buffered message, like the auth checks.
                spam: config.rspamd_url.as_deref().map(|url| {
                    tracing::info!(url, "spam scoring on");
                    SpamChecker::new(url, config.timeouts.spam_check, config.data_slots)
                }),
            },
            hostname: config.hostname.clone(),
            tls,
            limiter: Limiter::new(config.limits.clone()),
            retry_store: Arc::new(retry_store),
            data_slots: Arc::new(Semaphore::new(config.data_slots)),
            timeouts: config.timeouts.clone(),
        },
        auth,
        trusted_rdns: config.trusted_rdns.clone(),
        sessions: Arc::new(Semaphore::new(config.max_sessions)),
        refusals: Mutex::new(Expiring::capped(CACHE_CAP)),
        reverse_dns: Mutex::new(Expiring::capped(CACHE_CAP)),
        lookup_cap_logged: Mutex::new(None),
    });
    let (stop, stopped) = watch::channel(false);

    let mut accept_loops = Vec::new();
    for addr in &config.listen {
        let listener = TcpListener::bind(addr)
            .await
            .unwrap_or_else(|e| panic!("could not listen on {addr}: {e}"));
        tracing::info!(addr, "listening for SMTP");
        accept_loops.push(tokio::spawn(accept_loop(
            listener,
            server.clone(),
            stopped.clone(),
        )));
    }
    if let Some(egress) = &config.egress {
        let listener = TcpListener::bind(&egress.listen)
            .await
            .unwrap_or_else(|e| panic!("could not listen on {}: {e}", egress.listen));
        if egress.allow_private {
            tracing::warn!(
                "the file drop egress lets private addresses through (development only)"
            );
        }
        tracing::info!(addr = %egress.listen, "listening for file drop egress");
        tokio::spawn(egress::serve(
            listener,
            egress::Egress::new(
                egress.secret.clone(),
                egress.allow_private,
                egress.deny.clone(),
            ),
            stopped.clone(),
        ));
    }
    if let Some(addr) = &config.health_addr {
        let listener = TcpListener::bind(addr)
            .await
            .unwrap_or_else(|e| panic!("could not listen on {addr}: {e}"));
        tokio::spawn(health(listener));
    }

    shutdown_signal().await;
    tracing::info!("shutting down");
    let _ = stop.send(true);
    for handle in accept_loops {
        let _ = handle.await;
    }
    // Every session holds a permit; getting all of them back means all ended.
    let all = u32::try_from(config.max_sessions).unwrap_or(u32::MAX);
    if tokio::time::timeout(SHUTDOWN_GRACE, server.sessions.acquire_many(all))
        .await
        .is_err()
    {
        tracing::warn!("sessions still running after the grace period; exiting anyway");
    }
}

async fn accept_loop(
    listener: TcpListener,
    server: Arc<Server>,
    mut stopped: watch::Receiver<bool>,
) {
    loop {
        let accepted = tokio::select! {
            accepted = listener.accept() => accepted,
            _ = stopped.wait_for(|stop| *stop) => return,
        };
        let (stream, peer) = match accepted {
            Ok(accepted) => accepted,
            Err(e) => {
                tracing::warn!(error = %e, "accept failed");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let ip = peer.ip().to_canonical();

        let Ok(permit) = server.sessions.clone().try_acquire_owned() else {
            server.refuse(stream, Client::new(ip, false), &reply::TOO_BUSY);
            continue;
        };
        let server = server.clone();
        let stopped = stopped.clone();
        tokio::spawn(async move {
            let _permit = permit;
            // Reverse DNS decides whether the client is a known provider,
            // which sets its limits, so it is looked up before anything else,
            // under a per-client cap of its own.
            let (reverse_dns, late_reverse_dns) = match server.cached_reverse_dns(ip) {
                Some(found) => (found, None),
                None => match server.shared.limiter.start_lookup(ip) {
                    Lookup::Started(lookup) => {
                        let mut answer = server.clone().look_up_reverse_dns(ip, lookup);
                        let wait = server.shared.timeouts.reverse_dns;
                        let found = tokio::time::timeout(wait, answer.wait_for(Option::is_some))
                            .await
                            .ok()
                            .and_then(|found| found.ok().and_then(|found| (*found).clone()));
                        match found {
                            Some(found) => (found, None),
                            // The session starts without it; its messages
                            // take the answer if it comes in time.
                            None => (ReverseDns::incomplete(), Some(answer)),
                        }
                    }
                    Lookup::Refused => {
                        server.refuse(stream, Client::new(ip, false), &reply::TOO_BUSY);
                        return;
                    }
                    // Every lookup the host allows is running: the session
                    // goes on with reverse DNS not checked (iprev temperror,
                    // neither a pass nor a fail), and nothing is cached.
                    // Trust needs a confirmed name, so a trusted provider
                    // arriving while the cap is full gets the untrusted
                    // limits for this session: the price of the cap.
                    Lookup::Unchecked => {
                        server.note_lookup_cap();
                        (ReverseDns::incomplete(), None)
                    }
                },
            };
            let trusted = reverse_dns.confirmed
                && reverse_dns
                    .name
                    .as_deref()
                    .is_some_and(|name| is_trusted_name(name, &server.trusted_rdns));
            let client = Client::new(ip, trusted);
            let Some(_slot) = server.shared.limiter.open_session(client) else {
                server.refuse(stream, client, &reply::TOO_BUSY);
                return;
            };
            let peer = Peer {
                ip,
                client,
                reverse_dns,
                late_reverse_dns,
            };
            let stats = Session::new(&server.shared, stream, peer, stopped)
                .run()
                .await;
            // Debug only: mail traffic, like webhook traffic, is not logged
            // per connection in production.
            tracing::debug!(
                %ip,
                trusted,
                tls = stats.tls,
                accepted = stats.messages_accepted,
                refused = stats.messages_refused,
                deferred = stats.messages_deferred,
                recipients_refused = stats.recipients_refused,
                closed_by = stats.closed_by,
                "session"
            );
        });
    }
}

impl Server {
    fn cached_reverse_dns(&self, ip: IpAddr) -> Option<ReverseDns> {
        let cache = self.reverse_dns.lock().unwrap_or_else(|e| e.into_inner());
        cache
            .get(&ip)
            .filter(|(found, at)| {
                let keep = if found.temporary_error {
                    REVERSE_DNS_TEMPERROR_FOR
                } else {
                    REVERSE_DNS_CACHE_FOR
                };
                at.elapsed() < keep
            })
            .map(|(found, _)| found.clone())
    }

    /// Starts the reverse lookup for `ip` on a task of its own, so it can
    /// outlive the connection's wait: a dropped lookup would leave nothing in
    /// the resolver's cache either. The client's lookup slot is held until it
    /// ends, and a definite answer is remembered for later connections.
    fn look_up_reverse_dns(self: Arc<Self>, ip: IpAddr, slot: SlotGuard) -> LateReverseDns {
        let (answer, receiver) = watch::channel(None);
        tokio::spawn(async move {
            let _slot = slot;
            let budget = self.shared.timeouts.reverse_dns_lookup;
            let found = self.auth.reverse_dns(ip, budget).await;
            self.remember_reverse_dns(ip, &found);
            let _ = answer.send(Some(found));
        });
        receiver
    }

    /// A lookup that did not finish is remembered only briefly
    /// (REVERSE_DNS_TEMPERROR_FOR), so a later minute asks again.
    /// A late temperror never replaces a definite answer another connection's
    /// lookup cached meanwhile.
    fn remember_reverse_dns(&self, ip: IpAddr, found: &ReverseDns) {
        let now = Instant::now();
        let mut cache = self.reverse_dns.lock().unwrap_or_else(|e| e.into_inner());
        if found.temporary_error
            && cache.get(&ip).is_some_and(|(known, at)| {
                !known.temporary_error && at.elapsed() < REVERSE_DNS_CACHE_FOR
            })
        {
            return;
        }
        cache.insert(ip, (found.clone(), now), |_, (_, at)| {
            now.duration_since(*at) < REVERSE_DNS_CACHE_FOR
        });
    }

    /// Logs, at most once a minute, that connections are going on without
    /// reverse DNS because every lookup slot on the host is taken.
    fn note_lookup_cap(&self) {
        let now = Instant::now();
        let mut logged = self
            .lookup_cap_logged
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if logged.is_none_or(|at| now.duration_since(at) >= REFUSAL_LOG_EVERY) {
            *logged = Some(now);
            tracing::warn!(
                max = self.shared.limiter.limits().reverse_lookups,
                "reverse lookups at the host's cap; new connections go on unchecked"
            );
        }
    }

    /// Send one 421 and close, without holding a session slot. Logged at most
    /// once a minute per client, so a flood does not flood the log too.
    fn refuse(&self, mut stream: TcpStream, client: Client, reply: &Reply) {
        let now = Instant::now();
        let log = {
            let mut refusals = self.refusals.lock().unwrap_or_else(|e| e.into_inner());
            match refusals.get(&client.key) {
                Some(at) if now.duration_since(*at) < REFUSAL_LOG_EVERY => false,
                _ => {
                    refusals.insert(client.key, now, |_, at| {
                        now.duration_since(*at) < REFUSAL_LOG_EVERY
                    });
                    true
                }
            }
        };
        if log {
            let ip = stream.peer_addr().map(|a| a.ip().to_canonical()).ok();
            tracing::info!(ip = ?ip, code = reply.code, "connection refused");
        }
        let bytes = reply.to_bytes();
        tokio::spawn(async move {
            let _ = tokio::time::timeout(Duration::from_secs(5), async {
                let _ = stream.write_all(&bytes).await;
                let _ = stream.shutdown().await;
            })
            .await;
        });
    }
}

/// A plain-HTTP liveness answer for container health checks.
async fn health(listener: TcpListener) {
    loop {
        let Ok((mut stream, _)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(100)).await;
            continue;
        };
        tokio::spawn(async move {
            let _ = stream
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok")
                .await;
            let _ = stream.shutdown().await;
        });
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {}
        () = terminate => {}
    }
}
