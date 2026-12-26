//! Memory for requests until their capture is stored.
//!
//! While a request waits it takes little more than what has arrived of it, and
//! all of them share one room by the rule in `held_answers.rs`: an account may
//! take twice what stays free. Being stored takes many times a body's size, so
//! only so much of that is done at once. A request that finds no room is asked
//! to come again, and so is one that arrives too slowly.

use std::sync::Arc;
use std::time::Duration;

use axum::body::{BodyDataStream, Bytes};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::{Instant, timeout};

use super::held_answers::{Place, Room};

/// This needs a receiver that may take 1 GB of memory, of which it took up to
/// 785 MB in the worst case we could make; 352 MiB took 882. With 512 MB of
/// memory a flood ends the receiver, and this has to be 128 MiB, which refuses
/// part of a burst of about 100 MB.
const ARRIVED_BYTES: usize = 320 * 1024 * 1024;
/// What a request that waits takes with its connection, beyond its own bytes.
const WAITING: usize = 40 * 1024;
const WORK_BYTES: usize = 72 * 1024 * 1024;
/// Bodies that take up to [`LITTLE`] have more room of their own, so that
/// ordinary ones do not wait behind the largest.
const LITTLE_WORK_BYTES: usize = 24 * 1024 * 1024;
const LITTLE: usize = 4 * 1024 * 1024;
const _: () = assert!(LITTLE <= LITTLE_WORK_BYTES);
/// A body up to this size does not wait for others to be stored: what it takes
/// is little, and each has a database connection by then.
pub const SMALL: usize = 16 * 1024;
/// A sender has to send this much in this time, or all of its body.
const PACE_BYTES: usize = 64 * 1024;
const PACE_TIME: Duration = Duration::from_millis(if cfg!(test) { 1_000 } else { 30_000 });
/// One that has sent nothing for this long ends once half the room is taken.
const QUIET_TIME: Duration = Duration::from_millis(if cfg!(test) { 200 } else { 5_000 });
/// What is still to come of a request that was answered early is read and
/// dropped for this long, for this many at a time: closing a connection with
/// unread bytes can lose the answer on its way.
const DISCARD_TIME: Duration = Duration::from_secs(2);
const DISCARDS: usize = 256;

pub struct Bodies {
    arrived: Arc<Room>,
    work: Arc<Semaphore>,
    little_work: Arc<Semaphore>,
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
            work: Arc::new(Semaphore::new(WORK_BYTES)),
            little_work: Arc::new(Semaphore::new(LITTLE_WORK_BYTES)),
            discards: Semaphore::new(DISCARDS),
        }
    }

    /// The whole body, and the place it has in the room with the
    /// `request_head`, which counts as it takes.
    pub async fn read(
        &self,
        account: &str,
        request_head: usize,
        body: &mut BodyDataStream,
    ) -> Result<(Bytes, Place), Unread> {
        const NO_ROOM: Unread = Unread::Later("no_room");
        let place = self.arrived.place(account, WAITING + request_head);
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
            } else if since.elapsed() > PACE_TIME {
                return Err(Unread::Later("slow_body"));
            }
        }
    }

    /// Waits up to `within` for a turn to store a body, which `takes` that
    /// much. `Err` when none came.
    pub async fn turn(
        &self,
        body: &[u8],
        takes: impl FnOnce(&[u8]) -> usize,
        within: Duration,
    ) -> Result<Option<OwnedSemaphorePermit>, ()> {
        if body.len() <= SMALL {
            return Ok(None);
        }
        let takes = takes(body).min(WORK_BYTES);
        let little = takes <= LITTLE;
        let takes = takes as u32;
        // This never passes one that waits.
        if let Ok(turn) = self.work.clone().try_acquire_many_owned(takes) {
            return Ok(Some(turn));
        }
        let work = if little {
            &self.little_work
        } else {
            &self.work
        };
        let turn = work.clone().acquire_many_owned(takes);
        match timeout(within, turn).await {
            Ok(Ok(turn)) => Ok(Some(turn)),
            _ => Err(()),
        }
    }

    /// Before an answer that does not wait for the body.
    pub async fn discard(&self, mut body: BodyDataStream) {
        if let Ok(_turn) = self.discards.try_acquire() {
            let rest = async { while let Some(Ok(_)) = body.next().await {} };
            let _ = timeout(DISCARD_TIME, rest).await;
        }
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
        let bodies = Arc::new(Bodies::new());
        // One that sends little by little, and one that sends enough.
        let (drip, dripping) = reading(&bodies, "user:a");
        let (enough, steady) = reading(&bodies, "user:a");
        let send = async |sender: mpsc::Sender<Bytes>, bytes: usize| {
            for _ in 0..30 {
                let _ = sender.send(Bytes::from(vec![b'a'; bytes])).await;
                tokio::time::sleep(PACE_TIME / 20).await;
            }
        };
        tokio::join!(send(drip, 1_000), send(enough, 8_000));
        assert_eq!(ended_as(dripping.await.unwrap()), "slow_body");
        assert_eq!(ended_as(steady.await.unwrap()), "read");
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
        let turn = async |size: usize, takes: usize| {
            let short = Duration::from_millis(20);
            bodies.turn(&vec![b'a'; size], |_| takes, short).await
        };
        // One that takes more than there is has its turn alone.
        let all = turn(MIB, 2 * WORK_BYTES).await.unwrap();
        assert!(turn(MIB, LITTLE + 1).await.is_err());
        let mut little = Vec::new();
        while let Ok(one) = turn(SMALL + 1, LITTLE).await {
            little.push(one);
        }
        assert_eq!(little.len(), LITTLE_WORK_BYTES / LITTLE);
        assert!(turn(SMALL, WORK_BYTES).await.unwrap().is_none());
        drop(all);
        // Little ones may have what is free of the rest.
        assert!(turn(SMALL + 1, LITTLE).await.is_ok());
        let half = turn(MIB, WORK_BYTES / 2).await.unwrap();
        assert!(half.is_some());
        assert!(turn(MIB, WORK_BYTES / 2 + 1).await.is_err());
        assert!(turn(MIB, WORK_BYTES / 2).await.is_ok());
    }
}
