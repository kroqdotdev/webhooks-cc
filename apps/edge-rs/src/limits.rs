//! Limits that keep one share from swamping the laptop it runs on, or the
//! home line the edge sits on: requests a second per share and per visitor,
//! and streams in flight per visitor, share and account. A dev server such
//! as Vite sends every source file as a request of its own, so a page load
//! can be a thousand requests at once: the buckets are deep, and requests
//! past the streams wait their turn (turns.rs). A visitor is an IPv4 address
//! or an IPv6 /56 (main.rs).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// Requests a second a share sustains, and the burst it may spend at once.
/// How hard the laptop works at any moment is up to the streams below, and
/// what visitors download to the pace (pace.rs). The rate is there so that
/// nobody keeps a laptop busy, or fills the day's access log, for hours. So
/// it stays low, and the burst takes the page loads: two visitors' at their
/// most.
const SHARE_RATE: f64 = 50.0;
const SHARE_BURST: f64 = 8000.0;
/// The same for one visitor (one address) on one share, so a single
/// visitor cannot spend the whole share's allowance: a page of a thousand
/// modules and three quick reloads, then one every 40 seconds.
const VISITOR_RATE: f64 = 25.0;
const VISITOR_BURST: f64 = 4000.0;
/// Requests in flight and open WebSockets, across an account's shares.
pub const ACCOUNT_STREAMS: usize = 256;
/// The same for one share, below the account's, so the visitors of one
/// share (or someone holding its sockets open) leave room for the rest.
pub const SHARE_STREAMS: usize = 192;
/// And across every account, which bounds what they hold in the edge. An
/// account gets no more of them than it leaves free (turns.rs). Webhooks
/// relayed to `whk tunnel --live` (relay.rs) are apart.
pub const EDGE_STREAMS: usize = 4096;
/// The requests in flight of one visitor on one share, so a single visitor
/// holding idle connections cannot use up the account's.
const VISITOR_STREAMS: usize = 64;
/// The WebSockets one visitor may hold open: a page needs one or two (live
/// reload), and a socket stays open, unlike a request. Beside their
/// requests, so live reload connects while a page's requests wait.
const VISITOR_SOCKETS: usize = 16;
/// Phishing reports from badge.js (inject.rs) one visitor may send a share:
/// a few, then one a minute. Each makes the edge read a title.
const FLAG_RATE: f64 = 1.0 / 60.0;
const FLAG_BURST: f64 = 5.0;
/// How often the CLI hears that visitors are being turned away.
const WARN_EVERY: Duration = Duration::from_secs(30);
/// Visitors remembered per share before the idle ones are forgotten.
const VISITORS_KEPT: usize = 10_000;
/// Password tries (password page): ten a visitor, then one a minute; a
/// hundred a share, then one every six seconds, so many addresses together
/// cannot guess either.
const TRY_VISITOR_RATE: f64 = 1.0 / 60.0;
const TRY_VISITOR_BURST: f64 = 10.0;
const TRY_SHARE_RATE: f64 = 1.0 / 6.0;
const TRY_SHARE_BURST: f64 = 100.0;

/// A bucket of tokens: a burst at once, then a rate.
#[derive(Debug)]
pub(crate) struct Bucket {
    tokens: f64,
    at: Instant,
}

impl Bucket {
    pub(crate) fn full(burst: f64, now: Instant) -> Self {
        Self {
            tokens: burst,
            at: now,
        }
    }

    fn refill(&mut self, rate: f64, burst: f64, now: Instant) {
        let elapsed = now.saturating_duration_since(self.at).as_secs_f64();
        self.tokens = (self.tokens + elapsed * rate).min(burst);
        self.at = now;
    }

    /// Takes one token, if there is one.
    pub(crate) fn take(&mut self, rate: f64, burst: f64, now: Instant) -> bool {
        self.refill(rate, burst, now);
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }

    /// Whether it would be full by now, so forgetting it changes nothing.
    pub(crate) fn idle(&self, rate: f64, burst: f64, now: Instant) -> bool {
        let elapsed = now.saturating_duration_since(self.at).as_secs_f64();
        self.tokens + elapsed * rate >= burst
    }
}

