//! Requests past the streams a visitor, a share or an account may have in
//! flight (limits.rs) wait for their turn, first come first served.
//!
//! A browser sends a page's requests a hundred or more at once, and a dev
//! server such as Vite answers one for every source file. Refusing what
//! passes the 64 a visitor may have in flight broke the page: a module that
//! does not come stops all of them.
//!
//! A request waits for its visitor's stream first, then the share's, then
//! the account's, and holds those it has meanwhile. So however many a
//! visitor has waiting, at most their 64 (and 16 WebSockets) stand in the
//! share's line, and at most a share's 192 in the account's. With the
//! account's it needs a place among all accounts' ([`place`]), and lets the
//! account's go while there is none. That place has no line: whoever looks
//! when one is free has it.
//!
//! What waits holds memory, here and in the Caddy in front: some 25 KiB,
//! about three times its head, and as much of its body as the kernel takes
//! in while nobody reads it (a load test). So there is room for [`WAITING`]
//! in all, for [`VISITOR_WAITING`] of a visitor and [`SHARE_WAITING`] of a
//! share, and an account gets no more of it than it leaves free; a large
//! head or a body takes several places ([`places_of`]). Without room, or
//! after [`WAIT`], a request is refused. One whose share ends gives its
//! places back at once, and so does one whose visitor hangs up, unless more
//! of its body is on the way than the kernel takes in: the end comes behind
//! that and is not seen, so those places are held until its turn or the
//! refusal.
//!
//! What the edge answers itself takes no turn, except the forms it reads
//! ([`now`]).

use std::time::Duration;

use http::Request;
use hyper::body::Body;

use crate::door::Door;
use crate::limits::{StreamGuard, Streams};

/// Requests waiting, all told.
pub const WAITING: usize = 1024;
/// Of one share.
pub const SHARE_WAITING: usize = 384;
/// Of one visitor on one share: what a browser sends at once over HTTP/2
/// (Caddy takes 250), and some.
pub const VISITOR_WAITING: usize = 256;
/// The most of a request's head for one place: a browser's is 1 to 3 KiB,
/// and the most the edge reads is 32 (main.rs, BUFFER).
const HEAD_PER_PLACE: usize = 4 * 1024;
/// What a waiting request's body may fill of its connection's receive
/// buffer here and of Caddy's towards it, at the least, and how much of
/// that is one place.
const BODY_HELD: u64 = 128 * 1024;
const BODY_PER_PLACE: u64 = 24 * 1024;
/// How long a request may wait for its turn.
const WAIT: Duration = Duration::from_secs(30);
/// How often it looks for a place among all accounts' streams.
const LOOK: Duration = Duration::from_millis(50);

/// A request's turn: its visitor's stream (or WebSocket), its share's, its
/// account's and its place among all accounts', counted until dropped.
#[derive(Debug)]
pub struct Turn {
    _streams: Vec<StreamGuard>,
    /// Whether it had to wait, so what was checked before may have changed.
    pub waited: bool,
}

/// A place among all accounts' streams (`all`) for one the account just
/// counted, while the account has no more than it leaves free.
fn place(all: &Streams, door: &Door) -> Option<StreamGuard> {
    all.enter().filter(|_| door.streams.count() <= all.left())
}

/// Why a request got no turn.
#[derive(Debug, PartialEq, Eq)]
pub enum NoTurn {
    /// No room to wait, or it waited too long.
    TooMany,
    /// The share ended.
    Ended,
    /// The visitor hung up.
    Left,
}

/// The places a request takes while it waits.
pub fn places_of<B: Body>(req: &Request<B>) -> u32 {
    let address = req.uri().path_and_query().map_or(0, |p| p.as_str().len());
    let headers = req.headers().iter();
    let head = address
        + headers
            .map(|(n, v)| n.as_str().len() + v.len())
            .sum::<usize>();
    let body = req.body().size_hint().upper().unwrap_or(BODY_HELD);
    let more = head / HEAD_PER_PLACE + (body.min(BODY_HELD) / BODY_PER_PLACE) as usize;
    1 + u32::try_from(more).unwrap_or(u32::MAX - 1)
}

