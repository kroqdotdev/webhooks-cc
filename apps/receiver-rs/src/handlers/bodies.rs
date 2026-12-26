//! Memory for requests until their capture is stored.
//!
//! While a request waits it takes little more than what has arrived of it, and
//! all of them share one [`Room`]. Being stored takes many times a body's size,
//! so only so much of that is done at once. A request that finds no room is
//! asked to come again, and so is one that arrives too slowly.

use std::net::Ipv6Addr;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::{BodyDataStream, Bytes, HttpBody};
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::{Instant, timeout};
use tower_http::limit::RequestBodyLimitLayer;

use super::capture_limiter::{CaptureLimiter, CapturePermit};
use super::room::{Place, Room};

/// This needs a receiver that may take 1 GB of memory, of which it took up to
/// 785 MB in the worst case we could make; 352 MiB took 882. With 512 MB of
/// memory a flood ends the receiver, and this has to be 128 MiB, which refuses
/// part of a burst of about 100 MB.
const ARRIVED_BYTES: usize = 320 * 1024 * 1024;
/// How much of that requests may have together while it is looked up whose
/// they are. Senders share it by address as accounts share the rest, so one
/// has up to about 1,800 ordinary requests here at once.
const LOOKUP_BYTES: usize = 128 * 1024 * 1024;
/// What a request that waits takes with its connection, beyond its own bytes.
const WAITING: usize = 40 * 1024;
const WORK_BYTES: usize = 72 * 1024 * 1024;
/// Bodies that take up to [`LITTLE`] have more room of their own, so that
/// ordinary ones do not wait behind the largest.
const LITTLE_WORK_BYTES: usize = 24 * 1024 * 1024;
const LITTLE: usize = 4 * 1024 * 1024;
const _: () = assert!(LITTLE <= LITTLE_WORK_BYTES);
/// The most that one account's may have, so that others need not wait for them
/// while they wait for the account's own rows. One that takes more counts as
/// this, and two of those never fit.
const SHARE: usize = WORK_BYTES / 3 * 2;
/// One that takes no more than this does not wait for others: each has a
/// database connection by then.
const SMALL: usize = 1024 * 1024;
/// Requests that are stored and wait to be searched for patterns that take long
/// have a room of their own, so that they take none from those that are not
/// stored yet, and this many are searched at a time.
const SEARCHING_BYTES: usize = 32 * 1024 * 1024;
const SEARCHES: usize = 2;
/// Once half the room is taken, a sender has to send this much in this time, or
/// all of its body.
const PACE_BYTES: usize = 64 * 1024;
const PACE_TIME: Duration = Duration::from_millis(if cfg!(test) { 1_000 } else { 30_000 });
/// Then one that has sent nothing for this long ends as well.
const QUIET_TIME: Duration = Duration::from_millis(if cfg!(test) { 200 } else { 5_000 });
/// What is still to come of a request that was answered early is read and
/// dropped for this long, for this many at a time: closing a connection with
/// unread bytes can lose the answer on its way.
const DISCARD_TIME: Duration = Duration::from_secs(2);
const DISCARDS: usize = 256;

pub struct Bodies {
    arrived: Arc<Room>,
    lookups: Arc<Room>,
    work: Arc<Semaphore>,
    little_work: Arc<Semaphore>,
    shares: CaptureLimiter,
    searching: Arc<Room>,
    searches: Arc<Semaphore>,
    own_searches: CaptureLimiter,
    discards: Semaphore,
}

/// Why a body was not read.
pub enum Unread {
    /// The kind it is counted as; its sender is to try again.
    Later(&'static str),
    Refused(Response),
}

impl Bodies {
    pub fn new() -> Self {
        Self {
            arrived: Room::new(ARRIVED_BYTES),
            lookups: Room::new(LOOKUP_BYTES),
            work: Arc::new(Semaphore::new(WORK_BYTES)),
            little_work: Arc::new(Semaphore::new(LITTLE_WORK_BYTES)),
            shares: CaptureLimiter::new(SHARE),
            searching: Room::new(SEARCHING_BYTES),
            searches: Arc::new(Semaphore::new(SEARCHES)),
            own_searches: CaptureLimiter::new(1),
            discards: Semaphore::new(DISCARDS),
        }
    }

    /// The place of a request with a head that takes `head`, while its account
    /// is looked up. `ip` sent it.
    pub fn lookup(&self, ip: &str, head: usize) -> Option<(Place, Place)> {
        let takes = WAITING + head;
        let own = self.lookups.place(&sender(ip), takes)?;
        Some((own, self.arrived.place("lookup", takes)?))
    }