/// Tunnel connections a network may open: a CLI reconnects with a growing
/// wait, so this only stops a flood (each try costs the web app a lookup).
const CONNECT_RATE: f64 = 0.5;
const CONNECT_BURST: f64 = 20.0;

/// Buckets for `/v1/connect`, by network.
#[derive(Debug, Default)]
pub struct ConnectLimits(Mutex<HashMap<String, Bucket>>);

impl ConnectLimits {
    pub fn allow(&self, network: &str, now: Instant) -> bool {
        take_one(&self.0, network, CONNECT_RATE, CONNECT_BURST, now)
    }
}

/// Takes one token from `key`'s bucket, which starts full. Buckets that
/// filled up again are dropped once [`VISITORS_KEPT`] are kept.
fn take_one(
    buckets: &Mutex<HashMap<String, Bucket>>,
    key: &str,
    rate: f64,
    burst: f64,
    now: Instant,
) -> bool {
    let mut buckets = buckets.lock().unwrap();
    if buckets.len() >= VISITORS_KEPT {
        buckets.retain(|_, b| !b.idle(rate, burst, now));
    }
    buckets
        .entry(key.to_string())
        .or_insert_with(|| Bucket::full(burst, now))
        .take(rate, burst, now)
}

/// One share's buckets.
#[derive(Debug)]
pub struct ShareLimits {
    share: Mutex<Bucket>,
    visitors: Mutex<HashMap<String, Bucket>>,
    tries: Mutex<Bucket>,
    visitor_tries: Mutex<HashMap<String, Bucket>>,
    visitor_streams: Mutex<HashMap<String, Arc<VisitorStreams>>>,
    flags: Mutex<HashMap<String, Bucket>>,
    warned: Mutex<Option<Instant>>,
    blocked_warned: Mutex<Option<Instant>>,
    over_warned: Mutex<Option<Instant>>,
    debugger_warned: AtomicBool,
}

/// Whether `at` was long enough ago to say something again, marking now.
fn due(at: &Mutex<Option<Instant>>, now: Instant) -> bool {
    let mut at = at.lock().unwrap();
    if at.is_some_and(|t| now.saturating_duration_since(t) < WARN_EVERY) {
        return false;
    }
    *at = Some(now);
    true
}

impl ShareLimits {
    pub fn new(now: Instant) -> Self {
        Self {
            share: Mutex::new(Bucket::full(SHARE_BURST, now)),
            visitors: Mutex::new(HashMap::new()),
            tries: Mutex::new(Bucket::full(TRY_SHARE_BURST, now)),
            visitor_tries: Mutex::new(HashMap::new()),
            visitor_streams: Mutex::new(HashMap::new()),
            flags: Mutex::new(HashMap::new()),
            warned: Mutex::new(None),
            blocked_warned: Mutex::new(None),
            over_warned: Mutex::new(None),
            debugger_warned: AtomicBool::new(false),
        }
    }

    /// What this visitor has in flight and waiting.
    pub fn visitor(&self, visitor: &str) -> Arc<VisitorStreams> {
        let mut all = self.visitor_streams.lock().unwrap();
        if all.len() >= VISITORS_KEPT {
            // Kept while a request holds it, in flight or on its way there.
            all.retain(|_, v| Arc::strong_count(v) > 1 || !v.idle());
        }
        all.entry(visitor.to_string()).or_default().clone()
    }

    /// Whether this visitor may send a phishing report now, counting it.
    pub fn try_flag(&self, visitor: &str, now: Instant) -> bool {
        take_one(&self.flags, visitor, FLAG_RATE, FLAG_BURST, now)
    }

    /// Whether one more request from this visitor fits, counting it. A
    /// refused visitor never spends the share's tokens.
    pub fn allow(&self, visitor: &str, now: Instant) -> bool {
        take_one(&self.visitors, visitor, VISITOR_RATE, VISITOR_BURST, now)
            && self
                .share
                .lock()
                .unwrap()
                .take(SHARE_RATE, SHARE_BURST, now)
    }