/// A request's turn at the share behind `door`, which takes `places` while
/// it waits. A WebSocket waits for none of the visitor's requests: it has a
/// count of its own. `left` resolves when the visitor hangs up.
pub async fn turn(
    (room, all): (&Streams, &Streams),
    door: &Door,
    visitor: &str,
    upgrading: bool,
    places: u32,
    left: impl Future<Output = ()>,
) -> Result<Turn, NoTurn> {
    let visitor = door.limits.visitor(visitor);
    let own = if upgrading {
        // An open one may stay for hours, so none is waited for.
        if visitor.sockets.left() == 0 {
            return Err(NoTurn::TooMany);
        }
        &visitor.sockets
    } else {
        &visitor.requests
    };
    let lines = [own, &door.share_streams];
    let mut streams = Vec::with_capacity(4);
    while let Some(stream) = lines.get(streams.len()).and_then(|line| line.enter()) {
        streams.push(stream);
    }
    if streams.len() == lines.len()
        && let Some(account) = door.streams.enter()
        && let Some(place) = place(all, door)
    {
        streams.extend([account, place]);
    }
    let waited = streams.len() <= lines.len();
    if waited {
        let _places = wait(room, door, &visitor.waiting, places).ok_or(NoTurn::TooMany)?;
        let rest = async {
            for line in &lines[streams.len()..] {
                streams.push(line.turn().await);
            }
            loop {
                let account = door.streams.turn().await;
                if let Some(place) = place(all, door) {
                    streams.extend([account, place]);
                    return;
                }
                drop(account);
                tokio::time::sleep(LOOK).await;
            }
        };
        tokio::select! {
            biased;
            () = door.ended.cancelled() => return Err(NoTurn::Ended),
            () = left => return Err(NoTurn::Left),
            turn = tokio::time::timeout(WAIT, rest) => turn.map_err(|_| NoTurn::TooMany)?,
        }
    }
    Ok(Turn {
        _streams: streams,
        waited,
    })
}

/// A turn for a form the edge reads itself (main.rs), if there is one at
/// once: it counts like any request while it is read, but is refused rather
/// than kept waiting.
pub fn now(all: &Streams, door: &Door, visitor: &str) -> Option<Turn> {
    let visitor = door.limits.visitor(visitor);
    let lines = [&visitor.requests, &door.share_streams, &door.streams];
    let mut streams: Vec<_> = lines
        .iter()
        .map(|line| line.enter())
        .collect::<Option<_>>()?;
    streams.push(place(all, door)?);
    Some(Turn {
        _streams: streams,
        waited: false,
    })
}

/// Places to wait in, given back when dropped.
fn wait(room: &Streams, door: &Door, visitor: &Streams, places: u32) -> Option<[StreamGuard; 4]> {
    // The account's part, at most what it leaves free.
    if door.waiting.count() + places as usize > room.left() {
        return None;
    }
    Some([
        visitor.enter_many(places)?,
        door.share_waiting.enter_many(places)?,
        door.waiting.enter_many(places)?,
        room.enter_many(places)?,
    ])
}

#[cfg(test)]
mod tests {
    use std::future::pending;
    use std::sync::Arc;

    use futures::poll;

    use super::*;
    use crate::limits::{ACCOUNT_STREAMS, EDGE_STREAMS, SHARE_STREAMS};
    use crate::registry::Registry;

    fn door(registry: &Registry, user: &str) -> Arc<Door> {
        Arc::new(Door::new(
            "s".into(),
            user.into(),
            "acme".into(),
            false,
            None,
            "run".into(),
            registry.account(user),
        ))
    }

    /// Room to wait, and for `all` streams in flight across the accounts.
    fn rooms(all: usize) -> Arc<(Streams, Streams)> {
        Arc::new((Streams::new(WAITING), Streams::new(all)))
    }

    type Waiting = std::pin::Pin<Box<dyn Future<Output = Result<Turn, NoTurn>>>>;

    /// Requests of one visitor: what came of each at once.
    struct Page {
        turns: Vec<Turn>,
        waiting: Vec<Waiting>,
        refused: usize,
    }

    async fn page(
        room: &Arc<(Streams, Streams)>,
        door: &Arc<Door>,
        visitor: &str,
        requests: usize,
    ) -> Page {
        let mut page = Page {
            turns: Vec::new(),
            waiting: Vec::new(),
            refused: 0,
        };
        for _ in 0..requests {
            let (room, door, visitor) = (room.clone(), door.clone(), visitor.to_string());
            let mut turn = Box::pin(async move {
                turn((&room.0, &room.1), &door, &visitor, false, 1, pending()).await
            });
            match poll!(turn.as_mut()) {
                std::task::Poll::Ready(Ok(turn)) => page.turns.push(turn),
                std::task::Poll::Ready(Err(_)) => page.refused += 1,
                std::task::Poll::Pending => page.waiting.push(turn),
            }
        }
        page
    }