    /// The whole body, and the place it has in the room with the head.
    pub async fn read(
        &self,
        account: &str,
        head: usize,
        body: &mut BodyDataStream,
    ) -> Result<(Bytes, Place), Unread> {
        const NO_ROOM: Unread = Unread::Later("no_room");
        let place = self.arrived.place(account, WAITING + head);
        let mut place = place.ok_or(NO_ROOM)?;
        let mut bytes = Vec::new();
        let (mut since, mut sent) = (Instant::now(), 0);
        loop {
            match timeout(QUIET_TIME, body.next()).await {
                Ok(None) => return Ok((bytes.into_boxed_slice().into(), place)),
                Ok(Some(Ok(chunk))) => {
                    if !place.grow(chunk.len()) {
                        return Err(NO_ROOM);
                    }
                    // By a quarter, since doubling leaves up to half of it unused.
                    if bytes.capacity() - bytes.len() < chunk.len() {
                        bytes.reserve_exact(chunk.len().max(bytes.len() / 4));
                    }
                    bytes.extend_from_slice(&chunk);
                    sent += chunk.len();
                }
                Ok(Some(Err(e))) => return Err(Unread::Refused(unreadable(&e))),
                Err(_) if self.arrived.is_half_full() => return Err(Unread::Later("slow_body")),
                Err(_) => {}
            }
            if sent >= PACE_BYTES {
                (since, sent) = (Instant::now(), 0);
            } else if since.elapsed() > PACE_TIME && self.arrived.is_half_full() {
                return Err(Unread::Later("slow_body"));
            }
        }
    }

    /// Waits up to `within` for `account`'s share of the turns, for a request
    /// that `takes` this much. Little ones need none: an account has few
    /// capture slots.
    pub async fn share(
        &self,
        account: &str,
        takes: usize,
        within: Duration,
    ) -> Option<CapturePermit> {
        if takes <= LITTLE {
            return Some(CapturePermit::default());
        }
        let takes = takes.min(SHARE) as u32;
        self.shares.acquire_many(account, takes, within).await
    }

    /// A turn to store a request, which `takes` that much, or to answer it.
    /// `Err` when there is none now.
    pub fn try_turn(&self, takes: usize) -> Result<Option<OwnedSemaphorePermit>, ()> {
        if takes <= SMALL {
            return Ok(None);
        }
        let permits = takes.min(SHARE) as u32;
        // This never passes one that waits.
        let of = |work: &Arc<Semaphore>| work.clone().try_acquire_many_owned(permits).ok();
        of(&self.work)
            .or_else(|| (takes <= LITTLE).then(|| of(&self.little_work))?)
            .map(Some)
            .ok_or(())
    }

    /// The same, but waits up to `within` for it.
    pub async fn turn(
        &self,
        takes: usize,
        within: Duration,
    ) -> Result<Option<OwnedSemaphorePermit>, ()> {
        if let Ok(turn) = self.try_turn(takes) {
            return Ok(turn);
        }
        let work = if takes <= LITTLE {
            &self.little_work
        } else {
            &self.work
        };
        let turn = work.clone().acquire_many_owned(takes.min(SHARE) as u32);
        match timeout(within, turn).await {
            Ok(Ok(turn)) => Ok(Some(turn)),
            _ => Err(()),
        }
    }

    /// The place of a stored request while it waits to be searched and answered,
    /// of which `takes` is kept.
    pub fn searching(&self, account: &str, takes: usize) -> Option<Place> {
        self.searching.place(account, WAITING + takes)
    }

    /// Waits up to `within` until one of `account`'s may be searched.
    pub async fn search_turn(&self, account: &str, within: Duration) -> Option<impl Sized + use<>> {
        let turn = async {
            let own = self.own_searches.acquire(account, within).await?;
            let turn = self.searches.clone().acquire_owned().await.ok()?;
            Some((own, turn))
        };
        timeout(within, turn).await.ok()?
    }

    /// Before an answer that does not wait for the body. What is `kept` of the
    /// request goes first.
    pub async fn discard(&self, mut body: BodyDataStream, kept: impl Sized) {
        drop(kept);
        if let Ok(_turn) = self.discards.try_acquire() {
            // Past the size limit every piece that arrives is an error.
            let rest = async { while body.next().await.is_some() {} };
            let _ = timeout(DISCARD_TIME, rest).await;
        }
    }
}

/// Answers a body over `most` bytes with a 413, and one that says it is that
/// long before any of it is kept.
pub fn limited<S>(routes: Router<S>, bodies: Arc<Bodies>, most: usize) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    routes
        .layer(RequestBodyLimitLayer::new(most))
        .layer(from_fn_with_state((bodies, most as u64), refuse_over))
}

async fn refuse_over(
    State((bodies, most)): State<(Arc<Bodies>, u64)>,
    request: Request,
    next: Next,
) -> Response {
    if request.body().size_hint().lower() <= most {
        return next.run(request).await;
    }
    let (head, body) = request.into_parts();
    bodies.discard(body.into_data_stream(), head).await;
    (StatusCode::PAYLOAD_TOO_LARGE, "length limit exceeded").into_response()
}