    /// Whether this visitor may try a password now, counting the try.
    pub fn try_password(&self, visitor: &str, now: Instant) -> bool {
        take_one(
            &self.visitor_tries,
            visitor,
            TRY_VISITOR_RATE,
            TRY_VISITOR_BURST,
            now,
        ) && self
            .tries
            .lock()
            .unwrap()
            .take(TRY_SHARE_RATE, TRY_SHARE_BURST, now)
    }

    /// Whether to tell the CLI that visitors are being turned away: at most
    /// once every [`WARN_EVERY`].
    pub fn should_warn(&self, now: Instant) -> bool {
        due(&self.warned, now)
    }

    /// The same for responses kept from visitors (content.rs).
    pub fn should_warn_blocked(&self, now: Instant) -> bool {
        due(&self.blocked_warned, now)
    }

    /// The same for visitors turned away because the account's data for
    /// the month is used up (meter.rs).
    pub fn should_warn_over(&self, now: Instant) -> bool {
        due(&self.over_warned, now)
    }

    /// Whether to tell the CLI that a debugger was kept from visitors
    /// (debugger.rs): once, the first time. What to do about it does not
    /// change, and a traceback page alone asks for it several times.
    pub fn should_warn_debugger(&self) -> bool {
        !self.debugger_warned.swap(true, Ordering::Relaxed)
    }
}

/// Streams in flight, up to a most. Past it, whoever asks for a [`turn`]
/// waits for one, first come first served.
///
/// [`turn`]: Streams::turn
#[derive(Debug)]
pub struct Streams {
    places: Arc<Semaphore>,
    max: usize,
}

/// A stream, or several, counted until dropped.
pub type StreamGuard = OwnedSemaphorePermit;

impl Streams {
    pub fn new(max: usize) -> Self {
        Self {
            places: Arc::new(Semaphore::new(max)),
            max,
        }
    }

    /// Counts one more stream, unless there are the most, or others wait.
    pub fn enter(&self) -> Option<StreamGuard> {
        self.enter_many(1)
    }

    /// Counts `many` more at once, or none.
    pub fn enter_many(&self, many: u32) -> Option<StreamGuard> {
        self.places.clone().try_acquire_many_owned(many).ok()
    }

    /// Counts one more stream once it is its turn. Whoever stops waiting
    /// (the future dropped) leaves the queue at once.
    pub async fn turn(&self) -> StreamGuard {
        let turn = self.places.clone().acquire_owned().await;
        turn.expect("the semaphore is never closed")
    }

    pub fn count(&self) -> usize {
        self.max - self.places.available_permits()
    }

    pub fn left(&self) -> usize {
        self.places.available_permits()
    }
}

/// One visitor's requests and WebSockets in flight on a share, and their
/// requests waiting (turns.rs).
#[derive(Debug)]
pub struct VisitorStreams {
    pub requests: Streams,
    pub sockets: Streams,
    pub waiting: Streams,
}

impl Default for VisitorStreams {
    fn default() -> Self {
        Self {
            requests: Streams::new(VISITOR_STREAMS),
            sockets: Streams::new(VISITOR_SOCKETS),
            waiting: Streams::new(crate::turns::VISITOR_WAITING),
        }
    }
}