    #[tokio::test]
    async fn the_room_is_bounded_for_a_visitor_a_share_an_account_and_all() {
        let (registry, room) = (Registry::default(), rooms(EDGE_STREAMS));
        let first = door(&registry, "u1");
        let one = page(&room, &first, "v1", 1000).await;
        assert_eq!((one.turns.len(), one.waiting.len()), (64, VISITOR_WAITING));
        assert_eq!(one.refused, 1000 - 64 - VISITOR_WAITING);
        // Another visitor of the share gets in at once, and may wait too.
        let two = page(&room, &first, "v2", 1000).await;
        assert_eq!(two.turns.len(), 64);
        assert_eq!(two.waiting.len(), SHARE_WAITING - VISITOR_WAITING);
        // The account's other share gets half the room, less those.
        let second = door(&registry, "u1");
        let three = page(&room, &second, "v1", 1000).await;
        assert_eq!(first.waiting.count(), WAITING / 2);
        // Another account: half of what is left.
        let other = door(&registry, "u2");
        let four = page(&room, &other, "v1", 1000).await;
        assert_eq!(four.turns.len(), 64);
        assert_eq!(four.waiting.len(), WAITING / 4);
        drop((one, two, three, four));
        assert_eq!(
            room.0.count() + first.waiting.count() + other.waiting.count(),
            0
        );
        assert_eq!(first.streams.count() + first.share_streams.count(), 0);
    }

    #[test]
    fn a_large_head_or_body_takes_several_places() {
        let request = |cookie: usize, body: usize| {
            let req = Request::post("/a").header("cookie", "a".repeat(cookie));
            let body = http_body_util::Full::new(bytes::Bytes::from(vec![0; body]));
            places_of(&req.body(body).unwrap())
        };
        assert_eq!(request(2_000, 0), 1);
        assert_eq!(request(2_000, 2_000), 1);
        assert_eq!(request(28_000, 0), 7);
        assert_eq!(request(2_000, 10_000_000), 6);
    }

    #[tokio::test]
    async fn live_reload_gets_in_while_a_page_waits() {
        let (registry, room) = (Registry::default(), rooms(EDGE_STREAMS));
        let door = door(&registry, "u1");
        let _page = page(&room, &door, "v1", 200).await;
        let mut socket = std::pin::pin!(turn((&room.0, &room.1), &door, "v1", true, 1, pending()));
        assert!(poll!(socket.as_mut()).is_ready());
    }

    #[tokio::test]
    async fn a_full_share_leaves_the_accounts_streams_to_its_others() {
        let (registry, room) = (Registry::default(), rooms(EDGE_STREAMS));
        let busy = door(&registry, "u1");
        let mut pages = Vec::new();
        for visitor in ["v1", "v2", "v3", "v4"] {
            pages.push(page(&room, &busy, visitor, 64).await);
        }
        assert_eq!(busy.streams.count(), SHARE_STREAMS);
        assert_eq!(pages[3].waiting.len(), 64);
        let quiet = page(&room, &door(&registry, "u1"), "v1", 64).await;
        assert_eq!(quiet.turns.len(), ACCOUNT_STREAMS - SHARE_STREAMS);
    }

    #[tokio::test(start_paused = true)]
    async fn a_wait_ends_in_a_refusal() {
        let (registry, room) = (Registry::default(), rooms(EDGE_STREAMS));
        let door = door(&registry, "u1");
        let mut page = page(&room, &door, "v1", 65).await;
        let started = tokio::time::Instant::now();
        let last = page.waiting.pop().unwrap().await;
        assert_eq!(last.unwrap_err(), NoTurn::TooMany);
        assert_eq!(started.elapsed().as_secs(), WAIT.as_secs());
        assert_eq!(room.0.count(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn an_account_leaves_streams_to_the_others() {
        let (registry, room) = (Registry::default(), rooms(64));
        let one = page(&room, &door(&registry, "u1"), "v1", 60).await;
        assert_eq!((one.turns.len(), one.waiting.len()), (32, 28));
        let two = door(&registry, "u2");
        let mut other = page(&room, &two, "v1", 60).await;
        assert_eq!((other.turns.len(), other.waiting.len()), (16, 44));
        assert!(now(&room.1, &two, "v1").is_none());
        // Those waiting go on once there is room again.
        drop(one);
        assert!(other.waiting.remove(0).await.is_ok());
    }
}