/// Who an address counts as. One sender can have a whole /64 of IPv6.
fn sender(ip: &str) -> String {
    match ip.parse::<Ipv6Addr>() {
        Ok(v6) if v6.to_ipv4_mapped().is_none() => format!("{:x?}", &v6.segments()[..4]),
        _ => ip.to_owned(),
    }
}

/// The answers axum's own extractor gives.
fn unreadable(error: &axum::Error) -> Response {
    let mut source: Option<&dyn std::error::Error> = Some(error);
    let mut status = StatusCode::BAD_REQUEST;
    while let Some(e) = source {
        if e.is::<http_body_util::LengthLimitError>() {
            status = StatusCode::PAYLOAD_TOO_LARGE;
        }
        source = e.source();
    }
    let text = format!("Failed to buffer the request body: {error}");
    (status, text).into_response()
}

#[cfg(test)]
impl Bodies {
    /// All that `account` can have.
    pub fn fill(&self, account: &str) -> Place {
        self.arrived.place(account, ARRIVED_BYTES * 2 / 3).unwrap()
    }

    /// All that `ip` can have of the room for lookups.
    pub fn fill_lookups(&self, ip: &str) -> Place {
        let most = LOOKUP_BYTES * 2 / 3;
        self.lookups.place(&sender(ip), most).unwrap()
    }

    /// All the turns, but for requests that need none.
    pub fn fill_turns(&self) -> impl Sized {
        [
            (&self.work, WORK_BYTES),
            (&self.little_work, LITTLE_WORK_BYTES),
        ]
        .map(|(work, all)| work.clone().try_acquire_many_owned(all as u32).unwrap())
    }

    pub fn arrived(&self) -> usize {
        self.arrived.taken().total
    }

    pub fn at_work(&self) -> usize {
        WORK_BYTES - self.work.available_permits()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use tokio::sync::mpsc;

    const MIB: usize = 1024 * 1024;

    type Reading = tokio::task::JoinHandle<Result<(Bytes, Place), Unread>>;

    /// A request of `account`'s that is being read, and the way to send its
    /// body.
    fn reading(bodies: &Arc<Bodies>, account: &'static str) -> (mpsc::Sender<Bytes>, Reading) {
        let (sender, chunks) = mpsc::channel::<Bytes>(1);
        let chunks = futures_util::stream::unfold(chunks, async |mut chunks| {
            let chunk = chunks.recv().await?;
            Some((Ok::<_, std::io::Error>(chunk), chunks))
        });
        let mut body = Body::from_stream(chunks).into_data_stream();
        let bodies = bodies.clone();
        let reading = tokio::spawn(async move { bodies.read(account, 100, &mut body).await });
        (sender, reading)
    }

    fn ended_as(read: Result<(Bytes, Place), Unread>) -> &'static str {
        match read {
            Ok(_) => "read",
            Err(Unread::Later(kind)) => kind,
            Err(Unread::Refused(_)) => "refused",
        }
    }

    #[tokio::test]
    async fn a_request_takes_what_has_arrived_until_it_is_dropped() {
        let bodies = Arc::new(Bodies::new());
        let (sender, reading) = reading(&bodies, "user:a");
        tokio::task::yield_now().await;
        assert_eq!(bodies.arrived(), WAITING + 100);
        for chunk in ["hello ", "world"] {
            sender.send(Bytes::from(chunk)).await.unwrap();
        }
        drop(sender);
        let (body, place) = reading.await.unwrap().ok().unwrap();
        assert_eq!(body, "hello world");
        assert_eq!(bodies.arrived(), WAITING + 100 + 11);
        drop(place);
        assert_eq!(bodies.arrived(), 0);
    }