impl VisitorStreams {
    fn idle(&self) -> bool {
        self.requests.count() + self.sockets.count() + self.waiting.count() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_share_leaves_room_for_the_accounts_others() {
        const { assert!(SHARE_STREAMS < ACCOUNT_STREAMS) };
        const { assert!(VISITOR_STREAMS < SHARE_STREAMS) };
    }

    #[test]
    fn a_page_load_burst_fits() {
        let now = Instant::now();
        let limits = ShareLimits::new(now);
        // A thousand modules, reloaded three times.
        assert!((0..4000).all(|_| limits.allow("203.0.113.7", now)));
    }

    #[test]
    fn one_visitor_cannot_spend_the_share() {
        let now = Instant::now();
        let limits = ShareLimits::new(now);
        let let_in = (0..10_000)
            .filter(|_| limits.allow("203.0.113.7", now))
            .count();
        assert_eq!(let_in, VISITOR_BURST as usize);
        assert!(limits.allow("198.51.100.2", now), "others still get in");
    }

    #[test]
    fn the_share_has_a_ceiling() {
        let now = Instant::now();
        let limits = ShareLimits::new(now);
        let let_in = (0..20_000)
            .filter(|i| limits.allow(&format!("visitor-{}", i % 10), now))
            .count();
        assert_eq!(let_in, SHARE_BURST as usize);
    }

    #[test]
    fn buckets_refill() {
        let now = Instant::now();
        let limits = ShareLimits::new(now);
        while limits.allow("203.0.113.7", now) {}
        assert!(!limits.allow("203.0.113.7", now));
        assert!(limits.allow("203.0.113.7", now + Duration::from_millis(100)));
    }

    #[test]
    fn connects_are_limited_per_network() {
        let now = Instant::now();
        let limits = ConnectLimits::default();
        let let_in = (0..100)
            .filter(|_| limits.allow("203.0.113.7", now))
            .count();
        assert_eq!(let_in, CONNECT_BURST as usize);
        assert!(limits.allow("198.51.100.2", now));
        assert!(limits.allow("203.0.113.7", now + Duration::from_secs(2)));
    }

    #[test]
    fn warnings_are_spaced_out() {
        let now = Instant::now();
        let limits = ShareLimits::new(now);
        assert!(limits.should_warn(now));
        assert!(!limits.should_warn(now + Duration::from_secs(5)));
        assert!(limits.should_warn(now + WARN_EVERY));
    }

    #[test]
    fn the_debugger_is_warned_about_once() {
        let limits = ShareLimits::new(Instant::now());
        assert!(limits.should_warn_debugger());
        assert!(!limits.should_warn_debugger());
        assert!(!limits.should_warn_debugger());
    }

    #[test]
    fn one_visitor_cannot_hold_every_stream() {
        let limits = ShareLimits::new(Instant::now());
        let visitor = limits.visitor("203.0.113.7");
        let held: Vec<_> = std::iter::from_fn(|| visitor.requests.enter()).collect();
        assert_eq!(held.len(), VISITOR_STREAMS);
        assert!(limits.visitor("203.0.113.7").requests.enter().is_none());
        assert!(
            limits.visitor("198.51.100.2").requests.enter().is_some(),
            "others still get in"
        );
        let sockets: Vec<_> = std::iter::from_fn(|| visitor.sockets.enter()).collect();
        assert_eq!(sockets.len(), VISITOR_SOCKETS, "live reload still gets in");
        drop(held);
        assert!(limits.visitor("203.0.113.7").requests.enter().is_some());
    }

    #[test]
    fn a_visitor_with_streams_is_not_forgotten() {
        let limits = ShareLimits::new(Instant::now());
        let held = limits.visitor("203.0.113.7").requests.enter();
        for i in 0..VISITORS_KEPT + 10 {
            limits.visitor(&format!("visitor-{i}"));
        }
        assert!(limits.visitor_streams.lock().unwrap().len() < VISITORS_KEPT);
        assert_eq!(limits.visitor("203.0.113.7").requests.count(), 1);
        drop(held);
    }

    #[tokio::test]
    async fn streams_stop_at_the_ceiling_and_are_handed_on_in_order() {
        let streams = Streams::new(1);
        let held = streams.enter().unwrap();
        assert!(streams.enter().is_none());
        let mut first = Box::pin(streams.turn());
        let mut second = Box::pin(streams.turn());
        assert!(futures::poll!(first.as_mut()).is_pending());
        assert!(futures::poll!(second.as_mut()).is_pending());
        drop(held);
        assert!(streams.enter().is_none(), "nobody passes those waiting");
        assert!(futures::poll!(second.as_mut()).is_pending());
        drop(first);
        drop(second.await);
        assert_eq!(streams.count(), 0);
    }

    #[test]
    fn flags_are_limited_per_visitor() {
        let now = Instant::now();
        let limits = ShareLimits::new(now);
        let let_in = (0..20)
            .filter(|_| limits.try_flag("203.0.113.7", now))
            .count();
        assert_eq!(let_in, FLAG_BURST as usize);
        assert!(limits.try_flag("198.51.100.2", now));
        assert!(limits.try_flag("203.0.113.7", now + Duration::from_secs(61)));
    }
}