    #[tokio::test]
    async fn an_account_may_take_twice_what_stays_free() {
        let bodies = Arc::new(Bodies {
            arrived: Room::new(128 * MIB),
            ..Bodies::new()
        });
        let mut held = Vec::new();
        let mut take = async |account: &'static str| {
            for taken in 0.. {
                let (sender, reading) = reading(&bodies, account);
                let _ = sender.send(Bytes::from(vec![b'a'; MIB])).await;
                drop(sender);
                match reading.await.unwrap() {
                    Ok(read) => held.push(read),
                    // What it had taken is free again.
                    Err(e) => {
                        assert_eq!(ended_as(Err(e)), "no_room");
                        return taken;
                    }
                }
            }
            0
        };
        // Two thirds of the 128 MiB, then two thirds of what that leaves.
        assert_eq!(take("user:a").await, 82);
        assert_eq!(take("user:b").await, 28);
        assert_eq!(take("user:a").await, 0);
        let each = WAITING + 100 + MIB;
        assert_eq!(bodies.arrived(), (82 + 28) * each);
        drop(held);
        assert_eq!(bodies.arrived(), 0);
    }

    #[tokio::test]
    async fn a_body_that_outgrows_the_room_gives_its_place_back() {
        let bodies = Arc::new(Bodies::new());
        let _full = bodies.fill("user:b");
        let before = bodies.arrived();
        let (sender, reading) = reading(&bodies, "user:a");
        let mut sent = 0;
        while sender.send(Bytes::from(vec![b'a'; MIB])).await.is_ok() {
            sent += 1;
            assert!(sent < 100);
        }
        assert_eq!(ended_as(reading.await.unwrap()), "no_room");
        assert_eq!(bodies.arrived(), before);
    }

    #[tokio::test]
    async fn a_sender_keeps_a_pace() {
        // One that sends little by little, and one that sends enough, in a full
        // room; and one that has the room to itself.
        let (bodies, idle) = (Arc::new(Bodies::new()), Arc::new(Bodies::new()));
        let _full = bodies.fill("user:b");
        let (drip, dripping) = reading(&bodies, "user:a");
        let (enough, steady) = reading(&bodies, "user:a");
        let (alone, waited_for) = reading(&idle, "user:a");
        let send = async |sender: mpsc::Sender<Bytes>, bytes: usize| {
            for _ in 0..30 {
                let _ = sender.send(Bytes::from(vec![b'a'; bytes])).await;
                tokio::time::sleep(PACE_TIME / 20).await;
            }
        };
        tokio::join!(send(drip, 1_000), send(enough, 8_000), send(alone, 1_000));
        assert_eq!(ended_as(dripping.await.unwrap()), "slow_body");
        assert_eq!(ended_as(steady.await.unwrap()), "read");
        assert_eq!(ended_as(waited_for.await.unwrap()), "read");
    }

    #[tokio::test]
    async fn a_quiet_sender_ends_sooner_when_the_room_fills() {
        let bodies = Arc::new(Bodies::new());
        let (_sender, quiet) = reading(&bodies, "user:a");
        tokio::time::sleep(2 * QUIET_TIME).await;
        assert!(!quiet.is_finished());
        let _full = bodies.fill("user:b");
        tokio::time::sleep(QUIET_TIME * 3 / 2).await;
        assert!(quiet.is_finished());
        assert_eq!(ended_as(quiet.await.unwrap()), "slow_body");
    }

    #[tokio::test]
    async fn only_so_much_is_stored_at_once_and_small_bodies_do_not_wait() {
        let bodies = Bodies::new();
        let short = Duration::from_millis(20);
        let turn = async |takes: usize| bodies.turn(takes, short).await;
        // One that takes more than there is has its turn alone among such.
        let most = turn(2 * WORK_BYTES).await.unwrap();
        assert!(turn(2 * WORK_BYTES).await.is_err());
        // Little ones may have what is free of the rest, and their own.
        let mut little = Vec::new();
        while let Ok(one) = turn(LITTLE).await {
            little.push(one);
        }
        let free = WORK_BYTES - SHARE + LITTLE_WORK_BYTES;
        assert_eq!(little.len(), free / LITTLE);
        assert!(turn(LITTLE + 1).await.is_err());
        assert!(turn(SMALL).await.unwrap().is_none());
        drop(most);
        assert!(turn(SHARE).await.unwrap().is_some());
    }

    #[test]
    fn a_sender_leaves_others_room_while_their_accounts_are_looked_up() {
        let bodies = Bodies::new();
        let of =
            |ip: &str| -> Vec<_> { std::iter::from_fn(|| bodies.lookup(ip, 8 * 1024)).collect() };
        // An ordinary burst from one address fits.
        let one = of("192.0.2.1");
        assert_eq!(one.len(), 1_821);
        assert_eq!(of("192.0.2.2").len(), 607);
        let network = of("2001:db8::1");
        assert!(!network.is_empty());
        assert!(bodies.lookup("2001:db8::2:1", 8 * 1024).is_none());
        assert!(bodies.lookup("2001:db8:0:1::1", 8 * 1024).is_some());
        drop((one, network));
        assert_eq!(bodies.arrived(), 0);
    }

    #[tokio::test]
    async fn an_account_has_a_share_of_the_turns() {
        let bodies = Bodies::new();
        let share = async |account: &str, takes: usize| {
            let short = Duration::from_millis(20);
            bodies.share(account, takes, short).await
        };
        let most = share("user:a", 2 * WORK_BYTES).await;
        assert!(most.is_some());
        assert!(share("user:a", LITTLE + 1).await.is_none());
        assert!(share("user:a", LITTLE).await.is_some());
        assert!(share("user:b", 2 * WORK_BYTES).await.is_some());
        drop(most);
        assert!(share("user:a", LITTLE + 1).await.is_some());
    }
}
